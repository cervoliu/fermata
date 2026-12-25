import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { resolveSafeExternalWorkFile, resolveWorkDir } from './workPaths'

export const PIPELINE_VERSION = '2.3.0'
const SAFE_WORK_OR_MVT_ID_RE = /^[a-z0-9_-]{1,64}$/i

export type RepeatMode = 'auto' | 'take' | 'skip'

const SHA256_RE = /^[0-9a-f]{64}$/i
const CACHE_KEY_RE = /^[0-9a-f]{24}$/i
const ALLOWED_AUDIO_EXTS = new Set([
  '.flac',
  '.wav',
  '.mp3',
  '.m4a',
  '.ogg',
  '.aac',
  '.alac',
])

export interface AlignmentOverride {
  schemaVersion: number
  updatedAt: string
  globalDelayMs: number
  /** `null` explicitly clears base repeat segments back to linear identity; `undefined` preserves base segments. */
  segments?: Array<[number, number]> | null
  points: Array<{
    tick: number
    m: number
    beat: number
    timeSec: number
    pass?: number
    isPin?: boolean
    note?: string
    confidence?: number
  }>
}

export interface AlignmentPayload {
  schemaVersion?: number
  recordingId: string
  label: string
  conductor?: string
  durationSec: number
  globalDelayMs?: number
  segments?: Array<[number, number]>
  inputBinding?: Record<string, unknown>
  qa?: Record<string, unknown>
  points: AlignmentOverride['points']
}

export interface CacheKeyInput {
  scoreSha256: string
  audioSha256: string
  featureScoreSha256?: string
  pipelineVersion?: string
  repeatMode?: RepeatMode
}

export function isValidSha256(value: string): boolean {
  return SHA256_RE.test(value)
}

export function isValidCacheKey(value: string): boolean {
  return CACHE_KEY_RE.test(value)
}

export function sha256Buffer(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

export function sanitizeAudioExt(fileName: string): string {
  const ext = path.extname(fileName || '').toLowerCase()
  return ALLOWED_AUDIO_EXTS.has(ext) ? ext : '.audio'
}

export function computeCacheKey(input: CacheKeyInput): string {
  const ver = input.pipelineVersion ?? PIPELINE_VERSION
  const repeatMode = input.repeatMode ?? 'auto'
  const raw = [
    input.scoreSha256.toLowerCase(),
    (input.featureScoreSha256 ?? '').toLowerCase(),
    input.audioSha256.toLowerCase(),
    ver,
    repeatMode,
  ].join(':')
  return sha256Buffer(raw).slice(0, 24)
}

export interface CachePaths {
  root: string
  scoresDir: string
  alignmentsDir: string
  tmpDir: string
  jobsDir: string
}

export function getCachePaths(cacheRoot: string): CachePaths {
  return {
    root: cacheRoot,
    scoresDir: path.join(cacheRoot, 'blobs', 'scores'),
    alignmentsDir: path.join(cacheRoot, 'alignments'),
    tmpDir: path.join(cacheRoot, 'tmp'),
    jobsDir: path.join(cacheRoot, 'jobs'),
  }
}

export function ensureCacheDirs(paths: CachePaths): void {
  fs.mkdirSync(paths.scoresDir, { recursive: true })
  fs.mkdirSync(paths.alignmentsDir, { recursive: true })
  fs.mkdirSync(paths.tmpDir, { recursive: true })
  fs.mkdirSync(paths.jobsDir, { recursive: true })
}

export function scoreBlobPath(paths: CachePaths, scoreSha256: string): string {
  if (!isValidSha256(scoreSha256)) {
    throw new Error('Invalid scoreSha256')
  }
  return path.join(paths.scoresDir, `${scoreSha256.toLowerCase()}.musicxml`)
}

export function alignmentFilePath(paths: CachePaths, cacheKey: string): string {
  if (!isValidCacheKey(cacheKey)) {
    throw new Error('Invalid cacheKey')
  }
  return path.join(paths.alignmentsDir, `${cacheKey.toLowerCase()}.json`)
}

export function overrideFilePath(paths: CachePaths, cacheKey: string): string {
  if (!isValidCacheKey(cacheKey)) {
    throw new Error('Invalid cacheKey')
  }
  return path.join(paths.alignmentsDir, `${cacheKey.toLowerCase()}.override.json`)
}

export function isValidAlignmentPoints(points: unknown): points is AlignmentOverride['points'] {
  if (!Array.isArray(points) || points.length < 2) return false
  let prevTick = -Infinity
  let prevTime = -Infinity
  for (const item of points) {
    if (!item || typeof item !== 'object') return false
    const p = item as Record<string, unknown>
    if (
      typeof p.tick !== 'number' ||
      !Number.isInteger(p.tick) ||
      p.tick < 0 ||
      typeof p.m !== 'number' ||
      !Number.isInteger(p.m) ||
      p.m < 0 ||
      typeof p.beat !== 'number' ||
      !Number.isFinite(p.beat) ||
      p.beat < 1 ||
      typeof p.timeSec !== 'number' ||
      !Number.isFinite(p.timeSec) ||
      p.timeSec < 0
    ) {
      return false
    }
    if (p.tick <= prevTick || p.timeSec <= prevTime) return false
    prevTick = p.tick
    prevTime = p.timeSec
  }
  return true
}

export function isValidGlobalDelayMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= -5000 && value <= 5000
}

