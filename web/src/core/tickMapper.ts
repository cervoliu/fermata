import { AlignmentPoint, MeterSpec, TICKS_PER_QUARTER } from './types'

export interface CompiledMeasureGrid {
  readonly minM: 0 | 1
  readonly maxM: number
  readonly startTicks: Float64Array
  readonly durTicks: Float64Array
  readonly numerators: Int32Array
  readonly denominators: Int32Array
  readonly ticksPerBeat: Int32Array
  readonly totalTicks: number
}

const compiledGridCache = new WeakMap<MeterSpec, CompiledMeasureGrid>()

function getCompiledMeasureGrid(meter: MeterSpec): CompiledMeasureGrid {
  const cached = compiledGridCache.get(meter)
  if (cached) return cached

  const irregMap = new Map<number, number>()
  for (const entry of meter.irregularBars ?? []) {
    if (entry.m >= 0 && entry.m <= meter.totalMeasures && entry.ticks >= 1) {
      irregMap.set(entry.m, entry.ticks)
    }
  }
  const minM: 0 | 1 = irregMap.has(0) ? 0 : 1
  const maxM = Math.max(1, meter.totalMeasures)
  const count = maxM - minM + 1

  const changeMap = new Map<number, { numerator: number; denominator: number }>()
  for (const ch of meter.changes ?? []) {
    if (ch.m >= (minM === 0 ? 1 : 2) && ch.m <= maxM) {
      changeMap.set(ch.m, { numerator: ch.numerator, denominator: ch.denominator })
    }
  }

  const startTicks = new Float64Array(count + 1)
  const durTicks = new Float64Array(count)
  const numerators = new Int32Array(count)
  const denominators = new Int32Array(count)
  const tpbs = new Int32Array(count)

  let curNum = meter.numerator
  let curDen = meter.denominator
  let cursor = 0
  startTicks[0] = 0

  for (let i = 0; i < count; i++) {
    const m = minM + i
    const ch = changeMap.get(m)
    if (ch) {
      curNum = ch.numerator
      curDen = ch.denominator
    }
    const tpb = Math.round((TICKS_PER_QUARTER * 4) / curDen)
    const dur = irregMap.get(m) ?? curNum * tpb
    durTicks[i] = dur
    numerators[i] = curNum
    denominators[i] = curDen
    tpbs[i] = tpb
    cursor += dur
    startTicks[i + 1] = cursor
  }

  const grid: CompiledMeasureGrid = {
    minM,
    maxM,
    startTicks,
    durTicks,
    numerators,
    denominators,
    ticksPerBeat: tpbs,
    totalTicks: cursor,
  }
  compiledGridCache.set(meter, grid)
  return grid
}

function gridIndexForMeasure(grid: CompiledMeasureGrid, m: number): number {
  if (m <= grid.minM) return 0
  if (m >= grid.maxM) return grid.maxM - grid.minM
  return m - grid.minM
}

function gridIndexForTick(grid: CompiledMeasureGrid, tick: number): number {
  const count = grid.durTicks.length
  if (count <= 1) return 0
  let lo = 0
  let hi = count - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (tick < grid.startTicks[mid]) {
      hi = mid - 1
    } else if (tick >= grid.startTicks[mid + 1]) {
      lo = mid + 1
    } else {
      return mid
    }
  }
  return count - 1
}

/**
 * Deterministic canonical cache/equality key for a MeterSpec (including `changes` and `irregularBars`).
 */
export function meterSpecKey(meter: MeterSpec): string {
  const base = `${meter.numerator}/${meter.denominator}|${meter.totalMeasures}`
  const changesKey =
    meter.changes && meter.changes.length > 0
      ? `|c:${meter.changes.map((c) => `${c.m}:${c.numerator}/${c.denominator}`).join(',')}`
      : ''
  const irregKey =
    meter.irregularBars && meter.irregularBars.length > 0
      ? `|i:${meter.irregularBars.map((b) => `${b.m}:${b.ticks}`).join(',')}`
      : ''
  return `${base}${changesKey}${irregKey}`
}

/**
 * True iff the movement includes an uncounted opening pickup (m = 0 in `irregularBars`).
 */
export function hasPickupMeasure(meter: MeterSpec): boolean {
  return getCompiledMeasureGrid(meter).minM === 0
}

/**
 * Minimum canonical Urtext measure number (`0` with pickup, else `1`).
 */
export function minMeasureOf(meter: MeterSpec): 0 | 1 {
  return getCompiledMeasureGrid(meter).minM
}

/**
 * Active (numerator, denominator) at canonical Urtext measure `m`.
 */
export function meterAtMeasure(
  m: number,
  meter: MeterSpec
): { numerator: number; denominator: number } {
  const grid = getCompiledMeasureGrid(meter)
  const idx = gridIndexForMeasure(grid, m)
  return { numerator: grid.numerators[idx], denominator: grid.denominators[idx] }
}

/**
 * Exact integer ticks per beat at canonical measure `m` (default `m = 1`).
 */
export function ticksPerBeat(meter: MeterSpec, m = 1): number {
  const grid = getCompiledMeasureGrid(meter)
  return grid.ticksPerBeat[gridIndexForMeasure(grid, m)]
}

/**
 * Exact integer ticks in the uncounted opening pickup (m = 0), or 0 if none.
 */
export function pickupTicks(meter: MeterSpec): number {
  const grid = getCompiledMeasureGrid(meter)
  return grid.minM === 0 ? grid.durTicks[0] : 0
}

/**
 * Exact integer ticks of canonical Urtext measure `m`.
 */
