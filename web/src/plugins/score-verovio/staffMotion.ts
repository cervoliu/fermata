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
  readonly fromTopAnchorY: number
  readonly toTopAnchorY: number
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
  const dur = Math.max(0, tEnd - tStart)
  const syA = options?.fromScreenY ?? computePlacementScreenY(fromP, staffGeoms)
  const syB = options?.toScreenY ?? computePlacementScreenY(toP, staffGeoms)
  const sameRoster = sameBlockArray(fromP.blocks, toP.blocks)
  const sameScale = Math.abs(fromP.scale - toP.scale) <= 1e-6

  const setB = new Set<number>(toP.blocks)
  const retained = fromP.blocks.filter((b) => setB.has(b))
  const hasOut = retained.length < fromP.blocks.length
  const hasIn = retained.length < toP.blocks.length

  let dMax = 0
  let sumSq = 0
  for (let i = 0; i < retained.length; i++) {
    const blk = blocks[retained[i]]
    for (let s = blk.startStaff; s <= blk.endStaff; s++) {
      const d = Math.abs(syB[s] - syA[s])
      if (d > dMax) dMax = d
      sumSq += d * d
    }
  }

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

  if (options?.isCut) {
    mode = 'cut'
  } else if (retained.length === 0) {
    // Disjoint swap: fade out frozen `fromP`, then fade in frozen `toP` (zero blank-paper glide frames!)
    mode = sameScale ? 'inPlaceSwap' : 'zoomGlide'
    tFadeOut = hasOut ? MOTION_FADE_SEC : 0
    tFadeIn = hasIn ? MOTION_FADE_SEC : 0
    tGlide = 0
  } else if (sameScale && dMax <= MOTION_ZERO_GLIDE_EPS_PX) {
    mode = 'inPlaceSwap'
    tFadeOut = hasOut ? MOTION_FADE_SEC : 0
    tFadeIn = hasIn ? MOTION_FADE_SEC : 0
    tGlide = 0
  } else if (sameScale) {
    mode = 'fixedZoomGlide'
    tFadeOut = hasOut ? MOTION_FADE_SEC : 0
    tFadeIn = hasIn ? MOTION_FADE_SEC : 0
    const minGlide = dMax <= MOTION_MICRO_GLIDE_PX ? MOTION_MICRO_GLIDE_SEC : MOTION_FADE_SEC
    tGlide = Math.max(minGlide, (1.875 * dMax) / MOTION_MAX_VEL_PX_SEC)
  } else {
    mode = 'zoomGlide'
    tFadeOut = hasOut ? MOTION_FADE_SEC : 0
    tFadeIn = hasIn ? MOTION_FADE_SEC : 0
    const dLn = Math.abs(Math.log(toP.scale / Math.max(1e-6, fromP.scale)))
    tGlide = Math.max(
      MOTION_FADE_SEC,
      (1.875 * dMax) / MOTION_MAX_VEL_PX_SEC,
      (1.875 * dLn) / MOTION_MAX_ZOOM_RATE
    )
  }

  const totalTrans = tFadeOut + tGlide + tFadeIn
  if (totalTrans > dur + 1e-9) {
    return {
      valid: false, mode, t0: tStart, t1: tStart, t2: tStart, t3: tStart,
      maxRetainedDispPx: dMax, sumSqRetainedDispPx: sumSq, minGapMarginPx: -1, maxInkDeficitPx: 0,
    }
  }

  const t0 = tStart
  const t1 = t0 + tFadeOut
  const t2 = t1 + tGlide
  const t3 = t2 + tFadeIn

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
    if (cur.transition.kind === 'cut') {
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

    const top0 = staffGeoms[0]?.topY ?? 0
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
      fromTopAnchorY: (top0 + fromP.layout.topAnchorDeltaY) * fromP.scale + fromP.offsetY,
      toTopAnchorY: (top0 + toP.layout.topAnchorDeltaY) * toP.scale + toP.offsetY,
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

/**
 * Stateless O(log T) sampler for a three-phase `MotionRun` (`Certificate === Sampler`).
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
  let activeTr: CertifiedTransitionSegment | null = null
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const seg = trs[mid]
    if (t <= seg.t0) {
      hi = mid - 1
    } else if (t >= seg.t3) {
      lo = mid + 1
    } else {
      activeTr = seg
      break
    }
  }

  if (!activeTr) {
    // Stationary shot body: find shot containing `t` strictly respecting `t <= seg.t0 -> fromShot`
    let sIdx = run.firstShot
    for (let i = 0; i < trs.length; i++) {
      if (t >= trs[i].t3) sIdx = trs[i].toShotIndex
      else break
    }
    // Also advance across zero-motion hold boundaries inside the run
    while (sIdx < run.lastShot && shots[sIdx + 1].startSec <= t) {
      // Do not cross an upcoming transition whose t0 >= t
      const nextTr = trs.find((seg) => seg.toShotIndex === sIdx + 1)
      if (nextTr && t <= nextTr.t0) break
      sIdx++
    }
    const shot = shots[sIdx]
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

  const fromShot = shots[activeTr.fromShotIndex]
  const toShot = shots[activeTr.toShotIndex]
  const fromP = fromShot.placement
  const toP = toShot.placement
  const S = plan.staffCount
  const opacity = new Float32Array(S)
  const visible = new Uint8Array(S)
  const deltaY = new Float32Array(S)

  let scale: number
  let offsetY: number
  let topAnchorDeltaY: number
  let worldTopY: number
  let worldBottomY: number

  if (t < activeTr.t1) {
    // Phase 1 (Fade-out): ALL blocks of `fromP` frozen at `fromP.screenY`, outgoing `1 -> 0`
    const u = (t - activeTr.t0) / Math.max(1e-9, activeTr.t1 - activeTr.t0)
    const fade = 1 - smootherstep(u)
    scale = fromP.scale
    offsetY = fromP.offsetY
    deltaY.set(fromP.layout.deltaY)
    topAnchorDeltaY = fromP.layout.topAnchorDeltaY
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
    const u = smootherstep((t - activeTr.t1) / Math.max(1e-9, activeTr.t2 - activeTr.t1))
    scale = fromP.scale * (1 - u) + toP.scale * u
    offsetY = 0
    const safeS = Math.max(1e-6, scale)
    for (let s = 0; s < S; s++) {
      const sy = activeTr.fromScreenY[s] * (1 - u) + activeTr.toScreenY[s] * u
      deltaY[s] = sy / safeS - plan.staffGeoms[s].centerY
      if (activeTr.retainedStaffMask[s]) {
        opacity[s] = 1
        visible[s] = 1
      }
    }
    const topAnchorY = activeTr.fromTopAnchorY * (1 - u) + activeTr.toTopAnchorY * u
    topAnchorDeltaY = topAnchorY / safeS - (plan.staffGeoms[0]?.topY ?? 0)
    worldTopY = (activeTr.fromWorldTopY * (1 - u) + activeTr.toWorldTopY * u) / safeS
    worldBottomY = (activeTr.fromWorldBottomY * (1 - u) + activeTr.toWorldBottomY * u) / safeS
  } else {
    // Phase 3 (Fade-in): ALL blocks of `toP` frozen at `toP.screenY`, incoming `0 -> 1`
    const u = (t - activeTr.t2) / Math.max(1e-9, activeTr.t3 - activeTr.t2)
    const fade = smootherstep(u)
    scale = toP.scale
    offsetY = toP.offsetY
    deltaY.set(toP.layout.deltaY)
    topAnchorDeltaY = toP.layout.topAnchorDeltaY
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
    if (!anyVis) {
      for (let s = 0; s < S; s++) {
        if (activeTr.incomingStaffMask[s]) {
          opacity[s] = 0.002
          visible[s] = 1
        }
      }
    }
  }

  const layout: FrameLayout = {
    deltaY,
    opacity,
    visible,
    topAnchorDeltaY,
    worldTopY,
    worldBottomY,
    inkWorldTopY: worldTopY,
    inkWorldBottomY: worldBottomY,
    isIdentity: false,
  }

  const activeShot = t < activeTr.t2 ? fromShot : toShot
  const soundingMask = activeShot.sounding
  const omissions = soundingMask
    ? computeOmittedGapsForMask(visible, soundingMask, plan.staffGeoms)
    : activeShot.omissions

  return {
    layout,
    scale,
    offsetY,
    svgH: activeShot.placement.svgH,
    playheadX: plan.playheadX,
    omissions,
    activeShotId: activeShot.id,
    intent: activeShot.intent,
    inTransition: true,
  }
}
