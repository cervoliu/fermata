import { AlignmentPoint, MeterSpec, TICKS_PER_QUARTER } from '../../core/types'
import {
  barBeatToTick, hasPickupMeasure, timeToTick, totalMovementTicks,
} from '../../core/tickMapper'

export interface MeasureHeader {
  id: string
  n: string
}

export interface CanonicalMeasureMapping {
  bySeq: Array<{ mNum: number; printedLabel: string; svgId: string }>
  idToCanonicalM: Map<string, number>
}

export interface MeasureGeom {
  mNum: number
  printedLabel: string
  svgId: string
  /** Musical left boundary (staff-line start X in world coordinates) */
  left: number
  /** Musical post-header start X (after leading clef/keySig/meterSig only) */
  contentLeft: number
  /** Musical right boundary (staff-line end X in world coordinates) */
  right: number
  /** Full visual ink left (world coordinates, with overscan, for culling only) */
  inkLeft: number
  /** Full visual ink right (world coordinates, with overscan, for culling only) */
  inkRight: number
}

export interface RawOnsetPoint {
  tick: number
  mNum: number
  /** Median X of rendered noteheads/rests in world coords, or null if none */
  x: number | null
  /** True when at least one real note attack (not rest-only) exists at this tick */
  hasRealAttack: boolean
}

export interface CameraKnot {
  tick: number
  x: number
  mNum: number
}

export interface ScrollCamera {
  readonly knots: readonly CameraKnot[]
  xAtTick(tick: number): number
  tickAtX(x: number, bias?: 'earliest' | 'latest'): number
}


/**
 * Single canonical sequence-to-measure mapping.
 * Printed `data-n` labels are preserved separately for display and never drive alignment ticks.
 */
export function buildCanonicalMeasureMapping(
  headers: readonly MeasureHeader[],
  meter: MeterSpec
): CanonicalMeasureMapping {
  const hasPickup = hasPickupMeasure(meter)
  const bySeq: CanonicalMeasureMapping['bySeq'] = []
  const idToCanonicalM = new Map<string, number>()

  headers.forEach((h, seqIdx) => {
    const mNum = hasPickup ? seqIdx : seqIdx + 1
    const printedLabel = h.n.trim() || String(mNum)
    bySeq.push({ mNum, printedLabel, svgId: h.id })
    if (h.id) {
      idToCanonicalM.set(h.id, mNum)
    }
  })

  return { bySeq, idToCanonicalM }
}

/**
 * Compute median of finite numbers (used to find the main rhythmic column of simultaneous chord noteheads).
 */
export function medianFinite(values: readonly number[]): number | null {
  const valid = values.filter((v) => Number.isFinite(v))
  if (valid.length === 0) return null
  valid.sort((a, b) => a - b)
  const mid = valid.length >>> 1
  return valid.length % 2 === 1 ? valid[mid] : (valid[mid - 1] + valid[mid]) * 0.5
}

/**
 * Build strictly increasing-tick, non-decreasing-X camera knots from measured musical bar
 * boundaries and Verovio onset anchors.
 *
 * Guarantees:
 * - Opening tick 0 anchored to real tick-0 attack when present, else first measure's contentLeft.
 * - Silent / whole-measure-rest bars receive a synthetic bar-start anchor at contentLeft
 *   (avoiding centered whole-measure rests misplacing the bar start).
 * - Exactly one terminal knot at totalMovementTicks(meter) mapped to the final measure's right boundary.
 * - Duplicate ticks merged; X normalized non-decreasing across the full continuous system.
 * - Knots closer than a 32nd note are thinned (bar starts win), so written-out ornaments
 *   never jerk the camera through a few px in a few milliseconds.
 */
export function buildCameraKnots(
  measures: readonly MeasureGeom[],
  rawOnsets: readonly RawOnsetPoint[],
  meter: MeterSpec
): CameraKnot[] {
  if (measures.length === 0) return []

  const onsetsByMeasure = new Map<number, RawOnsetPoint[]>()
  for (const pt of rawOnsets) {
    if (!Number.isFinite(pt.tick)) continue
    let list = onsetsByMeasure.get(pt.mNum)
    if (!list) {
      list = []
      onsetsByMeasure.set(pt.mNum, list)
    }
    list.push(pt)
  }

  const maxTick = totalMovementTicks(meter)
  const collected: CameraKnot[] = []
  const barStarts = new Set<number>()

  for (const m of measures) {
    const barStart = barBeatToTick(m.mNum, 1, meter)
    barStarts.add(barStart)
    const barOnsets = onsetsByMeasure.get(m.mNum) ?? []
    const realAttacks = barOnsets.filter((o) => o.hasRealAttack && o.x !== null && Number.isFinite(o.x))

    if (realAttacks.length > 0) {
      // Anchor bar start to contentLeft whenever the measure begins with a leading rest
      if (barStart < maxTick && !realAttacks.some((o) => o.tick === barStart)) {
        collected.push({ tick: Math.max(0, barStart), x: m.contentLeft, mNum: m.mNum })
      }
      for (const atk of realAttacks) {
        if (atk.tick >= maxTick) continue
        const clampedX = Math.max(m.contentLeft, Math.min(m.right, atk.x!))
        collected.push({ tick: Math.max(0, atk.tick), x: clampedX, mNum: m.mNum })
      }
    } else {
      // Silent or rest-only bar: anchor cleanly at musical bar content start, never a centered whole-bar rest
      if (barStart < maxTick) {
        collected.push({ tick: Math.max(0, barStart), x: m.contentLeft, mNum: m.mNum })
      }
    }
  }

  // Ensure tick 0 exists even if measure 0/1 was missing from barStart
  if (collected.length === 0 || collected[0].tick > 0) {
    collected.push({ tick: 0, x: measures[0].contentLeft, mNum: measures[0].mNum })
  }

  // Exactly one terminal knot at totalMovementTicks(meter)
  const lastMeasure = measures[measures.length - 1]
  collected.push({
    tick: maxTick,
    x: lastMeasure.right,
    mNum: lastMeasure.mNum,
  })

  // Sort by tick, merge duplicates, and enforce non-decreasing X
  collected.sort((a, b) => a.tick - b.tick)

  const normalized: CameraKnot[] = []
  for (const k of collected) {
    if (!Number.isFinite(k.tick) || !Number.isFinite(k.x)) continue
    const prev = normalized[normalized.length - 1]
    if (prev && prev.tick === k.tick) {
      prev.x = Math.max(prev.x, k.x)
      prev.mNum = k.mNum
    } else if (prev) {
      normalized.push({
        tick: k.tick,
        x: Math.max(prev.x, k.x),
        mNum: k.mNum,
      })
    } else {
      normalized.push({ ...k })
    }
  }

  return thinKnots(normalized, barStarts)
}

const MIN_KNOT_GAP_TICKS = TICKS_PER_QUARTER / 8

/** Drop knots closer than MIN_KNOT_GAP_TICKS to the previous kept one; first and terminal knots always stay, and a bar start replaces a near non-bar-start predecessor. */
function thinKnots(knots: CameraKnot[], barStarts: ReadonlySet<number>): CameraKnot[] {
  const out: CameraKnot[] = []
  knots.forEach((k, i) => {
    const prev = out[out.length - 1]
    const isLast = i === knots.length - 1
    if (!prev || k.tick - prev.tick >= MIN_KNOT_GAP_TICKS) {
      out.push(k)
    } else if ((isLast || barStarts.has(k.tick)) && out.length > 1 && !barStarts.has(prev.tick)) {
      out[out.length - 1] = k
    } else if (isLast) {
      out.push(k)
    }
  })
  return out
}

// Attach segment access to the lookup itself. A camera that overrides
// xAtTick (including a spread of a built-in camera) always uses its own code.
const segmentLookup = Symbol('segmentLookup')
const spatialSpline = Symbol('spatialSpline')
type TickLookup = ScrollCamera['xAtTick'] & {
  [segmentLookup]?: (steps: number) => {
    gridX: (i: number, tick: number) => number
    xInCell: (i: number, tick: number) => number
  }
  [spatialSpline]?: { knots: readonly CameraKnot[], slopes: Float64Array }
}

function createTickLookup(
  knots: readonly CameraKnot[],
  evalSegment: (i: number, tick: number) => number
): TickLookup {
  const last = knots.length - 1
  const lookup: TickLookup = (tick) => {
    if (!Number.isFinite(tick) || tick <= knots[0].tick) return knots[0].x
    if (tick >= knots[last].tick) return knots[last].x
    const i = findSegmentByTick(knots, tick)
    return tick === knots[i].tick ? knots[i].x : evalSegment(i, tick)
  }
  lookup[segmentLookup] = (steps) => {
    const segments = new Uint32Array(steps)
    const advance = (i: number, tick: number) => {
      while (i + 1 < last && knots[i + 1].tick <= tick) i++
      // Allow for roundoff near a held tick.
      while (i > 0 && knots[i].tick > tick) i--
      return i
    }
    const sample = (i: number, tick: number) => {
      if (!Number.isFinite(tick)) return knots[0].x
      if (tick <= knots[i].tick) return knots[i].x
      if (tick >= knots[last].tick) return knots[last].x
      return evalSegment(i, tick)
    }
    let cursor = 0
    return {
      gridX(cell, tick) {
        cursor = advance(cursor, tick)
        segments[cell] = cursor
        return sample(cursor, tick)
      },
      xInCell: (cell, tick) => sample(advance(segments[cell], tick), tick),
    }
  }
  return lookup
}

