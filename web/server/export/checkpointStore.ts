import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  isKnownExportEncoder,
  type ExportEncoder,
  type ExportFps,
  type FramePlan,
} from '../../src/export/contracts'
import type { FrameChunk } from '../../src/export/framePlan'
import { isValidJobId } from './jobStore'

export const CHECKPOINT_MANIFEST_VERSION = 2 as const
export const SAFE_CHUNK_FILENAME_RE = /^chunk-\d{4}\.mp4$/
const SAFE_TEMP_NONCE_RE = /^[a-z0-9_-]{1,32}$/i
const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const MANIFEST_FILENAME = 'manifest.json'
const CONCAT_FILENAME = 'concat.txt'
const MAX_CHUNK_INDEX = 9999

export interface CompletedChunkRecord {
  index: number
  filename: string
  startFrame: number
  endFrame: number
  frameCount: number
  bytes: number
  sha256: string
  codecSignature?: string
  completedAt: string
}

export interface CheckpointManifest {
  manifestVersion: 2
  jobId: string
  renderFingerprint: string
  totalFrames: number
  totalChunks: number
  fps: ExportFps
  outputWidth: number
  outputHeight: number
  encoder: ExportEncoder
  chunks: Record<string, CompletedChunkRecord>
  updatedAt: string
}

export interface ValidatedCheckpointState {
  manifest: CheckpointManifest
  completedChunks: Map<number, CompletedChunkRecord>
  invalidatedReason?: string
}

export interface PrepareCheckpointParams {
  jobId: string
  renderFingerprint: string
  plan: FramePlan
  encoder: ExportEncoder
  chunks: readonly FrameChunk[]
}

export interface CommitChunkParams {
  jobId: string
  chunk: FrameChunk
  tmpFilePath: string
  codecSignature?: string
  precomputedSha256?: string
}

export function isValidChunkFilename(filename: unknown): filename is string {
  return typeof filename === 'string' && SAFE_CHUNK_FILENAME_RE.test(filename)
}

export function chunkFilename(index: number): string {
  if (!Number.isInteger(index) || index < 0 || index > MAX_CHUNK_INDEX) {
    throw new Error(`Invalid chunk index: ${String(index)}`)
  }
  return `chunk-${String(index).padStart(4, '0')}.mp4`
}

function isRecordObj(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

function isPositiveInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0
}

function safeUnlink(filePath: string): void {
  try { fs.unlinkSync(filePath) } catch { /* ignore */ }
}

function sha256FileSync(filePath: string): string {
  const hash = crypto.createHash('sha256')
  const fd = fs.openSync(filePath, 'r')
  try {
    const buf = Buffer.allocUnsafe(64 * 1024)
    let n = 0
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n))
  } finally {
    fs.closeSync(fd)
  }
  return hash.digest('hex')
}

export function sha256FileAsync(filePath: string, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'))
  }
  return new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    const stream = fs.createReadStream(filePath, { highWaterMark: 256 * 1024 })
    let settled = false
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort)
    }
    const fail = (err: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      stream.destroy()
      reject(err)
    }
    const onAbort = () => fail(new DOMException('Aborted', 'AbortError'))
    signal?.addEventListener('abort', onAbort, { once: true })
    stream.on('data', (chunk: string | Buffer) => {
      hash.update(chunk)
    })
    stream.on('error', fail)
    stream.on('end', () => {
      if (settled) return
      settled = true
      cleanup()
      resolve(hash.digest('hex'))
    })
  })
}

function parseManifestHeader(raw: unknown, expectedJobId: string): CheckpointManifest | null {
  if (!isRecordObj(raw)) return null
  if (
    raw.manifestVersion !== CHECKPOINT_MANIFEST_VERSION ||
    raw.jobId !== expectedJobId ||
    !isValidJobId(raw.jobId) ||
    typeof raw.renderFingerprint !== 'string' || !raw.renderFingerprint ||
    !isPositiveInt(raw.totalFrames) ||
    !isPositiveInt(raw.totalChunks) ||
    (raw.fps !== 30 && raw.fps !== 60) ||
    !isPositiveInt(raw.outputWidth) ||
    !isPositiveInt(raw.outputHeight) ||
    !isKnownExportEncoder(raw.encoder) ||
    !isRecordObj(raw.chunks) ||
    typeof raw.updatedAt !== 'string' || !raw.updatedAt
  ) {
    return null
  }
  return raw as unknown as CheckpointManifest
}

