import type { DirectionShotIntent } from '../../core/types'
import type { StaffGeom } from './staffGutter'
import type { FrameLayout, Placement, RigidBlock } from './placementSolver'

export const TRANSITION_MOVE_MIN_SEC = 0.8
export const TRANSITION_MOVE_MAX_SEC = 2.2
/** Legacy alias kept for external/test imports. */
export const TRANSITION_MOVE_SEC = TRANSITION_MOVE_MIN_SEC
export const TRANSITION_FADE_CUT_SEC = 0.26
export const TRANSITION_LEAD_FINISH_SEC = 0.05
/** Comfortable peak screen-space velocity ceiling (px/s) for retained staves during Phase 2 glide. */
const TRANSITION_MAX_PEAK_VEL_PX = 420
const TRANSITION_TIGHT_EXCHANGE_CAP_SEC = 0.85

/** One contiguous run of hidden staves containing >=1 sounding staff during a shot. */
export interface OmittedStaffGap {
  readonly position: 'above' | 'between' | 'below'
  readonly hiddenStaffIndices: readonly number[]
  readonly soundingCount: number
  readonly soundingLabels: readonly string[]
  readonly prevVisibleStaffIdx: number
  readonly nextVisibleStaffIdx: number
  readonly opacity: number
}

export type PlannedTransitionKind = 'none' | 'move' | 'fade-cut' | 'cut'

/** Musical timing guards derived from performed note intervals around a shot boundary. */
export interface TransitionConstraints {
  /** Earliest audio time outgoing blocks may start fading without cutting off a sounding note. */
  readonly earliestOutgoingFadeSec?: number
  /** Latest audio time incoming blocks must finish fading in before their first attack. */
  readonly latestIncomingReadySec?: number
  /** True when the boundary falls inside musical silence (allows soft fade-cut on disjoint shots). */
  readonly silentBoundary?: boolean
}

export interface PlannedTransition {
  readonly kind: PlannedTransitionKind
  readonly startSec: number
  readonly fadeOutEndSec: number
  readonly moveEndSec: number
  readonly endSec: number
  readonly outgoing: readonly number[]
  readonly retained: readonly number[]
  readonly incoming: readonly number[]
}

export interface PlannedShot {
  readonly id: string
  readonly intent: DirectionShotIntent
  readonly source: 'authored' | 'auto'
  readonly seqStart: number
  readonly seqEnd: number
  readonly perfTickStart: number
  readonly perfTickEnd: number
  readonly startSec: number
  readonly endSec: number
  readonly placement: Placement
  readonly primaryMask: Uint8Array
  readonly omissions: readonly OmittedStaffGap[]
  readonly transition: PlannedTransition
}

export type DirectionDiagnosticCode =
  | 'DIRECTION_ROSTER_HASH_MISMATCH'
  | 'DIRECTION_PRIMARY_BELOW_MIN'
  | 'DIRECTION_UNKNOWN_REF'
  | 'DIRECTION_PASS_UNUSED'

export interface DirectionDiagnostic {
  readonly code: DirectionDiagnosticCode
  readonly severity: 'warning'
  readonly message: string
  readonly shotId?: string
  readonly fittedStaffPx?: number
  readonly minimumStaffPx?: number
  readonly suggestedDropRefs?: readonly string[]
}

export interface PresentationPlan {
  readonly durationSec: number
  readonly hostW: number
  readonly hostH: number
  readonly topPadPx: number
  readonly bottomPadPx: number
  readonly playheadX: number
  readonly staffCount: number
  readonly staffGeoms: readonly StaffGeom[]
  readonly blocks: readonly RigidBlock[]
  readonly origWorldTopY: number
  readonly origWorldBottomY: number
  readonly shots: readonly PlannedShot[]
  readonly diagnostics: readonly DirectionDiagnostic[]
  readonly authored: boolean
}

export interface DirectedFrame {
  readonly layout: FrameLayout
  readonly scale: number
  readonly offsetY: number
  readonly svgH: number
  readonly playheadX: number
  readonly omissions: readonly OmittedStaffGap[]
  readonly activeShotId: string
  readonly intent: DirectionShotIntent
  readonly inTransition: boolean
}

const clamp = (v: number, lo: number, hi: number): number => (v <= lo ? lo : v >= hi ? hi : v)

/** C2-continuous quintic smootherstep (zero velocity and zero acceleration at 0 and 1). */
export function smootherstep(u: number): number {
  const x = clamp(u, 0, 1)
  return x * x * x * (x * (x * 6 - 15) + 10)
}

