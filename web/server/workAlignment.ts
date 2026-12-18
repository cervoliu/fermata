import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type {
  AlignmentFile,
  DiscoveredWorkRecording,
  MeterSpec,
  WorkAudioRef,
} from '../src/core/types'
import { buildPerformanceTimeline, isValidMeasureSegments } from '../src/core/performanceTimeline'
import {
  isValidAlignmentPoints,
  isValidGlobalDelayMs,
  isValidOverrideSegments,
  isValidSha256,
  mergeAlignmentWithOverride,
  type AlignmentOverride,
  type AlignmentPayload,
} from './alignCache'
import {
  getAudioFileStem,
  isReservedRecordingStem,
  isSafeWorkAudioFileName,
  isSafeWorkId,
  readMovementManifestPaths,
  resolveCanonicalMovementStudyScore,
  resolveSafeWorkAudioFile,
  resolveWorkDir,
  resolveWritableExternalWorkDir,
  sha256WorkFileCached,
} from './workPaths'

export interface WorkAlignmentOverride extends AlignmentOverride {
  baseSha256: string
}

export type WorkAlignmentResult =
  | { state: 'missing' }
  | {
      state: 'ready'
      alignment: AlignmentPayload
      hasOverride: boolean
      baseSha256: string
      warning?: string
    }
  | { state: 'conflict'; reason: string; replaceable?: boolean }

interface WorkRecordingContext {
  workDir: string
  realMvtDir: string
  alignDir: string
  audioPath: string
  audioSha256: string
  studyScorePath: string
  studyScoreSha256: string
  meter?: MeterSpec
  stem: string
  basePath: string
  overridePath: string
}

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function safeUnlink(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath)
  } catch {
    // ignore
  }
}

/**
 * Strict point validator shared across discovery, base publication, override writes, and CLI prep:
 * matches runtime/export invariants (integer ticks & measures, beat >= 1, strictly increasing ticks & times).
 */
export function isStrictAlignmentPoints(
  points: unknown
): points is AlignmentPayload['points'] {
  if (!isValidAlignmentPoints(points)) return false
  let prevTick = -Infinity
  let prevTime = -Infinity
  for (const p of points) {
    if (
      !Number.isInteger(p.tick) ||
      !Number.isInteger(p.m) ||
      p.beat < 1 ||
      p.tick <= prevTick ||
      p.timeSec <= prevTime
    ) {
      return false
    }
    prevTick = p.tick
    prevTime = p.timeSec
  }
  return true
}

function validateSegmentsAndTickBounds(
  points: AlignmentPayload['points'],
  segments: Array<[number, number]> | undefined,
  meter: MeterSpec | undefined
): { ok: true } | { ok: false; reason: string } {
  if (!meter) return { ok: true }
  if (segments !== undefined && !isValidMeasureSegments(segments, meter)) {
    return { ok: false, reason: 'Alignment segments are out of range for movement meter.' }
  }
  const timeline = buildPerformanceTimeline(meter, segments)
  const lastPoint = points[points.length - 1]
  if (lastPoint && lastPoint.tick > timeline.totalPerfTicks) {
    return {
      ok: false,
      reason: `Alignment tick ${lastPoint.tick} exceeds movement performance tick bound ${timeline.totalPerfTicks}.`,
    }
  }
  return { ok: true }
}