function manifestMismatchReason(m: CheckpointManifest, p: PrepareCheckpointParams): string | null {
  if (m.renderFingerprint !== p.renderFingerprint) return 'Render fingerprint mismatch'
  if (m.totalFrames !== p.plan.frameCount) return 'Total frame count mismatch'
  if (m.totalChunks !== p.chunks.length) return 'Total chunk count mismatch'
  if (m.fps !== p.plan.fps) return 'Frame rate mismatch'
  if (m.outputWidth !== p.plan.outputWidth || m.outputHeight !== p.plan.outputHeight) {
    return 'Output dimensions mismatch'
  }
  if (m.encoder !== p.encoder) return 'Encoder mismatch'
  return null
}

function validateChunkOnDisk(
  dir: string,
  key: string,
  raw: unknown,
  expectedByIndex: Map<number, FrameChunk>
): { record: CompletedChunkRecord; normalized: boolean } | null {
  if (!isRecordObj(raw)) return null
  const idx = raw.index
  if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0 || idx > MAX_CHUNK_INDEX || key !== String(idx)) {
    return null
  }
  const expected = expectedByIndex.get(idx)
  if (!expected) return null
  const expectedFilename = chunkFilename(idx)
  const expectedSha = typeof raw.sha256 === 'string' ? raw.sha256.toLowerCase() : ''
  if (
    raw.startFrame !== expected.startFrame ||
    raw.endFrame !== expected.endFrame ||
    raw.frameCount !== expected.frameCount ||
    !isValidChunkFilename(raw.filename) ||
    raw.filename !== expectedFilename ||
    !isPositiveInt(raw.bytes) ||
    !SHA256_HEX_RE.test(expectedSha) ||
    typeof raw.completedAt !== 'string' || !raw.completedAt ||
    (raw.codecSignature !== undefined && typeof raw.codecSignature !== 'string')
  ) {
    return null
  }
  const filePath = path.join(dir, expectedFilename)
  try {
    const stat = fs.statSync(filePath)
    if (!stat.isFile() || stat.size !== raw.bytes || sha256FileSync(filePath) !== expectedSha) return null
  } catch {
    return null
  }
  return {
    normalized: raw.sha256 !== expectedSha,
    record: {
      index: idx,
      filename: expectedFilename,
      startFrame: expected.startFrame,
      endFrame: expected.endFrame,
      frameCount: expected.frameCount,
      bytes: raw.bytes,
      sha256: expectedSha,
      ...(raw.codecSignature !== undefined ? { codecSignature: raw.codecSignature } : {}),
      completedAt: raw.completedAt,
    },
  }
}

export class CheckpointStore {
  private readonly checkpointsDir: string
  private readonly manifests = new Map<string, CheckpointManifest>()

  constructor(checkpointsDir: string, _trustedParentDir?: string) {
    this.checkpointsDir = path.resolve(checkpointsDir)
    fs.mkdirSync(this.checkpointsDir, { recursive: true })
  }

  private jobDirPath(jobId: string): string {
    if (!isValidJobId(jobId)) throw new Error(`Invalid export job ID: ${String(jobId)}`)
    const target = path.resolve(this.checkpointsDir, jobId)
    if (!target.startsWith(this.checkpointsDir + path.sep)) {
      throw new Error(`Checkpoint path escapes checkpointsDir: ${jobId}`)
    }
    return target
  }

