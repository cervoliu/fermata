/**
 * ADR-5 Unified Three-Phase 'Certificate === Sampler' Fixed-Scale Motion Compiler & Executor.
 *
 * Replaces all legacy 34 px refits, union cells, and 24-iteration horizontal window cascades with
 * one strict, collision-certified, C2-continuous three-phase execution model:
 *   Phase 1 [t0, t1]: Fade-out  — ALL blocks of `fromP` frozen at `fromP.screenY`, outgoing `1 -> 0`
 *   Phase 2 [t1, t2]: Glide     — ONLY retained blocks visible (`alpha = 1`), affine quintic `fromP -> toP`
 *   Phase 3 [t2, t3]: Fade-in   — ALL blocks of `toP` frozen at `toP.screenY`, incoming `0 -> 1`
 *
 * Zero scale refits (`P_k.scale` is locked end-to-end), literal zero-jump continuity (`dMax <= 1e-9` for
 * zero-glide in-place swaps), and exact `t <= t0 -> fromP` boundary continuity.
 */
import type { StaffGeom } from './staffGutter'
import {
  DIRECTED_MIN_STAFF_PX,
  type FrameLayout,
  type Placement,
  type PlacementSolver,
  type RigidBlock,
} from './placementSolver'
import type { DirectedFrame, PlannedShot, PresentationPlan } from './trajectorySampler'
import { computeOmittedGapsForMask, smootherstep } from './trajectorySampler'

/** Ink fade-in / fade-out duration in seconds (ADR-4). */
export const MOTION_FADE_SEC = 0.6
/** Retained-staff vertical velocity ceiling in CSS px/s (ADR-4). */
export const MOTION_MAX_VEL_PX_SEC = 180
/** Log-scale zoom rate ceiling in ln-units/s (ADR-4). */
export const MOTION_MAX_ZOOM_RATE = 0.45
/** Threshold below which retained vertical adjustments use a crisp 0.25 s micro-glide. */
export const MOTION_MICRO_GLIDE_PX = 4.0
/** Minimum duration for small non-zero retained adjustments (`1e-9 < dMax <= 4 px`). */
export const MOTION_MICRO_GLIDE_SEC = 0.25
/** Strict literal zero-displacement threshold (CSS px) for zero-glide in-place swaps. */
export const MOTION_ZERO_GLIDE_EPS_PX = 1e-9

export type ThreePhaseTransitionMode =
  | 'hold'
  | 'inPlaceSwap'
  | 'fixedZoomGlide'
  | 'zoomGlide'
  | 'cut'

/** Pure structured-cloneable transition segment inside a `MotionRun` (Worker-transferable). */
export interface CertifiedTransitionSegment {
  readonly fromShotIndex: number
  readonly toShotIndex: number
  readonly mode: ThreePhaseTransitionMode
  readonly t0: number // transStartSec
  readonly t1: number // glideStartSec
  readonly t2: number // glideEndSec
  readonly t3: number // transEndSec
  readonly fromScreenY: Float64Array
  readonly toScreenY: Float64Array
  readonly fromTopStaffIdx: number
  readonly toTopStaffIdx: number
  readonly fromWorldTopY: number
  readonly toWorldTopY: number
  readonly fromWorldBottomY: number
  readonly toWorldBottomY: number
  readonly retainedStaffMask: Uint8Array // length staffCount: 1 iff staff visible in BOTH fromP and toP
  readonly outgoingStaffMask: Uint8Array // length staffCount: 1 iff visible ONLY in fromP
  readonly incomingStaffMask: Uint8Array // length staffCount: 1 iff visible ONLY in toP
  readonly maxRetainedDispPx: number
  readonly sumSqRetainedDispPx: number
}

export interface MotionRun {
  readonly startSec: number
  readonly endSec: number
  readonly firstShot: number
  readonly lastShot: number
  readonly transitions: readonly CertifiedTransitionSegment[]
}

export interface CompileMotionRunsResult {
  readonly runs: MotionRun[]
  readonly promotedCutShotIndices: number[]
}

export interface ThreePhaseCertification {
  readonly valid: boolean
  readonly mode: ThreePhaseTransitionMode
  readonly t0: number
  readonly t1: number
  readonly t2: number
  readonly t3: number
  readonly maxRetainedDispPx: number
  readonly sumSqRetainedDispPx: number
  readonly minGapMarginPx: number
  readonly maxInkDeficitPx: number
}

const clamp = (v: number, lo: number, hi: number): number => (v <= lo ? lo : v >= hi ? hi : v)

export function computePlacementScreenY(
  placement: Placement,
  staffGeoms: readonly StaffGeom[]
): Float64Array {
  const n = staffGeoms.length
  const out = new Float64Array(n)
  const { scale, offsetY, layout } = placement
  for (let s = 0; s < n; s++) {
    out[s] = (staffGeoms[s].centerY + layout.deltaY[s]) * scale + offsetY
  }
  return out
}

export function computePlacementPosKey(
  placement: Placement,
  blocks: readonly RigidBlock[],
  screenY: Float64Array
): string {
  let key = ''
  for (let i = 0; i < placement.blocks.length; i++) {
    const s0 = blocks[placement.blocks[i]].startStaff
    key += `${Math.round(screenY[s0])},`
  }
  return key
}

/**
 * Strict 0.00 px verification of `visBlocks` at `placement` over `worldWindow`:
 *   - Enforces full cross-staff dependency closure over `worldWindow`
 *   - Enforces matching-X pair gaps across all adjacent visible blocks
 *   - Enforces top/bottom ink headroom and the 18 px floor (unless `allowBelowMin`)
 */