/**
 * Partition hidden staves into contiguous runs and report those containing >=1 sounding staff
 * so the gutter can display honest, quiet Urtext omission markers (`⋮ +N`).
 */
export function computeOmittedGapsForMask(
  visibleMask: Uint8Array,
  soundingMask: Uint8Array,
  staffGeoms: readonly StaffGeom[]
): OmittedStaffGap[] {
  const n = staffGeoms.length
  const gaps: OmittedStaffGap[] = []
  let i = 0
  while (i < n) {
    if (visibleMask[i] > 0) {
      i++
      continue
    }
    const runStart = i
    const hiddenStaffIndices: number[] = []
    const soundingLabels: string[] = []
    while (i < n && visibleMask[i] === 0) {
      hiddenStaffIndices.push(i)
      if (soundingMask[i] > 0) {
        soundingLabels.push(staffGeoms[i].label)
      }
      i++
    }
    if (soundingLabels.length > 0) {
      const prevVis = runStart - 1
      const nextVis = i < n ? i : -1
      const position: 'above' | 'between' | 'below' =
        prevVis < 0 ? 'above' : nextVis < 0 ? 'below' : 'between'
      gaps.push({
        position,
        hiddenStaffIndices,
        soundingCount: soundingLabels.length,
        soundingLabels,
        prevVisibleStaffIdx: prevVis,
        nextVisibleStaffIdx: nextVis,
        opacity: 1,
      })
    }
  }
  return gaps
}

/**
 * Determine whether two adjacent placements actually differ in visible blocks, scale, offsetY,
 * or per-staff vertical deltaY.
 */
export function placementsVisuallyDiffer(a: Placement, b: Placement): boolean {
  if (a.isOverviewIdentity !== b.isOverviewIdentity) return true
  if (Math.abs(a.scale - b.scale) > 1e-5) return true
  if (Math.abs(a.offsetY - b.offsetY) > 0.5) return true
  if (a.blocks.length !== b.blocks.length) return true
  for (let i = 0; i < a.blocks.length; i++) {
    if (a.blocks[i] !== b.blocks[i]) return true
  }
  for (let s = 0; s < a.layout.deltaY.length; s++) {
    if (a.visibleMask[s] && Math.abs(a.layout.deltaY[s] - b.layout.deltaY[s]) > 1) {
      return true
    }
  }
  return false
}

function measureRetainedMaxScreenDispPx(
  pA: Placement,
  pB: Placement,
  retained: readonly number[],
  blocks: readonly RigidBlock[],
  staffGeoms: readonly StaffGeom[]
): number {
  let maxDisp = 0
  for (let i = 0; i < retained.length; i++) {
    const blk = blocks[retained[i]]
    if (!blk) continue
    const s0 = blk.startStaff
    const sg = staffGeoms[s0]
    if (!sg) continue
    const yA = (sg.topY + pA.layout.deltaY[s0]) * pA.scale + pA.offsetY
    const yB = (sg.topY + pB.layout.deltaY[s0]) * pB.scale + pB.offsetY
    const d = Math.abs(yB - yA)
    if (d > maxDisp) maxDisp = d
  }
  const scaleRatio = Math.max(pA.scale, pB.scale) / Math.max(1e-6, Math.min(pA.scale, pB.scale))
  const scaleEquiv = Math.log(Math.max(1, scaleRatio)) * 280
  return Math.max(maxDisp, scaleEquiv)
}

/**
 * Compile a verified, displacement-aware, musically guarded transition between `prevShot`
 * and an incoming shot at `startSec`.
 * - Disjoint shots default to a clean musical `'cut'` (zero blank-paper flash), using `'fade-cut'`
 *   only when the boundary sits inside genuine silence.
 * - Shared-block `'move'` transitions size their duration to screen-space displacement (0.8–2.2s)
 *   and respect outgoing release / incoming attack guards so sounding voices aren't erased early.
 */
