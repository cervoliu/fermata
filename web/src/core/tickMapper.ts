import { AlignmentPoint, MeterSpec, TICKS_PER_QUARTER } from './types'

/**
 * Exact integer ticks per beat (1 eighth in 3/8 = 240, 1 quarter in 4/4 = 480).
 */
export function ticksPerBeat(meter: MeterSpec): number {
  return Math.round((TICKS_PER_QUARTER * 4) / meter.denominator)
}

/**
 * Exact integer ticks per full measure (e.g. 3/8 = 720 ticks).
 */
export function ticksPerMeasure(meter: MeterSpec): number {
  return ticksPerBeat(meter) * meter.numerator
}

/**
 * Exact integer ticks in the uncounted opening pickup (m = 0).
 */
export function pickupTicks(meter: MeterSpec): number {
  return ticksPerBeat(meter) * meter.pickupBeats
}

/**
 * Convert human-readable (measure, 1-indexed beat) to canonical integer tick.
 * m = 0 represents the uncounted anacrusis / pickup measure.
 */
export function barBeatToTick(m: number, beat: number, meter: MeterSpec): number {
  const tpb = ticksPerBeat(meter)
  const pTicks = pickupTicks(meter)
  if (m <= 0) {
    return Math.max(0, Math.round((beat - 1) * tpb))
  }
  return pTicks + (m - 1) * ticksPerMeasure(meter) + Math.round((beat - 1) * tpb)
}

/**
 * End tick (exclusive) of measure `m`.
 */
export function measureEndTick(m: number, meter: MeterSpec): number {
  if (m <= 0) return pickupTicks(meter)
  return pickupTicks(meter) + m * ticksPerMeasure(meter)
}

/**
 * Total ticks across the movement (m = 0..totalMeasures).
 */
export function totalMovementTicks(meter: MeterSpec): number {
  return measureEndTick(meter.totalMeasures, meter)
}

/**
 * Convert canonical integer tick back to { m, beat, beatProgress }.
 */
export function tickToBarBeat(
  tick: number,
  meter: MeterSpec
): { m: number; beat: number; beatProgress: number } {
  const maxTick = totalMovementTicks(meter)
  const clamped = Math.max(0, Math.min(maxTick, tick))
  const tpb = ticksPerBeat(meter)
  const pTicks = pickupTicks(meter)

  if (clamped >= maxTick && maxTick > 0) {
    return { m: meter.totalMeasures, beat: meter.numerator, beatProgress: 1 }
  }

  if (pTicks > 0 && clamped < pTicks) {
    const beatFloat = clamped / tpb
    const beat = Math.floor(beatFloat) + 1
    return { m: 0, beat, beatProgress: beatFloat - Math.floor(beatFloat) }
  }

  const afterPickup = clamped - pTicks
  const tpm = ticksPerMeasure(meter)
  const m = Math.min(meter.totalMeasures, Math.floor(afterPickup / tpm) + 1)
  const inBar = afterPickup - (m - 1) * tpm
  if (inBar >= tpm) {
    return { m: meter.totalMeasures, beat: meter.numerator, beatProgress: 1 }
  }
  const beatFloat = Math.max(0, inBar / tpb)
  const beat = Math.min(meter.numerator, Math.floor(beatFloat) + 1)
  const beatProgress = Math.max(0, Math.min(1, beatFloat - Math.floor(beatFloat)))
  return { m, beat, beatProgress }
}

interface PchipTimeTable {
  h: Float64Array
  delta: Float64Array
  d: Float64Array
}

const timeToTickPchipCache = new WeakMap<AlignmentPoint[], PchipTimeTable>()

function computeTimeEndpointSlope(h0: number, h1: number, d0: number, d1: number): number {
  if (d0 <= 0) return 0
  const denom = h0 + h1
  if (denom <= 0) return d0
  const slope = ((2 * h0 + h1) * d0 - h0 * d1) / denom
  if (slope <= 0) return 0
  if (slope > 3 * d0) return 3 * d0
  return slope
}