export function verifyPlacementSubsetStrict(
  placement: Placement,
  visBlocks: readonly number[],
  worldWindow: readonly [number, number],
  solver: PlacementSolver,
  staffGeoms: readonly StaffGeom[],
  blocks: readonly RigidBlock[],
  screenY?: Float64Array,
  allowBelowMin = false
): { ok: boolean; minGapMarginPx: number; maxInkDeficitPx: number } {
  if (visBlocks.length === 0) return { ok: true, minGapMarginPx: 999, maxInkDeficitPx: 0 }
  if (solver.hasDependencies) {
    const closed = solver.depClose(visBlocks, worldWindow).blocks
    if (closed.length !== visBlocks.length) {
      return { ok: false, minGapMarginPx: -999, maxInkDeficitPx: 999 }
    }
  }
  const sy = screenY ?? computePlacementScreenY(placement, staffGeoms)
  const s = placement.scale
  let minGap = Number.POSITIVE_INFINITY

  for (let i = 0; i + 1 < visBlocks.length; i++) {
    const bA = visBlocks[i]
    const bB = visBlocks[i + 1]
    // Use the exact same family-inclusive gap rule as placement construction (`computeHardGaps` / `placeFixed`)
    const reqGapPx = solver.measurePairGapWithFamilyForWorldWindow(bA, bB, worldWindow) * s
    const botA = sy[blocks[bA].endStaff] + 0.5 * staffGeoms[blocks[bA].endStaff].height * s
    const topB = sy[blocks[bB].startStaff] - 0.5 * staffGeoms[blocks[bB].startStaff].height * s
    const margin = topB - botA - reqGapPx
    if (margin < minGap) minGap = margin
  }

  const bFirst = visBlocks[0]
  const bLast = visBlocks[visBlocks.length - 1]
  const needTop = solver.topHeadroomForWindow(bFirst, worldWindow) * s
  const needBot = solver.botFootroomForWindow(bLast, worldWindow) * s
  const topEdge = sy[blocks[bFirst].startStaff] - 0.5 * staffGeoms[blocks[bFirst].startStaff].height * s
  const botEdge = sy[blocks[bLast].endStaff] + 0.5 * staffGeoms[blocks[bLast].endStaff].height * s
  const dTop = Math.max(0, solver.topPadPx + needTop - topEdge)
  const dBot = Math.max(0, botEdge + needBot - (solver.hostH - solver.bottomPadPx))
  const dFloor = allowBelowMin ? 0 : Math.max(0, DIRECTED_MIN_STAFF_PX - placement.staffPx - 1e-3)
  const maxDef = Math.max(dTop, dBot, dFloor)

  return {
    ok: minGap >= -1e-3 && maxDef <= 1e-3,
    minGapMarginPx: Number.isFinite(minGap) ? minGap : 999,
    maxInkDeficitPx: maxDef,
  }
}

export function verifyThreePhaseWindows(
  fromP: Placement,
  toP: Placement,
  fadeOutWindow: readonly [number, number] | null,
  glideWindow: readonly [number, number] | null,
  fadeInWindow: readonly [number, number] | null,
  solver: PlacementSolver,
  staffGeoms: readonly StaffGeom[],
  blocks: readonly RigidBlock[],
  fromScreenY?: Float64Array,
  toScreenY?: Float64Array,
  allowBelowMin = false
): { ok: boolean; minGapMarginPx: number; maxInkDeficitPx: number } {
  let minGap = Number.POSITIVE_INFINITY
  let maxDef = 0
  const syA = fromScreenY ?? computePlacementScreenY(fromP, staffGeoms)
  const syB = toScreenY ?? computePlacementScreenY(toP, staffGeoms)

  if (fadeOutWindow) {
    const r = verifyPlacementSubsetStrict(fromP, fromP.blocks, fadeOutWindow, solver, staffGeoms, blocks, syA, allowBelowMin)
    if (r.minGapMarginPx < minGap) minGap = r.minGapMarginPx
    if (r.maxInkDeficitPx > maxDef) maxDef = r.maxInkDeficitPx
    if (!r.ok) return { ok: false, minGapMarginPx: minGap, maxInkDeficitPx: maxDef }
  }

  if (glideWindow) {
    const setB = new Set<number>(toP.blocks)
    const retained = fromP.blocks.filter((b) => setB.has(b))
    if (retained.length > 0) {
      const rA = verifyPlacementSubsetStrict(fromP, retained, glideWindow, solver, staffGeoms, blocks, syA, allowBelowMin)
      if (rA.minGapMarginPx < minGap) minGap = rA.minGapMarginPx
      if (rA.maxInkDeficitPx > maxDef) maxDef = rA.maxInkDeficitPx
      if (!rA.ok) return { ok: false, minGapMarginPx: minGap, maxInkDeficitPx: maxDef }
      const rB = verifyPlacementSubsetStrict(toP, retained, glideWindow, solver, staffGeoms, blocks, syB, allowBelowMin)
      if (rB.minGapMarginPx < minGap) minGap = rB.minGapMarginPx
      if (rB.maxInkDeficitPx > maxDef) maxDef = rB.maxInkDeficitPx
      if (!rB.ok) return { ok: false, minGapMarginPx: minGap, maxInkDeficitPx: maxDef }
    }
  }

  if (fadeInWindow) {
    const r = verifyPlacementSubsetStrict(toP, toP.blocks, fadeInWindow, solver, staffGeoms, blocks, syB, allowBelowMin)
    if (r.minGapMarginPx < minGap) minGap = r.minGapMarginPx
    if (r.maxInkDeficitPx > maxDef) maxDef = r.maxInkDeficitPx
    if (!r.ok) return { ok: false, minGapMarginPx: minGap, maxInkDeficitPx: maxDef }
  }

  return {
    ok: minGap >= -1e-3 && maxDef <= 1e-3,
    minGapMarginPx: Number.isFinite(minGap) ? minGap : 999,
    maxInkDeficitPx: maxDef,
  }
}

