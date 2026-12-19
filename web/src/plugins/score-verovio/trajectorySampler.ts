import type { DirectionShotIntent } from '../../core/types'
import type { StaffGeom } from './staffGutter'
import type { FrameLayout, Placement, RigidBlock } from './placementSolver'

export const TRANSITION_MOVE_SEC = 0.85
export const TRANSITION_FADE_CUT_SEC = 0.26
export const TRANSITION_LEAD_FINISH_SEC = 0.05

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

export interface PlannedTransition {
  readonly kind: PlannedTransitionKind
  readonly startSec: number
  readonly endSec: number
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

/**
 * Compile a verified transition between `prevShot` and an incoming shot at `startSec`.
 * Respects authored `cut`, protects outgoing/incoming primary visibility, and avoids blank dead zones.
 */
export function compileShotTransition(
  prevShot: PlannedShot | undefined,
  nextPlacement: Placement,
  startSec: number,
  endSec: number,
  requestedPolicy: 'auto' | 'cut' = 'auto'
): PlannedTransition {
  if (!prevShot || !placementsVisuallyDiffer(prevShot.placement, nextPlacement)) {
    return { kind: 'none', startSec, endSec: startSec }
  }
  if (requestedPolicy === 'cut') {
    return { kind: 'cut', startSec, endSec: startSec }
  }

  // Count shared rigid blocks between prev and next
  const prevBlockSet = new Set<number>(prevShot.placement.blocks)
  let sharedCount = 0
  for (const b of nextPlacement.blocks) {
    if (prevBlockSet.has(b)) sharedCount++
  }

  const prevDur = Math.max(0, prevShot.endSec - prevShot.startSec)
  const curDur = Math.max(0, endSec - startSec)
  const prevEndBound = prevShot.transition.endSec

  if (sharedCount > 0) {
    const maxDur = Math.min(TRANSITION_MOVE_SEC, prevDur * 0.45, Math.max(0.25, curDur * 0.45))
    const transDur = Math.max(0, maxDur)
    const transEnd = clamp(startSec - TRANSITION_LEAD_FINISH_SEC, prevEndBound, endSec)
    const transStart = Math.max(prevEndBound, transEnd - transDur)
    if (transEnd - transStart < 0.08) {
      return { kind: 'cut', startSec, endSec: startSec }
    }
    return { kind: 'move', startSec: transStart, endSec: transEnd }
  }

  // Disjoint shots: short, crisp fade-cut (0ms blank void, no cross-group barline stretch)
  const maxDur = Math.min(TRANSITION_FADE_CUT_SEC, prevDur * 0.35, Math.max(0.16, curDur * 0.35))
  const transEnd = clamp(startSec - TRANSITION_LEAD_FINISH_SEC, prevEndBound, endSec)
  const transStart = Math.max(prevEndBound, transEnd - Math.max(0, maxDur))
  if (transEnd - transStart < 0.06) {
    return { kind: 'cut', startSec, endSec: startSec }
  }
  return { kind: 'fade-cut', startSec: transStart, endSec: transEnd }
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

  // Regime A: `move` (3 strictly non-overlapping phases; zero mid-transition collision or scale dip)
  const prevSet = new Set<number>(pA.blocks)
  const nextSet = new Set<number>(pB.blocks)
  let hasOut = false
  let hasIn = false
  for (const b of pA.blocks) {
    if (!nextSet.has(b)) {
      hasOut = true
      break
    }
  }
  for (const b of pB.blocks) {
    if (!prevSet.has(b)) {
      hasIn = true
      break
    }
  }

  const uOutEnd = hasOut ? (hasIn ? 0.28 : 0.38) : 0
  const uInStart = hasIn ? (hasOut ? 0.72 : 0.62) : 1

  const deltaY = new Float32Array(plan.staffCount)
  const opacity = new Float32Array(plan.staffCount)
  const visible = new Uint8Array(plan.staffCount)

  // Phase 1: static prev geometry, departing blocks fade out cleanly in place
  if (u <= uOutEnd && uOutEnd > 0) {
    const outOp = 1 - smootherstep(u / uOutEnd)
    deltaY.set(pA.layout.deltaY)
    for (const b of pA.blocks) {
      const blk = plan.blocks[b]
      const op = nextSet.has(b) ? 1 : outOp
      const vis = op > 0.002 ? 1 : 0
      for (let s = blk.startStaff; s <= blk.endStaff; s++) {
        opacity[s] = op
        visible[s] = vis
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
  if (u >= uInStart && uInStart < 1) {
    const inOp = smootherstep((u - uInStart) / (1 - uInStart))
    deltaY.set(pB.layout.deltaY)
    for (const b of pB.blocks) {
      const blk = plan.blocks[b]
      const op = prevSet.has(b) ? 1 : inOp
      const vis = op > 0.002 ? 1 : 0
      for (let s = blk.startStaff; s <= blk.endStaff; s++) {
        opacity[s] = op
        visible[s] = vis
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

  // Phase 2: only shared blocks visible — exact convex screen-Y & scale glide (proven collision-free!)
  const span = Math.max(1e-6, uInStart - uOutEnd)
  const g = smootherstep((u - uOutEnd) / span)
  const scale = pA.scale + (pB.scale - pA.scale) * g
  const offsetY = pA.offsetY + (pB.offsetY - pA.offsetY) * g
  const invScale = 1 / Math.max(1e-6, scale)

  for (const b of pA.blocks) {
    if (!nextSet.has(b)) continue
    const blk = plan.blocks[b]
    const s0 = blk.startStaff
    const origTop = plan.staffGeoms[s0].topY
    const screenYA = (origTop + pA.layout.deltaY[s0]) * pA.scale + pA.offsetY
    const screenYB = (origTop + pB.layout.deltaY[s0]) * pB.scale + pB.offsetY
    const screenY = screenYA + (screenYB - screenYA) * g
    const placedTop = (screenY - offsetY) * invScale
    const bDelta = placedTop - origTop
    for (let s = blk.startStaff; s <= blk.endStaff; s++) {
      deltaY[s] = bDelta
      opacity[s] = 1
      visible[s] = 1
    }
  }

  // Interpolate topAnchor screen-Y and world bounds linearly in screen space -> exact world inversion
  const topAnchorA = (plan.staffGeoms[0]?.topY ?? 0) + pA.layout.topAnchorDeltaY
  const topAnchorB = (plan.staffGeoms[0]?.topY ?? 0) + pB.layout.topAnchorDeltaY
  const screenTopAnchorA = topAnchorA * pA.scale + pA.offsetY
  const screenTopAnchorB = topAnchorB * pB.scale + pB.offsetY
  const topAnchorWorld = ((screenTopAnchorA + (screenTopAnchorB - screenTopAnchorA) * g) - offsetY) * invScale
  const topAnchorDeltaY = topAnchorWorld - (plan.staffGeoms[0]?.topY ?? 0)

  const screenWorldTopA = pA.layout.worldTopY * pA.scale + pA.offsetY
  const screenWorldTopB = pB.layout.worldTopY * pB.scale + pB.offsetY
  const screenWorldBotA = pA.layout.worldBottomY * pA.scale + pA.offsetY
  const screenWorldBotB = pB.layout.worldBottomY * pB.scale + pB.offsetY
  const worldTopY = ((screenWorldTopA + (screenWorldTopB - screenWorldTopA) * g) - offsetY) * invScale
  const worldBottomY = ((screenWorldBotA + (screenWorldBotB - screenWorldBotA) * g) - offsetY) * invScale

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
    activeShotId: g < 0.5 ? prev.id : shot.id,
    intent: g < 0.5 ? prev.intent : shot.intent,
    inTransition: true,
  }
}