function validateWorkAlignmentBase(
  raw: unknown,
  expectedAudioSha256: string,
  expectedScoreSha256: string,
  meter?: MeterSpec
): { ok: true; payload: AlignmentPayload } | { ok: false; reason: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'Alignment base file is not a JSON object.' }
  }
  const doc = raw as Record<string, unknown>
  if (!isStrictAlignmentPoints(doc.points)) {
    return {
      ok: false,
      reason: 'Alignment base points must have integer ticks/measures, beat >= 1, and strictly increasing ticks/times.',
    }
  }
  if (
    typeof doc.durationSec !== 'number' ||
    !Number.isFinite(doc.durationSec) ||
    doc.durationSec <= 0
  ) {
    return { ok: false, reason: 'Alignment base has missing or invalid durationSec.' }
  }
  const delayMs = doc.globalDelayMs ?? 0
  if (!isValidGlobalDelayMs(delayMs)) {
    return { ok: false, reason: 'Alignment base globalDelayMs is outside [-5000, 5000].' }
  }
  if (doc.segments !== undefined && (doc.segments === null || !isValidOverrideSegments(doc.segments))) {
    return { ok: false, reason: 'Alignment base segments are invalid or empty.' }
  }
  const meterCheck = validateSegmentsAndTickBounds(
    doc.points,
    doc.segments as Array<[number, number]> | undefined,
    meter
  )
  if (!meterCheck.ok) {
    return meterCheck
  }
  const binding =
    doc.inputBinding && typeof doc.inputBinding === 'object' && !Array.isArray(doc.inputBinding)
      ? (doc.inputBinding as { audioSha256?: unknown; scoreSha256?: unknown })
      : null
  if (
    typeof binding?.audioSha256 !== 'string' ||
    !isValidSha256(binding.audioSha256) ||
    binding.audioSha256.toLowerCase() !== expectedAudioSha256.toLowerCase()
  ) {
    return { ok: false, reason: 'Alignment base audioSha256 does not match the recording on disk.' }
  }
  if (
    typeof binding?.scoreSha256 !== 'string' ||
    !isValidSha256(binding.scoreSha256) ||
    binding.scoreSha256.toLowerCase() !== expectedScoreSha256.toLowerCase()
  ) {
    return {
      ok: false,
      reason: 'Alignment base scoreSha256 does not match the canonical movement study score.',
    }
  }
  return { ok: true, payload: doc as unknown as AlignmentPayload }
}

function listMovementAudioFiles(audioDir: string): {
  validFiles: string[]
  duplicateStemFiles: Map<string, string[]>
  reservedFiles: string[]
} {
  let entries: fs.Dirent[]
  try {
    const stat = fs.lstatSync(audioDir)
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return { validFiles: [], duplicateStemFiles: new Map(), reservedFiles: [] }
    }
    entries = fs.readdirSync(audioDir, { withFileTypes: true })
  } catch {
    return { validFiles: [], duplicateStemFiles: new Map(), reservedFiles: [] }
  }

  const byStemLower = new Map<string, string[]>()
  const reservedFiles: string[] = []
  for (const ent of entries) {
    if (!ent.isFile() || ent.isSymbolicLink()) continue
    const name = ent.name
    if (name.startsWith('.') || name.startsWith('_')) continue
    const ext = path.extname(name).toLowerCase()
    const stem = name.slice(0, -ext.length)
    if (ext && isReservedRecordingStem(stem)) {
      reservedFiles.push(name)
      continue
    }
    if (!isSafeWorkAudioFileName(name)) continue
    const key = stem.toLowerCase()
    const arr = byStemLower.get(key)
    if (arr) arr.push(name)
    else byStemLower.set(key, [name])
  }

  const validFiles: string[] = []
  const duplicateStemFiles = new Map<string, string[]>()
  for (const [stemKey, files] of byStemLower) {
    const sorted = files.sort((a, b) => a.localeCompare(b))
    if (sorted.length > 1) {
      duplicateStemFiles.set(stemKey, sorted)
    } else {
      validFiles.push(sorted[0])
    }
  }
  validFiles.sort((a, b) => a.localeCompare(b))
  reservedFiles.sort((a, b) => a.localeCompare(b))
  return { validFiles, duplicateStemFiles, reservedFiles }
}