export function compileShotTransition(
  prevShot: PlannedShot | undefined,
  nextPlacement: Placement,
  startSec: number,
  endSec: number,
  requestedPolicy: 'auto' | 'cut' = 'auto',
  constraints?: TransitionConstraints,
  blocks?: readonly RigidBlock[],
  staffGeoms?: readonly StaffGeom[]
): PlannedTransition {
  const emptyCut = (kind: 'none' | 'cut'): PlannedTransition => ({
    kind,
    startSec,
    fadeOutEndSec: startSec,
    moveEndSec: startSec,
    endSec: startSec,
    outgoing: [],
    retained: [],
    incoming: [],
  })

  if (!prevShot || !placementsVisuallyDiffer(prevShot.placement, nextPlacement)) {
    return emptyCut('none')
  }
  if (requestedPolicy === 'cut') {
    return emptyCut('cut')
  }

  const prevBlockSet = new Set<number>(prevShot.placement.blocks)
  const nextBlockSet = new Set<number>(nextPlacement.blocks)
  const outgoing: number[] = []
  const retained: number[] = []
  const incoming: number[] = []
  for (const b of prevShot.placement.blocks) {
    if (nextBlockSet.has(b)) retained.push(b)
    else outgoing.push(b)
  }
  for (const b of nextPlacement.blocks) {
    if (!prevBlockSet.has(b)) incoming.push(b)
  }

  const prevDur = Math.max(0, prevShot.endSec - prevShot.startSec)
  const curDur = Math.max(0, endSec - startSec)
  const prevEndBound = prevShot.transition.endSec

  // Disjoint shots: clean direct cut at the musical boundary (zero blank-paper flash).
  // Reserve fade-cut strictly for genuine silent boundaries.
  if (retained.length === 0) {
    if (!constraints?.silentBoundary) {
      return emptyCut('cut')
    }
    const maxDur = Math.min(TRANSITION_FADE_CUT_SEC, prevDur * 0.35, Math.max(0.16, curDur * 0.35))
    const transEnd = clamp(startSec - TRANSITION_LEAD_FINISH_SEC, prevEndBound, endSec)
    const transStart = Math.max(prevEndBound, transEnd - Math.max(0, maxDur))
    if (transEnd - transStart < 0.06) {
      return emptyCut('cut')
    }
    const mid = (transStart + transEnd) * 0.5
    return {
      kind: 'fade-cut',
      startSec: transStart,
      fadeOutEndSec: mid,
      moveEndSec: mid,
      endSec: transEnd,
      outgoing,
      retained,
      incoming,
    }
  }

  // Displacement-aware pacing: small adjustments stay ~0.8-1.0s; large orchestral shifts glide up to ~2.2s
  const maxDispPx =
    blocks && staffGeoms
      ? measureRetainedMaxScreenDispPx(prevShot.placement, nextPlacement, retained, blocks, staffGeoms)
      : 120
  const rawMoveDur = clamp(
    Math.max(0.38, (1.875 * maxDispPx) / TRANSITION_MAX_PEAK_VEL_PX),
    0.38,
    1.28
  )
  const rawOutDur = outgoing.length > 0 ? clamp(0.26 + 0.03 * outgoing.length, 0.26, 0.46) : 0
  const rawInDur = incoming.length > 0 ? clamp(0.26 + 0.03 * incoming.length, 0.26, 0.46) : 0
  const desiredTotal = clamp(
    rawOutDur + rawMoveDur + rawInDur,
    TRANSITION_MOVE_MIN_SEC,
    TRANSITION_MOVE_MAX_SEC
  )

  const earliestOut = constraints?.earliestOutgoingFadeSec
  const latestIn = constraints?.latestIncomingReadySec

  let transStart: number
  let transEnd: number

  if (outgoing.length === 0) {
    // Pure expansion (nothing disappears): finish before incoming attack with full smooth duration
    const capDur = Math.min(desiredTotal, prevDur * 0.55)
    const targetEnd = latestIn ?? startSec - TRANSITION_LEAD_FINISH_SEC
    transEnd = clamp(targetEnd, prevEndBound, endSec)
    transStart = Math.max(prevEndBound, transEnd - capDur)
  } else if (incoming.length === 0) {
    // Pure condensation (nothing new enters): never fade departing voices out before their release!
    const capDur = Math.min(desiredTotal, Math.max(0.35, curDur * 0.5))
    const targetStart = earliestOut !== undefined ? Math.max(prevEndBound, earliestOut) : startSec
    transStart = clamp(targetStart, prevEndBound, endSec)
    transEnd = clamp(transStart + capDur, transStart, Math.max(transStart, endSec - 0.05))
  } else {
    // Mixed exchange (both outgoing and incoming blocks):
    // Strictly respect outgoing release & incoming attack guards so sounding voices are NEVER erased early.
    // If the release-to-attack interval cannot safely accommodate a smooth glide, fall back cleanly to 'cut'.
    const targetEnd = clamp(latestIn ?? startSec - TRANSITION_LEAD_FINISH_SEC, prevEndBound, endSec)
    const guardedStart = earliestOut !== undefined ? Math.max(prevEndBound, earliestOut) : prevEndBound
    const guardedSpan = targetEnd - guardedStart

    if (guardedSpan >= 0.45) {
      const dur = Math.min(desiredTotal, guardedSpan, Math.max(0.45, (prevDur + curDur) * 0.35))
      transEnd = targetEnd
      transStart = Math.max(guardedStart, transEnd - dur)
    } else if (earliestOut === undefined) {
      // No sounding outgoing voice near the boundary: safe compact pre-boundary transition
      const compactCap = Math.min(
        TRANSITION_TIGHT_EXCHANGE_CAP_SEC,
        desiredTotal,
        prevDur * 0.45,
        Math.max(0.25, curDur * 0.45)
      )
      transEnd = targetEnd
      transStart = Math.max(prevEndBound, transEnd - compactCap)
    } else {
      return emptyCut('cut')
    }
  }

  const actualTotal = transEnd - transStart
  if (actualTotal < 0.08) {
    return emptyCut('cut')
  }

  const sumRaw = Math.max(1e-6, rawOutDur + rawMoveDur + rawInDur)
  const outDur = actualTotal * (rawOutDur / sumRaw)
  const moveDur = actualTotal * (rawMoveDur / sumRaw)
  const fadeOutEndSec = transStart + outDur
  const moveEndSec = fadeOutEndSec + moveDur

  return {
    kind: 'move',
    startSec: transStart,
    fadeOutEndSec,
    moveEndSec,
    endSec: transEnd,
    outgoing,
    retained,
    incoming,
  }
}