export function isValidOverrideSegments(
  value: unknown
): value is Array<[number, number]> | null | undefined {
  if (value === undefined || value === null) return true
  if (!Array.isArray(value) || value.length === 0) return false
  for (const seg of value) {
    if (
      !Array.isArray(seg) ||
      seg.length !== 2 ||
      typeof seg[0] !== 'number' ||
      typeof seg[1] !== 'number' ||
      !Number.isSafeInteger(seg[0]) ||
      !Number.isSafeInteger(seg[1]) ||
      seg[0] < 0 ||
      seg[0] > seg[1]
    ) {
      return false
    }
  }
  return true
}

export function mergeAlignmentWithOverride(
  base: AlignmentPayload,
  override: AlignmentOverride | null
): { alignment: AlignmentPayload; hasOverride: boolean } {
  if (
    !override ||
    !isValidAlignmentPoints(override.points) ||
    !isValidGlobalDelayMs(override.globalDelayMs) ||
    !isValidOverrideSegments(override.segments)
  ) {
    return { alignment: base, hasOverride: false }
  }
  const merged: AlignmentPayload = {
    ...base,
    points: override.points,
    globalDelayMs: override.globalDelayMs,
    inputBinding: {
      ...(base.inputBinding ?? {}),
      status: 'reviewed',
    },
  }
  if (override.segments === null) {
    delete merged.segments
  } else if (override.segments !== undefined) {
    merged.segments = override.segments
  }
  return {
    hasOverride: true,
    alignment: merged,
  }
}

export function readCachedAlignment(
  paths: CachePaths,
  cacheKey: string
):
  | { hit: true; cacheKey: string; alignment: AlignmentPayload; hasOverride: boolean }
  | { hit: false; cacheKey: string } {
  const key = cacheKey.toLowerCase()
  const basePath = alignmentFilePath(paths, key)
  if (!fs.existsSync(basePath)) {
    return { hit: false, cacheKey: key }
  }
  const base = JSON.parse(fs.readFileSync(basePath, 'utf-8')) as AlignmentPayload
  const ovPath = overrideFilePath(paths, key)
  let override: AlignmentOverride | null = null
  if (fs.existsSync(ovPath)) {
    try {
      override = JSON.parse(fs.readFileSync(ovPath, 'utf-8')) as AlignmentOverride
    } catch {
      override = null
    }
  }
  const merged = mergeAlignmentWithOverride(base, override)
  return {
    hit: true,
    cacheKey: key,
    alignment: merged.alignment,
    hasOverride: merged.hasOverride,
  }
}

export function writeScoreBlob(paths: CachePaths, xmlText: string): string {
  ensureCacheDirs(paths)
  const sha = sha256Buffer(Buffer.from(xmlText, 'utf-8'))
  const target = scoreBlobPath(paths, sha)
  if (!fs.existsSync(target)) {
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmp, xmlText, 'utf-8')
    fs.renameSync(tmp, target)
  }
  return sha
}