async function resolveWorkRecordingContext(
  webRoot: string,
  ref: WorkAudioRef,
  opts?: { requireExternalWrite?: boolean }
): Promise<{ ok: true; ctx: WorkRecordingContext } | { ok: false; reason: string }> {
  if (!isSafeWorkId(ref.workId) || !isSafeWorkId(ref.movementId)) {
    return { ok: false, reason: 'Invalid workId or movementId.' }
  }
  if (!isSafeWorkAudioFileName(ref.fileName)) {
    return { ok: false, reason: `Unsupported or reserved audio filename "${ref.fileName}".` }
  }

  const workDir = opts?.requireExternalWrite
    ? resolveWritableExternalWorkDir(webRoot, ref.workId)
    : resolveWorkDir(webRoot, ref.workId)
  if (!workDir) {
    return {
      ok: false,
      reason: opts?.requireExternalWrite
        ? 'Work directory is not a writable external FERMATA_WORKS_DIR work.'
        : 'Work directory not found.',
    }
  }

  const audioPath = resolveSafeWorkAudioFile(webRoot, ref.workId, ref.movementId, ref.fileName)
  if (!audioPath) {
    return { ok: false, reason: `Work audio file "${ref.fileName}" not found.` }
  }

  const studyScore = await resolveCanonicalMovementStudyScore(
    webRoot,
    ref.workId,
    ref.movementId
  )
  if (!studyScore) {
    return { ok: false, reason: 'Canonical movement study score not found.' }
  }

  const stem = getAudioFileStem(ref.fileName)
  const audioDir = path.dirname(audioPath)
  const { duplicateStemFiles } = listMovementAudioFiles(audioDir)
  const dup = duplicateStemFiles.get(stem.toLowerCase())
  if (dup) {
    return {
      ok: false,
      reason: `Ambiguous duplicate recording stem "${stem}" (${dup.join(', ')}). Rename one file so each recording has a unique stem.`,
    }
  }

  let realWork: string
  let realMvtDir: string
  try {
    realWork = fs.realpathSync(workDir)
    const mvtDir = path.join(realWork, 'movements', ref.movementId)
    const mvtStat = fs.lstatSync(mvtDir)
    if (mvtStat.isSymbolicLink() || !mvtStat.isDirectory()) {
      return { ok: false, reason: 'Movement directory is invalid or a symlink.' }
    }
    realMvtDir = fs.realpathSync(mvtDir)
    if (!realMvtDir.startsWith(realWork + path.sep)) {
      return { ok: false, reason: 'Movement directory escapes work root.' }
    }
  } catch {
    return { ok: false, reason: 'Movement directory not found.' }
  }

  const alignDir = path.join(realMvtDir, 'alignments')
  if (fs.existsSync(alignDir)) {
    try {
      const alignStat = fs.lstatSync(alignDir)
      if (alignStat.isSymbolicLink() || !alignStat.isDirectory()) {
        return { ok: false, reason: 'Movement alignments directory is invalid or a symlink.' }
      }
      const realAlign = fs.realpathSync(alignDir)
      if (!realAlign.startsWith(realMvtDir + path.sep)) {
        return { ok: false, reason: 'Movement alignments directory escapes movement root.' }
      }
    } catch {
      return { ok: false, reason: 'Movement alignments directory is unreadable.' }
    }
  }

  const basePath = path.resolve(alignDir, `${stem}.json`)
  const overridePath = path.resolve(alignDir, `${stem}.override.json`)
  if (path.dirname(basePath) !== alignDir || path.dirname(overridePath) !== alignDir) {
    return { ok: false, reason: 'Resolved alignment path escapes alignments directory.' }
  }

  // Never collide with the manifest-declared demo alignment path
  const manifestPaths = readMovementManifestPaths(realWork, ref.movementId)
  if (manifestPaths?.alignmentRelPath) {
    const manifestAlignPath = path.resolve(realMvtDir, manifestPaths.alignmentRelPath)
    if (manifestAlignPath === basePath || manifestAlignPath === overridePath) {
      return {
        ok: false,
        reason: `Recording stem "${stem}" collides with manifest demo alignment "${manifestPaths.alignmentRelPath}".`,
      }
    }
  }

  const { sha256: audioSha256 } = await sha256WorkFileCached(audioPath)
  return {
    ok: true,
    ctx: {
      workDir: realWork,
      realMvtDir,
      alignDir,
      audioPath,
      audioSha256,
      studyScorePath: studyScore.filePath,
      studyScoreSha256: studyScore.sha256,
      ...(manifestPaths?.meter ? { meter: manifestPaths.meter } : {}),
      stem,
      basePath,
      overridePath,
    },
  }
}