/** Reference piecewise-linear scroll camera (used for contract comparison and fallback). */
export function createLinearScrollCamera(rawKnots: readonly CameraKnot[]): ScrollCamera {
  const knots = normalizeKnotsForSpline(rawKnots)
  if (knots.length === 0) {
    return {
      knots,
      xAtTick: () => 0,
      tickAtX: () => 0,
    }
  }
  if (knots.length === 1) {
    const only = knots[0]
    return {
      knots,
      xAtTick: () => only.x,
      tickAtX: () => only.tick,
    }
  }

  const xAtTick = createTickLookup(knots, (i, tick) => {
    const a = knots[i]
    const b = knots[i + 1]
    const dt = b.tick - a.tick
    if (dt <= 0) return a.x
    const ratio = (tick - a.tick) / dt
    return a.x + (b.x - a.x) * ratio
  })

  const tickAtX = (x: number, bias: 'earliest' | 'latest' = 'earliest'): number => {
    const edge = resolveBoundaryOrPlateau(knots, x, bias)
    if (edge !== null) return edge
    const i = findStrictSegmentByX(knots, x)
    const a = knots[i]
    const b = knots[i + 1]
    const dx = b.x - a.x
    if (dx <= 0) return bias === 'latest' ? b.tick : a.tick
    const ratio = Math.max(0, Math.min(1, (x - a.x) / dx))
    return a.tick + (b.tick - a.tick) * ratio
  }

  return { knots, xAtTick, tickAtX }
}

/**
 * Non-uniform Fritsch-Carlson PCHIP (Monotone Cubic Hermite) scroll camera.
 *
 * Guarantees:
 * - Exact interpolation at every normalized knot: xAtTick(k.tick) === k.x
 * - Strictly non-decreasing output (zero overshoot, zero backward drift)
 * - Zero tangent slopes flanking any flat plateau (dx === 0)
 * - C1 continuous spatial velocity across varying rhythmic densities
 * - Stateless & deterministic: pure function of tick (supports random-access window.__renderAt)
 */
export function createPchipScrollCamera(rawKnots: readonly CameraKnot[]): ScrollCamera {
  const knots = normalizeKnotsForSpline(rawKnots)
  const n = knots.length
  if (n <= 2) {
    return createLinearScrollCamera(knots)
  }

  const h = new Float64Array(n - 1)
  const delta = new Float64Array(n - 1)
  for (let i = 0; i < n - 1; i++) {
    h[i] = knots[i + 1].tick - knots[i].tick
    delta[i] = h[i] > 0 ? (knots[i + 1].x - knots[i].x) / h[i] : 0
  }

  const d = computePchipSlopes(h, delta)

  const evalSegment = (i: number, tick: number): number =>
    evalPchipSegment(knots[i].x, knots[i + 1].x, knots[i].tick, knots[i + 1].tick, d[i], d[i + 1], tick, delta[i])

  const xAtTick = createTickLookup(knots, evalSegment)
  xAtTick[spatialSpline] = { knots, slopes: d }

  const tickAtX = (x: number, bias: 'earliest' | 'latest' = 'earliest'): number => {
    const edge = resolveBoundaryOrPlateau(knots, x, bias)
    if (edge !== null) return edge

    const i = findStrictSegmentByX(knots, x)
    let lo = knots[i].tick
    let hi = knots[i + 1].tick
    // Preserve the original inverse's tie decisions. Even a one-ULP
    // difference at a midpoint can select the other final bracket.
    for (let iter = 0; iter < 28; iter++) {
      const mid = (lo + hi) * 0.5
      const u = (mid - knots[i].tick) / h[i]
      if (evalSignedHermite(knots[i].x, knots[i + 1].x, h[i], d[i], d[i + 1], u) < x) {
        lo = mid
      } else {
        hi = mid
      }
    }
    return (lo + hi) * 0.5
  }

  return { knots, xAtTick, tickAtX }
}

export interface TimeScrollCameraInput {
  readonly exactCamera: ScrollCamera
  readonly alignment: readonly AlignmentPoint[]
  readonly durationSec: number
  readonly globalDelayMs?: number
  readonly scaleAtTimeSec: (timeSec: number) => number
  /** Maximum allowed screen-pixel drift between exact note attack and the fixed playhead line. Defaults to FIXED_PLAYHEAD_MAX_DRIFT_PX (9.5px). */
  readonly maxDriftPx?: number
  /** Time-domain smoothing horizon in seconds. Defaults to 0.85s. */
  readonly tauSec?: number
}

export interface TimeScrollCamera {
  readonly durationSec: number
  readonly dt: number
  cameraXAtTime(timeSec: number): number
}

/**
 * Maximum allowed screen-pixel horizontal drift between exact note attacks and the strictly fixed
 * blue playhead hairline (~half a notehead width at 1080p). Visually nailed to the fixed blue line
 * while giving the real-time-domain smoother enough freedom to filter notation-spacing spikes,
 * accidentals, barlines, and micro-rubato jitter.
 */
export const FIXED_PLAYHEAD_MAX_DRIFT_PX = 9.5
const SAFE_DRIFT_FRACTION = 0.88
const CERTIFIED_DRIFT_FRACTION = 0.985
// Allow an unseen overview-to-focus cut, but cap only that allowance at
// the directed scale ceiling. An observed peak always retains its headroom.
const DIRECTED_SCALE_CEILING = 0.06
const PEAK_SCALE_FACTOR = 1.8
const scaleEnvelope = (local: number, peak: number) =>
  Math.max(peak * PEAK_SCALE_FACTOR, Math.min(DIRECTED_SCALE_CEILING, local * 8))

/**
 * Real-time-domain constrained smooth score camera for a strictly fixed blue playhead, built by solving:
 *   min_c 0.5 * ||c - e||^2 + 0.5 * lambda * ||D2 c||^2
 *   s.t.  L_i <= c_i <= U_i,  c_0 <= c_1 <= ... <= c_{N-1}
 * on a uniform time grid via banded LDLᵀ, using consensus ADMM + PAVA for active constraints,
 * followed by monotone PCHIP with shared tangents at refined cells.
 * The performance target for a 28-minute movement is < 30 ms median solve latency.
 *
 * The solved camera (dt > 0) has exact endpoints (C(0) = E(0), C(T) = E(T))
 * and stateless random access. Velocity is continuous (C¹) wherever
 * the alignment and exact camera are C¹, as with createPchipScrollCamera.
 * If refinement exhausts its knot budget, an exact bridge preserves only
 * C⁰ at a kink in a createLinearScrollCamera reference.
 *
 * Motion is non-decreasing even between adjacent Float64 timestamps when
 * coordinate rounding and spatially amplified timeToTick rounding each
 * stay within 1% of maxDriftPx at the maximum scale. This covers
 * solved cameras (including the scale envelope) and positive-budget
 * fallbacks for knots.length <= 2 or grid spacing dt < 1e-9 seconds.
 * Beyond this precision limit, or with zero drift budget, the fallback
 * (dt === 0) calls exactCamera.xAtTick(timeToTick(...)) directly for
 * zero pixel drift. It inherits any signed Hermite rounding jitter.
 *
 * Continuous screen drift is <= maxDriftPx whenever each cell's sampled
 * scale envelope bounds scaleAtTimeSec(t) throughout that cell. It uses
 * grid boundaries and any probed 60 Hz frames and CameraKnot onsets.
 * Grouped holds, glides and cells that safely skip probes allow the larger of
 * 8× the local sampled scale (capped at 0.06) and 1.8× the observed grid peak.
 *
 * This covers constant scales, monotone zoom glides from staffMotion.ts
 * and piecewise-constant cuts within that envelope whose plateaus span
 * a grid node, 60 Hz frame or CameraKnot. For non-monotone pulses peaking
 * strictly between samples, the bound applies at the sampled envelope.
 */
