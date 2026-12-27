import fs from 'node:fs'
import path from 'node:path'
import type { ScoreEdition, ScoreScrollMode } from '../../src/core/types'
import {
  isKnownExportEncoder,
  type ExportEditorialSettings,
  type ExportEncoderChoice,
  type ExportFps,
  type ExportPresetId,
  type ExportResolution,
  type ExportScope,
  type ScrollFramingMode,
} from '../../src/export/contracts'
import {
  computeFramePlan,
  computeWorkChapterFramePlans,
  estimateExportRenderTime,
  formatExportEtaRange,
} from '../../src/export/framePlan'
import {
  buildCoverCardSpec,
  buildEditorialSettingsForExport,
  editorialForWorkMovement,
  resolveSharedWorkRecordingCredit,
} from '../../src/export/presets'
import type { LocaleCode } from '../../src/i18n/types'
import { listWorksCatalog } from '../worksPlugin'
import {
  loadEffectiveWorkAlignment,
  resolveCanonicalWorkAudioRefFromDiskPath,
  resolveWorkRecordingAudioPath,
} from '../workAlignment'
import { captureCoverPagePng } from './browserDriver'
import { deriveCoverFilename, writeCoverPngAtomically } from './cover'
import { computeWorkerBudget, probeExportHealth } from './capabilities'
import { CheckpointStore, sha256FileAsync } from './checkpointStore'
import { prepareMovementSessionViaBrowser } from './cliPrep'
import {
  acquireCliStateLock,
  buildCliItemJobId,
  buildCliRunId,
  CLI_RUN_STATE_VERSION,
  ensureCliRunDirs,
  getCliRunPaths,
  loadCliRunState,
  resolveCliStateRoot,
  saveCliRunState,
  type CliRunItemState,
  type CliRunPaths,
  type CliRunState,
  type CliWorkOutputPlan,
} from './cliRunStore'
import { getEncoderSpec, resolveConcreteEncoder } from './encoders'
import { runExportWorker } from './exportWorker'
import { writeChaptersSidecarAtomic } from './ffmpeg'
import {
  buildExportFilename,
  isValidExportFilename,
  resolveExportPaths,
} from './outputStore'
import { readBundleRenderRecipe, SessionStore, type SessionRecord } from './sessionStore'
import { startStandaloneRenderServer } from './standaloneServer'
import { ffprobeOutputMp4, verifyChapteredMp4Chapters } from './validation'
import { executeChapteredWorkRender } from './workSynthesizer'

export interface BatchItemSpec {
  id?: string
  workId?: string
  movementId?: string
  bundleDir?: string
  saveBundleDir?: string
  audioPath?: string
  recording?: string
  silent?: boolean
  alignmentPath?: string
  recordingLabel?: string
  chapterTitle?: string
  filenameLabel?: string
  locale?: LocaleCode
  presetId?: ExportPresetId
  editionOverride?: ScoreEdition
  modeOverride?: ScoreScrollMode
  scrollFramingOverride?: ScrollFramingMode
  editorial?: ExportEditorialSettings
  scope?: ExportScope
}

export type BatchOutputSpec =
  | {
      kind: 'chaptered'
      filename?: string
      title?: string
      artist?: string
      album?: string
      recordingCredit?: string
    }
  | {
      kind: 'split'
    }

export interface EditorialFlagOverrides {
  titleCard?: boolean
  outroCard?: boolean
  titleDurationSec?: number
  outroDurationSec?: number
  attribution?: string
  recordingCredit?: string
}

export interface BatchManifestFile {
  outDir?: string
  output?: BatchOutputSpec
  resolution?: ExportResolution
  supersample?: boolean
  fps?: ExportFps
  encoder?: ExportEncoderChoice
  workers?: number
  locale?: LocaleCode
  presetId?: ExportPresetId
  recording?: string
  silent?: boolean
  editorial?: ExportEditorialSettings
  scope?: ExportScope
  continueOnError?: boolean
  items: BatchItemSpec[]
}

export interface RunBatchParams {
  webRoot: string
  distDir?: string
  stateDir?: string
  outDir?: string
  resolution: ExportResolution
  supersample?: boolean
  fps: ExportFps
  encoder: ExportEncoderChoice
  scope: ExportScope
  /** Explicit CLI `--scope` override (takes precedence over bundle `render.json` scope). */
  scopeOverride?: ExportScope
  workers?: number
  locale: LocaleCode
  presetId: ExportPresetId
  editorial?: ExportEditorialSettings
  editorialFlags?: EditorialFlagOverrides
  coverOverride?: boolean
  output?: BatchOutputSpec
  continueOnError?: boolean
  items?: BatchItemSpec[]
  resumeRunId?: string
  signal?: AbortSignal
  log?: (msg: string) => void
}

/**
 * Expand `--work <id> --movements all|m1,m2` against the discovered works catalog.
 * Throws explicitly on unknown workId, unknown movementId, or duplicate movementId.
 * Deliberately omits `chapterTitle` so localized movement titles from `snapshot.movement.title` win.
 */
export function expandWorkMovementsToBatchItems(params: {
  webRoot: string
  workId: string
  movementsSpec: string
  audioDir?: string
}): { workTitle: string; artist: string; items: BatchItemSpec[] } {
  const catalog = listWorksCatalog(params.webRoot)
  const work = catalog.works.find((w) => w.workId === params.workId)
  if (!work) {
    throw new Error(
      `Work "${params.workId}" not found in bundled or FERMATA_WORKS_DIR catalog.`
    )
  }
  const requestedIds =
    params.movementsSpec.trim().toLowerCase() === 'all'
      ? work.movements.map((m) => m.id)
      : params.movementsSpec
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)

  if (requestedIds.length === 0) {
    throw new Error(`No movements specified for work "${params.workId}".`)
  }
  const seen = new Set<string>()
  for (const id of requestedIds) {
    if (seen.has(id)) {
      throw new Error(`Duplicate movement "${id}" in --movements specification.`)
    }
    seen.add(id)
  }

  const audioExts = ['.flac', '.wav', '.mp3', '.m4a', '.ogg', '.aac', '.alac']
  const resolvedAudioDir = params.audioDir ? path.resolve(params.audioDir) : undefined
  if (resolvedAudioDir && (!fs.existsSync(resolvedAudioDir) || !fs.statSync(resolvedAudioDir).isDirectory())) {
    throw new Error(`Audio directory not found: ${resolvedAudioDir}`)
  }

  const items: BatchItemSpec[] = requestedIds.map((mvtId) => {
    const found = work.movements.find((m) => m.id === mvtId)
    if (!found) {
      throw new Error(
        `Movement "${mvtId}" not found in work "${params.workId}" (available: ${work.movements.map((m) => m.id).join(', ')}).`
      )
    }
    let audioPath: string | undefined
    if (resolvedAudioDir) {
      for (const ext of audioExts) {
        const candidate = path.join(resolvedAudioDir, `${mvtId}${ext}`)
        if (fs.existsSync(candidate)) {
          audioPath = candidate
          break
        }
      }
      if (!audioPath) {
        throw new Error(
          `No audio file matching "${mvtId}.{flac,wav,mp3,m4a,ogg,aac,alac}" found in --audio-dir "${resolvedAudioDir}". Rename files to match movement IDs or use --manifest <batch.json> for custom filenames.`
        )
      }
    }
    return {
      id: mvtId,
      workId: work.workId,
      movementId: found.id,
      audioPath,
    }
  })

  return {
    workTitle: work.title,
    artist: work.composer,
    items,
  }
}

