/** Alignment file format: validators for `alignments/<stem>.json` and `<stem>.override.json`, and the override merge. */

const SHA256_RE = /^[0-9a-f]{64}$/i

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

export function isValidSha256(value: string): boolean {
  return SHA256_RE.test(value)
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