function readSafeRegularFileBuffer(filePath: string, expectedDir: string): Buffer | null {
  try {
    const stat = fs.lstatSync(filePath)
    if (stat.isSymbolicLink() || !stat.isFile()) return null
    const real = fs.realpathSync(filePath)
    if (path.dirname(real) !== expectedDir) return null
    return fs.readFileSync(real)
  } catch {
    return null
  }
}

export async function loadEffectiveWorkAlignment(
  webRoot: string,
  ref: WorkAudioRef
): Promise<WorkAlignmentResult> {
  const resolved = await resolveWorkRecordingContext(webRoot, ref)
  if (!resolved.ok) {
    return { state: 'conflict', reason: resolved.reason }
  }
  const { ctx } = resolved

  const baseExists = fs.existsSync(ctx.basePath)
  const overrideExists = fs.existsSync(ctx.overridePath)

  const isWritableExternal = Boolean(resolveWritableExternalWorkDir(webRoot, ref.workId))

  if (!baseExists) {
    if (overrideExists) {
      return {
        state: 'conflict',
        reason: `Orphaned calibration override "${path.basename(ctx.overridePath)}" exists without base alignment "${path.basename(ctx.basePath)}".`,
        replaceable: isWritableExternal,
      }
    }
    return { state: 'missing' }
  }

  const baseBuf = readSafeRegularFileBuffer(ctx.basePath, ctx.alignDir)
  if (!baseBuf) {
    return {
      state: 'conflict',
      reason: 'Alignment base file is unreadable or a symlink.',
      replaceable: false,
    }
  }
  const baseSha256 = sha256Buffer(baseBuf)
  let baseParsed: unknown
  try {
    baseParsed = JSON.parse(baseBuf.toString('utf-8'))
  } catch {
    return {
      state: 'conflict',
      reason: 'Alignment base file is malformed JSON.',
      replaceable: isWritableExternal,
    }
  }
  const validated = validateWorkAlignmentBase(
    baseParsed,
    ctx.audioSha256,
    ctx.studyScoreSha256,
    ctx.meter
  )
  if (!validated.ok) {
    return {
      state: 'conflict',
      reason: validated.reason,
      replaceable: isWritableExternal,
    }
  }

  if (!overrideExists) {
    return {
      state: 'ready',
      alignment: validated.payload,
      hasOverride: false,
      baseSha256,
    }
  }

  const ovBuf = readSafeRegularFileBuffer(ctx.overridePath, ctx.alignDir)
  if (!ovBuf) {
    return {
      state: 'ready',
      alignment: validated.payload,
      hasOverride: false,
      baseSha256,
      warning: 'Calibration override is unreadable or a symlink and was ignored.',
    }
  }

  try {
    const ovRaw = JSON.parse(ovBuf.toString('utf-8')) as Partial<WorkAlignmentOverride>
    if (
      !ovRaw ||
      typeof ovRaw !== 'object' ||
      typeof ovRaw.baseSha256 !== 'string' ||
      !isValidSha256(ovRaw.baseSha256) ||
      ovRaw.baseSha256.toLowerCase() !== baseSha256 ||
      !isStrictAlignmentPoints(ovRaw.points) ||
      !isValidGlobalDelayMs(ovRaw.globalDelayMs) ||
      !isValidOverrideSegments(ovRaw.segments)
    ) {
      return {
        state: 'ready',
        alignment: validated.payload,
        hasOverride: false,
        baseSha256,
        warning: 'Calibration override is stale (base alignment changed) or malformed and was ignored.',
      }
    }
    const effectiveSegs =
      ovRaw.segments === null
        ? undefined
        : ovRaw.segments !== undefined
          ? ovRaw.segments
          : validated.payload.segments
    const ovMeterCheck = validateSegmentsAndTickBounds(ovRaw.points, effectiveSegs, ctx.meter)
    if (!ovMeterCheck.ok) {
      return {
        state: 'ready',
        alignment: validated.payload,
        hasOverride: false,
        baseSha256,
        warning: `Calibration override violates movement meter (${ovMeterCheck.reason}) and was ignored.`,
      }
    }
    const merged = mergeAlignmentWithOverride(validated.payload, {
      schemaVersion: typeof ovRaw.schemaVersion === 'number' ? ovRaw.schemaVersion : 2,
      updatedAt: typeof ovRaw.updatedAt === 'string' ? ovRaw.updatedAt : '',
      globalDelayMs: ovRaw.globalDelayMs,
      ...(ovRaw.segments !== undefined ? { segments: ovRaw.segments } : {}),
      points: ovRaw.points,
    })
    return {
      state: 'ready',
      alignment: merged.alignment,
      hasOverride: merged.hasOverride,
      baseSha256,
    }
  } catch {
    return {
      state: 'ready',
      alignment: validated.payload,
      hasOverride: false,
      baseSha256,
      warning: 'Calibration override is malformed JSON and was ignored.',
    }
  }
}