/**
 * Determine whether a batch resolves to a single chaptered full-work MP4 or independent split MP4s.
 * Explicit `output` is validated strictly; omitted `output` infers chaptered for distinct full
 * movements of one identifiable work, and split for recording comparisons, partial clips, or mixed works.
 */
export function resolveBatchOutputSpec(params: {
  items: readonly BatchItemSpec[]
  defaultScope: ExportScope
  scopeOverride?: ExportScope
  defaultLocale: LocaleCode
  explicitOutput?: BatchOutputSpec
}): BatchOutputSpec {
  const { items, defaultScope, scopeOverride, defaultLocale, explicitOutput } = params

  const effectiveScopes = items.map((it) => it.scope ?? scopeOverride ?? defaultScope)
  const effectiveLocales = items.map((it) => it.locale ?? defaultLocale)

  const checkChapteredEligibility = (): { ok: true } | { ok: false; reason: string } => {
    if (items.length === 0) {
      return { ok: false, reason: 'Chaptered work output requires at least 1 movement.' }
    }
    const workIds = new Set<string>()
    const movementIds = new Set<string>()
    const locales = new Set<string>()
    for (let i = 0; i < items.length; i++) {
      const it = items[i]
      if (effectiveScopes[i].kind !== 'full') {
        return {
          ok: false,
          reason: `Item "${it.id ?? i}" uses non-full scope "${effectiveScopes[i].kind}" (chaptered output requires full movements).`,
        }
      }
      if (!it.workId || !it.movementId || it.bundleDir) {
        return {
          ok: false,
          reason: `Item "${it.id ?? i}" does not specify a catalog workId + movementId.`,
        }
      }
      if (it.editorial?.titleCard || it.editorial?.outroCard) {
        return {
          ok: false,
          reason: `Item "${it.id ?? i}" specifies per-movement titleCard/outroCard, which is disallowed in chaptered work output.`,
        }
      }
      workIds.add(it.workId)
      if (movementIds.has(it.movementId)) {
        return {
          ok: false,
          reason: `Duplicate movementId "${it.movementId}" detected (use split output for recording comparisons).`,
        }
      }
      movementIds.add(it.movementId)
      locales.add(effectiveLocales[i])
    }
    if (workIds.size !== 1) {
      return { ok: false, reason: 'Chaptered work output requires all items to belong to one workId.' }
    }
    if (locales.size !== 1) {
      return { ok: false, reason: 'Chaptered work output requires all items to share one locale.' }
    }
    return { ok: true }
  }

  if (explicitOutput?.kind === 'split') {
    return { kind: 'split' }
  }

  if (explicitOutput?.kind === 'chaptered') {
    const check = checkChapteredEligibility()
    if (!check.ok) {
      throw new Error(`Invalid chaptered output configuration: ${check.reason}`)
    }
    if (explicitOutput.filename && !isValidExportFilename(explicitOutput.filename)) {
      throw new Error(`Invalid chaptered output filename: ${explicitOutput.filename}`)
    }
    return explicitOutput
  }

  // Omitted output -> infer chaptered when items form distinct full movements of one work
  const inferred = checkChapteredEligibility()
  return inferred.ok ? { kind: 'chaptered' } : { kind: 'split' }
}