export function createTimeScrollCamera(input: TimeScrollCameraInput): TimeScrollCamera {
  const { exactCamera, alignment, scaleAtTimeSec } = input
  const durationSec = Number.isFinite(input.durationSec) ? Math.max(0, input.durationSec) : 0
  const globalDelaySec = Number.isFinite(input.globalDelayMs)
    ? (input.globalDelayMs as number) / 1000
    : 0
  const maxDriftPx =
    input.maxDriftPx === undefined
      ? FIXED_PLAYHEAD_MAX_DRIFT_PX
      : Number.isFinite(input.maxDriftPx)
        ? input.maxDriftPx
        : 0
  const tauSec =
    Number.isFinite(input.tauSec) && (input.tauSec as number) > 0 ? (input.tauSec as number) : 0.85
  const alignmentPts = alignment as AlignmentPoint[]
  const scale = (t: number) => {
    const value = scaleAtTimeSec(t)
    return Number.isFinite(value) ? Math.max(1e-4, value) : 1e-4
  }
  const exact = (t: number) => exactCamera.xAtTick(
    alignmentPts.length < 2 ? 0 : timeToTick(Math.max(0, t + globalDelaySec), alignmentPts)
  )
  const exactFallback = (mode: 'exact' | 'monotone' = 'exact'): TimeScrollCamera => {
    const table = mode === 'monotone' ? createAlignmentTable(alignmentPts, globalDelaySec, 1) : null
    return {
      durationSec,
      dt: 0,
      cameraXAtTime(t) {
        const time = Number.isFinite(t) ? Math.max(0, Math.min(durationSec, t)) : 0
        return table ? exactCamera.xAtTick(table.monotoneTickInCell(0, time)) : exact(time)
      },
    }
  }

  // Exact uniform grid spacing avoids non-uniform or zero-width final segments under IEEE-754 rounding.
  const targetDt = Math.max(0.02, Math.min(0.03, durationSec / 60000))
  const steps = Math.max(1, Math.round(durationSec / targetDt))
  const dt = durationSec / steps
  // Aim for 5,000 plan samples on holds and glides, at most 12 cells
  // (360 ms) apart. Only the time grid determines the stride.
  const targetSamples = 5000
  const stride = Math.min(12, Math.ceil(steps / targetSamples))
  if (alignment.length < 2 || maxDriftPx <= 0) return exactFallback()
  const rawKnots = exactCamera.knots
  let maxDxPerTick = 0
  for (let k = 0; k + 1 < rawKnots.length; k++) {
    const dq = rawKnots[k + 1].tick - rawKnots[k].tick
    if (dq > 0) maxDxPerTick = Math.max(maxDxPerTick, (rawKnots[k + 1].x - rawKnots[k].x) / dq)
  }
  const maxTick = Math.max(Math.abs(alignment[0].tick), Math.abs(alignment[alignment.length - 1].tick))
  const withinPrecision = (maxAbsX: number, maxScale: number) => {
    // Allow 8 EPSILON of Hermite tick rounding and up to 3× the secant slope for PCHIP.
    const precisionUnits = Math.max(maxAbsX, 24 * maxTick * maxDxPerTick)
    const ulpPx = Number.EPSILON * precisionUnits * maxScale
    return Number.isFinite(ulpPx) && ulpPx <= 0.01 * maxDriftPx
  }
  if (dt < 1e-9 || rawKnots.length <= 2) {
    // A linear alignment already uses the same arithmetic on both paths.
    if (alignment.length === 2) return exactFallback()
    const maxAbsX = Math.max(Math.abs(exact(0)), Math.abs(exact(durationSec)))
    let maxScale = scale(durationSec)
    for (let i = 0; i < steps; i += stride) maxScale = Math.max(maxScale, scale(i * dt))
    return exactFallback(withinPrecision(maxAbsX, maxScale) ? 'monotone' : 'exact')
  }
  const N = steps + 1

  // Record both segment indices at each left boundary. Refinement may
  // revisit cells and bisect them in any order without moving a cursor.
  const table = createAlignmentTable(alignmentPts, globalDelaySec, N)
  const lookup = (exactCamera.xAtTick as TickLookup)[segmentLookup]?.(steps)
  const gridX = lookup?.gridX ?? ((_i: number, tick: number) => exactCamera.xAtTick(tick))
  const xInCell = lookup?.xInCell ?? gridX
  const exactInCell = (i: number, t: number) => xInCell(i, table.tickInCell(i, t))
  const exactMono = (i: number, t: number) => xInCell(i, table.monotoneTickInCell(i, t))
  // Reuse the exact grid ticks across the probe and refinement passes.
  const gridTicks = new Float64Array(N)
  for (let i = 0; i <= steps; i++) {
    const t = i === steps ? durationSec : i * dt
    gridTicks[i] = table.gridTick(i, Math.max(0, t + globalDelaySec))
  }
  // tickToTime returns the upper bracket after 32 bisections. Its tick
  // error grows with the segment span, even at a fixed grid spacing.
  let maxSegmentTicks = 0
  for (let i = 1; i < alignmentPts.length; i++) {
    maxSegmentTicks = Math.max(maxSegmentTicks, alignmentPts[i].tick - alignmentPts[i - 1].tick)
  }
  const tickMargin = Math.max(1, maxSegmentTicks * 1e-7)
  const cellKnots = () => createCellKnotCursor(
    exactCamera.knots, table, gridTicks, tickMargin
  )

  const e = new Float64Array(N)
  const s = new Float64Array(N)
  const cellScale = new Float64Array(steps)
  e[0] = gridX(0, gridTicks[0])
  // A rounded Hermite value on a plateau can exceed the true endpoint by one ULP.
  const terminal = exactCamera.xAtTick(gridTicks[steps])
  const maxAbsX = Math.max(Math.abs(e[0]), Math.abs(terminal))
  // Bound the ADMM penalty product before assembling the grid.
  if (!Number.isFinite(4000 * maxAbsX)) return exactFallback()
  const ceiling = terminal >= e[0] ? terminal : Infinity
  for (let i = 1; i < steps; i++) {
    const ex = gridX(i, gridTicks[i])
    e[i] = Number.isFinite(ex) ? Math.min(ceiling, Math.max(e[i - 1], ex)) : e[i - 1]
  }
  e[steps] = Math.max(e[steps - 1], terminal)

  const groupHold = stride > 1
  const tauRatio = tauSec / dt
  const horizon = Math.ceil(tauRatio)
  // A targeted probe can revisit a stride boundary or share one with
  // the next cell. Zero denotes an unsampled scale.
  const gridScales = new Float64Array(N)
  const gridScale = (i: number) => gridScales[i] ||= scale(i === steps ? durationSec : i * dt)
  const GROUPED = 1
  const PROBED = 2
  const covered = new Uint8Array(steps)
  let grouped = false
  let leftScale = gridScale(0)
  let maxScale = leftScale
  for (let i = 0; i < steps;) {
    const end = Math.min(i + stride, steps)
    const rightScale = gridScale(end)
    maxScale = Math.max(maxScale, rightScale)
    const peak = Math.max(leftScale, rightScale)
    // A glide at the director's 0.45/s log-zoom limit changes by <20% in 360 ms.
    if (groupHold && end > i + 1 && peak < 1.2 * Math.min(rightScale, leftScale)) {
      // A slow hold can afford targeted probes. Charging the full envelope
      // there can force the camera to follow small spacing oscillations.
      // Estimate travel per stride over the local smoothing horizon so one
      // short jump or pause doesn't switch the sampling strategy.
      const lo = Math.max(0, i - horizon)
      const hi = Math.min(steps, end + horizon)
      const travelPx = (e[hi] - e[lo]) * peak * (end - i) / (hi - lo)
      const useEnvelope = rightScale !== leftScale || travelPx > maxDriftPx || stride === 12 // Avoid extra hold probes at the stride cap.
      grouped ||= useEnvelope
      for (let k = i; k < end; k++) {
        cellScale[k] = peak
        covered[k] = useEnvelope ? GROUPED : 0
      }
    } else {
      for (let k = i; k < end; k++) {
        const nextScale = k + 1 === end ? rightScale : gridScale(k + 1)
        cellScale[k] = Math.max(leftScale, nextScale)
        maxScale = Math.max(maxScale, nextScale)
        leftScale = nextScale
      }
    }
    leftScale = rightScale
    i = end
  }
  if (grouped) {
    // Charge the entire envelope to the solve *and* the spline certificate.
    // This costs smoothing latitude but avoids trusting unsampled scales.
    for (let i = 0; i < steps; i++) {
      if (covered[i]) cellScale[i] = scaleEnvelope(cellScale[i], maxScale)
    }
  }
  s[0] = cellScale[0]
  for (let i = 1; i < steps; i++) s[i] = Math.max(cellScale[i - 1], cellScale[i])
  s[steps] = cellScale[steps - 1]
  const solveScale = grouped ? scaleEnvelope(maxScale, maxScale) : maxScale
  if (!withinPrecision(maxAbsX, solveScale)) return exactFallback()

  let grid = solveWithHeaders(e, s, maxDriftPx, tauRatio)
  const probeThreshold = CERTIFIED_DRIFT_FRACTION * maxDriftPx
  const safeDrift = SAFE_DRIFT_FRACTION * maxDriftPx
  // A tighter solve or a higher observed peak can invalidate an earlier
  // quiet-cell check. Only cells that actually need probing sample the scale.
  while (true) {
    const prevMaxScale = maxScale
    const { c } = grid
    const knotsInCell = cellKnots()
    let needsSolve = false
    const tighten = (i: number, bound: number) => {
      if (bound <= cellScale[i]) return
      cellScale[i] = bound
      // Keep both constraints for any later solve. Refinement alone
      // suffices if the current endpoints are still feasible.
      s[i] = Math.max(s[i], bound)
      s[i + 1] = Math.max(s[i + 1], bound)
      const endpointError = Math.max(Math.abs(c[i] - e[i]), Math.abs(c[i + 1] - e[i + 1]))
      if (endpointError * bound > safeDrift) needsSolve = true
    }
    for (let i = 0; i < steps; i++) {
      if (covered[i]) continue
      const maxCellErrWorld = Math.max(c[i + 1] - e[i], e[i + 1] - c[i])
      if (maxCellErrWorld * scaleEnvelope(cellScale[i], maxScale) <= probeThreshold) continue
      const a = i * dt
      const b = i + 1 === steps ? durationSec : (i + 1) * dt
      // Include any interior grid points skipped when sampling a hold.
      let bound = Math.max(cellScale[i], gridScale(i), gridScale(i + 1))
      // Compare in seconds so rounding cannot skip a frame one ULP inside the cell.
      for (let frame = Math.floor(a * 60); frame / 60 < b; frame++) {
        const t = frame / 60
        if (t > a) bound = Math.max(bound, scale(t))
      }
      const times = knotsInCell(i, a, b)
      for (let j = 0; j < times.length; j++) bound = Math.max(bound, scale(times[j]))
      covered[i] = PROBED
      maxScale = Math.max(maxScale, bound)
      tighten(i, bound)
    }
    if (maxScale > prevMaxScale) {
      // The local part of each grouped envelope is already included.
      // Only raise its peak allowance, without compounding the local factor.
      const peakBound = grouped ? PEAK_SCALE_FACTOR * maxScale : maxScale
      if (!withinPrecision(maxAbsX, peakBound)) return exactFallback()
      if (grouped) {
        for (let i = 0; i < steps; i++) {
          if (covered[i] === GROUPED) tighten(i, peakBound)
        }
      }
    }
    if (!needsSolve && maxScale === prevMaxScale) break
    if (needsSolve) grid = solveWithHeaders(e, s, maxDriftPx, tauRatio)
  }
  const spline = (exactCamera.xAtTick as TickLookup)[spatialSpline]
  const certifyCubic = spline
    ? cubicCertificate(spline, gridTicks, table)
    : undefined
  return refineTimeCamera(
    grid.c, e, cellScale, grid.headerCells, cellKnots(), exactInCell, exactMono, durationSec, dt, maxDriftPx, certifyCubic
  ) ?? exactFallback('monotone')
}