export async function createWorkAlignmentBase(
  webRoot: string,
  ref: WorkAudioRef,
  payload: AlignmentPayload,
  opts?: { replaceExisting?: boolean }
): Promise<WorkAlignmentResult> {
  const resolved = await resolveWorkRecordingContext(webRoot, ref, { requireExternalWrite: true })
  if (!resolved.ok) {
    return { state: 'conflict', reason: resolved.reason }
  }
  const { ctx } = resolved

  const validated = validateWorkAlignmentBase(
    payload,
    ctx.audioSha256,
    ctx.studyScoreSha256,
    ctx.meter
  )
  if (!validated.ok) {
    return { state: 'conflict', reason: validated.reason }
  }

  try {
    if (!fs.existsSync(ctx.alignDir)) {
      fs.mkdirSync(ctx.alignDir, { recursive: true })
    }
    // Re-verify confinement right before publication
    const alignStat = fs.lstatSync(ctx.alignDir)
    if (alignStat.isSymbolicLink() || !alignStat.isDirectory()) {
      return { state: 'conflict', reason: 'Movement alignments directory is invalid or a symlink.' }
    }
    const realAlign = fs.realpathSync(ctx.alignDir)
    if (!realAlign.startsWith(ctx.realMvtDir + path.sep)) {
      return { state: 'conflict', reason: 'Movement alignments directory escapes movement root.' }
    }
    if (opts?.replaceExisting && fs.existsSync(ctx.basePath)) {
      const existingStat = fs.lstatSync(ctx.basePath)
      if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
        return { state: 'conflict', reason: 'Existing alignment base is not a regular file.' }
      }
    }
  } catch (err) {
    return {
      state: 'conflict',
      reason: `Cannot prepare alignments directory: ${err instanceof Error ? err.message : String(err)}`,
    }
  }

  const tmpPath = path.join(
    ctx.alignDir,
    `.${ctx.stem}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
  )
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(validated.payload, null, 2) + '\n', {
      encoding: 'utf-8',
      flag: 'wx',
    })
    if (opts?.replaceExisting) {
      // Explicit user-confirmed re-alignment: atomically replace stale base and remove stale override
      fs.renameSync(tmpPath, ctx.basePath)
      try {
        fs.unlinkSync(ctx.overridePath)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw err
        }
      }
    } else {
      try {
        // Default atomic no-overwrite create-if-absent: EEXIST preserves any existing base
        fs.linkSync(tmpPath, ctx.basePath)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw err
        }
      }
    }
  } catch (err) {
    return {
      state: 'conflict',
      reason: `Failed to publish work alignment base: ${err instanceof Error ? err.message : String(err)}`,
    }
  } finally {
    safeUnlink(tmpPath)
  }

  return loadEffectiveWorkAlignment(webRoot, ref)
}

export async function saveWorkAlignmentOverride(
  webRoot: string,
  ref: WorkAudioRef,
  expectedBaseSha256: string,
  input: {
    points: unknown
    globalDelayMs: unknown
    segments?: unknown
  }
): Promise<WorkAlignmentResult> {
  if (!isValidSha256(expectedBaseSha256)) {
    return { state: 'conflict', reason: 'Invalid baseSha256 precondition.' }
  }
  const delayMs = input.globalDelayMs ?? 0
  if (
    !isStrictAlignmentPoints(input.points) ||
    !isValidGlobalDelayMs(delayMs) ||
    !isValidOverrideSegments(input.segments)
  ) {
    return { state: 'conflict', reason: 'Invalid calibration override payload.' }
  }

  const resolved = await resolveWorkRecordingContext(webRoot, ref, { requireExternalWrite: true })
  if (!resolved.ok) {
    return { state: 'conflict', reason: resolved.reason }
  }
  const { ctx } = resolved

  const current = await loadEffectiveWorkAlignment(webRoot, ref)
  if (current.state !== 'ready') {
    return {
      state: 'conflict',
      reason:
        current.state === 'missing'
          ? 'Cannot calibrate before a base alignment exists.'
          : current.reason,
    }
  }
  if (current.baseSha256 !== expectedBaseSha256.toLowerCase()) {
    return {
      state: 'conflict',
      reason: 'Base alignment changed on disk since it was loaded (baseSha256 mismatch).',
    }
  }

  const effectiveSegs =
    input.segments === null
      ? undefined
      : input.segments !== undefined
        ? (input.segments as Array<[number, number]>)
        : current.alignment.segments
  const meterCheck = validateSegmentsAndTickBounds(input.points, effectiveSegs, ctx.meter)
  if (!meterCheck.ok) {
    return { state: 'conflict', reason: meterCheck.reason }
  }

  const overrideDoc: WorkAlignmentOverride = {
    schemaVersion: 2,
    updatedAt: new Date().toISOString(),
    baseSha256: current.baseSha256,
    globalDelayMs: delayMs,
    ...(input.segments !== undefined ? { segments: input.segments } : {}),
    points: input.points,
  }

  const tmpPath = path.join(
    ctx.alignDir,
    `.${ctx.stem}.override.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
  )
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(overrideDoc, null, 2) + '\n', {
      encoding: 'utf-8',
      flag: 'wx',
    })
    fs.renameSync(tmpPath, ctx.overridePath)
  } catch (err) {
    safeUnlink(tmpPath)
    return {
      state: 'conflict',
      reason: `Failed to save calibration override: ${err instanceof Error ? err.message : String(err)}`,
    }
  }

  return loadEffectiveWorkAlignment(webRoot, ref)
}

