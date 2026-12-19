import { MeterSpec } from '../../core/types'
import { barBeatToTick, hasPickupMeasure, totalMovementTicks } from '../../core/tickMapper'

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

export interface ScrollCameraConstraints {
  /** Measured real notehead attack columns to keep tightly anchored under the playhead. */
  readonly attacks: readonly CameraKnot[]
  /**
   * Maximum horizontal deviation from each interior real attack as a fraction of its tighter
   * adjacent attack-column spacing `min(x_i - x_{i-1}, x_{i+1} - x_i)`.
   * Defaults to `0.15` (clamped to `[0, 0.45]`).
   */
  readonly maxSpacingFraction?: number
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

  const measureByNum = new Map<number, MeasureGeom>()
  for (const m of measures) {
    measureByNum.set(m.mNum, m)
  }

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

  const d = new Float64Array(n)

  // Interior slopes: Fritsch-Butland weighted harmonic mean for non-uniform grids
  for (let i = 1; i < n - 1; i++) {
    if (delta[i - 1] <= 0 || delta[i] <= 0) {
      d[i] = 0
    } else {
      const w1 = 2 * h[i] + h[i - 1]
      const w2 = h[i] + 2 * h[i - 1]
      d[i] = (w1 + w2) / (w1 / delta[i - 1] + w2 / delta[i])
    }
  }

  // One-sided 3-point endpoint slopes clamped for monotonicity (SciPy / Fritsch-Carlson)
  d[0] = computeEndpointSlope(h[0], h[1], delta[0], delta[1])
  d[n - 1] = computeEndpointSlope(h[n - 2], h[n - 3], delta[n - 2], delta[n - 3])

  // Explicit zero-slope enforcement on both ends of any flat plateau
  for (let i = 0; i < n - 1; i++) {
    if (delta[i] <= 0) {
      d[i] = 0
      d[i + 1] = 0
    }
  }