export function writeOverride(
  paths: CachePaths,
  cacheKey: string,
  override: AlignmentOverride
): void {
  ensureCacheDirs(paths)
  const target = overrideFilePath(paths, cacheKey)
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(override, null, 2), 'utf-8')
  fs.renameSync(tmp, target)
}

export function deleteOverride(paths: CachePaths, cacheKey: string): void {
  const target = overrideFilePath(paths, cacheKey)
  if (fs.existsSync(target)) {
    fs.unlinkSync(target)
  }
}

export interface ResolvedFeatureScore {
  filePath: string
  reductionMapPath?: string
  sha256: string
}

/**
 * Resolve optional movement feature score + reduction map from work.json to compute the exact
 * combined featureScoreSha256 used by the alignment pipeline cache key.
 */
export function resolveFeatureScore(
  webRoot: string,
  workId: string | null,
  movementId: string | null
): ResolvedFeatureScore | null {
  if (
    !workId ||
    !movementId ||
    !SAFE_WORK_OR_MVT_ID_RE.test(workId) ||
    !SAFE_WORK_OR_MVT_ID_RE.test(movementId)
  ) {
    return null
  }
  const workDir = resolveWorkDir(webRoot, workId)
  if (!workDir) return null
  const manifestPath = path.join(workDir, 'work.json')
  if (!fs.existsSync(manifestPath)) return null

  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as {
      movements?: Array<{
        id?: string
        paths?: { featureScore?: string; reductionMap?: string }
      }>
    }
    const mvt = manifest.movements?.find((m) => m.id === movementId)
    const rel = mvt?.paths?.featureScore
    if (!rel) return null
    const worksRoot = path.dirname(workDir)
    const candidate = resolveSafeExternalWorkFile(worksRoot, `${workId}/movements/${movementId}/${rel}`)
    if (!candidate) {
      return null
    }
    let reductionMapPath: string | undefined
    let rmapSha = ''
    const rmapRel = mvt?.paths?.reductionMap
    if (rmapRel) {
      const rmapCandidate = resolveSafeExternalWorkFile(worksRoot, `${workId}/movements/${movementId}/${rmapRel}`)
      if (rmapCandidate) {
        reductionMapPath = rmapCandidate
        rmapSha = sha256Buffer(fs.readFileSync(rmapCandidate))
      }
    }
    const featSha = sha256Buffer(fs.readFileSync(candidate))
    const combinedSha = rmapSha ? sha256Buffer(`${featSha}:${rmapSha}`) : featSha
    return { filePath: candidate, reductionMapPath, sha256: combinedSha }
  } catch {
    return null
  }
}

export function resolveAlignCachePaths(webRoot: string, overrideCacheRoot?: string): CachePaths {
  const root = overrideCacheRoot
    ? path.resolve(overrideCacheRoot)
    : path.resolve(webRoot, '..', 'pipeline', 'cache')
  return getCachePaths(root)
}

/**
 * Look up a cached alignment (including any reviewed `.override.json` and `globalDelayMs`)
 * using the canonical study `scoreSha256`, optional movement `featureScoreSha256`, and `audioSha256`.
 */
export function lookupCachedMovementAlignment(params: {
  webRoot: string
  workId: string
  movementId: string
  scoreSha256: string
  audioSha256: string
  repeatMode?: RepeatMode
  cacheRootOverride?: string
}):
  | { hit: true; cacheKey: string; alignment: AlignmentPayload; hasOverride: boolean }
  | { hit: false; cacheKey: string } {
  const paths = resolveAlignCachePaths(params.webRoot, params.cacheRootOverride)
  const feature = resolveFeatureScore(params.webRoot, params.workId, params.movementId)
  const cacheKey = computeCacheKey({
    scoreSha256: params.scoreSha256,
    audioSha256: params.audioSha256,
    featureScoreSha256: feature?.sha256,
    repeatMode: params.repeatMode ?? 'auto',
  })
  return readCachedAlignment(paths, cacheKey)
}