// Each pass owns a cursor. Only invert ticks in inspected cells.
// Keep the lower bound inclusive so a hold spanning cells contributes
// both its start and its end, even with a playback delay.
function createCellKnotCursor(
  knots: readonly CameraKnot[], { alignment, delay, invertTick }: ReturnType<typeof createAlignmentTable>,
  gridTicks: Float64Array, tickMargin: number
) {
  let knotIdx = 0
  let alignmentIdx = 0
  let holdEnd = 0
  // Consumed before the cursor advances to the next cell.
  const times: number[] = []
  return (i: number, a: number, b: number) => {
    // Forward and inverse PCHIP rounding can straddle a grid boundary.
    // Use ticks only as a broad filter. Strict audio times decide membership.
    const loTick = gridTicks[i] - tickMargin
    const hiTick = gridTicks[i + 1] + tickMargin
    times.length = 0
    while (knotIdx > 0 && knots[knotIdx - 1].tick >= loTick) knotIdx--
    while (knotIdx < knots.length && knots[knotIdx].tick < loTick) knotIdx++
    for (let k = knotIdx; k < knots.length && knots[k].tick <= hiTick; k++) {
      const tick = knots[k].tick
      // Refinement can revisit a previous cell after lowering a tangent.
      while (alignmentIdx > 0 && alignment[alignmentIdx - 1].tick >= tick) alignmentIdx--
      while (alignmentIdx < alignment.length && alignment[alignmentIdx].tick < tick) alignmentIdx++
      if (alignment[alignmentIdx]?.tick === tick) {
        const start = alignment[alignmentIdx].timeSec - delay
        if (a < start && start < b) times.push(start)
        if (alignment[holdEnd].tick !== tick) holdEnd = alignmentIdx
        while (alignment[holdEnd + 1]?.tick === tick) holdEnd++
        const end = alignment[holdEnd].timeSec - delay
        if (holdEnd !== alignmentIdx && a < end && end < b) times.push(end)
      } else {
        const t = invertTick(tick, alignmentIdx - 1) - delay
        if (a < t && t < b) times.push(t)
      }
    }
    return times
  }
}

// Derivative in the original units at normalized position u.
function cubicDerivative(secant: number, left: number, right: number, u: number) {
  return left + u * (2 * (3 * secant - 2 * left - right) + 3 * u * (left + right - 2 * secant))
}

// A control outside the corridor needn't mean the curve leaves it.
// Subdivide the difference polynomial at its midpoint (de Casteljau).
function withinCubicBounds(a: number, b: number, c: number, d: number, budget: number, depth: number): boolean {
  if (Math.max(Math.abs(b), Math.abs(c)) < budget) return true
  if (!depth) return false
  const ab = (a + b) / 2
  const bc = (b + c) / 2
  const cd = (c + d) / 2
  const left = (ab + bc) / 2
  const right = (bc + cd) / 2
  const mid = (left + right) / 2
  return Math.abs(mid) < budget &&
    withinCubicBounds(a, ab, left, mid, budget, depth - 1) &&
    withinCubicBounds(mid, right, cd, d, budget, depth - 1)
}

function createAlignmentTable(alignment: AlignmentPoint[], delay: number, gridSize: number) {
  // Mirror tickMapper's PCHIP, including holds and the two-point linear case.
  const widths = new Float64Array(alignment.length - 1)
  const rates = new Float64Array(widths.length)
  for (let j = 0; j < widths.length; j++) {
    const dt = alignment[j + 1].timeSec - alignment[j].timeSec
    const dq = alignment[j + 1].tick - alignment[j].tick
    widths[j] = dt > 1e-6 ? dt : 0
    rates[j] = dt > 1e-6 && dq > 0 ? dq / dt : 0
  }
  const tangents = computePchipSlopes(widths, rates)
  const segments = new Uint32Array(gridSize)
  const last = alignment.length - 1
  function advance(i: number, time: number) {
    while (i + 1 < last && alignment[i + 1].timeSec <= time) i++
    return i
  }

  // Keep the operation order of timeToTick, including its signed Hermite
  // basis. A single ULP in tick space can cross a camera knot.
  function tickAt(time: number, i: number) {
    if (time <= alignment[0].timeSec) return alignment[0].tick
    if (time >= alignment[last].timeSec) return alignment[last].tick
    const a = alignment[i]
    const b = alignment[i + 1]
    const h = widths[i]
    if (time === a.timeSec || !h || b.tick <= a.tick) return a.tick
    const ratio = (time - a.timeSec) / h
    if (last === 1) return a.tick + ratio * (b.tick - a.tick)
    return evalSignedHermite(a.tick, b.tick, h, tangents[i], tangents[i + 1], ratio)
  }
  let cursor = 0
  function gridTick(cell: number, time: number) {
    cursor = advance(cursor, time)
    segments[cell] = cursor
    return tickAt(time, cursor)
  }
  function tickInCell(cell: number, t: number) {
    const time = Math.max(0, t + delay)
    return tickAt(time, advance(segments[cell], time))
  }
  function invertTick(tick: number, i: number) {
    if (i < 0) return alignment[0].timeSec
    if (i >= last) return alignment[last].timeSec
    const a = alignment[i]
    const b = alignment[i + 1]
    const span = b.tick - a.tick
    const target = tick - a.tick
    if (last === 1) return a.timeSec + (target / span) * (b.timeSec - a.timeSec)
    const h = widths[i]
    if (!h) return a.timeSec
    // Safeguarded Newton in local coordinates retains small offsets late
    // in a movement. Predict the 32-bit subdivision containing the root.
    const l = h * tangents[i]
    const r = h * tangents[i + 1]
    const quadratic = 3 * span - 2 * l - r
    const cubic = l + r - 2 * span
    let lower = 0
    let upper = 1
    let u = target / span
    for (let step = 0; step < 5; step++) {
      const error = u * (l + u * (quadratic + u * cubic)) - target
      const speed = l + u * (2 * quadratic + 3 * u * cubic)
      if (!(speed > 0) || error === 0) break
      if (error < 0) lower = u
      else upper = u
      const next = u - error / speed
      if (next === u) break
      u = lower < next && next < upper ? next : (lower + upper) / 2
    }
    // Scale cuts and header tangents depend on tickMapper's exact upper
    // bound. Replay just its rounded midpoints, then check both endpoints.
    const path = Math.ceil(u * 2 ** 32) - 1
    let lo = a.timeSec
    let hi = b.timeSec
    for (let bit = 31; bit >= 0; bit--) {
      const mid = (lo + hi) * 0.5
      if ((path >>> bit) & 1) lo = mid
      else hi = mid
    }
    if (tickAt(lo, i) < tick && tickAt(hi, i) >= tick) return hi
    // Nearly flat tangents or rounding can put the root in another bin.
    lo = a.timeSec
    hi = b.timeSec
    for (let step = 0; step < 32; step++) {
      const mid = (lo + hi) * 0.5
      if (tickAt(mid, i) < tick) lo = mid
      else hi = mid
    }
    return hi
  }
  // At playback a signed Hermite sum can go backwards between adjacent
  // timestamps. Evaluate the same alignment cubic with ordered controls.
  function monotoneTickInCell(cell: number, t: number) {
    const time = Math.max(0, t + delay)
    const i = advance(segments[cell], time)
    if (last === 1 || !rates[i]) return tickAt(time, i)
    const a = alignment[i]
    const b = alignment[i + 1]
    return evalPchipSegment(a.tick, b.tick, a.timeSec, b.timeSec, tangents[i], tangents[i + 1], time, rates[i])
  }
  return { alignment, widths, rates, tangents, delay, gridTick, tickInCell, monotoneTickInCell, invertTick }
}

function cubicCertificate(
  { knots, slopes }: NonNullable<TickLookup[typeof spatialSpline]>,
  ticks: Float64Array, { alignment, widths, rates, tangents, delay, tickInCell }: ReturnType<typeof createAlignmentTable>
) {
  let segment = 0
  let k = 0
  function check(
    a: number, b: number, start: number, end: number,
    y0: number, y1: number, slope0: number, slope1: number, limit: number
  ) {
    if (!(a < b) || a < knots[0].tick || b > knots[knots.length - 1].tick) return false
    const t0 = start + delay
    const t1 = end + delay
    while (segment > 0 && alignment[segment].timeSec > t0) segment--
    while (segment + 1 < rates.length && alignment[segment + 1].timeSec <= t0) segment++
    const origin = alignment[segment].timeSec
    const rate = rates[segment]
    if (t0 < 0 || t0 < origin || t1 > alignment[segment + 1].timeSec || !(rate > 0)) return false

    const seconds = end - start
    const span = b - a
    const l = tangents[segment]
    const r = tangents[segment + 1]
    const dq0 = cubicDerivative(rate, l, r, (t0 - origin) / widths[segment]) * seconds
    const dq1 = cubicDerivative(rate, l, r, (t1 - origin) / widths[segment]) * seconds
    // The tick cubic minus its chord has zero endpoint controls. The
    // interior Bernstein weights sum to 3u(1-u) <= 3/4.
    const roundoff = 32 * Number.EPSILON * (
      Math.max(Math.abs(alignment[segment].tick), Math.abs(alignment[segment + 1].tick)) +
      (end + Math.abs(delay)) * 3 * rate
    )
    const deltaQ = 0.75 * Math.max(Math.abs(dq0 - span) / 3, Math.abs(dq1 - span) / 3) + roundoff

    while (k > 0 && knots[k].tick > a) k--
    while (knots[k + 1].tick <= a) k++
    // The exact and linearized ticks can straddle a knot. Bound X' over
    // every piece they can traverse using its quadratic Bézier controls.
    let maxXSlope = 0
    for (let j = k; knots[j].tick < b; j++) {
      const speed = (knots[j + 1].x - knots[j].x) / (knots[j + 1].tick - knots[j].tick)
      maxXSlope = Math.max(maxXSlope, speed, slopes[j], slopes[j + 1], 3 * speed - slopes[j] - slopes[j + 1])
    }
    const budget = limit * 0.999 - maxXSlope * deltaQ
    const d0 = slope0 * seconds / span
    const d1 = slope1 * seconds / span
    let left = a
    let y = y0
    let dy = d0
    for (let j = k; ; j++) {
      const p = knots[j]
      const q = knots[j + 1]
      const right = Math.min(b, q.tick)
      const width = q.tick - p.tick
      const dx = q.x - p.x
      const speed = dx / width
      const u = (left - p.tick) / width
      const v = (right - p.tick) / width
      const x = evalPchipSegment(p.x, q.x, p.tick, q.tick, slopes[j], slopes[j + 1], left, speed)
      const nextX = evalPchipSegment(p.x, q.x, p.tick, q.tick, slopes[j], slopes[j + 1], right, speed)
      const nextY = right === b ? y1 : evalMonotoneHermite(y0, y1, a, b, d0, d1, right)
      const nextDy = right === b ? d1 : cubicDerivative((y1 - y0) / span, d0, d1, (right - a) / span)
      const h = (right - left) / 3
      // The difference stays in the convex hull of its four Bézier controls.
      const startError = y - x
      const endError = nextY - nextX
      if (!(Math.max(Math.abs(startError), Math.abs(endError)) < budget)) return false
      const leftControl = startError + h * (dy - cubicDerivative(speed, slopes[j], slopes[j + 1], u))
      const rightControl = endError - h * (nextDy - cubicDerivative(speed, slopes[j], slopes[j + 1], v))
      if (!withinCubicBounds(startError, leftControl, rightControl, endError, budget, 4)) return false
      if (right === b) return true
      left = right
      y = nextY
      dy = nextDy
    }
  }

  return { ticks, check, tickInCell }
}

