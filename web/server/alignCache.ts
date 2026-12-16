import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const PIPELINE_VERSION = '2.1.0'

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
  points: Array<{
    tick: number
    m: number
    beat: number
    timeSec: number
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
  inputBinding?: Record<string, unknown>
  qa?: Record<string, unknown>
  points: AlignmentOverride['points']
}

export interface CacheKeyInput {
  scoreSha256: string
  audioSha256: string
  featureScoreSha256?: string
  pipelineVersion?: string
  expandRepeats?: boolean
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
  const raw = [
    input.scoreSha256.toLowerCase(),
    (input.featureScoreSha256 ?? '').toLowerCase(),
    input.audioSha256.toLowerCase(),
    ver,
    input.expandRepeats ? '1' : '0',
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
      !Number.isFinite(p.tick) ||
      p.tick < 0 ||
      typeof p.m !== 'number' ||
      !Number.isFinite(p.m) ||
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
    if (p.tick < prevTick || p.timeSec < prevTime) return false
    prevTick = p.tick
    prevTime = p.timeSec
  }
  return true
}

export function isValidGlobalDelayMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= -5000 && value <= 5000
}

export function mergeAlignmentWithOverride(
  base: AlignmentPayload,
  override: AlignmentOverride | null
): { alignment: AlignmentPayload; hasOverride: boolean } {
  if (
    !override ||
    !isValidAlignmentPoints(override.points) ||
    !isValidGlobalDelayMs(override.globalDelayMs)
  ) {
    return { alignment: base, hasOverride: false }
  }
  return {
    hasOverride: true,
    alignment: {
      ...base,
      points: override.points,
      globalDelayMs: override.globalDelayMs,
      inputBinding: {
        ...(base.inputBinding ?? {}),
        status: 'reviewed',
      },
    },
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