/**
 * Pure, stateless O(log N) random-access sampler for `PresentationPlan`.
 * - Stationary inside every shot body (returns exact pre-solved `Placement` reference, O(1) dirty check).
 * - Direct screen-Y trajectory interpolation across transitions (zero fractional-weight re-compaction,
 *   zero mid-transition zoom-out dip, zero blank dead zone on disjoint cuts).
 */
export function samplePresentationPlan(
  plan: PresentationPlan,
  timeSec: number
): DirectedFrame {
  const t = clamp(Number.isFinite(timeSec) ? timeSec : 0, 0, plan.durationSec)
  const shots = plan.shots
  if (shots.length === 0) {
    const emptyLayout: FrameLayout = {
      deltaY: new Float32Array(plan.staffCount),
      opacity: new Float32Array(plan.staffCount).fill(1),
      visible: new Uint8Array(plan.staffCount).fill(1),
      topAnchorDeltaY: 0,
      worldTopY: plan.origWorldTopY,
      worldBottomY: plan.origWorldBottomY,
      inkWorldTopY: plan.origWorldTopY,
      inkWorldBottomY: plan.origWorldBottomY,
      isIdentity: true,
    }
    const availH = Math.max(1, plan.hostH - plan.topPadPx - plan.bottomPadPx)
    const scale = Math.max(0.001, availH / Math.max(1, plan.origWorldBottomY - plan.origWorldTopY))
    return {
      layout: emptyLayout,
      scale,
      offsetY: plan.topPadPx - plan.origWorldTopY * scale,
      svgH: plan.hostH,
      playheadX: plan.playheadX,
      omissions: [],
      activeShotId: 'fallback',
      intent: 'overview',
      inTransition: false,
    }
  }

  // Binary search for latest shot whose `transition.startSec <= t`
  let lo = 0
  let hi = shots.length - 1
  let idx = 0
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (shots[mid].transition.startSec <= t) {
      idx = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }

  const shot = shots[idx]
  const tr = shot.transition

  // Stationary shot body (or instantaneous cut): return exact pre-solved placement
  if (
    idx === 0 ||
    tr.kind === 'none' ||
    tr.kind === 'cut' ||
    tr.endSec <= tr.startSec + 1e-6 ||
    t >= tr.endSec
  ) {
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

  const prev = shots[idx - 1]
  const pA = prev.placement
  const pB = shot.placement
  const u = clamp((t - tr.startSec) / (tr.endSec - tr.startSec), 0, 1)

  // Regime B: disjoint fade-cut (0ms blank void; exact static prev for u < 0.5, exact static next for u >= 0.5)
  if (tr.kind === 'fade-cut') {
    const isOut = u < 0.5
    const alpha = isOut ? 1 - smootherstep(u / 0.5) : smootherstep((u - 0.5) / 0.5)
    const src = isOut ? pA : pB
    const srcShot = isOut ? prev : shot
    const opacity = new Float32Array(plan.staffCount)
    const visible = new Uint8Array(plan.staffCount)
    for (let s = 0; s < plan.staffCount; s++) {
      if (src.visibleMask[s]) {
        opacity[s] = alpha
        visible[s] = alpha > 0.002 ? 1 : 0
      }
    }
    const omissions: OmittedStaffGap[] =
      alpha > 0.02
        ? srcShot.omissions.map((g) => ({ ...g, opacity: g.opacity * alpha }))
        : []
    return {
      layout: {
        deltaY: src.layout.deltaY,
        opacity,
        visible,
        topAnchorDeltaY: src.layout.topAnchorDeltaY,
        worldTopY: src.layout.worldTopY,
        worldBottomY: src.layout.worldBottomY,
        inkWorldTopY: src.layout.inkWorldTopY,
        inkWorldBottomY: src.layout.inkWorldBottomY,
        isIdentity: false,
      },
      scale: src.scale,
      offsetY: src.offsetY,
      svgH: plan.hostH,
      playheadX: plan.playheadX,
      omissions,
      activeShotId: srcShot.id,
      intent: srcShot.intent,
      inTransition: true,
    }
  }

  // Regime A: `move` (3 strictly non-overlapping phases; zero mid-transition collision or scale dip;
  // perspective-weighted convex interpolation preserves exact mathematical collision safety!)
  const deltaY = new Float32Array(plan.staffCount)
  const opacity = new Float32Array(plan.staffCount)
  const visible = new Uint8Array(plan.staffCount)

  const fadeOutSpan = tr.fadeOutEndSec - tr.startSec
  const moveSpan = tr.moveEndSec - tr.fadeOutEndSec
  const fadeInSpan = tr.endSec - tr.moveEndSec

  // Phase 1: static prev geometry, departing blocks fade out cleanly in place
  if (fadeOutSpan > 1e-6 && t <= tr.fadeOutEndSec) {
    const outOp = 1 - smootherstep((t - tr.startSec) / fadeOutSpan)
    deltaY.set(pA.layout.deltaY)
    for (let i = 0; i < tr.retained.length; i++) {
      const blk = plan.blocks[tr.retained[i]]
      for (let s = blk.startStaff; s <= blk.endStaff; s++) {
        opacity[s] = 1
        visible[s] = 1
      }
    }
    const outVis = outOp > 0.002 ? 1 : 0
    for (let i = 0; i < tr.outgoing.length; i++) {
      const blk = plan.blocks[tr.outgoing[i]]
      for (let s = blk.startStaff; s <= blk.endStaff; s++) {
        opacity[s] = outOp
        visible[s] = outVis
      }
    }
    const omissions: OmittedStaffGap[] =
      outOp > 0.02 ? prev.omissions.map((g) => ({ ...g, opacity: g.opacity * outOp })) : []
    return {
      layout: {
        deltaY,
        opacity,
        visible,
        topAnchorDeltaY: pA.layout.topAnchorDeltaY,
        worldTopY: pA.layout.worldTopY,
        worldBottomY: pA.layout.worldBottomY,
        inkWorldTopY: pA.layout.inkWorldTopY,
        inkWorldBottomY: pA.layout.inkWorldBottomY,
        isIdentity: false,
      },
      scale: pA.scale,
      offsetY: pA.offsetY,
      svgH: plan.hostH,
      playheadX: plan.playheadX,
      omissions,
      activeShotId: prev.id,
      intent: prev.intent,
      inTransition: true,
    }
  }

  // Phase 3: static next geometry, entering blocks fade in cleanly at their destination Y
  if (fadeInSpan > 1e-6 && t >= tr.moveEndSec) {
    const inOp = smootherstep((t - tr.moveEndSec) / fadeInSpan)
    deltaY.set(pB.layout.deltaY)
    for (let i = 0; i < tr.retained.length; i++) {
      const blk = plan.blocks[tr.retained[i]]
      for (let s = blk.startStaff; s <= blk.endStaff; s++) {
        opacity[s] = 1
        visible[s] = 1
      }
    }
    const inVis = inOp > 0.002 ? 1 : 0
    for (let i = 0; i < tr.incoming.length; i++) {
      const blk = plan.blocks[tr.incoming[i]]
      for (let s = blk.startStaff; s <= blk.endStaff; s++) {
        opacity[s] = inOp
        visible[s] = inVis
      }
    }
    const omissions: OmittedStaffGap[] =
      inOp > 0.02 ? shot.omissions.map((g) => ({ ...g, opacity: g.opacity * inOp })) : []
    return {
      layout: {
        deltaY,
        opacity,
        visible,
        topAnchorDeltaY: pB.layout.topAnchorDeltaY,
        worldTopY: pB.layout.worldTopY,
        worldBottomY: pB.layout.worldBottomY,
        inkWorldTopY: pB.layout.inkWorldTopY,
        inkWorldBottomY: pB.layout.inkWorldBottomY,
        isIdentity: false,
      },
      scale: pB.scale,
      offsetY: pB.offsetY,
      svgH: plan.hostH,
      playheadX: plan.playheadX,
      omissions,
      activeShotId: shot.id,
      intent: shot.intent,
      inTransition: true,
    }
  }

  // Phase 2: only shared blocks visible — perspective-weighted (1/sqrt(scale)) convex screen-Y & scale glide.
  // Because both `scale` and every retained block's `screenY` share the identical convex parameter `w ∈ [0,1]`,
  // `y_j(w) - y_i(w) >= s(w) * D` remains mathematically guaranteed while eliminating solo<->tutti snap!
  const g = smootherstep((t - tr.fadeOutEndSec) / Math.max(1e-6, moveSpan))
  const wA = (1 - g) / Math.sqrt(Math.max(1e-6, pA.scale))
  const wB = g / Math.sqrt(Math.max(1e-6, pB.scale))
  const w = wB / Math.max(1e-9, wA + wB)

  const scale = pA.scale + (pB.scale - pA.scale) * w
  const offsetY = pA.offsetY + (pB.offsetY - pA.offsetY) * w
  const invScale = 1 / Math.max(1e-6, scale)

  for (let i = 0; i < tr.retained.length; i++) {
    const blk = plan.blocks[tr.retained[i]]
    const s0 = blk.startStaff
    const origTop = plan.staffGeoms[s0].topY
    const screenYA = (origTop + pA.layout.deltaY[s0]) * pA.scale + pA.offsetY
    const screenYB = (origTop + pB.layout.deltaY[s0]) * pB.scale + pB.offsetY
    const screenY = screenYA + (screenYB - screenYA) * w
    const placedTop = (screenY - offsetY) * invScale
    const bDelta = placedTop - origTop
    for (let s = blk.startStaff; s <= blk.endStaff; s++) {
      deltaY[s] = bDelta
      opacity[s] = 1
      visible[s] = 1
    }
  }

  // Interpolate topAnchor screen-Y and world bounds with the identical perspective weight `w`
  const topAnchorA = (plan.staffGeoms[0]?.topY ?? 0) + pA.layout.topAnchorDeltaY
  const topAnchorB = (plan.staffGeoms[0]?.topY ?? 0) + pB.layout.topAnchorDeltaY
  const screenTopAnchorA = topAnchorA * pA.scale + pA.offsetY
  const screenTopAnchorB = topAnchorB * pB.scale + pB.offsetY
  const topAnchorWorld = ((screenTopAnchorA + (screenTopAnchorB - screenTopAnchorA) * w) - offsetY) * invScale
  const topAnchorDeltaY = topAnchorWorld - (plan.staffGeoms[0]?.topY ?? 0)

  const screenWorldTopA = pA.layout.worldTopY * pA.scale + pA.offsetY
  const screenWorldTopB = pB.layout.worldTopY * pB.scale + pB.offsetY
  const screenWorldBotA = pA.layout.worldBottomY * pA.scale + pA.offsetY
  const screenWorldBotB = pB.layout.worldBottomY * pB.scale + pB.offsetY
  const worldTopY = ((screenWorldTopA + (screenWorldTopB - screenWorldTopA) * w) - offsetY) * invScale
  const worldBottomY = ((screenWorldBotA + (screenWorldBotB - screenWorldBotA) * w) - offsetY) * invScale

  return {
    layout: {
      deltaY,
      opacity,
      visible,
      topAnchorDeltaY,
      worldTopY,
      worldBottomY,
      inkWorldTopY: worldTopY,
      inkWorldBottomY: worldBottomY,
      isIdentity: false,
    },
    scale,
    offsetY,
    svgH: plan.hostH,
    playheadX: plan.playheadX,
    omissions: [],
    activeShotId: w < 0.5 ? prev.id : shot.id,
    intent: w < 0.5 ? prev.intent : shot.intent,
    inTransition: true,
  }
}