function getTimePchipTable(points: AlignmentPoint[]): PchipTimeTable {
  const cached = timeToTickPchipCache.get(points)
  if (cached) return cached

  const n = points.length
  const h = new Float64Array(n - 1)
  const delta = new Float64Array(n - 1)
  for (let i = 0; i < n - 1; i++) {
    const dt = points[i + 1].timeSec - points[i].timeSec
    const dq = points[i + 1].tick - points[i].tick
    h[i] = dt > 1e-6 ? dt : 0
    delta[i] = dt > 1e-6 && dq > 0 ? dq / dt : 0
  }

  const d = new Float64Array(n)
  for (let i = 1; i < n - 1; i++) {
    if (delta[i - 1] <= 0 || delta[i] <= 0) {
      d[i] = 0
    } else {
      const w1 = 2 * h[i] + h[i - 1]
      const w2 = h[i] + 2 * h[i - 1]
      d[i] = (w1 + w2) / (w1 / delta[i - 1] + w2 / delta[i])
    }
  }

  d[0] = computeTimeEndpointSlope(h[0], h[1], delta[0], delta[1])
  d[n - 1] = computeTimeEndpointSlope(h[n - 2], h[n - 3], delta[n - 2], delta[n - 3])

  for (let i = 0; i < n - 1; i++) {
    if (delta[i] <= 0) {
      d[i] = 0
      d[i + 1] = 0
    }
  }

  const table: PchipTimeTable = { h, delta, d }
  timeToTickPchipCache.set(points, table)
  return table
}

function evalTimePchipSegment(
  points: AlignmentPoint[],
  table: PchipTimeTable,
  i: number,
  timeSec: number
): number {
  const a = points[i]
  const b = points[i + 1]
  const hi = table.h[i]
  if (hi <= 1e-6 || b.tick <= a.tick) return a.tick
  const s = Math.max(0, Math.min(1, (timeSec - a.timeSec) / hi))
  const s2 = s * s
  const s3 = s2 * s
  const h00 = 2 * s3 - 3 * s2 + 1
  const h10 = s3 - 2 * s2 + s
  const h01 = -2 * s3 + 3 * s2
  const h11 = s3 - s2
  const val = h00 * a.tick + h10 * hi * table.d[i] + h01 * b.tick + h11 * hi * table.d[i + 1]
  return Math.max(a.tick, Math.min(b.tick, val))
}

/**
 * Stateless C1 monotone cubic Hermite (PCHIP) lookup: audio timeSec -> continuous canonical tick.
 * Eliminates barline velocity kinks and integer-tick cadence quantization while preserving exact
 * knot interpolation and strict monotonicity.
 */
export function timeToTick(timeSec: number, points: AlignmentPoint[]): number {
  const n = points.length
  if (n === 0) return 0
  if (n === 1 || timeSec <= points[0].timeSec) return points[0].tick
  const last = points[n - 1]
  if (timeSec >= last.timeSec) return last.tick

  let lo = 0
  let hi = n - 1
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1
    if (points[mid].timeSec <= timeSec) lo = mid
    else hi = mid
  }

  const a = points[lo]
  const b = points[hi]
  if (timeSec === a.timeSec) return a.tick
  if (timeSec === b.timeSec) return b.tick

  const dt = b.timeSec - a.timeSec
  if (dt <= 1e-6 || b.tick <= a.tick) return a.tick
  if (n <= 2) {
    const ratio = (timeSec - a.timeSec) / dt
    return a.tick + ratio * (b.tick - a.tick)
  }

  const table = getTimePchipTable(points)
  return evalTimePchipSegment(points, table, lo, timeSec)
}

/**
 * Exact monotone inverse of `timeToTick()`: canonical tick -> audio timeSec.
 */
