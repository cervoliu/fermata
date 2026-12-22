import { AlignmentPoint, MeterSpec } from '../../core/types'
import { barBeatToTick, hasPickupMeasure, timeToTick, totalMovementTicks } from '../../core/tickMapper'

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
 * Single canonical sequence-to-measure mapping consistent with musicXmlParser.ts.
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

  for (const m of measures) {
    const barStart = barBeatToTick(m.mNum, 1, meter)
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

  return normalized
}

/**
 * Reference piecewise-linear scroll camera (used for contract comparison and fallback).
 */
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

  const xAtTick = (tick: number): number => {
    if (!Number.isFinite(tick) || tick <= knots[0].tick) return knots[0].x
    const last = knots[knots.length - 1]
    if (tick >= last.tick) return last.x

    const i = findSegmentByTick(knots, tick)
    const a = knots[i]
    const b = knots[i + 1]
    const dt = b.tick - a.tick
    if (dt <= 0) return a.x
    const ratio = (tick - a.tick) / dt
    return a.x + (b.x - a.x) * ratio
  }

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
    evalMonotoneHermite(knots[i].x, knots[i + 1].x, h[i], d[i], d[i + 1], tick - knots[i].tick)

  const xAtTick = (tick: number): number => {
    if (!Number.isFinite(tick) || tick <= knots[0].tick) return knots[0].x
    const last = knots[n - 1]
    if (tick >= last.tick) return last.x

    const i = findSegmentByTick(knots, tick)
    if (tick === knots[i].tick) return knots[i].x
    if (tick === knots[i + 1].tick) return knots[i + 1].x
    return evalSegment(i, tick)
  }

  const tickAtX = (x: number, bias: 'earliest' | 'latest' = 'earliest'): number => {
    const edge = resolveBoundaryOrPlateau(knots, x, bias)
    if (edge !== null) return edge

    const i = findStrictSegmentByX(knots, x)
    let lo = knots[i].tick
    let hi = knots[i + 1].tick
    // 28 iterations gives < 4e-9 relative precision on a strictly increasing cubic segment
    for (let iter = 0; iter < 28; iter++) {
      const mid = (lo + hi) * 0.5
      if (evalSegment(i, mid) < x) {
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

/**
 * Real-time-domain constrained smooth score camera for a strictly fixed blue playhead, built by solving:
 *   min_c 0.5 * ||c - e||^2 + 0.5 * lambda * ||D2 c||^2
 *   s.t.  L_i <= c_i <= U_i,  c_0 <= c_1 <= ... <= c_{N-1}
 * on a uniform time grid via O(N) banded-Cholesky 2-split Consensus ADMM + PAVA,
 * wrapped in an O(1)-indexed Fritsch-Carlson monotone PCHIP evaluator.
 *
 * Guarantees exact endpoints (`C(0) === E(0)`, `C(T) === E(T)`), strict monotonicity (`C'(t) >= 0`),
 * strict fixed-playhead drift compliance (`|s(t) * (E(t) - C(t))| <= maxDriftPx`), and 100%
 * stateless random-access determinism for `window.__renderAt(timeSec)`.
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

  if (
    alignment.length < 2 ||
    durationSec <= 0 ||
    maxDriftPx <= 0 ||
    exactCamera.knots.length <= 2
  ) {
    return {
      durationSec,
      dt: 0,
      cameraXAtTime(timeSec: number): number {
        const t = Number.isFinite(timeSec) ? Math.max(0, timeSec) : 0
        const tick =
          alignmentPts.length >= 2
            ? timeToTick(Math.max(0, t + globalDelaySec), alignmentPts)
            : 0
        return exactCamera.xAtTick(tick)
      },
    }
  }

  // Exact uniform grid spacing avoids non-uniform or zero-width final segments under IEEE-754 rounding.
  const targetDt = Math.max(0.02, Math.min(0.03, durationSec / 60000))
  const steps = Math.max(1, Math.round(durationSec / targetDt))
  const dt = durationSec / steps
  const N = steps + 1

  const e = new Float64Array(N)
  const s = new Float64Array(N)
  for (let i = 0; i < N; i++) {
    const ti = i === N - 1 ? durationSec : i * dt
    const tick = timeToTick(Math.max(0, ti + globalDelaySec), alignmentPts)
    let ex = exactCamera.xAtTick(tick)
    if (!Number.isFinite(ex)) ex = i > 0 ? e[i - 1] : 0
    if (i > 0 && ex < e[i - 1]) ex = e[i - 1]
    e[i] = ex
    const sc = scaleAtTimeSec(ti)
    s[i] = Number.isFinite(sc) ? Math.max(1e-4, sc) : 1e-4
  }

  if (N <= 2 || e[N - 1] <= e[0]) {
    return buildUniformTimePchipCamera(e, durationSec, dt)
  }

  // Monotone-tightened drift bounds (0.92 safety margin + half-step inter-sample jump reserve
  // on a 33-50 Hz grid keeps every 60 Hz frame strictly within maxDriftPx while preserving
  // L[i] <= e[i] <= U[i] identically).
  const safeDrift = 0.92 * maxDriftPx
  const L = new Float64Array(N)
  const U = new Float64Array(N)

  L[0] = e[0]
  for (let i = 1; i < N - 1; i++) {
    const halfJumpR = 0.5 * (e[i + 1] - e[i])
    const marginL = Math.max(0, safeDrift / s[i] - halfJumpR)
    const rawL = e[i] - marginL
    L[i] = rawL > L[i - 1] ? rawL : L[i - 1]
  }
  L[N - 1] = e[N - 1]

  U[N - 1] = e[N - 1]
  for (let i = N - 2; i >= 1; i--) {
    const halfJumpL = 0.5 * (e[i] - e[i - 1])
    const marginU = Math.max(0, safeDrift / s[i] - halfJumpL)
    const rawU = e[i] + marginU
    U[i] = rawU < U[i + 1] ? rawU : U[i + 1]
  }
  U[0] = e[0]

  // Assemble symmetric positive-definite pentadiagonal A = (1 + 2*rho) I + lambda * D2^T D2.
  // Optimal ADMM penalty scales with sqrt(lambda_min * lambda_max) ~ sqrt(lambda) so active box
  // constraints converge to <0.15px in ~20-45 iterations without hard-clipping kinks.
  const tauRatio = tauSec / dt
  const lambda = tauRatio * tauRatio * tauRatio * tauRatio
  const rho = Math.max(20, Math.min(4000, Math.sqrt(lambda) * 2.0))

  const d0 = new Float64Array(N)
  const d1 = new Float64Array(N)
  const d2 = new Float64Array(N)
  d0.fill(1 + 2 * rho)
  for (let k = 1; k < N - 1; k++) {
    d0[k - 1] += lambda
    d0[k] += 4 * lambda
    d0[k + 1] += lambda
    d1[k - 1] -= 2 * lambda
    d1[k] -= 2 * lambda
    d2[k - 1] += lambda
  }

  // Banded Cholesky factorization A = L_chol * L_chol^T in O(N)
  const l0 = new Float64Array(N)
  const l1 = new Float64Array(N)
  const l2 = new Float64Array(N)
  for (let i = 0; i < N; i++) {
    let diag = d0[i]
    if (i >= 1) diag -= l1[i - 1] * l1[i - 1]
    if (i >= 2) diag -= l2[i - 2] * l2[i - 2]
    const pivot = Math.sqrt(Math.max(1e-12, diag))
    l0[i] = pivot
    if (i + 1 < N) {
      let sub1 = d1[i]
      if (i >= 1) sub1 -= l2[i - 1] * l1[i - 1]
      l1[i] = sub1 / pivot
    }
    if (i + 2 < N) {
      l2[i] = d2[i] / pivot
    }
  }

  // 2-split Consensus ADMM with over-relaxation alpha = 1.6
  const c = new Float64Array(N)
  const z1 = new Float64Array(e)
  const z2 = new Float64Array(e)
  const u1 = new Float64Array(N)
  const u2 = new Float64Array(N)
  const v2 = new Float64Array(N)
  const pavaMean = new Float64Array(N)
  const pavaCnt = new Int32Array(N)

  const alpha = 1.6
  const oneMinusAlpha = 1 - alpha
  const maxIters = 50

  for (let iter = 0; iter < maxIters; iter++) {
    // 1. Forward substitution L_chol * y = e + rho * (z1 - u1 + z2 - u2)
    for (let i = 0; i < N; i++) {
      let sum = e[i] + rho * (z1[i] - u1[i] + z2[i] - u2[i])
      if (i >= 1) sum -= l1[i - 1] * c[i - 1]
      if (i >= 2) sum -= l2[i - 2] * c[i - 2]
      c[i] = sum / l0[i]
    }
    // 2. Backward substitution L_chol^T * c = y
    for (let i = N - 1; i >= 0; i--) {
      let sum = c[i]
      if (i + 1 < N) sum -= l1[i] * c[i + 1]
      if (i + 2 < N) sum -= l2[i] * c[i + 2]
      c[i] = sum / l0[i]
    }

    // 3. Split 1: box projection onto [L, U] + Split 2 input assembly
    for (let i = 0; i < N; i++) {
      const ci = c[i]
      const cHat1 = alpha * ci + oneMinusAlpha * z1[i]
      const raw1 = cHat1 + u1[i]
      const clamped1 = raw1 <= L[i] ? L[i] : raw1 >= U[i] ? U[i] : raw1
      z1[i] = clamped1
      u1[i] += cHat1 - clamped1

      const cHat2 = alpha * ci + oneMinusAlpha * z2[i]
      v2[i] = cHat2 + u2[i]
    }

    // 4. Split 2: O(N) isotonic non-decreasing projection via stack-based PAVA
    pavaNonDecreasing(v2, z2, pavaMean, pavaCnt)

    let maxRes1Px = 0
    let maxRes2Px = 0
    for (let i = 0; i < N; i++) {
      const ci = c[i]
      // Note: v2[i] = cHat2 + u2_old[i], so u2_new = u2_old + (cHat2 - z2) = v2[i] - z2[i]
      u2[i] = v2[i] - z2[i]
      const si = s[i]
      const r1 = Math.abs(si * (ci - z1[i]))
      const r2 = Math.abs(si * (ci - z2[i]))
      if (r1 > maxRes1Px) maxRes1Px = r1
      if (r2 > maxRes2Px) maxRes2Px = r2
    }

    if (maxRes1Px < 0.1 && maxRes2Px < 0.1) {
      break
    }
  }

  // Final hard feasibility polish: clamp(pava(c), L, U) is provably monotone, in [L, U], and exact at endpoints
  pavaNonDecreasing(c, z2, pavaMean, pavaCnt)
  const cFinal = new Float64Array(N)
  for (let i = 0; i < N; i++) {
    const v = z2[i]
    cFinal[i] = v <= L[i] ? L[i] : v >= U[i] ? U[i] : v
  }
  cFinal[0] = e[0]
  cFinal[N - 1] = e[N - 1]

  return buildUniformTimePchipCamera(cFinal, durationSec, dt)
}

function pavaNonDecreasing(
  src: Float64Array,
  dst: Float64Array,
  meanBuf: Float64Array,
  cntBuf: Int32Array
): void {
  const n = src.length
  let top = 0
  for (let i = 0; i < n; i++) {
    let mean = src[i]
    let cnt = 1
    while (top > 0 && meanBuf[top - 1] > mean) {
      top--
      const prevCnt = cntBuf[top]
      const newCnt = prevCnt + cnt
      mean = (meanBuf[top] * prevCnt + mean * cnt) / newCnt
      cnt = newCnt
    }
    meanBuf[top] = mean
    cntBuf[top] = cnt
    top++
  }
  let pos = 0
  for (let b = 0; b < top; b++) {
    const m = meanBuf[b]
    const end = pos + cntBuf[b]
    for (; pos < end; pos++) {
      dst[pos] = m
    }
  }
}

function buildUniformTimePchipCamera(
  y: Float64Array,
  durationSec: number,
  dt: number
): TimeScrollCamera {
  const n = y.length
  if (n === 0) {
    return { durationSec, dt, cameraXAtTime: () => 0 }
  }
  if (n === 1 || y[n - 1] <= y[0]) {
    const c0 = y[0]
    return { durationSec, dt, cameraXAtTime: () => c0 }
  }
  if (n === 2) {
    const y0 = y[0]
    const y1 = y[1]
    return {
      durationSec,
      dt,
      cameraXAtTime(timeSec: number): number {
        if (!Number.isFinite(timeSec) || timeSec <= 0) return y0
        if (timeSec >= durationSec) return y1
        return y0 + ((y1 - y0) * timeSec) / durationSec
      },
    }
  }

  const h = new Float64Array(n - 1)
  const delta = new Float64Array(n - 1)
  for (let i = 0; i < n - 1; i++) {
    h[i] = dt
    delta[i] = dt > 0 ? (y[i + 1] - y[i]) / dt : 0
  }

  const d = computePchipSlopes(h, delta)
  const invDt = 1 / dt
  const lastSeg = n - 2

  return {
    durationSec,
    dt,
    cameraXAtTime(timeSec: number): number {
      if (!Number.isFinite(timeSec) || timeSec <= 0) return y[0]
      if (timeSec >= durationSec) return y[n - 1]
      const idx = Math.floor(timeSec * invDt)
      const i = idx < 0 ? 0 : idx > lastSeg ? lastSeg : idx
      return evalMonotoneHermite(y[i], y[i + 1], dt, d[i], d[i + 1], timeSec - i * dt)
    },
  }
}

function computePchipSlopes(h: Float64Array, delta: Float64Array): Float64Array {
  const n = h.length + 1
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
  d[0] = computeEndpointSlope(h[0], h[1], delta[0], delta[1])
  d[n - 1] = computeEndpointSlope(h[n - 2], h[n - 3], delta[n - 2], delta[n - 3])
  for (let i = 0; i < n - 1; i++) {
    if (delta[i] <= 0) {
      d[i] = 0
      d[i + 1] = 0
    }
  }
  return d
}

function evalMonotoneHermite(
  x0: number,
  x1: number,
  hi: number,
  d0: number,
  d1: number,
  offset: number
): number {
  if (hi <= 0 || x1 <= x0) return x0
  const u = offset / hi
  const s = u <= 0 ? 0 : u >= 1 ? 1 : u
  const s2 = s * s
  const s3 = s2 * s
  const val =
    (2 * s3 - 3 * s2 + 1) * x0 +
    (s3 - 2 * s2 + s) * hi * d0 +
    (-2 * s3 + 3 * s2) * x1 +
    (s3 - s2) * hi * d1
  return val <= x0 ? x0 : val >= x1 ? x1 : val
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
  if (d0 <= 0) return 0
  const denom = h0 + h1
  if (denom <= 0) return d0
  let slope = ((2 * h0 + h1) * d0 - h0 * d1) / denom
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