function solveWithHeaders(e: Float64Array, s: Float64Array, maxDriftPx: number, tauRatio: number) {
  const N = e.length
  const steps = N - 1
  // If a step exceeds both neighbours even after moving all four samples
  // within their drift bounds, a smooth spline cannot absorb the jump.
  // Anchor either side of that header so its curvature doesn't spread
  // into otherwise smooth passages several seconds away.
  const headerCells = new Set<number>()
  let start = 0
  let c: Float64Array | undefined
  for (let i = 1; i < steps - 1; i++) {
    const neighbour = Math.max(e[i] - e[i - 1], e[i + 2] - e[i + 1])
    const minScale = Math.min(s[i - 1], s[i], s[i + 1], s[i + 2])
    if ((e[i + 1] - e[i] - neighbour) * minScale <= 4 * maxDriftPx) continue
    headerCells.add(i)
    c ??= new Float64Array(N)
    const end = i + 1
    c.set(smoothTimeGrid(e.subarray(start, end), s.subarray(start, end), maxDriftPx, tauRatio), start)
    start = end
  }
  if (c) {
    c.set(smoothTimeGrid(e.subarray(start), s.subarray(start), maxDriftPx, tauRatio), start)
  } else {
    c = smoothTimeGrid(e, s, maxDriftPx, tauRatio)
  }
  return { c, headerCells }
}

// Banded LDLᵀ of (1 + 2*rho) I + lambda D2ᵀD2. Both endpoints are
// fixed, so only the interior rows participate in the triangular solves.
function factorTimeGrid(
  invPivot: Float64Array, l1: Float64Array, l2: Float64Array, lambda: number, rho: number
): void {
  const last = invPivot.length - 2
  l1[0] = l2[0] = 0
  let prevSub = 0
  let checkpoint = 0
  for (let i = 1; i <= last; i++) {
    // Each adjacent interior second difference adds one to the diagonal.
    const weight = 4 + (i > 1 ? 1 : 0) + (i < last ? 1 : 0)
    const diag = 1 + 2 * rho + weight * lambda
      - l1[i - 1] * prevSub - (i > 2 ? l2[i - 2] * lambda : 0)
    const inv = 1 / Math.max(1e-12, diag)
    const sub = -4 * lambda - l1[i - 1] * lambda
    invPivot[i] = inv
    l1[i] = i < last ? sub * inv : 0
    l2[i] = i + 1 < last ? lambda * inv : 0
    prevSub = sub

    // Interior rows have constant coefficients. In binary64 the recurrence
    // often reaches an exact fixed point or short cycle. Compare the full
    // state at exponentially spaced checkpoints, never an approximate fit.
    if (i >= last - 2) continue
    if ((i & (i - 1)) === 0) {
      checkpoint = i
    } else if (l1[i] === l1[checkpoint] && l1[i - 1] === l1[checkpoint - 1] &&
               l2[i] === l2[checkpoint] && l2[i - 1] === l2[checkpoint - 1]) {
      // Copy whole repetitions, doubling the filled range each time.
      // The last two rows have different boundary conditions.
      while (i < last - 2) {
        const count = Math.min(i - checkpoint, last - 2 - i)
        invPivot.copyWithin(i + 1, checkpoint + 1, checkpoint + 1 + count)
        l1.copyWithin(i + 1, checkpoint + 1, checkpoint + 1 + count)
        l2.copyWithin(i + 1, checkpoint + 1, checkpoint + 1 + count)
        i += count
      }
      prevSub = -4 * lambda - l1[i - 1] * lambda
    }
  }
}

// Each forward sweep assembles its right-hand side in place. Both
// systems have zero endpoint displacements and the same backward sweep.
function backSubstituteTimeGrid(
  c: Float64Array, invPivot: Float64Array, l1: Float64Array, l2: Float64Array
): void {
  let near = 0
  let far = 0
  for (let i = c.length - 2; i > 0; i--) {
    const x = c[i] * invPivot[i] - l2[i] * far - l1[i] * near
    c[i] = x
    far = near
    near = x
  }
}

function smoothTimeGrid(
  e: Float64Array,
  s: Float64Array,
  maxDriftPx: number,
  tauRatio: number
): Float64Array {
  const N = e.length
  const steps = N - 1
  // An affine grid already minimizes both terms. Allow for roundoff in
  // the two PCHIP evaluations. It still goes through drift refinement.
  const increment = (e[steps] - e[0]) / steps
  const roundoff = 8 * Number.EPSILON * Math.max(1, Math.abs(e[0]), Math.abs(e[steps]))
  let affine = true
  for (let i = 1; i < steps; i++) {
    if (Math.abs(e[i] - (e[0] + i * increment)) > roundoff) {
      affine = false
      break
    }
  }
  if (affine) return e

  const lambda = Math.min(1e12, tauRatio ** 4)
  const safeDrift = SAFE_DRIFT_FRACTION * maxDriftPx
  const invPivot = new Float64Array(N)
  const l1 = new Float64Array(N)
  const l2 = new Float64Array(N)
  const c = new Float64Array(N)

  // First solve with only the endpoints fixed. For interior second-difference
  // matrix B and curvature q = D2 c, stationarity gives c = e - lambda B q,
  // hence (I + lambda B²) q = D2 e. Working in differences avoids amplifying
  // large score offsets. If feasible, this is also the constrained optimum.
  factorTimeGrid(invPivot, l1, l2, lambda, 0)
  for (let i = 1; i < steps; i++) {
    const rhs = (e[i + 1] - e[i]) - (e[i] - e[i - 1])
    c[i] = rhs - (i > 1 ? l2[i - 2] * c[i - 2] : 0) - l1[i - 1] * c[i - 1]
  }
  backSubstituteTimeGrid(c, invPivot, l1, l2)
  let prev = 0
  let feasible = true
  c[0] = e[0]
  for (let i = 1; i < steps; i++) {
    const q = c[i]
    const x = e[i] - lambda * (prev - 2 * q + c[i + 1])
    if (!Number.isFinite(x)) return e
    if (x < c[i - 1] || x > e[steps] || Math.abs(x - e[i]) * s[i] > safeDrift) feasible = false
    c[i] = x
    prev = q
  }
  c[steps] = e[steps]
  if (feasible) return c

  // Refinement certifies inter-sample travel. Charging half a cell here
  // would clip smooth motion at high speeds even when drift is small.
  const L = new Float64Array(N)
  const U = new Float64Array(N)
  L[0] = U[0] = e[0]
  L[steps] = U[steps] = e[steps]
  for (let i = 1; i < steps; i++) {
    L[i] = Math.max(L[i - 1], e[i] - safeDrift / s[i])
  }
  for (let i = steps - 1; i > 0; i--) {
    U[i] = Math.min(U[i + 1], e[i] + safeDrift / s[i])
  }

  const pavaCnt = new Int32Array(N)
  // Both bounds are non-decreasing, so clamping preserves the PAVA ordering.
  function projectFeasible(dst: Float64Array) {
    pavaNonDecreasing(c, dst, pavaCnt)
    for (let i = 0; i < N; i++) {
      dst[i] = Math.max(L[i], Math.min(U[i], dst[i]))
    }
  }

  const projected = new Float64Array(N)
  projectFeasible(projected)

  // Only projected samples drive the correction. Leave eight smoothing
  // horizons on either side for the banded solve to relax into the spline.
  let first = 0
  let last = steps
  while (first < N && projected[first] === c[first]) first++
  if (first === N) return c
  while (projected[last] === c[last]) last--
  const padding = Math.max(2, Math.ceil(8 * tauRatio))
  const start = Math.max(0, first - padding)
  const end = Math.min(N, last + padding + 1)
  const size = end - start
  const correction = new Float64Array(size)
  const pivots = invPivot.subarray(start, end)
  const sub1 = l1.subarray(start, end)
  const sub2 = l2.subarray(start, end)
  const rho = Math.max(20, Math.min(4000, Math.sqrt(lambda) * 2.0))
  factorTimeGrid(pivots, sub1, sub2, lambda, rho)

  // Warm-start both splits at the projected spline with zero duals.
  const z1 = projected.subarray(start, end)
  let z2 = new Float64Array(z1)
  const u1 = new Float64Array(size)
  const u2 = new Float64Array(size)
  let nextZ2 = new Float64Array(size)

  const alpha = 1.6
  const oneMinusAlpha = 1 - alpha
  const maxIters = 8
  const checkFrom = 3

  for (let iter = 0; iter < maxIters; iter++) {
    // Subtract the direct spline's stationarity equation. Solve only
    // for the correction, with zero displacement at the two endpoints.
    let near = 0
    let far = 0
    for (let i = 1; i < size - 1; i++) {
      const base = c[i + start]
      const rhs = rho * ((z1[i] - base) - u1[i] + (z2[i] - base) - u2[i])
      const x = rhs - (i > 1 ? sub2[i - 2] * far : 0) - sub1[i - 1] * near
      correction[i] = x
      far = near
      near = x
    }
    backSubstituteTimeGrid(correction, pivots, sub1, sub2)
    // Only the correction feeds the final projection. No further split
    // or dual update is consumed after the last backward sweep.
    if (iter + 1 === maxIters) break

    // Split 1: box projection onto [L, U] + Split 2 input assembly
    let maxStepPx = 0
    const check = iter >= checkFrom
    for (let i = 0; i < size; i++) {
      const ci = c[i + start] + correction[i]
      const prevZ1 = z1[i]
      const scaled = alpha * ci
      const cHat1 = scaled + oneMinusAlpha * prevZ1
      const raw1 = cHat1 + u1[i]
      const clamped1 = Math.max(L[i + start], Math.min(U[i + start], raw1))
      if (check) maxStepPx = Math.max(maxStepPx, Math.abs(s[i + start] * (clamped1 - prevZ1)))
      z1[i] = clamped1
      u1[i] += cHat1 - clamped1

      // Store the PAVA input in the old dual until the projection is done.
      u2[i] += scaled + oneMinusAlpha * z2[i]
    }

    pavaNonDecreasing(u2, nextZ2, pavaCnt)
    let maxRes1Px = 0
    let maxRes2Px = 0
    // Skip residuals once the step alone rules out early convergence.
    const checkResiduals = check && maxStepPx < 0.1
    for (let i = 0; i < size; i++) {
      const next = nextZ2[i]
      u2[i] -= next
      if (checkResiduals) {
        const ci = c[i + start] + correction[i]
        const si = s[i + start]
        maxRes1Px = Math.max(maxRes1Px, Math.abs(si * (ci - z1[i])))
        maxRes2Px = Math.max(maxRes2Px, Math.abs(si * (ci - next)))
        maxStepPx = Math.max(maxStepPx, Math.abs(si * (next - z2[i])))
      }
    }
    const spare = z2
    z2 = nextZ2
    nextZ2 = spare

    // Let even subpixel violations relax before testing convergence.
    // Measure movement of both splits in screen pixels, independent of rho.
    if (checkResiduals && maxRes1Px < 0.1 && maxRes2Px < 0.1 && maxStepPx < 0.1) {
      break
    }
  }

  for (let i = 1; i < size - 1; i++) c[i + start] += correction[i]
  projectFeasible(projected)

  // A hard clamp can concentrate the remaining correction at one knot.
  // Relax the interior rows of (I + lambda D2ᵀD2) in both directions,
  // keeping each update inside the corridor and between its neighbours.
  const invDiag = 1 / (1 + 6 * lambda)
  const passes = 8
  for (let pass = 0; pass < passes; pass++) {
    // Carry the two updated neighbours along each sweep.
    const direction = pass % 2 ? -1 : 1
    let i = direction > 0 ? start + 2 : end - 3
    let prev = projected[i - direction]
    let prev2 = projected[i - 2 * direction]
    for (let count = size - 4; count > 0; count--, i += direction) {
      const next = projected[i + direction]
      const near = prev + next
      const far = prev2 + projected[i + 2 * direction]
      const x = invDiag * e[i] + (lambda * invDiag) * (4 * near - far)
      const left = direction > 0 ? prev : next
      const right = direction > 0 ? next : prev
      prev2 = prev
      prev = Math.max(L[i], left, Math.min(U[i], right, x))
      projected[i] = prev
    }
  }
  return projected
}