export async function resetWorkAlignmentOverride(
  webRoot: string,
  ref: WorkAudioRef,
  expectedBaseSha256: string
): Promise<WorkAlignmentResult> {
  if (!isValidSha256(expectedBaseSha256)) {
    return { state: 'conflict', reason: 'Invalid baseSha256 precondition.' }
  }

  const resolved = await resolveWorkRecordingContext(webRoot, ref, { requireExternalWrite: true })
  if (!resolved.ok) {
    return { state: 'conflict', reason: resolved.reason }
  }
  const { ctx } = resolved

  const current = await loadEffectiveWorkAlignment(webRoot, ref)
  if (current.state !== 'ready') {
    return {
      state: 'conflict',
      reason:
        current.state === 'missing'
          ? 'Cannot reset: base alignment does not exist.'
          : current.reason,
    }
  }
  if (current.baseSha256 !== expectedBaseSha256.toLowerCase()) {
    return {
      state: 'conflict',
      reason: 'Base alignment changed on disk since it was loaded (baseSha256 mismatch).',
    }
  }

  try {
    fs.unlinkSync(ctx.overridePath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      return {
        state: 'conflict',
        reason: `Failed to delete calibration override: ${err instanceof Error ? err.message : String(err)}`,
      }
    }
  }
  const reloaded = await loadEffectiveWorkAlignment(webRoot, ref)
  if (reloaded.state === 'ready' && reloaded.hasOverride) {
    return { state: 'conflict', reason: 'Calibration override remained active after reset.' }
  }
  return reloaded
}