function sameBlockArray(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

/** Peak |d log(scale) / dv| for the sampler's affine quintic, in unit time. */
export function peakQuinticLogZoomFactor(fromScale: number, toScale: number): number {
  const a = Math.min(fromScale, toScale)
  const b = Math.max(fromScale, toScale)
  if (!(a > 0) || !Number.isFinite(b)) return Infinity
  if (a === b) return 0
  // Reversing time exchanges the scales. On (0, 1/2), the stationary
  // equation below decreases from positive to negative. Its derivative
  // is -4*(base+p) - 30*v²*(1-v)²*(1-2*v). Beyond 1/2 the rate falls.
  const base = a / (b - a)
  // For extreme ratios the root is O(cbrt(base)). Bisect in units of
  // that size so 64 halvings still resolve it, even if a/b underflows.
  // At v = cbrt(base) the stationary equation is already negative.
  const unit = base < 1e-12 ? 2 * Math.cbrt(a) / Math.cbrt(b - a) : 1
  const scaledBase = unit === 1 ? base : 1 / 8
  const denominator = (x: number, v: number) =>
    scaledBase + x * x * x * (v * (v * 6 - 15) + 10)
  let lo = 0
  let hi = 0.5
  for (let i = 0; i < 64; i++) {
    const x = (lo + hi) / 2
    const v = x * unit
    const w = x * (1 - v)
    if (2 * (1 - 2 * v) * denominator(x, v) > 30 * w * w * w) lo = x
    else hi = x
  }
  const rate = (x: number) => {
    const v = x * unit
    const w = x * (1 - v)
    return (30 * w * w) / denominator(x, v) / unit
  }
  return Math.max(rate(lo), rate((lo + hi) / 2), rate(hi), 1.875 / (base + 0.5))
}

// The planner tests many edges between the same three tiers.
const zoomFactors: { a: number; b: number; peak: number }[] = []
function zoomFactor(a: number, b: number): number {
  if (a === b) return 0
  for (const pair of zoomFactors) {
    if ((pair.a === a && pair.b === b) || (pair.a === b && pair.b === a)) return pair.peak
  }
  const peak = peakQuinticLogZoomFactor(a, b)
  if (zoomFactors.length === 8) zoomFactors.shift()
  zoomFactors.push({ a, b, peak })
  return peak
}

/**
 * Certify a three-phase physical transition between `fromP` and `toP` on `[tStart, tEnd]`.
 * Guarantees exact equivalence between the certified trajectory and `sampleMotionRun`.
 */
export function certifyThreePhaseTransition(
  fromP: Placement,
  toP: Placement,
  tStart: number,
  tEnd: number,
  solver: PlacementSolver,
  staffGeoms: readonly StaffGeom[],
  blocks: readonly RigidBlock[],
  worldXAtSec: (sec: number) => number,
  options?: {
    readonly isCut?: boolean
    readonly fromScreenY?: Float64Array
    readonly toScreenY?: Float64Array
    readonly allowBelowMin?: boolean
    readonly skipGeometryCheck?: boolean
  }
): ThreePhaseCertification {
  const invalidPlacement = (): ThreePhaseCertification => ({
    valid: false, mode: options?.isCut ? 'cut' : 'zoomGlide',
    t0: tStart, t1: tStart, t2: tStart, t3: tStart,
    maxRetainedDispPx: 0, sumSqRetainedDispPx: 0, minGapMarginPx: -1, maxInkDeficitPx: 0,
  })
  // The sampler divides by max(1e-6, scale).
  const scaleFloor = 1e-6
  const maxScale = Math.max(fromP.scale, toP.scale)
  const minScale = Math.min(fromP.scale, toP.scale)
  if (!(minScale >= scaleFloor) || !Number.isFinite(maxScale)) return invalidPlacement()
  const dur = Math.max(0, tEnd - tStart)
  const syA = options?.fromScreenY ?? computePlacementScreenY(fromP, staffGeoms)
  const syB = options?.toScreenY ?? computePlacementScreenY(toP, staffGeoms)
  // The glide stores Float32 offsets for every staff, including hidden ones.
  // Bound both screen positions at both ends of the scale range.
  for (let s = 0; s < staffGeoms.length; s++) {
    const center = staffGeoms[s].centerY
    if (!Number.isFinite(syA[s]) || !Number.isFinite(syB[s]) ||
        !Number.isFinite(center * maxScale) ||
        Math.abs(syA[s] / minScale - center) > 3.4e38 ||
        Math.abs(syB[s] / minScale - center) > 3.4e38 ||
        Math.abs(syA[s] / maxScale - center) > 3.4e38 ||
        Math.abs(syB[s] / maxScale - center) > 3.4e38) return invalidPlacement()
  }
  const sameRoster = sameBlockArray(fromP.blocks, toP.blocks)
  const sameScale = fromP.scale === toP.scale

  // Placement block ids are sorted. Accumulate the bounds during the
  // intersection so each candidate edge needs no temporary set or array.
  let retainedCount = 0
  let j = 0
  let dMax = 0
  let maxOffsetPx = 0
  let maxScreenY = 0
  let sumSq = 0
  for (const id of fromP.blocks) {
    while (j < toP.blocks.length && toP.blocks[j] < id) j++
    if (toP.blocks[j] !== id) continue
    retainedCount++
    const blk = blocks[id]
    for (let s = blk.startStaff; s <= blk.endStaff; s++) {
      const d = Math.abs(syB[s] - syA[s])
      // scale * deltaY = screenY - scale * centerY is affine in the
      // blend, so the largest absolute rounding exposure is at an end.
      const center = staffGeoms[s].centerY
      maxScreenY = Math.max(maxScreenY, Math.abs(syA[s]), Math.abs(syB[s]))
      maxOffsetPx = Math.max(
        maxOffsetPx,
        Math.abs(syA[s] - center * fromP.scale),
        Math.abs(syB[s] - center * toP.scale)
      )
      if (d > dMax) dMax = d
      sumSq += d * d
    }
  }
  // Subtraction can still overflow for finite operands of opposite sign.
  if (!Number.isFinite(maxOffsetPx) || !Number.isFinite(sumSq)) return invalidPlacement()
  const hasOut = retainedCount < fromP.blocks.length
  const hasIn = retainedCount < toP.blocks.length

  if (sameRoster && sameScale && dMax <= MOTION_ZERO_GLIDE_EPS_PX) {
    return {
      valid: true, mode: 'hold', t0: tStart, t1: tStart, t2: tStart, t3: tStart,
      maxRetainedDispPx: 0, sumSqRetainedDispPx: 0, minGapMarginPx: 999, maxInkDeficitPx: 0,
    }
  }

  let mode: ThreePhaseTransitionMode
  let tFadeOut = 0
  let tGlide = 0
  let tFadeIn = 0
  let peakZoom = 0
  let zoomLimit = MOTION_MAX_ZOOM_RATE
  let velocityLimit = MOTION_MAX_VEL_PX_SEC

  if (options?.isCut) {
    mode = 'cut'
  } else if (retainedCount === 0) {
    // Disjoint swaps cannot spend time gliding on blank paper. A scale
    // change here would be instantaneous, so it requires an explicit cut.
    mode = sameScale ? 'inPlaceSwap' : 'zoomGlide'
    tFadeOut = hasOut ? MOTION_FADE_SEC : 0
    tFadeIn = hasIn ? MOTION_FADE_SEC : 0
    tGlide = 0
  } else if (sameScale && dMax <= MOTION_ZERO_GLIDE_EPS_PX) {
    mode = 'inPlaceSwap'
    tFadeOut = hasOut ? MOTION_FADE_SEC : 0
    tFadeIn = hasIn ? MOTION_FADE_SEC : 0
    tGlide = 0
  } else {
    mode = sameScale ? 'fixedZoomGlide' : 'zoomGlide'
    tFadeOut = hasOut ? MOTION_FADE_SEC : 0
    tFadeIn = hasIn ? MOTION_FADE_SEC : 0
    const micro = Math.abs(fromP.scale - toP.scale) <= 1e-6 && dMax <= MOTION_MICRO_GLIDE_PX
    peakZoom = zoomFactor(fromP.scale, toP.scale)
    // Near the end of a downward zoom, cancellation in 1 - u is
    // amplified by the scale ratio in a 60 Hz log-scale difference.
    const scaleRatio = maxScale / minScale
    zoomLimit -= 60 * Number.EPSILON * scaleRatio
    // The quintic itself can round above 1. Allow 16 eps per sample
    // for its products and sums, amplified by |from - to| / to.
    // For ordinary zooms the duration padding already covers this.
    const blendError = 16 * Number.EPSILON
    if (fromP.scale > toP.scale) {
      const blendErrorRate = 60 * 2 * blendError * (scaleRatio - 1)
      if (blendErrorRate > MOTION_MAX_ZOOM_RATE * 1e-12) {
        zoomLimit = Math.min(zoomLimit, MOTION_MAX_ZOOM_RATE - blendErrorRate)
      }
      // If u rounds above 1, rendering uses the undershot scale while
      // deltaY divides by the floor. Bound |sy * (scale / safeS - 1)|
      // at both ends of a 60 Hz difference, even for a stationary staff.
      const scaleError = blendError * (fromP.scale - toP.scale)
      const undershoot = Math.max(0, scaleError - (toP.scale - scaleFloor))
      velocityLimit -= 60 * 2 * (undershoot / scaleFloor) * maxScreenY
    }
    // Account for binary64 blending before storage in the Float32 layout.
    velocityLimit -= 60 * 2 * blendError * maxScreenY
    // Float32 deltaY has relative error in the normal range and an
    // absolute spacing of 2^-149 world units in the subnormal range.
    velocityLimit -= 60 * 2 ** -23 * maxOffsetPx
    velocityLimit -= 60 * 2 ** -148 * maxScale
    // Rounding at both frame timestamps can stretch a nominal 1/60 s step.
    const timeRelSlack = 60 * 4 * Number.EPSILON * Math.max(1, Math.abs(tStart), Math.abs(tEnd))
    zoomLimit -= MOTION_MAX_ZOOM_RATE * timeRelSlack
    velocityLimit -= MOTION_MAX_VEL_PX_SEC * timeRelSlack
    tGlide = Math.max(
      micro ? MOTION_MICRO_GLIDE_SEC : MOTION_FADE_SEC,
      velocityLimit > 0 ? (1.875 * dMax) / velocityLimit : Infinity,
      zoomLimit > 0 ? (peakZoom / zoomLimit) * (1 + 1e-12) : Infinity
    )
  }

  const t0 = tStart
  const t1 = t0 + tFadeOut
  let t2 = t1 + tGlide
  // Certify the actual binary64 interval used for interpolation. Adding
  // a short glide to a large timestamp can round the duration down.
  if (tGlide > 0 && Number.isFinite(t2)) {
    while ((1.875 * dMax) / (t2 - t1) > velocityLimit ||
           peakZoom / (t2 - t1) > zoomLimit) {
      t2 += Number.EPSILON * Math.max(1, Math.abs(t1), Math.abs(t2))
    }
  }
  const t3 = t2 + tFadeIn
  if ((mode === 'zoomGlide' && t2 === t1) || !Number.isFinite(t3) || t3 - t0 > dur + 1e-9) {
    return {
      valid: false, mode, t0: tStart, t1: tStart, t2: tStart, t3: tStart,
      maxRetainedDispPx: dMax, sumSqRetainedDispPx: sumSq, minGapMarginPx: -1, maxInkDeficitPx: 0,
    }
  }

  if (mode === 'cut' || options?.skipGeometryCheck) {
    return {
      valid: true, mode, t0, t1, t2, t3,
      maxRetainedDispPx: dMax, sumSqRetainedDispPx: sumSq, minGapMarginPx: 999, maxInkDeficitPx: 0,
    }
  }

  const x0 = worldXAtSec(t0)
  const x1 = worldXAtSec(t1)
  const x2 = worldXAtSec(t2)
  const x3 = worldXAtSec(t3)

  const fadeOutW = tFadeOut > 1e-12 ? solver.worldWindowForXSpan(x0, Math.max(x0, x1), fromP.scale) : null
  const glideW = tGlide > 1e-12 ? solver.worldWindowForXSpan(x1, Math.max(x1, x2), Math.min(fromP.scale, toP.scale)) : null
  const toWin = toP.worldWindow
  const needFadeIn =
    tFadeIn > 1e-12 &&
    (solver.hasDependencies ||
      x2 - solver.leftPx / toP.scale < toWin[0] - 1e-3 ||
      x3 + solver.rightPx / toP.scale > toWin[1] + 1e-3)
  const fadeInW = needFadeIn ? solver.worldWindowForXSpan(x2, Math.max(x2, x3), toP.scale) : null

  const allowBelowMin = Boolean(options?.allowBelowMin || fromP.isOverviewIdentity || toP.isOverviewIdentity)
  const cert = verifyThreePhaseWindows(
    fromP, toP, fadeOutW, glideW, fadeInW, solver, staffGeoms, blocks, syA, syB, allowBelowMin
  )
  return {
    valid: cert.ok,
    mode,
    t0, t1, t2, t3,
    maxRetainedDispPx: dMax,
    sumSqRetainedDispPx: sumSq,
    minGapMarginPx: cert.minGapMarginPx,
    maxInkDeficitPx: cert.maxInkDeficitPx,
  }
}

/**
 * Compile planned shots into non-overlapping `MotionRun[]` timelines using the exact locked-scale
 * three-phase transition model (ZERO scale refits, ZERO union cells).
 */
export function compileMotionRuns(
  shots: readonly PlannedShot[],
  staffGeoms: readonly StaffGeom[],
  blocks: readonly RigidBlock[],
  solver: PlacementSolver,
  worldXAtSec: (sec: number) => number,
  preCertified?: ReadonlyMap<number, ThreePhaseCertification>
): CompileMotionRunsResult {
  const runs: MotionRun[] = []
  const promotedCutShotIndices: number[] = []
  const nShots = shots.length
  if (nShots <= 1) return { runs, promotedCutShotIndices }

  const staffCount = staffGeoms.length
  let runStartIdx = 0

  const flushRun = (first: number, last: number, segs: CertifiedTransitionSegment[]) => {
    if (segs.length === 0) return
    runs.push({
      startSec: shots[first].startSec,
      endSec: shots[last].endSec,
      firstShot: first,
      lastShot: last,
      transitions: segs,
    })
  }

  let curSegs: CertifiedTransitionSegment[] = []
  for (let k = 1; k < nShots; k++) {
    const prev = shots[k - 1]
    const cur = shots[k]
    if (
      cur.transition.kind === 'cut' ||
      prev.placement.isOverviewIdentity !== cur.placement.isOverviewIdentity
    ) {
      flushRun(runStartIdx, k - 1, curSegs)
      curSegs = []
      runStartIdx = k
      continue
    }

    const fromP = prev.placement
    const toP = cur.placement
    const fromSY = computePlacementScreenY(fromP, staffGeoms)
    const toSY = computePlacementScreenY(toP, staffGeoms)
    const allowBelow =
      prev.intent === 'overview' ||
      cur.intent === 'overview' ||
      fromP.staffPx < DIRECTED_MIN_STAFF_PX - 0.05 ||
      toP.staffPx < DIRECTED_MIN_STAFF_PX - 0.05

    // Use planner's pre-certified timing when supplied; otherwise certify cleanly (e.g., authored shot boundaries).
    // Musical J-cut timing rule for non-precertified boundaries at `T = cur.startSec`:
    //   - Pure condensation (outgoing only, no incoming): fade-out starts AT `T` (protects outgoing release up to `T`)
    //   - Any incoming voice (expansion or mixed swap): lead ahead of `T` so incoming reaches `opacity = 1` BY `T`
    //     whenever the previous shot has room without colliding with the previous transition!
    let cert = preCertified?.get(k)
    if (!cert) {
      const prevSet = new Set<number>(fromP.blocks)
      const curSet = new Set<number>(toP.blocks)
      const hasIn = toP.blocks.some((b) => !prevSet.has(b))
      const hasOut = fromP.blocks.some((b) => !curSet.has(b))
      const prevTransEnd = Math.max(
        prev.startSec,
        curSegs.length > 0 ? curSegs[curSegs.length - 1].t3 : prev.startSec
      )

      // First measure exact transition duration cleanly (unbounded end so short gaps still report true probeDur!)
      const probe = certifyThreePhaseTransition(fromP, toP, cur.startSec, cur.startSec + 60, solver, staffGeoms, blocks, worldXAtSec, {
        fromScreenY: fromSY,
        toScreenY: toSY,
        allowBelowMin: allowBelow,
        skipGeometryCheck: true,
      })
      const probeDur = probe.t3 - probe.t0

      if (hasIn && probeDur > 1e-6 && cur.startSec - probeDur >= prevTransEnd + 1e-4) {
        // J-cut pre-arrival: transition finishes right at `T = cur.startSec` (incoming at opacity=1 on beat!)
        const tLeadStart = cur.startSec - probeDur
        const leadCert = certifyThreePhaseTransition(
          fromP, toP, tLeadStart, cur.endSec, solver, staffGeoms, blocks, worldXAtSec,
          { fromScreenY: fromSY, toScreenY: toSY, allowBelowMin: allowBelow }
        )
        if (leadCert.valid) cert = leadCert
      }

      if (!cert) {
        const directCert = certifyThreePhaseTransition(
          fromP, toP, cur.startSec, cur.endSec, solver, staffGeoms, blocks, worldXAtSec,
          { fromScreenY: fromSY, toScreenY: toSY, allowBelowMin: allowBelow }
        )
        if (directCert.valid) {
          cert = directCert
        } else if (hasOut || hasIn) {
          const maxShift = Math.max(0, cur.startSec - prevTransEnd - 1e-3)
          const shift = Math.min(maxShift, Math.max(probeDur, 2 * MOTION_FADE_SEC))
          if (shift > 0.1) {
            // Never bypass geometry certification on committed transitions (ADR-5)
            cert = certifyThreePhaseTransition(
              fromP, toP, cur.startSec - shift, cur.endSec, solver, staffGeoms, blocks, worldXAtSec,
              { fromScreenY: fromSY, toScreenY: toSY, allowBelowMin: allowBelow }
            )
          } else {
            cert = directCert
          }
        } else {
          cert = directCert
        }
      }
    }

    if (!cert.valid || cert.mode === 'cut') {
      promotedCutShotIndices.push(k)
      flushRun(runStartIdx, k - 1, curSegs)
      curSegs = []
      runStartIdx = k
      continue
    }

    if (cert.mode === 'hold') continue

    const retainedStaffMask = new Uint8Array(staffCount)
    const outgoingStaffMask = new Uint8Array(staffCount)
    const incomingStaffMask = new Uint8Array(staffCount)
    for (let s = 0; s < staffCount; s++) {
      const inF = fromP.visibleMask[s] > 0
      const inT = toP.visibleMask[s] > 0
      if (inF && inT) retainedStaffMask[s] = 1
      else if (inF) outgoingStaffMask[s] = 1
      else if (inT) incomingStaffMask[s] = 1
    }

    curSegs.push({
      fromShotIndex: k - 1,
      toShotIndex: k,
      mode: cert.mode,
      t0: cert.t0,
      t1: cert.t1,
      t2: cert.t2,
      t3: cert.t3,
      fromScreenY: fromSY,
      toScreenY: toSY,
      fromTopStaffIdx: fromP.blocks.length > 0 ? blocks[fromP.blocks[0]].startStaff : -1,
      toTopStaffIdx: toP.blocks.length > 0 ? blocks[toP.blocks[0]].startStaff : -1,
      fromWorldTopY: fromP.layout.worldTopY * fromP.scale + fromP.offsetY,
      toWorldTopY: toP.layout.worldTopY * toP.scale + toP.offsetY,
      fromWorldBottomY: fromP.layout.worldBottomY * fromP.scale + fromP.offsetY,
      toWorldBottomY: toP.layout.worldBottomY * toP.scale + toP.offsetY,
      retainedStaffMask,
      outgoingStaffMask,
      incomingStaffMask,
      maxRetainedDispPx: cert.maxRetainedDispPx,
      sumSqRetainedDispPx: cert.sumSqRetainedDispPx,
    })
  }
  flushRun(runStartIdx, nShots - 1, curSegs)

  return { runs, promotedCutShotIndices }
}

// The retained mask can occur on either side of t2 with different sounding
// staves. Keep the four cases separate and leave the transferable run untouched.
type GapPhase = 'outgoing' | 'retainedFrom' | 'retainedTo' | 'incoming'
interface TransitionGaps {
  staffGeoms: readonly StaffGeom[]
  from: PlannedShot
  to: PlannedShot
  gaps: Partial<Record<GapPhase, DirectedFrame['omissions']>>
}
const gapCache = new WeakMap<CertifiedTransitionSegment, TransitionGaps>()

/**
 * Stateless sampler with O(log T) transition lookup and O(log S) stationary shot lookup.
 * Outside active transition windows (`t <= t0` or `t >= t3`), returns the exact stationary
 * `shot.placement.layout` object reference so capture-surface dirty checks skip redundant DOM writes.
 */
export function sampleMotionRun(
  plan: PresentationPlan,
  run: MotionRun,
  timeSec: number
): DirectedFrame {
  const t = clamp(timeSec, run.startSec, run.endSec)
  const shots = plan.shots
  const trs = run.transitions

  // Binary search for any active transition containing `t` (`t0 < t < t3`)
  let lo = 0
  let hi = trs.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const seg = trs[mid]
    if (t <= seg.t0) {
      hi = mid - 1
    } else if (t >= seg.t3) {
      lo = mid + 1
    } else {
      return sampleTransition(plan, seg, t)
    }
  }

  // lo separates completed transitions from upcoming ones. Only holds can lie between them.
  const nextTr = lo < trs.length ? trs[lo] : undefined
  let sLo = lo > 0 ? trs[lo - 1].toShotIndex : run.firstShot
  let sHi = nextTr && t <= nextTr.t0 ? Math.min(run.lastShot, nextTr.toShotIndex - 1) : run.lastShot
  while (sLo < sHi) {
    const sMid = (sLo + sHi + 1) >>> 1
    if (shots[sMid].startSec <= t) sLo = sMid
    else sHi = sMid - 1
  }
  const shot = shots[sLo]
  return {
    layout: shot.placement.layout,
    scale: shot.placement.scale,
    offsetY: shot.placement.offsetY,
    svgH: shot.placement.svgH,
    playheadX: plan.playheadX,
    omissions: shot.omissions,
    activeShotId: shot.id,
    intent: shot.intent,
    inTransition: false,
  }
}