function pavaNonDecreasing(
  src: Float64Array,
  dst: Float64Array,
  cntBuf: Int32Array
): void {
  const n = src.length
  // Keep the mean at each block's right edge. Only merged blocks need
  // counts, with their left edges linking to the previous merged block.
  let last = -1
  for (let i = 0; i < n; i++) {
    let mean = src[i]
    let start = i
    while (start > 0 && dst[start - 1] > mean) {
      const prev = start - 1
      const count = prev === last ? cntBuf[prev] : 1
      const length = i + 1 - start
      mean = (dst[prev] * count + mean * length) / (count + length)
      start -= count
      if (prev === last) last = cntBuf[start]
    }
    dst[i] = mean
    if (start < i) {
      cntBuf[start] = last
      cntBuf[i] = i + 1 - start
      last = i
    }
  }
  while (last >= 0) {
    const start = last + 1 - cntBuf[last]
    dst.fill(dst[last], start, last)
    last = cntBuf[start]
  }
}

function refinedSlopes(times: number[], values: number[], left: number, right: number) {
  const m = times.length - 1
  const widths = new Array<number>(m)
  const secants = new Array<number>(m)
  for (let j = 0; j < m; j++) {
    widths[j] = times[j + 1] - times[j]
    const slope = (values[j + 1] - values[j]) / widths[j]
    secants[j] = Number.isFinite(slope) ? slope : 0
  }
  const slopes = computePchipSlopes(widths, secants, true)
  slopes[0] = Math.min(left, 3 * secants[0])
  slopes[m] = Math.min(right, 3 * secants[m - 1])
  // Substituting the grid tangents can raise either end of the spline.
  limitSegmentSlopes(slopes, 0, secants[0])
  limitSegmentSlopes(slopes, m - 1, secants[m - 1])
  return slopes
}

function sampleCubicCell(
  cell: number, anchors: number[], exactInCell: (i: number, t: number) => number, limit: number, available: number,
  cubic: ReturnType<typeof cubicCertificate>, nodeSlopes: Float64Array, c: Float64Array, e: Float64Array,
  project: (t: number, x: number, low: number, high: number, radius: number) => number, margin: number,
  times: number[], values: number[], exact: number[]
) {
  exact.length = 1
  exact[0] = e[cell]
  const right = c[cell + 1]
  for (let j = 1; j < anchors.length; j++) {
    const a = anchors[j - 1]
    const b = anchors[j]
    const x = j === anchors.length - 1 ? e[cell + 1] : exactInCell(cell, b)
    const travel = x - exact[exact.length - 1]
    if (travel < 0) return null
    // Chord error decreases quadratically with subdivision count. Use
    // finer spacing on short spans where projection can consume the slack.
    const parts = Math.max(1, Math.ceil(Math.sqrt(travel / limit) * (travel > 4 * limit ? 1 : 2)))
    if (times.length + parts > available + 2) return null
    // Keep isolated jumps uniform. Cluster samples only where a shared
    // tangent alone would travel over a quarter of the drift allowance.
    const cluster = (j === 1 && nodeSlopes[cell] * (b - a) > limit / 4) ||
      (j === anchors.length - 1 && nodeSlopes[cell + 1] * (b - a) > limit / 4)
    for (let p = 1; p <= parts; p++) {
      const u = p / parts
      const fraction = !cluster ? u : u < 0.5 ? 2 * u * u : 1 - 2 * (1 - u) * (1 - u)
      const t = p === parts ? b : a + (b - a) * fraction
      const sample = p === parts ? x : exactInCell(cell, t)
      const y = j === anchors.length - 1 && p === parts ? right
        : project(t, sample, values[values.length - 1], right, margin)
      if (t <= times[times.length - 1] || y < values[values.length - 1]) return null
      times.push(t)
      values.push(y)
      exact.push(sample)
    }
  }
  const m = times.length - 1
  const slopes = refinedSlopes(times, values, nodeSlopes[cell], nodeSlopes[cell + 1])
  let tick = cubic.ticks[cell]
  const check = (j: number, next: number, l: number, r: number) =>
    cubic.check(tick, next, times[j], times[j + 1], values[j], values[j + 1], l, r, limit)
  for (let j = 0; j < m; j++) {
    const next = cubic.tickInCell(cell, times[j + 1])
    if (Math.max(values[j + 1] - exact[j], exact[j + 1] - values[j]) <= limit) {
      tick = next
      continue
    }
    // Neighbours may lower a shared tangent later. Certify both extremes
    // since the Hermite polynomial is affine in either tangent.
    if (!check(j, next, slopes[j], slopes[j + 1]) ||
        (j === 0 && !check(j, next, 0, slopes[1])) ||
        (j === m - 1 && !check(j, next, slopes[j], 0))) return null
    tick = next
  }
  return { times, values, slopes }
}

/**
 * For two non-decreasing curves on [a,b], the entire difference lies
 * between C(a)-E(b) and C(b)-E(a). Certify the original cubic on smaller
 * rectangles before resorting to a separate spline inside this cell.
 */