export async function discoverMovementRecordings(
  webRoot: string,
  workId: string,
  movementId: string
): Promise<{ recordings: DiscoveredWorkRecording[]; warnings: string[] }> {
  if (!isSafeWorkId(workId) || !isSafeWorkId(movementId)) {
    return { recordings: [], warnings: [] }
  }
  const workDir = resolveWorkDir(webRoot, workId)
  if (!workDir) {
    return { recordings: [], warnings: [] }
  }

  const audioDir = path.join(workDir, 'movements', movementId, 'audio')
  const { validFiles, duplicateStemFiles, reservedFiles } = listMovementAudioFiles(audioDir)
  const warnings: string[] = []

  for (const [stem, files] of duplicateStemFiles) {
    warnings.push(
      `Skipped duplicate recording stem "${stem}" (${files.join(', ')}); rename so each file has a unique stem.`
    )
  }
  for (const name of reservedFiles) {
    warnings.push(`Skipped reserved recording filename "${name}".`)
  }

  const recordings: DiscoveredWorkRecording[] = []
  for (const fileName of validFiles) {
    const safeAudioPath = resolveSafeWorkAudioFile(webRoot, workId, movementId, fileName)
    if (!safeAudioPath) continue
    try {
      const { sha256, size } = await sha256WorkFileCached(safeAudioPath)
      const stem = getAudioFileStem(fileName)
      const audioUrl = `/works/${encodeURIComponent(workId)}/movements/${encodeURIComponent(movementId)}/audio/${encodeURIComponent(fileName)}`
      const effective = await loadEffectiveWorkAlignment(webRoot, {
        workId,
        movementId,
        fileName,
      })

      if (effective.state === 'ready') {
        const alignment = effective.alignment as unknown as AlignmentFile
        recordings.push({
          fileName,
          label: alignment.label || stem,
          audioUrl,
          audioSha256: sha256,
          sizeBytes: size,
          alignment,
          hasOverride: effective.hasOverride,
          baseSha256: effective.baseSha256,
          ...(effective.warning ? { warning: effective.warning } : {}),
        })
      } else if (effective.state === 'conflict') {
        recordings.push({
          fileName,
          label: stem,
          audioUrl,
          audioSha256: sha256,
          sizeBytes: size,
          warning: effective.reason,
          ...(effective.replaceable ? { canRealign: true } : {}),
        })
      } else {
        recordings.push({
          fileName,
          label: stem,
          audioUrl,
          audioSha256: sha256,
          sizeBytes: size,
        })
      }
    } catch {
      // Skip unreadable file
    }
  }

  return { recordings, warnings }
}

/**
 * Resolve a movement's local audio file path inside `FERMATA_WORKS_DIR/<workId>/movements/<movementId>/audio/`
 * for agent-facing CLI commands (`--recording <stem|auto>`).
 *
 * Strictly deterministic and fail-fast:
 * - `"auto"` succeeds ONLY when exactly one aligned, warning-free recording exists.
 * - `<stem>` (or exact `<fileName>`) matches case-insensitively against discovered recordings
 *   and fails with an actionable list of available stems/states on miss, conflict, or unaligned audio.
 */