export function tickToTime(tick: number, points: AlignmentPoint[]): number {
  const n = points.length
  if (n === 0) return 0
  if (n === 1 || tick <= points[0].tick) return points[0].timeSec
  const last = points[n - 1]
  if (tick >= last.tick) return last.timeSec

  let lo = 0
  let hi = n - 1
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1
    if (points[mid].tick <= tick) lo = mid
    else hi = mid
  }

  const a = points[lo]
  const b = points[hi]
  if (tick === a.tick) return a.timeSec
  if (tick === b.tick) return b.timeSec

  const dq = b.tick - a.tick
  if (dq <= 0) return a.timeSec
  if (n <= 2) {
    const ratio = (tick - a.tick) / dq
    return a.timeSec + ratio * (b.timeSec - a.timeSec)
  }

  const table = getTimePchipTable(points)
  if (table.h[lo] <= 1e-6) return a.timeSec

  let tLo = a.timeSec
  let tHi = b.timeSec
  for (let iter = 0; iter < 32; iter++) {
    const tMid = (tLo + tHi) * 0.5
    if (evalTimePchipSegment(points, table, lo, tMid) < tick) {
      tLo = tMid
    } else {
      tHi = tMid
    }
  }
  // Return upper bound tHi so timeToTick(tickToTime(q)) >= q and measure-start seeks never land in m-1
  return tHi
}

/**
 * Insert or update a manual alignment pin at `tick`, guaranteeing strict monotonicity
 * without collapsing preceding points onto 0 or pushing past durationSec.
 */
export function upsertAlignmentPin(
  points: AlignmentPoint[],
  pin: AlignmentPoint,
  maxDurationSec?: number
): AlignmentPoint[] {
  const next = points.filter((p) => Math.abs(p.tick - pin.tick) > 10)
  next.push({ ...pin, timeSec: pin.timeSec, isPin: true })
  next.sort((a, b) => a.tick - b.tick)

  const idx = next.findIndex((p) => p.tick === pin.tick)
  const count = next.length
  const baseStep = 0.02
  const minStep =
    maxDurationSec !== undefined && count > 1
      ? Math.min(baseStep, maxDurationSec / (count + 1))
      : baseStep

  const minAllowed = idx * minStep
  const maxAllowed =
    maxDurationSec !== undefined
      ? Math.max(minAllowed, maxDurationSec - (count - 1 - idx) * minStep)
      : Number.POSITIVE_INFINITY

  const clampedPinTime = Math.max(minAllowed, Math.min(maxAllowed, pin.timeSec))
  next[idx] = { ...next[idx], timeSec: Number(clampedPinTime.toFixed(4)) }

  // Enforce strict monotonicity before idx
  for (let i = idx - 1; i >= 0; i--) {
    if (next[i].timeSec >= next[i + 1].timeSec - 1e-5) {
      next[i] = {
        ...next[i],
        timeSec: Number(Math.max(i * minStep, next[i + 1].timeSec - minStep).toFixed(4)),
      }
    }
  }

  // Enforce strict monotonicity after idx
  for (let i = idx + 1; i < count; i++) {
    if (next[i].timeSec <= next[i - 1].timeSec + 1e-5) {
      const upper =
        maxDurationSec !== undefined
          ? maxDurationSec - (count - 1 - i) * minStep
          : Number.POSITIVE_INFINITY
      next[i] = {
        ...next[i],
        timeSec: Number(Math.min(upper, next[i - 1].timeSec + minStep).toFixed(4)),
      }
    }
  }

  return next
}

/**
 * Rescale an existing alignment point array to match a newly loaded real recording's duration.
 */
export function rescaleAlignmentToDuration(
  points: AlignmentPoint[],
  newDurationSec: number
): AlignmentPoint[] {
  if (points.length < 2 || newDurationSec <= 0) return points
  const oldDur = points[points.length - 1].timeSec
  if (oldDur <= 0) return points
  const scale = newDurationSec / oldDur
  return points.map((p) => ({
    ...p,
    timeSec: Number((p.timeSec * scale).toFixed(3)),
  }))
}

export function formatTime(sec: number): string {
  const clamped = Math.max(0, Math.floor(sec))
  const m = Math.floor(clamped / 60)
  const s = clamped % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}