function sampleTransition(plan: PresentationPlan, activeTr: CertifiedTransitionSegment, t: number): DirectedFrame {
  const shots = plan.shots
  const fromShot = shots[activeTr.fromShotIndex]
  const toShot = shots[activeTr.toShotIndex]
  const fromP = fromShot.placement
  const toP = toShot.placement
  const activeShot = t < activeTr.t2 ? fromShot : toShot
  const moving = t >= activeTr.t1 && t < activeTr.t2
  const glide = moving ? smootherstep((t - activeTr.t1) / Math.max(1e-9, activeTr.t2 - activeTr.t1)) : 0
  const scale = moving ? fromP.scale * (1 - glide) + toP.scale * glide : activeShot.placement.scale

  // The horizontal camera only reads scale. Defer per-staff work until a
  // renderer needs it, sharing the same visibility mask in either read order.
  let detail: ReturnType<typeof transitionLayout> | undefined
  let omissionsMemo: DirectedFrame['omissions'] | undefined
  const materialize = () => detail ??= transitionLayout(plan, activeTr, t, glide, scale)
  return {
    get layout() { return materialize().layout },
    scale,
    offsetY: moving ? 0 : activeShot.placement.offsetY,
    svgH: activeShot.placement.svgH,
    playheadX: plan.playheadX,
    get omissions() {
      if (omissionsMemo) return omissionsMemo
      if (!activeShot.sounding) return activeShot.omissions
      const { layout, gapPhase } = materialize()
      let cached = gapCache.get(activeTr)
      if (!cached || cached.staffGeoms !== plan.staffGeoms || cached.from !== fromShot || cached.to !== toShot) {
        cached = { staffGeoms: plan.staffGeoms, from: fromShot, to: toShot, gaps: {} }
        gapCache.set(activeTr, cached)
      }
      omissionsMemo = cached.gaps[gapPhase] ??= computeOmittedGapsForMask(
        layout.visible, activeShot.sounding, plan.staffGeoms
      )
      return omissionsMemo
    },
    activeShotId: activeShot.id,
    intent: activeShot.intent,
    inTransition: true,
  }
}