function refineTimeCamera(
  c: Float64Array,
  e: Float64Array,
  cellScale: Float64Array,
  headerCells: ReadonlySet<number>,
  cellKnots: (i: number, a: number, b: number) => number[],
  exactInCell: (i: number, t: number) => number,
  exactMono: (i: number, t: number) => number,
  durationSec: number,
  dt: number,
  maxDriftPx: number,
  cubic?: ReturnType<typeof cubicCertificate>
): TimeScrollCamera | null {
  const steps = c.length - 1
  const maxCellKnots = 4096
  const maxTotalExtraKnots = 524_288
  let extraKnots = 0
  // Absent entries use the uniform cubic. Null marks a local exact bridge.
  type RefinedCell = { times: number[], values: number[], slopes: Float64Array }
  const refinedCells = new Map<number, RefinedCell | null>()
  const gridTime = (i: number) => i === steps ? durationSec : i * dt

  const widths = new Float64Array(steps)
  const secants = new Float64Array(steps)
  for (let i = 0; i < steps; i++) {
    widths[i] = gridTime(i + 1) - gridTime(i)
    const slope = (c[i + 1] - c[i]) / widths[i]
    secants[i] = Number.isFinite(slope) ? slope : 0
  }
  // Certification and playback must evaluate the same polynomial, even
  // when either neighbour splits into much narrower segments.
  const nodeSlopes = computePchipSlopes(widths, secants, true)
  const smooth = (i: number, t: number) => evalMonotoneHermite(
    c[i], c[i + 1], gridTime(i), gridTime(i + 1), nodeSlopes[i], nodeSlopes[i + 1], t
  )

  // Subdivide only the rectangles that still overlap a corridor edge.
  // Six levels retain the 64-part resolution without rescanning either half.
  function certifySmooth(
    i: number, limit: number, a: number, x0: number, y0: number,
    b: number, x1: number, y1: number, depth: number
  ): boolean {
    if (Math.max(y1 - x0, x1 - y0) <= limit) return true
    if (!depth) return false
    const mid = (a + b) * 0.5
    const x = exactInCell(i, mid)
    const y = smooth(i, mid)
    return Math.abs(x - y) <= limit &&
      certifySmooth(i, limit, a, x0, y0, mid, x, y, depth - 1) &&
      certifySmooth(i, limit, mid, x, y, b, x1, y1, depth - 1)
  }

  const pending: number[] = []
  const ts: number[] = []
  const exactSamples: number[] = []
  // Both refinement paths allow later reductions to shared tangents.
  // Only a previously accepted smooth neighbour needs rechecking.
  const shareSlopes = (i: number, left: number, right: number) => {
    if (nodeSlopes[i] > left) {
      nodeSlopes[i] = left
      if (i > 0 && !refinedCells.has(i - 1)) pending.push(i - 1)
    }
    nodeSlopes[i + 1] = Math.min(nodeSlopes[i + 1], right)
  }
  for (let next = 0; next < steps || pending.length;) {
    const i = pending.pop() ?? next++
    const limit = CERTIFIED_DRIFT_FRACTION * maxDriftPx / cellScale[i]
    const header = headerCells.has(i)
    if (!header && Math.max(c[i + 1] - e[i], e[i + 1] - c[i]) <= limit) continue

    const a = gridTime(i)
    const b = gridTime(i + 1)
    // Reject an impossible fit before certifying each crossed spline piece.
    const mid = (a + b) * 0.5
    const travel = e[i + 1] - e[i]
    const probeMidpoint = !header && travel > limit
    const midX = probeMidpoint ? exactInCell(i, mid) : 0
    const midY = probeMidpoint ? smooth(i, mid) : 0
    const missesMidpoint = Math.abs(midX - midY) > limit
    if (!header && !missesMidpoint) {
      if (cubic && cubic.check(
        cubic.ticks[i], cubic.ticks[i + 1], a, b, c[i], c[i + 1], nodeSlopes[i], nodeSlopes[i + 1], limit
      )) continue
      if (probeMidpoint) {
        if (certifySmooth(i, limit, a, e[i], c[i], mid, midX, midY, 5) &&
            certifySmooth(i, limit, mid, midX, midY, b, e[i + 1], c[i + 1], 5)) continue
      } else if (certifySmooth(i, limit, a, e[i], c[i], b, e[i + 1], c[i + 1], 6)) continue
    }

    // For steep PCHIP jumps, follow exact progress with bounded end caps.
    // Keep explicit samples for large headers, where those caps would
    // occupy only a tiny fraction of the jump.
    if (cubic && (missesMidpoint || travel > 2 * limit) && travel <= 8 * limit && maxDriftPx >= 0.05) {
      refinedCells.set(i, null)
      continue
    }

    // Seed projection with quarter points and the intervening anchors.
    // Avoid nearly coincident times that force zero tangents at large X.
    ts.length = 1
    ts[0] = a
    const timeTol = 4 * Number.EPSILON * b
    const knots = cellKnots(i, a, b)
    let k = 0
    for (let part = 1; part <= 4; part++) {
      const end = part === 4 ? b : a + (b - a) * part / 4
      while (k < knots.length && knots[k] < end) {
        const anchor = knots[k++]
        if (anchor - ts[ts.length - 1] > timeTol && end - anchor > timeTol) ts.push(anchor)
      }
      ts.push(end)
    }

    const available = Math.min(maxCellKnots, maxTotalExtraKnots - extraKnots)
    // Keep projection close to the certificate to avoid a visible jump
    // when a nearly feasible smooth cell first needs refinement.
    const margin = 0.93 * maxDriftPx / cellScale[i]
    const headerMargin = 0.50 * maxDriftPx / cellScale[i]
    // Header endpoints are exact. Interpolate monotone samples of the
    // jump so rounding in timeToTick cannot reverse adjacent timestamps.
    const project = (t: number, x: number, low: number, high: number, radius = margin) => {
      const y = header || radius === 0 ? x : Math.max(x - radius, Math.min(x + radius, smooth(i, t)))
      return Math.max(low, Math.min(high, y))
    }
    // Shorter intervals tighten the tick chord bound under rubato.
    // Certify a projected PCHIP before resorting to rectangle bisection.
    const times = [a]
    const values = [c[i]]
    if (cubic && ts.length - 2 <= available) {
      // A header can straddle two cells. Follow the exact jump in both
      // when even the average quarter-cell travel exceeds two corridors.
      const coarse = sampleCubicCell(
        i, ts, exactInCell, limit, available, cubic, nodeSlopes, c, e, project,
        travel > 8 * limit ? 0 : margin, times, values, exactSamples
      )
      if (coarse) {
        extraKnots += coarse.times.length - 2
        shareSlopes(i, coarse.slopes[0], coarse.slopes[coarse.slopes.length - 1])
        refinedCells.set(i, coarse)
        continue
      }
      // Reuse the candidate's storage for the bisected spline.
      times.length = values.length = 1
    }
    // Reserve the interior samples before counting any bisections.
    let interiorKnots = ts.length - 2
    const split = (l: number, xl: number, yl: number, r: number, xr: number, yr: number): boolean => {
      if (Math.max(xr - xl, yr - xl, xr - yl) <= limit) return true
      const t = (l + r) / 2
      // A sub-microsecond alignment step may jump between consecutive
      // binary64 times. Both endpoints are bounded, with no query between.
      if (!(l < t && t < r)) return true
      if (++interiorKnots > available) return false
      const x = exactInCell(i, t)
      const y = project(t, x, yl, yr, xr - xl > 2 * limit ? headerMargin : margin)
      if (!split(l, xl, yl, t, x, y)) return false
      times.push(t)
      values.push(y)
      return split(t, x, y, r, xr, yr)
    }
    let prevX = e[i]
    let prevY = c[i]
    for (let j = 1; j < ts.length && interiorKnots <= available; j++) {
      const t = ts[j]
      const x = t === b ? e[i + 1] : exactInCell(i, t)
      const y = t === b ? c[i + 1] : project(t, x, prevY, c[i + 1])
      if (!split(ts[j - 1], prevX, prevY, t, x, y)) break
      times.push(t)
      values.push(y)
      prevX = x
      prevY = y
    }
    if (interiorKnots > available) {
      if (maxDriftPx < 0.05) return null
      refinedCells.set(i, null)
      // The bridge eases only at its ends. Match its zero endpoint
      // velocities and recheck any previously certified smooth neighbour.
      if (nodeSlopes[i] && i > 0 && !refinedCells.has(i - 1)) pending.push(i - 1)
      if (nodeSlopes[i + 1] && i + 1 < next && !refinedCells.has(i + 1)) pending.push(i + 1)
      nodeSlopes[i] = nodeSlopes[i + 1] = 0
      continue
    }
    extraKnots += interiorKnots

    const slopes = refinedSlopes(times, values, nodeSlopes[i], nodeSlopes[i + 1])
    shareSlopes(i, slopes[0], slopes[slopes.length - 1])
    refinedCells.set(i, { times, values, slopes })
  }
  // Both adjacent cells have now contributed their monotonicity limits.
  for (const [i, cell] of refinedCells) {
    if (!cell) continue
    cell.slopes[0] = nodeSlopes[i]
    cell.slopes[cell.slopes.length - 1] = nodeSlopes[i + 1]
  }

  const invDt = 1 / dt
  return {
    durationSec,
    dt,
    cameraXAtTime(t: number): number {
      if (!Number.isFinite(t) || t <= 0) return c[0]
      if (t >= durationSec) return c[steps]
      let cell = Math.min(steps - 1, Math.floor(t * invDt))
      // Multiplication by the reciprocal may round across a grid line.
      if (t < gridTime(cell)) cell--
      else if (t >= gridTime(cell + 1)) cell++
      const refined = refinedCells.get(cell)
      if (refined === undefined) return smooth(cell, t)
      if (refined === null) {
        const span = e[cell + 1] - e[cell]
        const travel = c[cell + 1] - c[cell]
        if (span <= 0 || travel <= 0) return smooth(cell, t)
        const u = Math.max(0, Math.min(1, (exactMono(cell, t) - e[cell]) / span))
        // Exact progress interpolates the endpoint errors. Split the
        // remaining slack between two non-decreasing curves.
        const error = Math.max(Math.abs(c[cell] - e[cell]), Math.abs(c[cell + 1] - e[cell + 1]))
        const slack = CERTIFIED_DRIFT_FRACTION * maxDriftPx / cellScale[cell] - error
        // Reserve a short ramp at either end of the smooth curve. It has
        // unit derivative at each end and zero derivative on the plateau.
        // Its departure from ramp * u is at most ramp.
        const ramp = nodeSlopes[cell] || nodeSlopes[cell + 1] ? Math.min(travel / 2, slack / 2) : 0
        let shift = 0
        if (ramp > 0) {
          const y = smooth(cell, t)
          shift = y - c[cell] < ramp
            ? evalMonotoneHermite(0, ramp / 2, 0, ramp, 1, 0, y - c[cell])
            : ramp - evalMonotoneHermite(0, ramp / 2, 0, ramp, 1, 0, c[cell + 1] - y)
        }
        // The rest follows exact progress with zero endpoint velocities.
        // On [0,1], v²(2-v) joins the identity with unit derivative and
        // differs by at most 4/27, so six times the unused slack is safe.
        const spanX = travel - ramp
        const cap = Math.min(0.5, 6 * (slack - ramp) / spanX)
        const distance = u <= 0.5 ? u : 1 - u
        const offset = distance < cap
          ? evalMonotoneHermite(0, spanX * cap, 0, cap, 0, spanX, distance)
          : spanX * distance
        // Both halves must agree on one rounded midpoint.
        const mid = 0.5 * c[cell] + 0.5 * c[cell + 1] + (shift - ramp / 2)
        return u <= 0.5
          ? Math.min(mid, c[cell] + (shift + offset))
          : Math.max(mid, c[cell + 1] - ((ramp - shift) + offset))
      }
      const { times, values, slopes } = refined
      let lo = 0
      let hi = times.length - 1
      while (lo + 1 < hi) {
        const mid = (lo + hi) >>> 1
        if (times[mid] <= t) lo = mid
        else hi = mid
      }
      return evalMonotoneHermite(values[lo], values[hi], times[lo], times[hi], slopes[lo], slopes[hi], t)
    },
  }
}