export function measureTicks(m: number, meter: MeterSpec): number {
  const grid = getCompiledMeasureGrid(meter)
  if (m < grid.minM) return 0
  if (m <= grid.maxM) return grid.durTicks[m - grid.minM]
  const last = grid.durTicks.length - 1
  return grid.numerators[last] * grid.ticksPerBeat[last]
}

/**
 * Convert human-readable (measure, 1-indexed beat) to canonical integer tick.
 * m = 0 represents the uncounted anacrusis / pickup measure when present.
 */
export function barBeatToTick(m: number, beat: number, meter: MeterSpec): number {
  const grid = getCompiledMeasureGrid(meter)
  if (m < grid.minM) {
    return Math.max(0, Math.round((beat - 1) * grid.ticksPerBeat[0]))
  }
  if (m <= grid.maxM) {
    const idx = m - grid.minM
    return grid.startTicks[idx] + Math.round((beat - 1) * grid.ticksPerBeat[idx])
  }
  const last = grid.durTicks.length - 1
  const lastTpb = grid.ticksPerBeat[last]
  const lastNominal = grid.numerators[last] * lastTpb
  return grid.totalTicks + (m - grid.maxM - 1) * lastNominal + Math.round((beat - 1) * lastTpb)
}

/**
 * End tick (exclusive) of canonical Urtext measure `m`.
 */
export function measureEndTick(m: number, meter: MeterSpec): number {
  const grid = getCompiledMeasureGrid(meter)
  if (m < grid.minM) return 0
  if (m <= grid.maxM) return grid.startTicks[m - grid.minM + 1]
  const last = grid.durTicks.length - 1
  const lastNominal = grid.numerators[last] * grid.ticksPerBeat[last]
  return grid.totalTicks + (m - grid.maxM) * lastNominal
}

/**
 * Exact integer ticks spanned by an inclusive canonical Urtext measure range `[mStart, mEnd]`.
 */
export function measureRangeTicks(mStart: number, mEnd: number, meter: MeterSpec): number {
  if (mEnd < mStart) return 0
  return measureEndTick(mEnd, meter) - barBeatToTick(mStart, 1, meter)
}

/**
 * Strict half-open `[start, end)` ScoreAnchor resolver mirroring Python `score_events.resolve_score_anchor`.
 * Supports fractional beats (validated by rounded tick offset `0 <= offset < measureTicks`) and
 * terminal sentinel `{ m: totalMeasures + 1, beat: 1 }` exclusively when `kind === 'end'`.
 */
export function resolveScoreAnchor(
  anchor: { m: number; beat?: number },
  meter: MeterSpec,
  kind: 'start' | 'end'
): number {
  const grid = getCompiledMeasureGrid(meter)
  const m = anchor.m
  const beat = anchor.beat ?? 1
  if (!Number.isInteger(m) || !Number.isFinite(beat)) {
    throw new Error(`Invalid ScoreAnchor (${kind}): m=${String(m)}, beat=${String(beat)}`)
  }
  if (kind === 'end' && m === grid.maxM + 1) {
    if (Math.abs(beat - 1) > 1e-9) {
      throw new Error(`Terminal end sentinel m.${m} must use beat 1 (got ${beat})`)
    }
    return grid.totalTicks
  }
  if (m < grid.minM || m > grid.maxM) {
    const hi = kind === 'end' ? grid.maxM + 1 : grid.maxM
    throw new Error(`ScoreAnchor (${kind}) measure ${m} out of canonical range [${grid.minM}, ${hi}]`)
  }
  const idx = m - grid.minM
  const tpb = grid.ticksPerBeat[idx]
  const mDur = grid.durTicks[idx]
  const offset = Math.floor((beat - 1) * tpb + 0.5)
  if (beat < 1 || offset < 0 || offset >= mDur) {
    throw new Error(
      `ScoreAnchor (${kind}) beat ${beat} out of range for m.${m} (offset ${offset} outside [0, ${mDur}))`
    )
  }
  return Math.max(0, Math.min(grid.totalTicks, grid.startTicks[idx] + offset))
}

/**
 * Total ticks across the movement (minM..totalMeasures).
 */
export function totalMovementTicks(meter: MeterSpec): number {
  return getCompiledMeasureGrid(meter).totalTicks
}

/**
 * Convert canonical integer (or continuous float) tick back to { m, beat, beatProgress }.
 */
export function tickToBarBeat(
  tick: number,
  meter: MeterSpec
): { m: number; beat: number; beatProgress: number } {
  const grid = getCompiledMeasureGrid(meter)
  const maxTick = grid.totalTicks
  const clamped = Math.max(0, Math.min(maxTick, tick))
  const lastIdx = grid.durTicks.length - 1

  if (clamped >= maxTick && maxTick > 0) {
    const lastMaxBeat = Math.max(1, Math.ceil(grid.durTicks[lastIdx] / grid.ticksPerBeat[lastIdx]))
    return { m: grid.maxM, beat: lastMaxBeat, beatProgress: 1 }
  }

  const idx = gridIndexForTick(grid, clamped)
  const m = grid.minM + idx
  const inBar = Math.max(0, clamped - grid.startTicks[idx])
  const tpb = grid.ticksPerBeat[idx]
  const beatFloat = inBar / tpb
  const maxBeat = Math.max(1, Math.ceil(grid.durTicks[idx] / tpb))
  const beat = Math.min(maxBeat, Math.floor(beatFloat) + 1)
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
  maxDurationSec?: number,
  snapToleranceTicks = 10
): AlignmentPoint[] {
  const next = points.filter((p) => Math.abs(p.tick - pin.tick) > snapToleranceTicks)
  next.push({ ...pin, timeSec: pin.timeSec, isPin: pin.isPin ?? true })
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