export async function resolveWorkRecordingAudioPath(params: {
  webRoot: string
  workId: string
  movementId: string
  recording: string
}): Promise<{ audioPath: string; fileName: string; stem: string; label: string }> {
  const spec = params.recording.trim()
  if (!spec) {
    throw new Error('Recording selector cannot be empty. Pass a recording stem or "auto".')
  }
  const { recordings, warnings } = await discoverMovementRecordings(
    params.webRoot,
    params.workId,
    params.movementId
  )
  const ready = recordings.filter((r) => Boolean(r.alignment && r.baseSha256 && !r.warning))
  const describeAll = () => {
    if (recordings.length === 0) {
      const warnSuffix = warnings.length > 0 ? ` (warnings: ${warnings.join('; ')})` : ''
      return `none found in movements/${params.movementId}/audio/${warnSuffix}`
    }
    return recordings
      .map((r) => {
        const stem = getAudioFileStem(r.fileName)
        const state = r.warning
          ? `conflict: ${r.warning}`
          : r.alignment && r.baseSha256
            ? r.hasOverride
              ? 'calibrated'
              : 'aligned'
            : 'unaligned'
        return `${stem} (${r.fileName}: ${state})`
      })
      .join(', ')
  }

  let selected: DiscoveredWorkRecording | undefined
  if (spec.toLowerCase() === 'auto') {
    if (ready.length === 1) {
      selected = ready[0]
    } else if (ready.length === 0) {
      throw new Error(
        `No ready aligned recording found for "${params.workId}/${params.movementId}" (--recording auto). Available: ${describeAll()}. Pass --recording <stem> after aligning, --audio <file>, or --silent to explicitly export a silent demo clock.`
      )
    } else {
      const readyStems = ready.map((r) => getAudioFileStem(r.fileName)).join(', ')
      throw new Error(
        `Ambiguous --recording auto for "${params.workId}/${params.movementId}": found ${ready.length} aligned recordings (${readyStems}). Pass --recording <stem> explicitly.`
      )
    }
  } else {
    const specLower = spec.toLowerCase()
    selected = recordings.find(
      (r) =>
        r.fileName.toLowerCase() === specLower ||
        getAudioFileStem(r.fileName).toLowerCase() === specLower
    )
    if (!selected) {
      throw new Error(
        `Recording "${spec}" not found for "${params.workId}/${params.movementId}". Available: ${describeAll()}.`
      )
    }
    if (selected.warning) {
      throw new Error(
        `Recording "${spec}" for "${params.workId}/${params.movementId}" cannot be exported: ${selected.warning}`
      )
    }
    if (!selected.alignment || !selected.baseSha256) {
      throw new Error(
        `Recording "${spec}" (${selected.fileName}) for "${params.workId}/${params.movementId}" has no alignment base yet. Align it via align_audio.py or the Fermata workbench first.`
      )
    }
  }

  const safePath = resolveSafeWorkAudioFile(
    params.webRoot,
    params.workId,
    params.movementId,
    selected.fileName
  )
  if (!safePath) {
    throw new Error(
      `Resolved work audio file "${selected.fileName}" is no longer readable for "${params.workId}/${params.movementId}".`
    )
  }
  return {
    audioPath: safePath,
    fileName: selected.fileName,
    stem: getAudioFileStem(selected.fileName),
    label: selected.label,
  }
}

/**
 * Check whether an arbitrary disk path is strictly a canonical audio file inside
 * `<workId>/movements/<movementId>/audio/` (by realpath identity).
 */
export function resolveCanonicalWorkAudioRefFromDiskPath(
  webRoot: string,
  workId: string,
  movementId: string,
  audioFilePath: string
): WorkAudioRef | null {
  if (!isSafeWorkId(workId) || !isSafeWorkId(movementId)) return null
  try {
    // Resolve symlinks first so an alias pointing to canonical movements/<mvt>/audio/<file> cannot bypass ownership
    const realInput = fs.realpathSync(audioFilePath)
    const fileName = path.basename(realInput)
    if (!isSafeWorkAudioFileName(fileName)) return null
    const expectedPath = resolveSafeWorkAudioFile(webRoot, workId, movementId, fileName)
    if (!expectedPath || realInput !== expectedPath) return null
    return { workId, movementId, fileName }
  } catch {
    return null
  }
}