function transitionLayout(
  plan: PresentationPlan, activeTr: CertifiedTransitionSegment, t: number, glide: number, scale: number
) {
  const fromP = plan.shots[activeTr.fromShotIndex].placement
  const toP = plan.shots[activeTr.toShotIndex].placement
  const S = plan.staffCount
  const opacity = new Float32Array(S)
  const visible = new Uint8Array(S)
  const deltaY = new Float32Array(S)
  let gapPhase: GapPhase
  let worldTopY: number
  let worldBottomY: number

  if (t < activeTr.t1) {
    // Phase 1 (Fade-out): ALL blocks of `fromP` frozen at `fromP.screenY`, outgoing `1 -> 0`
    const u = (t - activeTr.t0) / Math.max(1e-9, activeTr.t1 - activeTr.t0)
    const fade = 1 - smootherstep(u)
    gapPhase = fade > 1e-4 ? 'outgoing' : 'retainedFrom'
    deltaY.set(fromP.layout.deltaY)
    worldTopY = fromP.layout.worldTopY
    worldBottomY = fromP.layout.worldBottomY
    for (let s = 0; s < S; s++) {
      if (activeTr.retainedStaffMask[s]) {
        opacity[s] = 1
        visible[s] = 1
      } else if (activeTr.outgoingStaffMask[s]) {
        opacity[s] = fade
        visible[s] = fade > 1e-4 ? 1 : 0
      }
    }
  } else if (t < activeTr.t2) {
    // Phase 2 (Glide): ONLY retained blocks visible (`alpha = 1`), exact affine quintic blend
    const u = glide
    gapPhase = 'retainedFrom'
    const safeS = Math.max(1e-6, scale)
    for (let s = 0; s < S; s++) {
      const sy = activeTr.fromScreenY[s] * (1 - u) + activeTr.toScreenY[s] * u
      deltaY[s] = sy / safeS - plan.staffGeoms[s].centerY
      if (activeTr.retainedStaffMask[s]) {
        opacity[s] = 1
        visible[s] = 1
      }
    }
    worldTopY = (activeTr.fromWorldTopY * (1 - u) + activeTr.toWorldTopY * u) / safeS
    worldBottomY = (activeTr.fromWorldBottomY * (1 - u) + activeTr.toWorldBottomY * u) / safeS
  } else {
    // Phase 3 (Fade-in): ALL blocks of `toP` frozen at `toP.screenY`, incoming `0 -> 1`
    const u = (t - activeTr.t2) / Math.max(1e-9, activeTr.t3 - activeTr.t2)
    const fade = smootherstep(u)
    deltaY.set(toP.layout.deltaY)
    worldTopY = toP.layout.worldTopY
    worldBottomY = toP.layout.worldBottomY
    let anyVis = false
    for (let s = 0; s < S; s++) {
      if (activeTr.retainedStaffMask[s]) {
        opacity[s] = 1
        visible[s] = 1
        anyVis = true
      } else if (activeTr.incomingStaffMask[s]) {
        opacity[s] = fade
        if (fade > 1e-4) {
          visible[s] = 1
          anyVis = true
        }
      }
    }
    // Disjoint boundary `t === t2`: keep incoming softly attached (`alpha = 0.002`) so `visibleCount > 0`
    gapPhase = fade > 1e-4 || !anyVis ? 'incoming' : 'retainedTo'
    if (!anyVis) {
      for (let s = 0; s < S; s++) {
        if (activeTr.incomingStaffMask[s]) {
          opacity[s] = 0.002
          visible[s] = 1
        }
      }
    }
  }

  // Top-pinned ownership & opacity track: always bound to an actual rendered top staff,
  // switching owners only at zero opacity so annotations never drift or float over empty space.
  const a = activeTr.fromTopStaffIdx
  const b = activeTr.toTopStaffIdx
  const aRetained = a >= 0 && activeTr.retainedStaffMask[a] > 0
  const bRetained = b >= 0 && activeTr.retainedStaffMask[b] > 0
  let topAnchorStaffIdx = -1
  let topAnchorOpacity = 0

  if (a >= 0 && a === b) {
    topAnchorStaffIdx = a
    topAnchorOpacity = 1
  } else if (!aRetained && !bRetained) {
    if (t < activeTr.t1 && a >= 0) {
      topAnchorStaffIdx = a
      topAnchorOpacity = 1 - smootherstep((t - activeTr.t0) / Math.max(1e-9, activeTr.t1 - activeTr.t0))
    } else if (t >= activeTr.t2 && b >= 0) {
      topAnchorStaffIdx = b
      topAnchorOpacity = smootherstep((t - activeTr.t2) / Math.max(1e-9, activeTr.t3 - activeTr.t2))
    }
  } else if (!aRetained && bRetained) {
    if (activeTr.t3 > activeTr.t1 + 1e-9) {
      if (t < activeTr.t1) {
        topAnchorStaffIdx = a
        topAnchorOpacity = 1 - smootherstep((t - activeTr.t0) / Math.max(1e-9, activeTr.t1 - activeTr.t0))
      } else {
        topAnchorStaffIdx = b
        topAnchorOpacity = smootherstep((t - activeTr.t1) / Math.max(1e-9, activeTr.t3 - activeTr.t1))
      }
    } else {
      const u = (t - activeTr.t0) / Math.max(1e-9, activeTr.t1 - activeTr.t0)
      if (u < 0.5) {
        topAnchorStaffIdx = a
        topAnchorOpacity = 1 - smootherstep(2 * u)
      } else {
        topAnchorStaffIdx = b
        topAnchorOpacity = smootherstep(2 * u - 1)
      }
    }
  } else if (aRetained && !bRetained) {
    if (activeTr.t2 > activeTr.t0 + 1e-9) {
      if (t < activeTr.t2) {
        topAnchorStaffIdx = a
        topAnchorOpacity = 1 - smootherstep((t - activeTr.t0) / Math.max(1e-9, activeTr.t2 - activeTr.t0))
      } else {
        topAnchorStaffIdx = b
        topAnchorOpacity = smootherstep((t - activeTr.t2) / Math.max(1e-9, activeTr.t3 - activeTr.t2))
      }
    } else {
      const u = (t - activeTr.t2) / Math.max(1e-9, activeTr.t3 - activeTr.t2)
      if (u < 0.5) {
        topAnchorStaffIdx = a
        topAnchorOpacity = 1 - smootherstep(2 * u)
      } else {
        topAnchorStaffIdx = b
        topAnchorOpacity = smootherstep(2 * u - 1)
      }
    }
  }

  const top0 = plan.staffGeoms[0]?.topY ?? 0
  const topAnchorDeltaY =
    topAnchorStaffIdx >= 0 && topAnchorStaffIdx < S
      ? plan.staffGeoms[topAnchorStaffIdx].topY + deltaY[topAnchorStaffIdx] - top0
      : 0

  const layout: FrameLayout = {
    deltaY,
    opacity,
    visible,
    topAnchorDeltaY,
    topAnchorStaffIdx,
    topAnchorOpacity,
    worldTopY,
    worldBottomY,
    inkWorldTopY: worldTopY,
    inkWorldBottomY: worldBottomY,
    isIdentity: false,
  }

  return { layout, gapPhase }
}