  private writeFileAtomic(jobDir: string, targetFilename: string, content: string): string {
    const targetPath = path.resolve(jobDir, targetFilename)
    if (!targetPath.startsWith(jobDir + path.sep)) {
      throw new Error(`Target file escapes job checkpoint directory: ${targetFilename}`)
    }
    const tmpPath = path.join(jobDir, `.${targetFilename}.${process.pid}.tmp`)
    try {
      fs.writeFileSync(tmpPath, content, 'utf-8')
      fs.renameSync(tmpPath, targetPath)
      return targetPath
    } catch (err) {
      safeUnlink(tmpPath)
      throw err
    }
  }

  private writeManifestAtomic(jobDir: string, manifest: CheckpointManifest): void {
    this.writeFileAtomic(jobDir, MANIFEST_FILENAME, JSON.stringify(manifest, null, 2))
  }

  private tryReadManifest(jobDir: string, jobId: string): CheckpointManifest | null {
    try {
      return parseManifestHeader(
        JSON.parse(fs.readFileSync(path.join(jobDir, MANIFEST_FILENAME), 'utf-8')),
        jobId
      )
    } catch {
      return null
    }
  }

  private removeStrayTempFiles(jobDir: string): void {
    try {
      for (const ent of fs.readdirSync(jobDir, { withFileTypes: true })) {
        if (ent.name.endsWith('.tmp') && !ent.isDirectory()) safeUnlink(path.join(jobDir, ent.name))
      }
    } catch { /* ignore */ }
  }

  private resetJobCheckpoint(
    params: PrepareCheckpointParams,
    invalidatedReason?: string
  ): ValidatedCheckpointState {
    const dir = this.jobDirPath(params.jobId)
    this.manifests.delete(params.jobId)
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
    fs.mkdirSync(dir, { recursive: true })
    const manifest: CheckpointManifest = {
      manifestVersion: CHECKPOINT_MANIFEST_VERSION,
      jobId: params.jobId,
      renderFingerprint: params.renderFingerprint,
      totalFrames: params.plan.frameCount,
      totalChunks: params.chunks.length,
      fps: params.plan.fps,
      outputWidth: params.plan.outputWidth,
      outputHeight: params.plan.outputHeight,
      encoder: params.encoder,
      chunks: {},
      updatedAt: new Date().toISOString(),
    }
    this.writeManifestAtomic(dir, manifest)
    this.manifests.set(params.jobId, manifest)
    return {
      manifest: structuredClone(manifest),
      completedChunks: new Map(),
      ...(invalidatedReason !== undefined ? { invalidatedReason } : {}),
    }
  }

  public chunkTempPath(jobId: string, index: number, nonce?: string): string {
    const dir = this.jobDirPath(jobId)
    chunkFilename(index)
    if (nonce !== undefined && !SAFE_TEMP_NONCE_RE.test(nonce)) {
      throw new Error(`Invalid chunk temp nonce: ${String(nonce)}`)
    }
    const padded = String(index).padStart(4, '0')
    return path.resolve(dir, nonce !== undefined ? `.chunk-${padded}.${nonce}.tmp` : `.chunk-${padded}.mp4.tmp`)
  }

  public chunkPath(jobId: string, index: number): string {
    return path.resolve(this.jobDirPath(jobId), chunkFilename(index))
  }

  public concatListPath(jobId: string): string {
    return path.join(this.jobDirPath(jobId), CONCAT_FILENAME)
  }