  const evalSegment = (i: number, tick: number): number => {
    const t0 = knots[i].tick
    const x0 = knots[i].x
    const x1 = knots[i + 1].x
    const hi = h[i]
    if (hi <= 0 || x1 <= x0) return x0
    const s = Math.max(0, Math.min(1, (tick - t0) / hi))
    const s2 = s * s
    const s3 = s2 * s
    const h00 = 2 * s3 - 3 * s2 + 1
    const h10 = s3 - 2 * s2 + s
    const h01 = -2 * s3 + 3 * s2
    const h11 = s3 - s2
    const val = h00 * x0 + h10 * hi * d[i] + h01 * x1 + h11 * hi * d[i + 1]
    return Math.max(x0, Math.min(x1, val))
  }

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

/**
 * Stateless, zero-phase smooth world camera built by odd-symmetric Gaussian convolution of an
 * exact onset-level ScrollCamera, optionally constrained to stay tightly anchored to real
 * notehead attack columns, then wrapped in a monotone PCHIP spline.
 *
 * Without `constraints`, eliminates per-barline/key-signature/triplet rubber-banding (~30x–60x
 * lower RMS acceleration). With `constraints`, uses the Gaussian curve as the preferred smooth
 * trajectory while bounding horizontal drift at every real attack column to
 * `maxSpacingFraction * min(dxLeft, dxRight)` — preventing dense short-note ornaments (e.g.
 * 32nd-note grupettos with wide accidentals adjacent to long sustained notes) from drifting
 * 1–2 noteheads ahead/behind the fixed playhead while keeping synthetic rest/barline anchors
 * freely smoothed. Guarantees exact endpoints, strict monotonicity, zero phase lag, and 100%
 * deterministic random-access evaluation for `window.__renderAt(timeSec)`.
 */
export function createSmoothScrollCamera(
  exactCamera: ScrollCamera,
  sigmaTicks: number,
  constraints?: ScrollCameraConstraints
): ScrollCamera {
  const srcKnots = exactCamera.knots
  if (srcKnots.length <= 2 || !Number.isFinite(sigmaTicks) || sigmaTicks <= 0) {
    return exactCamera
  }

  const t0 = srcKnots[0].tick
  const tMax = srcKnots[srcKnots.length - 1].tick
  const totalSpan = tMax - t0
  if (!Number.isFinite(totalSpan) || totalSpan <= 1) {
    return exactCamera
  }

  const x0 = srcKnots[0].x
  const xMax = srcKnots[srcKnots.length - 1].x
  if (xMax <= x0) {
    return exactCamera
  }

  // Clamp sigma so odd-symmetric single-reflection window [-3*sigma, +3*sigma] stays inside [t0, tMax]
  const effectiveSigma = Math.min(sigmaTicks, totalSpan / 3)
  if (effectiveSigma < 1) {
    return exactCamera
  }

  const step = Math.max(20, Math.round(effectiveSigma / 8))
  const sampleTicks: number[] = []
  for (let t = t0; t < tMax; t += step) {
    sampleTicks.push(t)
  }
  if (sampleTicks.length === 0 || sampleTicks[sampleTicks.length - 1] !== tMax) {
    sampleTicks.push(tMax)
  }

  const radius = Math.max(1, Math.ceil((3 * effectiveSigma) / step))
  const invTwoSigmaSq = 1 / (2 * effectiveSigma * effectiveSigma)
  const kernel = new Float64Array(radius * 2 + 1)
  let kernelSum = 0
  for (let k = -radius; k <= radius; k++) {
    const dt = k * step
    const w = Math.exp(-(dt * dt) * invTwoSigmaSq)
    kernel[k + radius] = w
    kernelSum += w
  }
  for (let i = 0; i < kernel.length; i++) {
    kernel[i] /= kernelSum
  }

  const evalReflected = (t: number): number => {
    if (t < t0) {
      const reflectedT = Math.min(tMax, t0 + (t0 - t))
      return 2 * x0 - exactCamera.xAtTick(reflectedT)
    }
    if (t > tMax) {
      const reflectedT = Math.max(t0, tMax - (t - tMax))
      return 2 * xMax - exactCamera.xAtTick(reflectedT)
    }
    return exactCamera.xAtTick(t)
  }

  const smoothedKnots: CameraKnot[] = new Array(sampleTicks.length)
  for (let i = 0; i < sampleTicks.length; i++) {
    const t = sampleTicks[i]
    let x: number
    if (i === 0) {
      x = x0
    } else if (i === sampleTicks.length - 1) {
      x = xMax
    } else {
      let acc = 0
      for (let k = -radius; k <= radius; k++) {
        acc += kernel[k + radius] * evalReflected(t + k * step)
      }
      x = acc
    }
    if (i > 0) {
      x = Math.max(smoothedKnots[i - 1].x, Math.min(xMax, x))
    }
    smoothedKnots[i] = { tick: t, x, mNum: 0 }
  }
  smoothedKnots[0].x = x0
  smoothedKnots[smoothedKnots.length - 1].x = xMax

  const baseline = createPchipScrollCamera(smoothedKnots)
  if (!constraints || constraints.attacks.length === 0) {
    return baseline
  }

  const rawAlpha = constraints.maxSpacingFraction ?? 0.15
  const alpha = Number.isFinite(rawAlpha) ? Math.max(0, Math.min(0.45, rawAlpha)) : 0.15

  // Assemble exact endpoints + normalized interior real attacks within (t0, tMax)
  const rawAnchors: CameraKnot[] = [
    { tick: t0, x: x0, mNum: srcKnots[0].mNum },
    { tick: tMax, x: xMax, mNum: srcKnots[srcKnots.length - 1].mNum },
  ]
  for (const atk of constraints.attacks) {
    if (!Number.isFinite(atk.tick) || !Number.isFinite(atk.x)) continue
    if (atk.tick <= t0 || atk.tick >= tMax) continue
    rawAnchors.push({
      tick: atk.tick,
      x: Math.max(x0, Math.min(xMax, atk.x)),
      mNum: atk.mNum,
    })
  }
  const normalizedAnchors = normalizeKnotsForSpline(rawAnchors)
  if (normalizedAnchors.length <= 2) {
    return baseline
  }
  normalizedAnchors[0].x = x0
  normalizedAnchors[normalizedAnchors.length - 1].x = xMax

  // Guard against degenerate micro-tick barline leaps (e.g. trailing ornaments clamped near
  // barEnd - 1) that would pin the camera dead still and then teleport across a barline in 1–3 frames,
  // while preserving intentional rhythmic plateaus (equal-X sustains spanning normal note values).
  const avgSpeed = (xMax - x0) / totalSpan
  const anchors: CameraKnot[] = [normalizedAnchors[0]]
  for (let i = 1; i < normalizedAnchors.length - 1; i++) {
    const cur = normalizedAnchors[i]
    const next = normalizedAnchors[i + 1]
    const dtR = next.tick - cur.tick
    const dxR = next.x - cur.x
    if (dtR > 0 && dtR < 40 && dxR / dtR > 6 * avgSpeed && dxR > avgSpeed * 120) {
      continue
    }
    anchors.push(cur)
  }
  anchors.push(normalizedAnchors[normalizedAnchors.length - 1])
  if (anchors.length <= 2) {
    return baseline
  }

  const m = anchors.length
  const targets = new Float64Array(m)
  const baseAtAnchor = new Float64Array(m)
  targets[0] = x0
  targets[m - 1] = xMax
  baseAtAnchor[0] = baseline.xAtTick(anchors[0].tick)
  baseAtAnchor[m - 1] = baseline.xAtTick(anchors[m - 1].tick)

  let anyViolated = false
  for (let i = 1; i < m - 1; i++) {
    const xExact = anchors[i].x
    const bVal = baseline.xAtTick(anchors[i].tick)
    baseAtAnchor[i] = bVal
    const dxL = xExact - anchors[i - 1].x
    const dxR = anchors[i + 1].x - xExact
    const delta = dxL > 0 && dxR > 0 ? alpha * Math.min(dxL, dxR) : 0
    const lo = xExact - delta
    const hi = xExact + delta
    if (bVal < lo - 1e-6 || bVal > hi + 1e-6) {
      anyViolated = true
    }
    const clamped = Math.max(lo, Math.min(hi, bVal))
    targets[i] = Math.max(targets[i - 1], Math.min(xMax, clamped))
  }

  if (!anyViolated) {
    return baseline
  }

  // Merge uniform Gaussian sample ticks and constrained attack ticks so dense ornaments
  // (e.g. 60-tick 32nd notes) are always explicitly resolved in the final PCHIP spline.
  const mergedTicks: number[] = []
  let si = 0
  let ai = 0
  while (si < sampleTicks.length || ai < m) {
    const st = si < sampleTicks.length ? sampleTicks[si] : Number.POSITIVE_INFINITY
    const at = ai < m ? anchors[ai].tick : Number.POSITIVE_INFINITY
    let nextTick: number
    if (st < at) {
      nextTick = st
      si++
    } else if (at < st) {
      nextTick = at
      ai++
    } else {
      nextTick = at
      si++
      ai++
    }
    if (mergedTicks.length === 0 || mergedTicks[mergedTicks.length - 1] !== nextTick) {
      mergedTicks.push(nextTick)
    }
  }

  // Redistribute motion smoothly between consecutive constrained targets along baseline's relative progress
  const constrainedKnots: CameraKnot[] = new Array(mergedTicks.length)
  let seg = 0
  for (let i = 0; i < mergedTicks.length; i++) {
    const t = mergedTicks[i]
    while (seg + 1 < m - 1 && anchors[seg + 1].tick <= t) {
      seg++
    }
    let y: number
    if (i === 0) {
      y = x0
    } else if (i === mergedTicks.length - 1) {
      y = xMax
    } else if (t === anchors[seg].tick) {
      y = targets[seg]
    } else if (t === anchors[seg + 1].tick) {
      y = targets[seg + 1]
    } else {
      const tA = anchors[seg].tick
      const tB = anchors[seg + 1].tick
      const bA = baseAtAnchor[seg]
      const bB = baseAtAnchor[seg + 1]
      const denom = bB - bA
      const progress =
        denom > 1e-9
          ? Math.max(0, Math.min(1, (baseline.xAtTick(t) - bA) / denom))
          : tB > tA
            ? (t - tA) / (tB - tA)
            : 0
      y = targets[seg] + (targets[seg + 1] - targets[seg]) * progress
    }
    if (i > 0) {
      y = Math.max(constrainedKnots[i - 1].x, Math.min(xMax, y))
    }
    constrainedKnots[i] = { tick: t, x: y, mNum: 0 }
  }
  constrainedKnots[0].x = x0
  constrainedKnots[constrainedKnots.length - 1].x = xMax

  return createPchipScrollCamera(constrainedKnots)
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
  if (d1 <= 0 && slope > 3 * d0) return 3 * d0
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