function computePchipSlopes(h: ArrayLike<number>, delta: ArrayLike<number>, limitTimeSlopes = false): Float64Array {
  const n = h.length + 1
  const d = new Float64Array(n)
  if (n === 2) return d.fill(delta[0])
  // The two adjacent secants already identify every plateau. Endpoint
  // slopes likewise vanish when their own secant is zero.
  for (let i = 1; i < n - 1; i++) {
    if (delta[i - 1] <= 0 || delta[i] <= 0) {
      d[i] = 0
    } else {
      const w1 = 2 * h[i] + h[i - 1]
      const w2 = h[i] + 2 * h[i - 1]
      if (!limitTimeSlopes) {
        // Preserve the operation order of getTimePchipTable in tickMapper.
        d[i] = (w1 + w2) / (w1 / delta[i - 1] + w2 / delta[i])
        continue
      }
      // Normalize before dividing by steep secants on very short intervals.
      const sumW = w1 + w2
      if (!(sumW > 0)) {
        d[i] = 0
      } else {
        const nw1 = w1 / sumW
        const nw2 = w2 / sumW
        const denom = nw1 / delta[i - 1] + nw2 / delta[i]
        const slope = denom > 0 ? 1 / denom : 0
        d[i] = Number.isFinite(slope) ? slope : 0
      }
    }
  }
  d[0] = computeEndpointSlope(h[0], h[1], delta[0], delta[1])
  d[n - 1] = computeEndpointSlope(h[n - 2], h[n - 3], delta[n - 2], delta[n - 3])
  if (limitTimeSlopes) {
    for (let i = 0; i < n - 1; i++) limitSegmentSlopes(d, i, delta[i])
  }
  return d
}

// Order the two interior Bézier controls. Lowering a shared tangent
// preserves C¹ and cannot invalidate the neighbouring segment's bound.
function limitSegmentSlopes(d: Float64Array, i: number, delta: number) {
  const sum = d[i] + d[i + 1]
  if (delta > 0 && sum > 3 * delta) {
    const s = (3 * delta) / sum * (1 - 2 * Number.EPSILON)
    d[i] *= s
    d[i + 1] *= s
  }
}

// Use the original basis order for tickMapper and spatial inverse lookups.
function evalSignedHermite(x0: number, x1: number, h: number, l: number, r: number, ratio: number) {
  const s = Math.max(0, Math.min(1, ratio))
  const s2 = s * s
  const s3 = s2 * s
  const x = (2 * s3 - 3 * s2 + 1) * x0 + (s3 - 2 * s2 + s) * h * l +
    (-2 * s3 + 3 * s2) * x1 + (s3 - s2) * h * r
  return Math.max(x0, Math.min(x1, x))
}

// Spatial and alignment PCHIP must retain the original harmonic means.
// Crossing Bézier controls require subdivision, not a change of tangents.
function evalPchipSegment(
  x0: number, x1: number, t0: number, t1: number, l: number, r: number, time: number, rate: number
): number {
  if (l + r <= 3 * rate) return evalMonotoneHermite(x0, x1, t0, t1, l, r, time)
  // Split crossing controls at the representable time. On a short
  // segment far from zero, that time can differ measurably from u = 1/2.
  const h = t1 - t0
  const mid = t0 + h / 2
  if (!(t0 < mid && mid < t1)) return time <= t0 ? x0 : x1
  const u = (mid - t0) / h
  // de Casteljau gives both the value and its derivative at the same u.
  const b0 = x0
  const b1 = b0 + h * l / 3
  const b3 = x1
  const b2 = b3 - h * r / 3
  const b01 = b0 + u * (b1 - b0)
  const b12 = b1 + u * (b2 - b1)
  const b23 = b2 + u * (b3 - b2)
  const b012 = b01 + u * (b12 - b01)
  const b123 = b12 + u * (b23 - b12)
  const value = b012 + u * (b123 - b012)
  const slope = Math.max(0, 3 * (b123 - b012) / h)
  const rateLeft = (value - b0) / (mid - t0)
  const rateRight = (b3 - value) / (t1 - mid)
  if (l + slope > 3 * rateLeft || slope + r > 3 * rateRight) {
    // A skewed split can leave a half unordered. Split in normalized
    // coordinates where 1/2 is exact, preserving the original tangents.
    const v = (time - t0) / h
    const halfValue = (b0 + b3) / 2 + h * (l - r) / 8
    const halfSlope = Math.max(0, 1.5 * (b3 - b0) - h * (l + r) / 4)
    return v <= 0.5
      ? evalMonotoneHermite(b0, halfValue, 0, 0.5, h * l, halfSlope, v)
      : evalMonotoneHermite(halfValue, b3, 0.5, 1, halfSlope, h * r, v)
  }
  return time <= mid
    ? evalMonotoneHermite(x0, value, t0, mid, l, slope, time)
    : evalMonotoneHermite(value, x1, mid, t1, slope, r, time)
}

function evalMonotoneHermite(
  x0: number,
  x1: number,
  t0: number,
  t1: number,
  d0: number,
  d1: number,
  t: number
): number {
  if (t <= t0 || x1 <= x0) return x0
  if (t >= t1) return x1
  const h = t1 - t0
  const left = t - t0
  const right = t1 - t
  const u = Math.min(left, right) / h
  // Use one rounded midpoint to separate the ranges of the two halves.
  const mid = Math.max(x0, Math.min(x1, 0.5 * x0 + 0.5 * x1 + h * (d0 - d1) / 8))
  if (u >= 0.5) return mid

  // Local control differences, taken in reverse order from the right.
  const dx = x1 - x0
  const g1 = h * d0 / 3
  const g3 = h * d1 / 3
  const g2 = Math.max(0, dx - g3 - g1)
  // q = u(1-u). Near zero the square grows by less than one ULP of u
  // per step. Near 1/2 use the decreasing square instead. Both forms
  // give exactly 3/16 at 1/4.
  const u2 = u * u
  const q = u <= 0.25 ? u - u2 : 0.25 - (0.5 - u) * (0.5 - u)
  // Cumulative Bernstein weights 1-(1-u)³, u²(3-2u), u³ expressed
  // solely as sums and products of nonnegative, nondecreasing terms.
  const w3 = u2 * u
  const w2 = u2 + 2 * u * q
  const w1 = 3 * q + w3
  return left <= right
    ? Math.min(mid, x0 + (g1 * w1 + g2 * w2 + g3 * w3))
    : Math.max(mid, x1 - (g3 * w1 + g2 * w2 + g1 * w3))
}


/**
 * Resolve a world-space X coordinate to the musical measure owning that horizontal span
 * (independent of cross-measure slurs/hairpins overlapping adjacent bars).
 */
export function findMeasureAtMusicalX(
  measures: readonly MeasureGeom[],
  worldX: number
): MeasureGeom | null {
  if (measures.length === 0 || !Number.isFinite(worldX)) return null
  if (worldX <= measures[0].left) return measures[0]
  const last = measures[measures.length - 1]
  if (worldX >= last.right) return last

  let lo = 0
  let hi = measures.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const m = measures[mid]
    if (worldX < m.left) {
      hi = mid - 1
    } else if (worldX > m.right) {
      lo = mid + 1
    } else {
      return m
    }
  }
  // Between slight barline gaps: pick closest adjacent measure
  const idx = Math.max(0, Math.min(measures.length - 1, lo))
  return measures[idx]
}

function computeEndpointSlope(h0: number, h1: number, d0: number, d1: number): number {
  const denom = h0 + h1
  if (d0 <= 0 || !Number.isFinite(d0) || denom <= 0 || !Number.isFinite(denom)) return 0
  const slope = ((2 * h0 + h1) * d0 - h0 * d1) / denom
  if (!Number.isFinite(slope)) return Math.min(Number.MAX_VALUE, 3 * d0)
  if (slope <= 0) return 0
  if (slope > 3 * d0) return 3 * d0
  return slope
}

function normalizeKnotsForSpline(rawKnots: readonly CameraKnot[]): CameraKnot[] {
  const valid = rawKnots.filter((k) => Number.isFinite(k.tick) && Number.isFinite(k.x))
  if (valid.length === 0) return []
  const sorted = [...valid].sort((a, b) => a.tick - b.tick)
  const out: CameraKnot[] = []
  for (const k of sorted) {
    const prev = out[out.length - 1]
    if (prev && prev.tick === k.tick) {
      prev.x = Math.max(prev.x, k.x)
      prev.mNum = k.mNum
    } else if (prev) {
      out.push({ tick: k.tick, x: Math.max(prev.x, k.x), mNum: k.mNum })
    } else {
      out.push({ ...k })
    }
  }
  return out
}

function findSegmentByTick(knots: readonly CameraKnot[], tick: number): number {
  let lo = 0
  let hi = knots.length - 2
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1
    if (knots[mid].tick <= tick) lo = mid
    else hi = mid - 1
  }
  return lo
}

function resolveBoundaryOrPlateau(
  knots: readonly CameraKnot[],
  x: number,
  bias: 'earliest' | 'latest'
): number | null {
  const n = knots.length
  if (n === 0) return 0
  if (!Number.isFinite(x) || x <= knots[0].x) {
    if (bias === 'latest') {
      let i = 0
      while (i + 1 < n && knots[i + 1].x === knots[0].x) i++
      return knots[i].tick
    }
    return knots[0].tick
  }
  if (x >= knots[n - 1].x) {
    if (bias === 'earliest') {
      let i = n - 1
      while (i - 1 >= 0 && knots[i - 1].x === knots[n - 1].x) i--
      return knots[i].tick
    }
    return knots[n - 1].tick
  }

  // Exact match on any knot or plateau
  let lo = 0
  let hi = n - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (knots[mid].x < x) {
      lo = mid + 1
    } else if (knots[mid].x > x) {
      hi = mid - 1
    } else {
      if (bias === 'latest') {
        let i = mid
        while (i + 1 < n && knots[i + 1].x === x) i++
        return knots[i].tick
      }
      let i = mid
      while (i - 1 >= 0 && knots[i - 1].x === x) i--
      return knots[i].tick
    }
  }
  return null
}

function findStrictSegmentByX(knots: readonly CameraKnot[], x: number): number {
  let lo = 0
  let hi = knots.length - 2
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1
    if (knots[mid].x < x) lo = mid
    else hi = mid - 1
  }
  return lo
}