  public prepareOrLoad(params: PrepareCheckpointParams): ValidatedCheckpointState {
    const { jobId, chunks } = params
    const dir = this.jobDirPath(jobId)
    if (!fs.existsSync(dir)) return this.resetJobCheckpoint(params)

    let parsedRaw: unknown
    try {
      parsedRaw = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST_FILENAME), 'utf-8'))
    } catch (err) {
      const reason =
        (err as NodeJS.ErrnoException).code === 'ENOENT'
          ? 'Missing checkpoint manifest'
          : 'Corrupt checkpoint manifest JSON'
      return this.resetJobCheckpoint(params, reason)
    }

    const parsedManifest = parseManifestHeader(parsedRaw, jobId)
    if (!parsedManifest) return this.resetJobCheckpoint(params, 'Invalid checkpoint manifest schema')
    const mismatch = manifestMismatchReason(parsedManifest, params)
    if (mismatch) return this.resetJobCheckpoint(params, mismatch)

    this.removeStrayTempFiles(dir)
    const expectedByIndex = new Map<number, FrameChunk>(chunks.map((c) => [c.index, c]))
    const completedChunks = new Map<number, CompletedChunkRecord>()
    const validChunks: Record<string, CompletedChunkRecord> = {}
    let dirty = false

    for (const [key, entryRaw] of Object.entries(parsedManifest.chunks as Record<string, unknown>)) {
      const validated = validateChunkOnDisk(dir, key, entryRaw, expectedByIndex)
      if (!validated) {
        dirty = true
        continue
      }
      if (validated.normalized) dirty = true
      completedChunks.set(validated.record.index, validated.record)
      validChunks[String(validated.record.index)] = validated.record
    }

    const cleanedManifest: CheckpointManifest = {
      ...parsedManifest,
      chunks: validChunks,
      updatedAt: dirty ? new Date().toISOString() : parsedManifest.updatedAt,
    }
    if (dirty) this.writeManifestAtomic(dir, cleanedManifest)
    this.manifests.set(jobId, cleanedManifest)
    return { manifest: structuredClone(cleanedManifest), completedChunks }
  }

  /**
   * Asynchronous counterpart to `prepareOrLoad` that streams chunk SHA-256 validation off the
   * event loop and checks `signal` between chunks so Vite stays responsive to polling and Cancel.
   */
  public async prepareOrLoadAsync(
    params: PrepareCheckpointParams,
    signal?: AbortSignal
  ): Promise<ValidatedCheckpointState> {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }
    const { jobId, chunks } = params
    const dir = this.jobDirPath(jobId)
    if (!fs.existsSync(dir)) return this.resetJobCheckpoint(params)

    let parsedRaw: unknown
    try {
      parsedRaw = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST_FILENAME), 'utf-8'))
    } catch (err) {
      const reason =
        (err as NodeJS.ErrnoException).code === 'ENOENT'
          ? 'Missing checkpoint manifest'
          : 'Corrupt checkpoint manifest JSON'
      return this.resetJobCheckpoint(params, reason)
    }

    const parsedManifest = parseManifestHeader(parsedRaw, jobId)
    if (!parsedManifest) return this.resetJobCheckpoint(params, 'Invalid checkpoint manifest schema')
    const mismatch = manifestMismatchReason(parsedManifest, params)
    if (mismatch) return this.resetJobCheckpoint(params, mismatch)

    this.removeStrayTempFiles(dir)
    const expectedByIndex = new Map<number, FrameChunk>(chunks.map((c) => [c.index, c]))
    const completedChunks = new Map<number, CompletedChunkRecord>()
    const validChunks: Record<string, CompletedChunkRecord> = {}
    let dirty = false

    for (const [key, raw] of Object.entries(parsedManifest.chunks as Record<string, unknown>)) {
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError')
      }
      if (!isRecordObj(raw)) {
        dirty = true
        continue
      }
      const idx = raw.index
      if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0 || idx > MAX_CHUNK_INDEX || key !== String(idx)) {
        dirty = true
        continue
      }
      const expected = expectedByIndex.get(idx)
      if (!expected) {
        dirty = true
        continue
      }
      const expectedFilename = chunkFilename(idx)
      const expectedSha = typeof raw.sha256 === 'string' ? raw.sha256.toLowerCase() : ''
      if (
        raw.startFrame !== expected.startFrame ||
        raw.endFrame !== expected.endFrame ||
        raw.frameCount !== expected.frameCount ||
        !isValidChunkFilename(raw.filename) ||
        raw.filename !== expectedFilename ||
        !isPositiveInt(raw.bytes) ||
        !SHA256_HEX_RE.test(expectedSha) ||
        typeof raw.completedAt !== 'string' || !raw.completedAt ||
        (raw.codecSignature !== undefined && typeof raw.codecSignature !== 'string')
      ) {
        dirty = true
        continue
      }
      const filePath = path.join(dir, expectedFilename)
      let validOnDisk = false
      try {
        const stat = fs.statSync(filePath)
        if (stat.isFile() && stat.size === raw.bytes) {
          const actualSha = await sha256FileAsync(filePath, signal)
          validOnDisk = actualSha === expectedSha
        }
      } catch (err) {
        if (signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
          throw err
        }
        validOnDisk = false
      }
      if (!validOnDisk) {
        dirty = true
        continue
      }
      if (raw.sha256 !== expectedSha) dirty = true
      const record: CompletedChunkRecord = {
        index: idx,
        filename: expectedFilename,
        startFrame: expected.startFrame,
        endFrame: expected.endFrame,
        frameCount: expected.frameCount,
        bytes: raw.bytes,
        sha256: expectedSha,
        ...(raw.codecSignature !== undefined ? { codecSignature: raw.codecSignature } : {}),
        completedAt: raw.completedAt,
      }
      completedChunks.set(idx, record)
      validChunks[String(idx)] = record
    }

    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }

    const cleanedManifest: CheckpointManifest = {
      ...parsedManifest,
      chunks: validChunks,
      updatedAt: dirty ? new Date().toISOString() : parsedManifest.updatedAt,
    }
    if (dirty) this.writeManifestAtomic(dir, cleanedManifest)
    this.manifests.set(jobId, cleanedManifest)
    return { manifest: structuredClone(cleanedManifest), completedChunks }
  }

  /**
   * Commit a completed chunk temp file atomically into the job checkpoint directory and manifest.
   * Executes synchronously as a single event-loop critical section so concurrent worker completions
   * cannot interleave or lose manifest updates.
   */
  public commitChunk(params: CommitChunkParams): CompletedChunkRecord {
    const { jobId, chunk, tmpFilePath, codecSignature, precomputedSha256 } = params
    const dir = this.jobDirPath(jobId)
    if (
      !Number.isInteger(chunk.startFrame) || chunk.startFrame < 0 ||
      !Number.isInteger(chunk.endFrame) || chunk.endFrame <= chunk.startFrame ||
      chunk.frameCount !== chunk.endFrame - chunk.startFrame
    ) {
      throw new Error(`Invalid chunk frame bounds for chunk ${String(chunk.index)}`)
    }
    if (!fs.existsSync(dir)) throw new Error(`Checkpoint directory not initialized for job ${jobId}`)

    let manifest = this.manifests.get(jobId) ?? this.tryReadManifest(dir, jobId) ?? undefined
    if (!manifest) throw new Error(`Checkpoint manifest not initialized for job ${jobId}`)
    if (chunk.index >= manifest.totalChunks) {
      throw new Error(`Chunk index ${chunk.index} out of bounds for job ${jobId} (totalChunks=${manifest.totalChunks})`)
    }

    const resolvedTmp = path.resolve(tmpFilePath)
    if (!tmpFilePath || !resolvedTmp.startsWith(dir + path.sep)) {
      throw new Error(`Chunk temp file is outside checkpoint directory: ${tmpFilePath}`)
    }
    const stat = fs.statSync(resolvedTmp)
    if (!stat.isFile() || stat.size <= 0) throw new Error(`Chunk temp file is missing or empty: ${tmpFilePath}`)

    const filename = chunkFilename(chunk.index)
    const normalizedPrecomputed = precomputedSha256?.toLowerCase()
    const sha256 =
      normalizedPrecomputed && SHA256_HEX_RE.test(normalizedPrecomputed)
        ? normalizedPrecomputed
        : sha256FileSync(resolvedTmp)
    fs.renameSync(resolvedTmp, path.join(dir, filename))

    const completedAt = new Date().toISOString()
    const record: CompletedChunkRecord = {
      index: chunk.index,
      filename,
      startFrame: chunk.startFrame,
      endFrame: chunk.endFrame,
      frameCount: chunk.frameCount,
      bytes: stat.size,
      sha256,
      ...(codecSignature !== undefined ? { codecSignature } : {}),
      completedAt,
    }
    const nextManifest: CheckpointManifest = {
      ...manifest,
      chunks: { ...manifest.chunks, [String(chunk.index)]: record },
      updatedAt: completedAt,
    }
    this.writeManifestAtomic(dir, nextManifest)
    this.manifests.set(jobId, nextManifest)
    return { ...record }
  }

  public writeConcatList(jobId: string, chunks: readonly FrameChunk[], fps?: ExportFps): string {
    const dir = this.jobDirPath(jobId)
    if (chunks.length === 0) throw new Error('Cannot write concat list for empty chunk list')
    if (!fs.existsSync(dir)) throw new Error(`Checkpoint directory not found for job ${jobId}`)

    const resolvedFps = fps ?? this.manifests.get(jobId)?.fps ?? this.tryReadManifest(dir, jobId)?.fps
    const lines: string[] = ['ffconcat version 1.0']
    let cumFrames = 0
    let prevBoundarySec = 0
    for (const chunk of chunks) {
      const filename = chunkFilename(chunk.index)
      const stat = fs.statSync(path.join(dir, filename))
      if (!stat.isFile() || stat.size <= 0) throw new Error(`Invalid checkpoint chunk file: ${filename}`)
      let durationSec: number
      if (resolvedFps !== undefined) {
        cumFrames += chunk.frameCount
        const nextBoundarySec = Number((cumFrames / resolvedFps).toFixed(9))
        durationSec = nextBoundarySec - prevBoundarySec
        prevBoundarySec = nextBoundarySec
      } else {
        durationSec = chunk.durationSec
      }
      if (!Number.isFinite(durationSec) || durationSec <= 0) {
        throw new Error(`Invalid duration for chunk ${chunk.index}: ${String(durationSec)}`)
      }
      lines.push(`file '${filename}'`, `duration ${durationSec.toFixed(9)}`)
    }
    return this.writeFileAtomic(dir, CONCAT_FILENAME, `${lines.join('\n')}\n`)
  }

  /**
   * Return all committed chunk file paths in strict chunk-index order along with their codec signatures.
   */
  public listCommittedChunks(
    jobId: string
  ): Array<{ index: number; path: string; frameCount: number; codecSignature?: string }> {
    const dir = this.jobDirPath(jobId)
    const manifest = this.manifests.get(jobId) ?? this.tryReadManifest(dir, jobId)
    if (!manifest) {
      throw new Error(`Checkpoint manifest missing for job ${jobId}.`)
    }
    const ordered = Object.values(manifest.chunks).sort((a, b) => a.index - b.index)
    if (ordered.length !== manifest.totalChunks) {
      throw new Error(
        `Incomplete chunk checkpoint for job ${jobId} (${ordered.length}/${manifest.totalChunks}).`
      )
    }
    return ordered.map((rec) => {
      const fullPath = path.join(dir, rec.filename)
      if (!fs.existsSync(fullPath)) {
        throw new Error(`Missing committed chunk file ${rec.filename} for job ${jobId}.`)
      }
      return {
        index: rec.index,
        path: fullPath,
        frameCount: rec.frameCount,
        codecSignature: rec.codecSignature,
      }
    })
  }

  public computeCheckpointBytes(jobId: string): number {
    const dir = this.jobDirPath(jobId)
    try {
      let total = 0
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!ent.isFile()) continue
        try { total += fs.statSync(path.join(dir, ent.name)).size } catch { /* ignore */ }
      }
      return total
    } catch {
      return 0
    }
  }

  public deleteCheckpoint(jobId: string): void {
    const dir = this.jobDirPath(jobId)
    this.manifests.delete(jobId)
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }

  public pruneOrphanedCheckpoints(protectedJobIds: ReadonlySet<string>): void {
    for (const jobId of this.manifests.keys()) {
      if (!protectedJobIds.has(jobId)) this.manifests.delete(jobId)
    }
    try {
      for (const ent of fs.readdirSync(this.checkpointsDir, { withFileTypes: true })) {
        if (!ent.isDirectory() || !isValidJobId(ent.name) || protectedJobIds.has(ent.name)) continue
        try { fs.rmSync(path.join(this.checkpointsDir, ent.name), { recursive: true, force: true }) } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }
}