function validateManifestScope(raw: unknown, label: string): ExportScope {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Invalid ${label}: expected scope object.`)
  }
  const s = raw as Record<string, unknown>
  if (s.kind === 'full') return { kind: 'full' }
  if (s.kind === 'preview') {
    if (typeof s.startSec === 'number' && Number.isFinite(s.startSec) && s.startSec >= 0) {
      return { kind: 'preview', startSec: s.startSec }
    }
    throw new Error(`Invalid ${label}: preview startSec must be a non-negative number.`)
  }
  if (s.kind === 'measures') {
    if (
      typeof s.firstMeasure === 'number' &&
      Number.isInteger(s.firstMeasure) &&
      typeof s.lastMeasure === 'number' &&
      Number.isInteger(s.lastMeasure) &&
      s.firstMeasure <= s.lastMeasure
    ) {
      return { kind: 'measures', firstMeasure: s.firstMeasure, lastMeasure: s.lastMeasure }
    }
    throw new Error(`Invalid ${label}: measures bounds must be integers with firstMeasure <= lastMeasure.`)
  }
  throw new Error(`Invalid ${label}: unsupported scope kind "${String(s.kind)}".`)
}

export interface LoadBatchManifestOverrides {
  resolution?: boolean
  fps?: boolean
  encoder?: boolean
  scope?: boolean
}

export function loadBatchManifest(
  manifestPath: string,
  cliOverrides?: LoadBatchManifestOverrides
): BatchManifestFile {
  const resolved = path.resolve(manifestPath)
  const baseDir = path.dirname(resolved)
  const raw = JSON.parse(fs.readFileSync(resolved, 'utf-8')) as BatchManifestFile
  if (!raw || !Array.isArray(raw.items) || raw.items.length === 0) {
    throw new Error(`Batch manifest "${resolved}" must contain a non-empty items array.`)
  }
  if (
    !cliOverrides?.resolution &&
    raw.resolution !== undefined &&
    raw.resolution !== '1080p' &&
    raw.resolution !== '4k'
  ) {
    throw new Error(
      `Invalid manifest resolution "${String(raw.resolution)}" in "${resolved}". Expected "1080p" or "4k".`
    )
  }
  if (!cliOverrides?.fps && raw.fps !== undefined && raw.fps !== 30 && raw.fps !== 60) {
    throw new Error(
      `Invalid manifest fps "${String(raw.fps)}" in "${resolved}". Expected 30 or 60.`
    )
  }
  if (
    !cliOverrides?.encoder &&
    raw.encoder !== undefined &&
    raw.encoder !== 'auto' &&
    !isKnownExportEncoder(raw.encoder)
  ) {
    throw new Error(`Invalid manifest encoder "${String(raw.encoder)}" in "${resolved}".`)
  }
  if (!cliOverrides?.scope && raw.scope !== undefined) {
    validateManifestScope(raw.scope, `manifest scope in "${resolved}"`)
  }
  if (raw.output !== undefined) {
    if (
      !raw.output ||
      typeof raw.output !== 'object' ||
      (raw.output.kind !== 'chaptered' && raw.output.kind !== 'split')
    ) {
      throw new Error(`Invalid manifest output policy in "${resolved}". Expected kind "chaptered" or "split".`)
    }
    if (raw.output.kind === 'chaptered' && raw.output.filename && !isValidExportFilename(raw.output.filename)) {
      throw new Error(`Invalid manifest output.filename "${raw.output.filename}" in "${resolved}".`)
    }
  }
  const resolveRel = (p: string | undefined) => (p ? path.resolve(baseDir, p) : undefined)
  return {
    ...raw,
    outDir: resolveRel(raw.outDir),
    items: raw.items.map((item, idx) => {
      if (item.scope !== undefined) {
        validateManifestScope(item.scope, `items[${idx}].scope in "${resolved}"`)
      }
      return {
        ...item,
        recording: item.recording ?? (!item.audioPath && !item.silent ? raw.recording : undefined),
        silent: item.silent ?? (!item.audioPath && !item.recording ? raw.silent : undefined),
        bundleDir: resolveRel(item.bundleDir),
        saveBundleDir: resolveRel(item.saveBundleDir),
        audioPath: resolveRel(item.audioPath),
        alignmentPath: resolveRel(item.alignmentPath),
      }
    }),
  }
}

/**
 * Reconcile a crash that occurred right after atomic publication (before `completed` was persisted).
 * Verifies exact SHA-256 identity, ffprobe container metadata, and chapter titles/boundaries.
 */
export async function reconcilePendingPublications(params: {
  state: CliRunState
  runPaths: CliRunPaths
}): Promise<boolean> {
  const { state, runPaths } = params
  const encSpec = getEncoderSpec(state.encoder)
  const expectedWidth = state.resolution === '4k' ? 3840 : 1920
  const expectedHeight = state.resolution === '4k' ? 2160 : 1080
  let dirty = false

  for (const item of state.items) {
    if (item.status !== 'publishing' || !item.pendingArtifact) continue
    const pending = item.pendingArtifact
    if (!fs.existsSync(pending.path)) {
      item.status = 'interrupted'
      item.pendingArtifact = undefined
      dirty = true
      continue
    }
    const stat = fs.statSync(pending.path)
    if (!stat.isFile() || stat.size !== pending.bytes) {
      throw new Error(
        `Cannot reconcile pending published artifact "${pending.path}" for item "${item.itemId}" (size mismatch: expected ${pending.bytes}, got ${stat.size}).`
      )
    }
    const actualSha256 = await sha256FileAsync(pending.path)
    if (actualSha256 !== pending.sha256) {
      throw new Error(
        `Cannot reconcile pending published artifact "${pending.path}" for item "${item.itemId}": SHA-256 mismatch (file does not match staged bytes).`
      )
    }
    const check = await ffprobeOutputMp4(
      pending.path,
      expectedWidth,
      expectedHeight,
      pending.durationSec,
      {
        expectedFrameCount: item.plan?.frameCount,
        expectedFps: state.fps,
        expectedCodec: encSpec.codec,
        expectedTag: encSpec.mp4Tag,
      }
    )
    if (!check.ok) {
      throw new Error(
        `Cannot reconcile pending published artifact "${pending.path}" for item "${item.itemId}": ${check.message}`
      )
    }
    item.status = 'completed'
    item.artifact = {
      filename: pending.filename,
      path: pending.path,
      bytes: pending.bytes,
      sha256: actualSha256,
      durationSec: pending.durationSec,
    }
    item.pendingArtifact = undefined
    item.error = undefined
    dirty = true
  }

  if (state.workOutput && state.workOutput.status === 'publishing' && state.workOutput.pendingArtifact) {
    const pending = state.workOutput.pendingArtifact
    if (!fs.existsSync(pending.path)) {
      state.workOutput.status = 'pending'
      state.workOutput.pendingArtifact = undefined
      dirty = true
    } else {
      const stat = fs.statSync(pending.path)
      if (!stat.isFile() || stat.size !== pending.bytes) {
        throw new Error(
          `Cannot reconcile pending published full-work MP4 "${pending.path}" (size mismatch: expected ${pending.bytes}, got ${stat.size}).`
        )
      }
      const actualSha256 = await sha256FileAsync(pending.path)
      if (actualSha256 !== pending.sha256) {
        throw new Error(
          `Cannot reconcile pending published full-work MP4 "${pending.path}": SHA-256 mismatch (file does not match staged bytes).`
        )
      }
      const mp4Check = await ffprobeOutputMp4(
        pending.path,
        expectedWidth,
        expectedHeight,
        pending.durationSec,
        {
          expectedFrameCount: pending.totalFrames,
          expectedFps: state.fps,
          expectedCodec: encSpec.codec,
          expectedTag: encSpec.mp4Tag,
          allowChapters: true,
        }
      )
      if (!mp4Check.ok) {
        throw new Error(
          `Cannot reconcile pending published full-work MP4 "${pending.path}": ${mp4Check.message}`
        )
      }
      const chCheck = await verifyChapteredMp4Chapters(pending.path, pending.chapters, state.fps)
      if (!chCheck.ok) {
        throw new Error(
          `Cannot reconcile pending published full-work MP4 "${pending.path}" chapters: ${chCheck.message}`
        )
      }
      // Repair missing chapters sidecar without rerendering
      let chaptersPath: string | undefined
      if (pending.chaptersText) {
        const expectedSidecar = path.join(path.dirname(pending.path), pending.chaptersFilename)
        if (fs.existsSync(expectedSidecar)) {
          chaptersPath = expectedSidecar
        } else {
          try {
            chaptersPath = writeChaptersSidecarAtomic(pending.path, pending.chaptersText).path
          } catch {
            // best effort
          }
        }
      }
      state.workOutput.status = 'completed'
      state.workOutput.artifact = {
        filename: pending.filename,
        path: pending.path,
        bytes: pending.bytes,
        sha256: actualSha256,
        durationSec: pending.durationSec,
        chapters: pending.chapters,
        chaptersText: pending.chaptersText,
        chaptersFilename: pending.chaptersFilename,
        ...(chaptersPath ? { chaptersPath } : {}),
        ...(pending.chapterWarnings ? { chapterWarnings: pending.chapterWarnings } : {}),
      }
      state.workOutput.pendingArtifact = undefined
      state.workOutput.error = undefined
      dirty = true
    }
  }

  if (dirty) {
    saveCliRunState(runPaths, state)
  }
  return dirty
}

async function isCompletedArtifactIntact(item: {
  status: string
  artifact?: { path: string; bytes: number; sha256: string }
}): Promise<boolean> {
  if (item.status !== 'completed' || !item.artifact) return false
  if (!fs.existsSync(item.artifact.path)) return false
  try {
    const stat = fs.statSync(item.artifact.path)
    if (!stat.isFile() || stat.size !== item.artifact.bytes) return false
    const sha = await sha256FileAsync(item.artifact.path)
    return sha === item.artifact.sha256
  } catch {
    return false
  }
}

async function resolveNodeRecordingLabelHint(
  webRoot: string,
  item: CliRunItemState
): Promise<string> {
  if (item.prepSpec.recordingLabel?.trim()) {
    return item.prepSpec.recordingLabel.trim()
  }
  if (item.alignmentPath && fs.existsSync(item.alignmentPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(item.alignmentPath, 'utf-8')) as { label?: unknown }
      if (typeof raw?.label === 'string' && raw.label.trim()) return raw.label.trim()
    } catch {
      // ignore
    }
  }
  if (item.audioPath && item.workId && item.movementId) {
    const canonicalRef = resolveCanonicalWorkAudioRefFromDiskPath(
      webRoot,
      item.workId,
      item.movementId,
      item.audioPath
    )
    if (canonicalRef) {
      try {
        const eff = await loadEffectiveWorkAlignment(webRoot, canonicalRef)
        if (eff.state === 'ready' && eff.alignment.label?.trim()) {
          return eff.alignment.label.trim()
        }
      } catch {
        // ignore
      }
    }
    return path.basename(item.audioPath, path.extname(item.audioPath))
  }
  return ''
}

function resolveEffectiveEditorial(params: {
  targetKind: 'work' | 'movement'
  scopeKind: ExportScope['kind']
  presetId: ExportPresetId
  manifestEditorial?: ExportEditorialSettings
  flags?: EditorialFlagOverrides
  recordingCredit?: string
}): ExportEditorialSettings | undefined {
  const { targetKind, scopeKind, presetId, manifestEditorial, flags, recordingCredit } = params
  const hasManifestTitle = manifestEditorial?.titleCard !== undefined
  const hasManifestOutro = manifestEditorial?.outroCard !== undefined
  const titleCard = flags?.titleCard ?? (hasManifestTitle ? true : undefined)
  const outroCard = flags?.outroCard ?? (hasManifestOutro ? true : undefined)
  const titleDurationSec = flags?.titleDurationSec ?? manifestEditorial?.titleCard?.durationSec
  const outroDurationSec = flags?.outroDurationSec ?? manifestEditorial?.outroCard?.durationSec
  const attribution = flags?.attribution
    ? { text: flags.attribution }
    : manifestEditorial?.attribution

  return buildEditorialSettingsForExport({
    targetKind,
    scopeKind,
    presetId,
    titleCard,
    outroCard,
    titleDurationSec,
    outroDurationSec,
    recordingCredit: recordingCredit ?? flags?.recordingCredit,
    attribution,
  })
}

function bestEffortPostCommit(fn: () => void, label: string, log: (msg: string) => void): void {
  try {
    fn()
  } catch (err) {
    log(
      `[fermata-export] Warning: post-commit step failed (${label}): ${err instanceof Error ? err.message : String(err)}`
    )
  }
}

/**
 * Unified runner for single-item CLI exports, chaptered full-work MP4 exports (default),
 * explicit split-movement exports, and crash-resume (`fermata-export resume --run <id>`).
 */
export async function runCliBatchOrSingle(params: RunBatchParams): Promise<CliRunState> {
  const log = params.log ?? ((msg: string) => process.stderr.write(`${msg}\n`))

  const stateRoot = resolveCliStateRoot(params.webRoot, params.stateDir)
  fs.mkdirSync(stateRoot, { recursive: true })
  const storeLock = acquireCliStateLock(stateRoot)
  const onProcessExit = () => storeLock.release()
  process.once('exit', onProcessExit)

  let server: Awaited<ReturnType<typeof startStandaloneRenderServer>> | null = null
  try {
    const runId = params.resumeRunId ?? buildCliRunId()
    const runPaths = getCliRunPaths(stateRoot, runId)
    ensureCliRunDirs(runPaths)

    const loadedResumeState = params.resumeRunId ? loadCliRunState(runPaths) : null
    const effectiveOutDir = loadedResumeState
      ? loadedResumeState.outDir
      : params.outDir
        ? path.resolve(params.outDir)
        : resolveExportPaths(params.webRoot).exportsDir

    const { health, browser } = await probeExportHealth(params.webRoot, {
      exportsDirOverride: effectiveOutDir,
    })
    if (!health.available) {
      throw new Error(health.problems.map((p) => p.message).join('; ') || 'Export host unavailable.')
    }

    const sessions = new SessionStore(runPaths.sessionsDir)
    const checkpoints = new CheckpointStore(runPaths.checkpointsDir)

    server = await startStandaloneRenderServer({
      webRoot: params.webRoot,
      distDir: params.distDir,
      sessions,
    })

    let state: CliRunState
    if (loadedResumeState) {
      state = loadedResumeState
      if (!health.ffmpeg.encoders.includes(state.encoder)) {
        throw new Error(
          `Resumed run "${state.runId}" requires encoder "${state.encoder}", which is unavailable on this host.`
        )
      }
      await reconcilePendingPublications({ state, runPaths })
      log(`[fermata-export] Resuming run ${state.runId} (${state.outputMode}, ${state.items.length} item(s))`)
    } else {
      const concreteEncoder = resolveConcreteEncoder(params.encoder, health.ffmpeg.encoders)
      const specs = params.items ?? []
      if (specs.length === 0) {
        throw new Error('At least one export item is required.')
      }

      const resolvedOutput = resolveBatchOutputSpec({
        items: specs,
        defaultScope: params.scope,
        scopeOverride: params.scopeOverride,
        defaultLocale: params.locale,
        explicitOutput: params.output,
      })

      const outDir = effectiveOutDir
      fs.mkdirSync(outDir, { recursive: true })

      const items: CliRunItemState[] = await Promise.all(
        specs.map(async (spec, idx): Promise<CliRunItemState> => {
          const itemId = spec.id?.trim() ? `${spec.id.trim()}` : `item-${idx}`
          const chapterTitleOverride = spec.chapterTitle?.trim() || undefined
          const resolvedBundleDir = spec.bundleDir ? path.resolve(spec.bundleDir) : undefined
          const bundleRecipe = resolvedBundleDir
            ? readBundleRenderRecipe(resolvedBundleDir)
            : undefined

          let resolvedAudioPath = spec.audioPath ? path.resolve(spec.audioPath) : undefined
          if (spec.silent && (resolvedAudioPath || spec.recording)) {
            throw new Error(
              `Item "${itemId}" cannot combine silent=true with audioPath or recording.`
            )
          }
          if (spec.recording && resolvedAudioPath) {
            throw new Error(
              `Item "${itemId}" cannot specify both audioPath and recording ("${spec.recording}").`
            )
          }
          if (!resolvedBundleDir && !spec.silent && !resolvedAudioPath) {
            const recordingSpec = spec.recording ?? 'auto'
            if (!spec.workId || !spec.movementId) {
              throw new Error(
                `Item "${itemId}" requires both workId and movementId to resolve recording "${recordingSpec}".`
              )
            }
            const resolvedRec = await resolveWorkRecordingAudioPath({
              webRoot: params.webRoot,
              workId: spec.workId,
              movementId: spec.movementId,
              recording: recordingSpec,
            })
            resolvedAudioPath = resolvedRec.audioPath
          }

          const itemScope = spec.scope ?? params.scopeOverride ?? bundleRecipe?.scope ?? params.scope
          const itemPreset = spec.presetId ?? params.presetId
          const splitEditorial =
            resolvedOutput.kind === 'split'
              ? resolveEffectiveEditorial({
                  targetKind: 'movement',
                  scopeKind: itemScope.kind,
                  presetId: itemPreset,
                  manifestEditorial: spec.editorial ?? params.editorial,
                  flags: params.editorialFlags,
                })
              : undefined

          return {
            itemId,
            ...(resolvedOutput.kind === 'split' ? {
              generateCover: params.coverOverride ?? (itemScope.kind === 'full'),
              recordingCredit: params.editorialFlags?.recordingCredit,
            } : {}),
            jobId: buildCliItemJobId(runId, idx),
            label: spec.recordingLabel || chapterTitleOverride || spec.movementId || itemId,
            chapterTitle: chapterTitleOverride || spec.movementId || `Part ${idx + 1}`,
            workId: spec.workId,
            movementId: spec.movementId,
            bundleDir: resolvedBundleDir,
            audioPath: resolvedAudioPath,
            alignmentPath: spec.alignmentPath ? path.resolve(spec.alignmentPath) : undefined,
            prepSpec: {
              locale: spec.locale ?? params.locale,
              presetId: itemPreset,
              scope: itemScope,
              editionOverride: spec.editionOverride,
              modeOverride: spec.modeOverride,
              scrollFramingOverride: spec.scrollFramingOverride,
              editorial: splitEditorial,
              recordingLabel: spec.recordingLabel,
              filenameLabel: spec.filenameLabel ?? bundleRecipe?.filenameLabel,
              saveBundleDir: spec.saveBundleDir ? path.resolve(spec.saveBundleDir) : undefined,
              ...(chapterTitleOverride ? { chapterTitleOverride } : {}),
            },
            status: 'pending',
          }
        })
      )

      let workOutput: CliWorkOutputPlan | undefined
      if (resolvedOutput.kind === 'chaptered') {
        const labelHints = await Promise.all(
          items.map((it) => resolveNodeRecordingLabelHint(params.webRoot, it))
        )
        const sharedCredit = resolveSharedWorkRecordingCredit(
          labelHints,
          resolvedOutput.recordingCredit ?? params.editorialFlags?.recordingCredit
        )
        const workEditorial = resolveEffectiveEditorial({
          targetKind: 'work',
          scopeKind: 'full',
          presetId: params.presetId,
          manifestEditorial: params.editorial,
          flags: params.editorialFlags,
          recordingCredit: sharedCredit,
        })
        for (let i = 0; i < items.length; i++) {
          items[i].prepSpec.editorial = editorialForWorkMovement(workEditorial, i, items.length)
        }
        workOutput = {
          outputFilename: resolvedOutput.filename,
          title: resolvedOutput.title,
          artist: resolvedOutput.artist,
          album: resolvedOutput.album,
          recordingCredit: sharedCredit,
          generateCover: params.coverOverride ?? true,
          status: 'pending',
        }
      }

      state = {
        stateVersion: CLI_RUN_STATE_VERSION,
        runId,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        outDir,
        outputMode: resolvedOutput.kind,
        resolution: params.resolution,
        ...(params.supersample ? { supersample: true } : {}),
        fps: params.fps,
        encoder: concreteEncoder,
        scope: params.scope,
        workers: params.workers,
        continueOnError: Boolean(params.continueOnError),
        items,
        ...(workOutput ? { workOutput } : {}),
      }
      saveCliRunState(runPaths, state)
    }

    const origin = server.origin
    async function publishCover(output: CliWorkOutputPlan | CliRunItemState) {
      if (!output.generateCover) return
      const artifact = output.artifact!
      const target = deriveCoverFilename(artifact.path)
      if (artifact.cover && fs.existsSync(target)) return
      try {
        const png = await captureCoverPagePng({
          browserPath: browser.executablePath!,
          origin,
          card: output.coverCard!,
          deviceScaleFactor: state.resolution === '4k' ? 2 : 1,
        })
        artifact.cover = writeCoverPngAtomically(target, png)
        delete artifact.coverWarning
        log(`[fermata-export] Cover ready: ${target}`)
      } catch (err) {
        delete artifact.cover
        artifact.coverWarning = err instanceof Error ? err.message : String(err)
        log(`[fermata-export] Warning: cover failed for ${artifact.filename}: ${artifact.coverWarning}`)
      }
      bestEffortPostCommit(() => saveCliRunState(runPaths, state), 'save cover result', log)
    }

    const ac = new AbortController()
    const onExternalAbort = () => ac.abort()
    params.signal?.addEventListener('abort', onExternalAbort, { once: true })
    if (params.signal?.aborted) ac.abort()

    try {
      // ── Chaptered single full-work MP4 path (default) ──
      if (state.outputMode === 'chaptered') {
        const workOutput = state.workOutput!
        if (await isCompletedArtifactIntact(workOutput)) {
          await publishCover(workOutput)
          log(`[fermata-export] Skipping already completed full-work MP4: ${workOutput.artifact!.path}`)
          return state
        }

        // 1. Prepare all movement sessions sequentially
        const preparedSessions: SessionRecord[] = []
        for (let i = 0; i < state.items.length; i++) {
          if (ac.signal.aborted) throw new DOMException('Aborted', 'AbortError')
          const item = state.items[i]
          let session = item.sessionId
            ? sessions.loadSealed(item.sessionId, { verifyDisk: true })
            : null

          if (!session) {
            item.status = 'preparing'
            saveCliRunState(runPaths, state)
            log(
              `[fermata-export] [${i + 1}/${state.items.length}] Preparing ${item.workId}/${item.movementId}…`
            )
            const prepared = await prepareMovementSessionViaBrowser({
              webRoot: params.webRoot,
              serverOrigin: server.origin,
              browser,
              workId: item.workId!,
              movementId: item.movementId!,
              locale: item.prepSpec.locale,
              presetId: item.prepSpec.presetId,
              editionOverride: item.prepSpec.editionOverride,
              modeOverride: item.prepSpec.modeOverride,
              scrollFramingOverride: item.prepSpec.scrollFramingOverride,
              editorial: item.prepSpec.editorial,
              audioPath: item.audioPath,
              alignmentPath: item.alignmentPath,
              recordingLabel: item.prepSpec.recordingLabel,
              signal: ac.signal,
            })
            session = sessions.sealFromLocalFiles({
              snapshot: prepared.snapshot,
              displayXml: prepared.displayXml,
              audioSourcePath: prepared.audioPath,
            })
            item.sessionId = session.sessionId
            const workTitle = `${session.snapshot.movement.work.title} · ${session.snapshot.movement.title}`
            item.label = item.prepSpec.recordingLabel
              ? `${workTitle} (${item.prepSpec.recordingLabel})`
              : workTitle
            item.chapterTitle =
              item.prepSpec.chapterTitleOverride || session.snapshot.movement.title
            saveCliRunState(runPaths, state)
          }
          preparedSessions.push(session)
        }

        // 2. Compute cumulative 48 kHz attacca FramePlans across all movements
        const plansRes = computeWorkChapterFramePlans(
          preparedSessions.map((ses) => ({
            meter: ses.snapshot.movement.meter,
            alignment: ses.snapshot.recording.alignment,
            segments: ses.snapshot.recording.segments,
            durationSec: ses.snapshot.recording.durationSec,
            globalDelayMs: ses.snapshot.recording.globalDelayMs,
            resolution: state.resolution,
            supersample: state.supersample,
            fps: state.fps,
            scope: { kind: 'full' as const },
            editorial: ses.snapshot.editorial,
          }))
        )
        if (!plansRes.ok) {
          throw new Error(plansRes.message)
        }
        for (let i = 0; i < state.items.length; i++) {
          state.items[i].plan = plansRes.plans[i]
        }

        const firstSnap = preparedSessions[0].snapshot
        const localizedTitle = workOutput.title?.trim() || firstSnap.movement.work.title
        const localizedArtist = workOutput.artist?.trim() || firstSnap.movement.work.composer
        const localizedAlbum = workOutput.album?.trim() || localizedTitle
        workOutput.title = localizedTitle
        workOutput.artist = localizedArtist
        workOutput.album = localizedAlbum
        if (!workOutput.outputFilename) {
          workOutput.outputFilename = buildExportFilename({
            workTitle: localizedTitle,
            scope: { kind: 'full' },
            scopeTagOverride: 'work',
            resolution: state.resolution,
            fps: state.fps,
            jobId: `exp_${state.runId.replace(/^run_/, '')}`,
          })
        }
        if (workOutput.generateCover) {
          workOutput.coverCard ??= buildCoverCardSpec(firstSnap.movement, 'work', workOutput.recordingCredit ?? '')
        }
        workOutput.status = 'rendering'
        workOutput.error = undefined
        saveCliRunState(runPaths, state)

        const etaWorkers =
          state.workers ??
          computeWorkerBudget(state.resolution, plansRes.plans[0].deviceScaleFactor).defaultWorkers
        const aggregatePlan = {
          frameCount: plansRes.totalFrames,
          scoreFrames: plansRes.plans.reduce((s, p) => s + p.scoreFrames, 0),
          introFrames: plansRes.plans[0].introFrames,
          outroFrames: plansRes.plans[plansRes.plans.length - 1].outroFrames,
          introFadeOutFrames: plansRes.plans[0].introFadeOutFrames,
          outroFadeInFrames: plansRes.plans[plansRes.plans.length - 1].outroFadeInFrames,
          fps: state.fps,
          deviceScaleFactor: plansRes.plans[0].deviceScaleFactor,
          outputWidth: plansRes.plans[0].outputWidth,
        }
        const eta = estimateExportRenderTime({
          plan: aggregatePlan,
          encoder: state.encoder,
          workers: etaWorkers,
          edition: firstSnap.score.edition,
          mode: firstSnap.score.mode,
        })
        log(
          `[fermata-export] Full-work chaptered export (${state.items.length} movement(s)): est. ${formatExportEtaRange(eta.minSec, eta.maxSec, 'en')} (${plansRes.totalFrames.toLocaleString()} frames, ${eta.effectiveWorkers} workers)`
        )

        let lastPct = -1
        const workJobId = `exp_${state.runId.replace(/^run_/, '').slice(0, 32)}`
        const res = await executeChapteredWorkRender({
          jobId: workJobId,
          members: state.items.map((it, idx) => ({
            movementId: it.movementId ?? it.itemId,
            checkpointId: it.jobId,
            session: preparedSessions[idx],
            plan: plansRes.plans[idx],
            chapterTitle: it.chapterTitle,
          })),
          encoder: state.encoder,
          fps: state.fps,
          outputWidth: plansRes.plans[0].outputWidth,
          outputHeight: plansRes.plans[0].outputHeight,
          filename: workOutput.outputFilename,
          title: localizedTitle,
          artist: localizedArtist,
          album: localizedAlbum,
          exportsDir: state.outDir,
          assemblyDir: runPaths.assemblyDir,
          serverOrigin: server.origin,
          browser,
          security: server.security,
          signal: ac.signal,
          checkpointStore: checkpoints,
          requestedWorkers: state.workers,
          rendererBuildId: server.rendererBuildId,
          log,
          onMemberFingerprint: (idx, fp) => {
            state.items[idx].renderFingerprint = fp
            saveCliRunState(runPaths, state)
          },
          onMemberStatus: (idx, status) => {
            state.items[idx].status =
              status === 'ready' ? 'completed' : status === 'failed' ? 'failed' : 'rendering'
            saveCliRunState(runPaths, state)
          },
          onStage: (stage, prog) => {
            if (stage === 'finalizing') {
              workOutput.status = 'synthesizing'
              saveCliRunState(runPaths, state)
            }
            if (prog.stageLabel) log(`[fermata-export] ${prog.stageLabel}`)
          },
          onProgress: (prog) => {
            if (prog.percentage !== lastPct && prog.percentage % 10 === 0) {
              lastPct = prog.percentage
              log(
                `[fermata-export] ${prog.percentage}% (${prog.submittedFrames}/${prog.totalFrames} frames)`
              )
            }
          },
          onBeforePublish: (pending) => {
            workOutput.status = 'publishing'
            workOutput.pendingArtifact = {
              filename: pending.filename,
              path: pending.path,
              bytes: pending.bytes,
              sha256: pending.sha256,
              durationSec: pending.durationSec,
              totalFrames: pending.totalFrames,
              chapters: pending.chapters,
              chaptersText: pending.chaptersText,
              chaptersFilename: pending.chaptersFilename,
              ...(pending.chapterWarnings ? { chapterWarnings: pending.chapterWarnings } : {}),
            }
            saveCliRunState(runPaths, state)
          },
        })

        if (res.ok) {
          const finalPath = path.join(state.outDir, res.artifact.filename)
          const chaptersPath = res.artifact.chaptersFilename
            ? path.join(state.outDir, res.artifact.chaptersFilename)
            : undefined
          workOutput.status = 'completed'
          workOutput.pendingArtifact = undefined
          workOutput.artifact = {
            filename: res.artifact.filename,
            path: finalPath,
            bytes: res.artifact.bytes,
            sha256: res.sha256,
            durationSec: res.artifact.durationSec,
            chapters: res.artifact.chapters ?? [],
            chaptersText: res.artifact.chaptersText ?? '',
            chaptersFilename: res.artifact.chaptersFilename ?? '',
            ...(chaptersPath && fs.existsSync(chaptersPath) ? { chaptersPath } : {}),
            ...(res.artifact.chapterWarnings ? { chapterWarnings: res.artifact.chapterWarnings } : {}),
          }
          saveCliRunState(runPaths, state)
          await publishCover(workOutput)

          bestEffortPostCommit(
            () => {
              for (const it of state.items) {
                checkpoints.deleteCheckpoint(it.jobId)
                if (it.sessionId) sessions.deleteInternal(it.sessionId)
              }
              fs.rmSync(runPaths.assemblyDir, { recursive: true, force: true })
            },
            'chaptered-work-cleanup',
            log
          )

          log(`[fermata-export] Full-work chaptered MP4 ready: ${finalPath}`)
          if (workOutput.artifact.chaptersText) {
            log(`[fermata-export] Chapters (YouTube / Bilibili):\n${workOutput.artifact.chaptersText}`)
          }
          if (workOutput.artifact.chapterWarnings?.length) {
            for (const w of workOutput.artifact.chapterWarnings) {
              log(`[fermata-export] Chapter notice: ${w}`)
            }
          }
          return state
        }

        if (res.cancelled) {
          workOutput.status = 'pending'
          workOutput.pendingArtifact = undefined
          saveCliRunState(runPaths, state)
          throw new Error(
            `Export interrupted. Resume with: fermata-export resume --run ${state.runId}`
          )
        }

        workOutput.status = 'failed'
        workOutput.pendingArtifact = undefined
        workOutput.error = `${res.failure.code}: ${res.failure.message}`
        saveCliRunState(runPaths, state)
        throw new Error(workOutput.error)
      }

      // ── Split / single-item independent MP4 path ──
      let failedCount = 0
      for (let i = 0; i < state.items.length; i++) {
        if (ac.signal.aborted) {
          throw new DOMException('Aborted', 'AbortError')
        }
        const item = state.items[i]
        const { prepSpec } = item

        if (await isCompletedArtifactIntact(item)) {
          await publishCover(item)
          log(`[fermata-export] [${i + 1}/${state.items.length}] Skipping completed: ${item.label}`)
          continue
        }

        let itemPublishedOnDisk = false
        try {
          let session = item.sessionId
            ? sessions.loadSealed(item.sessionId, { verifyDisk: true })
            : null

          if (!session) {
            item.status = 'preparing'
            saveCliRunState(runPaths, state)

            if (item.bundleDir) {
              log(`[fermata-export] [${i + 1}/${state.items.length}] Importing bundle ${item.bundleDir}…`)
              const imported = sessions.importBundle(item.bundleDir)
              session = imported.record
            } else {
              if (!item.workId || !item.movementId) {
                throw new Error(
                  `Item "${item.itemId}" requires either bundleDir or workId + movementId.`
                )
              }
              log(
                `[fermata-export] [${i + 1}/${state.items.length}] Preparing ${item.workId}/${item.movementId}…`
              )
              const prepared = await prepareMovementSessionViaBrowser({
                webRoot: params.webRoot,
                serverOrigin: server.origin,
                browser,
                workId: item.workId,
                movementId: item.movementId,
                locale: prepSpec.locale,
                presetId: prepSpec.presetId,
                editionOverride: prepSpec.editionOverride,
                modeOverride: prepSpec.modeOverride,
                scrollFramingOverride: prepSpec.scrollFramingOverride,
                editorial: prepSpec.editorial,
                audioPath: item.audioPath,
                alignmentPath: item.alignmentPath,
                recordingLabel: prepSpec.recordingLabel,
                  signal: ac.signal,
              })
              session = sessions.sealFromLocalFiles({
                snapshot: prepared.snapshot,
                displayXml: prepared.displayXml,
                audioSourcePath: prepared.audioPath,
              })
            }

            if (prepSpec.saveBundleDir) {
              sessions.exportBundle(session.sessionId, prepSpec.saveBundleDir, {
                recipeVersion: 1,
                resolution: state.resolution,
                fps: state.fps,
                scope: prepSpec.scope,
                encoder: state.encoder,
                filenameLabel: prepSpec.filenameLabel,
              })
              log(`[fermata-export] Saved portable session bundle: ${prepSpec.saveBundleDir}`)
            }

            item.sessionId = session.sessionId
            item.plan = undefined
            const workTitle = `${session.snapshot.movement.work.title} · ${session.snapshot.movement.title}`
            item.label = prepSpec.recordingLabel
              ? `${workTitle} (${prepSpec.recordingLabel})`
              : workTitle
            item.chapterTitle = prepSpec.chapterTitleOverride || session.snapshot.movement.title
          }

          if (item.generateCover) {
            const { movement, recording, editorial } = session.snapshot
            item.coverCard ??= buildCoverCardSpec(movement, 'movement', recording.label, {
              ...editorial?.titleCard,
              recordingCredit: item.recordingCredit ?? editorial?.titleCard?.recordingCredit,
            })
          }

          if (!item.plan) {
            const planResult = computeFramePlan({
              meter: session.snapshot.movement.meter,
              alignment: session.snapshot.recording.alignment,
              segments: session.snapshot.recording.segments,
              durationSec: session.snapshot.recording.durationSec,
              globalDelayMs: session.snapshot.recording.globalDelayMs,
              resolution: state.resolution,
              supersample: state.supersample,
              fps: state.fps,
              scope: prepSpec.scope,
              editorial: session.snapshot.editorial,
            })
            if (!planResult.ok) {
              throw new Error(planResult.message)
            }
            item.plan = planResult.plan
          }

          if (!item.filename) {
            item.filename = buildExportFilename({
              workTitle: item.label,
              filenameLabel: prepSpec.filenameLabel,
              scope: prepSpec.scope,
              resolution: state.resolution,
              fps: state.fps,
              jobId: item.jobId,
            })
          }

          item.status = 'rendering'
          item.error = undefined
          saveCliRunState(runPaths, state)

          const etaWorkers =
            state.workers ??
            computeWorkerBudget(state.resolution, item.plan.deviceScaleFactor).defaultWorkers
          const eta = estimateExportRenderTime({
            plan: item.plan,
            encoder: state.encoder,
            workers: etaWorkers,
            edition: session.snapshot.score.edition,
            mode: session.snapshot.score.mode,
          })
          log(
            `[fermata-export] [${i + 1}/${state.items.length}] Est. render time: ${formatExportEtaRange(eta.minSec, eta.maxSec, 'en')} (${item.plan.frameCount.toLocaleString()} frames, ${eta.effectiveWorkers} workers)`
          )

          let lastPct = -1
          const workerRes = await runExportWorker({
            jobId: item.jobId,
            session,
            plan: item.plan,
            encoder: state.encoder,
            filename: item.filename,
            exportsDir: state.outDir,
            serverOrigin: server.origin,
            browser,
            security: server.security,
            signal: ac.signal,
            checkpointStore: checkpoints,
            requestedWorkers: state.workers,
            rendererBuildId: server.rendererBuildId,
            onFingerprint: (fp) => {
              item.renderFingerprint = fp
              saveCliRunState(runPaths, state)
            },
            onStage: (_stage, prog) => {
              if (prog.stageLabel) {
                log(`[fermata-export] [${i + 1}/${state.items.length}] ${prog.stageLabel}`)
              }
            },
            onProgress: (prog) => {
              if (prog.percentage !== lastPct && prog.percentage % 10 === 0) {
                lastPct = prog.percentage
                log(
                  `[fermata-export] [${i + 1}/${state.items.length}] ${prog.percentage}% (${prog.submittedFrames}/${prog.totalFrames} frames)`
                )
              }
            },
            onBeforePublish: (artifact, stagedSha256) => {
              item.status = 'publishing'
              item.pendingArtifact = {
                filename: artifact.filename,
                path: path.join(state.outDir, artifact.filename),
                bytes: artifact.bytes,
                sha256: stagedSha256,
                durationSec: artifact.durationSec,
              }
              saveCliRunState(runPaths, state)
            },
          })

          if (workerRes.ok && workerRes.kind === 'published') {
            itemPublishedOnDisk = true
            const finalPath = path.join(state.outDir, workerRes.artifact.filename)
            item.status = 'completed'
            item.pendingArtifact = undefined
            item.artifact = {
              filename: workerRes.artifact.filename,
              path: finalPath,
              bytes: workerRes.artifact.bytes,
              sha256: workerRes.sha256,
              durationSec: workerRes.artifact.durationSec,
            }
            item.error = undefined
            saveCliRunState(runPaths, state)
            await publishCover(item)

            bestEffortPostCommit(
              () => {
                checkpoints.deleteCheckpoint(item.jobId)
                sessions.deleteInternal(session.sessionId)
              },
              item.jobId,
              log
            )
            log(`[fermata-export] [${i + 1}/${state.items.length}] Completed: ${finalPath}`)
          } else if (!workerRes.ok && workerRes.cancelled) {
            item.status = 'interrupted'
            item.pendingArtifact = undefined
            item.error = 'Interrupted by signal'
            saveCliRunState(runPaths, state)
            throw new Error(
              `Batch interrupted at item ${i + 1}/${state.items.length}. Resume with: fermata-export resume --run ${state.runId}`
            )
          } else if (!workerRes.ok) {
            throw new Error(`${workerRes.failure.code}: ${workerRes.failure.message}`)
          }
        } catch (err) {
          if (itemPublishedOnDisk) {
            throw err
          }
          if (ac.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
            item.status = 'interrupted'
            item.pendingArtifact = undefined
            item.error = 'Interrupted by signal'
            saveCliRunState(runPaths, state)
            throw new Error(
              `Batch interrupted. Resume with: fermata-export resume --run ${state.runId}`
            )
          }
          failedCount += 1
          item.status = 'failed'
          item.pendingArtifact = undefined
          item.error = err instanceof Error ? err.message : String(err)
          saveCliRunState(runPaths, state)
          if (!state.continueOnError) {
            throw err
          }
          log(`[fermata-export] [${i + 1}/${state.items.length}] Failed (continuing): ${item.error}`)
        }
      }

      if (failedCount > 0) {
        throw new Error(`Batch finished with ${failedCount} failed item(s). See ${runPaths.reportPath}.`)
      }

      return state
    } finally {
      params.signal?.removeEventListener('abort', onExternalAbort)
    }
  } finally {
    if (server) await server.close().catch(() => {})
    process.off('exit', onProcessExit)
    storeLock.release()
  }
}
