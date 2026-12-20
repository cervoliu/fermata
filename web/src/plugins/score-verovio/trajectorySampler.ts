import type { DirectionShotIntent } from '../../core/types'
import type { StaffGeom } from './staffGutter'
import type { ExchangeStack, FrameLayout, Placement, PlacementSolver, RigidBlock } from './placementSolver'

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
  /** Per-block bounds. A missing entry in a supplied map means silence. */
  readonly releases?: ReadonlyMap<number, number>
  readonly attacks?: ReadonlyMap<number, number>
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
  /** Beat where the two fitted rosters exchange places. */
  readonly exchangeSec?: number
  readonly exchange?: ReturnType<typeof solveExchange>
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

// Subtract the tightly packed positions. Only the spare space remains,
// and it must be nondecreasing down the page. Propagate the bounds in
// opposite directions. A crossed interval is minimax at its midpoint.
function orderedPositions(
  rows: { base: number, low: number, high: number, preferred?: number }[],
  top: number, bottom: number
) {
  let lower = -Infinity
  const lo = rows.map(r => lower = Math.max(lower, r.low - r.base))
  let upper = Infinity
  const out = new Float64Array(rows.length)
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]
    upper = Math.min(upper, r.high - r.base)
    const slack = r.preferred === undefined || lo[i] > upper
      ? (lo[i] + upper) / 2
      : clamp(r.preferred - r.base, lo[i], upper)
    out[i] = r.base + clamp(slack, top, Math.max(top, bottom))
  }
  return out
}

/** Fit the stationary frame between its two handoffs. For a downward
 * move the old row must be above the handoff and the new row below it.
 * Use the same ordered fit as the handoff, keeping optical spacing wherever
 * it already satisfies both neighbours. Never change scale or roster here. */
export function fitShotBetweenExchanges(
  shots: readonly PlannedShot[], i: number, solver: PlacementSolver,
  blocks: readonly RigidBlock[], geoms: readonly StaffGeom[]
): Placement {
  const p = shots[i].placement
  const enter = shots[i].transition
  const exit = shots[i + 1]?.transition
  if (p.isOverviewIdentity || (!enter.exchange && !exit?.exchange)) return p
  if ((i > 0 && enter.kind === 'none') || exit?.kind === 'none') return p
  const stack = solver.exchangeStack(p.blocks, p.worldWindow)
  if (stack.rigidGapFlags.some(Boolean) || stack.resolvedBlocks.length !== p.blocks.length) return p
  const rows = p.blocks.map(id => {
    const j = blocks[id].startStaff
    const y = (q: Placement) => (geoms[j].topY + q.layout.deltaY[j]) * q.scale + q.offsetY
    const preferred = y(p)
    let low = -Infinity
    let high = Infinity
    for (const k of [i, i + 1]) {
      const tr = shots[k]?.transition
      if (!tr?.exchange || !tr.retained.includes(id)) continue
      const other = y(shots[k === i ? i - 1 : i + 1].placement)
      const at = tr.exchange.before.positions[j]
      if (preferred >= other) low = Math.max(low, at)
      if (preferred <= other) high = Math.min(high, at)
    }
    return { base: (geoms[j].topY + stack.deltaY[j]) * p.scale, low, high, preferred }
  })
  const ys = orderedPositions(rows, solver.topPadPx - stack.worldTopY * p.scale,
    solver.topPadPx + solver.availH - stack.worldBottomY * p.scale)
  const shifts = rows.map((r, j) => (ys[j] - r.preferred) / p.scale)
  if (shifts.every(d => Math.abs(d) < 1)) return p
  const l = p.layout
  const deltaY = l.deltaY.slice()
  p.blocks.forEach((id, k) => {
    for (let j = blocks[id].startStaff; j <= blocks[id].endStaff; j++) deltaY[j] += shifts[k]
  })
  const head = shifts[0]
  const tail = shifts[shifts.length - 1]
  return {
    ...p, requiredHeight: p.requiredHeight + tail - head,
    layout: {
      ...l, deltaY, topAnchorDeltaY: l.topAnchorDeltaY + head,
      worldTopY: l.worldTopY + head, worldBottomY: l.worldBottomY + tail,
      inkWorldTopY: l.inkWorldTopY + head, inkWorldBottomY: l.inkWorldBottomY + tail,
    },
  }
}

/**
 * Solve both sides of a legato change at the same scale. Between two shared
 * staves reserve the larger of the two stacks, never their sum. The two
 * rosters swap at the beat, so no sounding staff has to fade to make room.
 */
function solveExchange(
  a: Placement, b: Placement, retained: readonly number[],
  blocks: readonly RigidBlock[], geoms: readonly StaffGeom[],
  left: ExchangeStack, right: ExchangeStack, top: number, bottom: number
) {
  const staff = (id: number) => blocks[id].startStaff
  const y = (layout: Pick<FrameLayout, 'deltaY'>, id: number) =>
    geoms[staff(id)].topY + layout.deltaY[staff(id)]
  const screen = (p: Placement, id: number) => y(p.layout, id) * p.scale + p.offsetY

  // Subtract the packed stack. Adjacent rigid blocks then have *equal*
  // slack. Collapse each such chain before fitting either shared anchors
  // or the intervening blocks visible on just one side.
  const pack = (stack: ExchangeStack) => {
    const ids = stack.resolvedBlocks
    const chains: { first: number, last: number, from: number, to: number }[] = []
    const locked = new Set<number>()
    let next = 0
    for (let first = 0; first < ids.length;) {
      let last = first
      while (stack.rigidGapFlags[last]) last++
      const from = next
      while (next < retained.length && retained[next] <= ids[last]) {
        if (next > from) locked.add(next)
        next++
      }
      chains.push({ first, last, from, to: next })
      first = last + 1
    }
    const edges = [stack.worldTopY, ...retained.map(id => y(stack, id)), stack.worldBottomY]
    return { stack, chains, locked, gaps: edges.slice(1).map((v, i) => v - edges[i]) }
  }
  const l = pack(left)
  const r = pack(right)
  let height = 0
  const packed: number[] = []
  for (let i = 0; i <= retained.length; i++) {
    const gap = Math.max(l.gaps[i], r.gaps[i])
    // A locked interval cannot stretch to clear the opposite stack. No
    // common scale fixes this conflict, so switch rosters on the beat.
    if ((l.locked.has(i) && gap > l.gaps[i] + 1e-5) ||
        (r.locked.has(i) && gap > r.gaps[i] + 1e-5)) return undefined
    height += gap
    packed.push(height)
  }
  const scale = Math.min(a.scale, b.scale, (bottom - top) / height)

  // If either side links two shared rows, they must share a translation.
  // Intersect their motion intervals in the packed coordinate system.
  const groups: { base: number, low: number, high: number }[] = []
  const groupOf = retained.map((id, i) => {
    if (!l.locked.has(i) && !r.locked.has(i)) groups.push({ base: 0, low: -Infinity, high: Infinity })
    const group = groups[groups.length - 1]
    const from = screen(a, id)
    const to = screen(b, id)
    group.low = Math.max(group.low, Math.min(from, to) - packed[i] * scale)
    group.high = Math.min(group.high, Math.max(from, to) - packed[i] * scale)
    return groups.length - 1
  })
  const slack = orderedPositions(groups, top, bottom - height * scale)
  const anchors = groupOf.map((group, i) => packed[i] * scale + slack[group])

  const place = (p: Placement, { stack, chains }: typeof l) => {
    const positions = new Float64Array(geoms.length)
    const ids = stack.resolvedBlocks
    let lower = top - stack.worldTopY * scale
    for (const { first, last, from, to } of chains) {
      if (from < to) {
        lower = anchors[from] - y(stack, retained[from]) * scale
      } else {
        const upper = from < retained.length
          ? anchors[from] - y(stack, retained[from]) * scale
          : bottom - stack.worldBottomY * scale
        lower = clamp(screen(p, ids[first]) - y(stack, ids[first]) * scale, lower, Math.max(lower, upper))
      }
      for (let i = first; i <= last; i++) {
        positions[staff(ids[i])] = y(stack, ids[i]) * scale + lower
      }
    }
    return { ...stack, positions }
  }
  return { scale, before: place(a, l), after: place(b, r) }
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
  prevShot: (Pick<PlannedShot, 'placement' | 'startSec' | 'endSec'> & { transition?: PlannedTransition }) | undefined,
  nextPlacement: Placement,
  startSec: number,
  endSec: number,
  requestedPolicy: 'auto' | 'cut' = 'auto',
  constraints?: TransitionConstraints,
  blocks?: readonly RigidBlock[],
  staffGeoms?: readonly StaffGeom[],
  exchangeWindow?: (start: number, end: number) => {
    stack: (ids: readonly number[]) => ExchangeStack
    top: number
    bottom: number
  }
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
  const prevEndBound = prevShot.transition?.endSec ?? prevShot.startSec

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
    const targetEnd = clamp(latestIn ?? startSec - TRANSITION_LEAD_FINISH_SEC, prevEndBound, endSec)
    const guardedStart = earliestOut !== undefined ? Math.max(prevEndBound, earliestOut) : prevEndBound
    const guardedSpan = targetEnd - guardedStart

    if (guardedSpan >= Math.max(0.45, desiredTotal * 0.85)) {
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
      // No silent interval. Glide through the handoff instead of making a second
      // camera move to fit the union of the two ensembles.
      const half = Math.min(Math.max(0.4, rawMoveDur), prevDur * 0.45, curDur * 0.45,
        startSec - prevEndBound)
      if (half < 0.12) return emptyCut('cut')
      if (!blocks || !staffGeoms || !exchangeWindow) return emptyCut('cut')
      // Remove only blocks silent throughout their fade and glide. Resolve
      // cross-staff dependencies again so a resting linked staff stays visible.
      const fade = Math.min(0.2, half * 0.3)
      const start = startSec - half
      const end = startSec + half
      const { stack, top, bottom } = exchangeWindow(start, end)
      const left = stack(prevShot.placement.blocks.filter(id =>
        nextBlockSet.has(id) || !constraints?.releases || (constraints.releases.get(id) ?? -Infinity) > start
      ))
      const right = stack(nextPlacement.blocks.filter(id =>
        prevBlockSet.has(id) || !constraints?.attacks || (constraints.attacks.get(id) ?? Infinity) < end + TRANSITION_LEAD_FINISH_SEC
      ))
      const exchange = solveExchange(
        prevShot.placement, nextPlacement, retained, blocks, staffGeoms, left, right, top, bottom
      )
      if (!exchange) return emptyCut('cut')
      return {
        kind: 'move', exchangeSec: startSec, exchange,
        startSec: start, fadeOutEndSec: start + (left.resolvedBlocks.length < prevShot.placement.blocks.length ? fade : 0),
        moveEndSec: end - (right.resolvedBlocks.length < nextPlacement.blocks.length ? fade : 0), endSec: end,
        outgoing, retained, incoming,
      }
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

  // Ordinary moves fade around the glide. Tight exchanges use the entire window for motion.
  const deltaY = new Float32Array(plan.staffCount)
  const opacity = new Float32Array(plan.staffCount)
  const visible = new Uint8Array(plan.staffCount)

  const fadeOutSpan = tr.fadeOutEndSec - tr.startSec
  const moveSpan = tr.moveEndSec - tr.fadeOutEndSec
  const fadeInSpan = tr.endSec - tr.moveEndSec

  // During a fade the score is stationary. Only staves absent from the
  // moving stack can fade. A sustained note keeps its full opacity.
  const leaving = fadeOutSpan > 1e-6 && t <= tr.fadeOutEndSec
  if (leaving || (fadeInSpan > 1e-6 && t >= tr.moveEndSec)) {
    const source = leaving ? prev : shot
    const p = source.placement
    const held = (leaving ? tr.exchange?.before : tr.exchange?.after)?.resolvedBlocks ?? tr.retained
    const alpha = leaving
      ? 1 - smootherstep((t - tr.startSec) / fadeOutSpan)
      : smootherstep((t - tr.moveEndSec) / fadeInSpan)
    for (const id of p.blocks) {
      const block = plan.blocks[id]
      const value = held.includes(id) ? 1 : alpha
      opacity.fill(value, block.startStaff, block.endStaff + 1)
      visible.fill(value > 0.002 ? 1 : 0, block.startStaff, block.endStaff + 1)
    }
    return {
      layout: { ...p.layout, opacity, visible, isIdentity: false },
      scale: p.scale, offsetY: p.offsetY, svgH: plan.hostH, playheadX: plan.playheadX,
      omissions: tr.exchange ? source.omissions :
        alpha > 0.02 ? source.omissions.map(g => ({ ...g, opacity: g.opacity * alpha })) : [],
      activeShotId: source.id, intent: source.intent, inTransition: true,
    }
  }

  if (tr.exchange && tr.exchangeSec !== undefined) {
    const before = t < tr.exchangeSec
    const source = before ? prev : shot
    const p = source.placement
    const stack = before ? tr.exchange.before : tr.exchange.after
    const ids = stack.resolvedBlocks
    const progress = before
      ? (t - tr.fadeOutEndSec) / (tr.exchangeSec - tr.fadeOutEndSec)
      : (tr.moveEndSec - t) / (tr.moveEndSec - tr.exchangeSec)
    const weight = smootherstep(progress)
    const scale = p.scale + (tr.exchange.scale - p.scale) * weight
    // Both endpoints respect ink gaps. Interpolate their screen positions
    // and scale together to preserve those inequalities throughout the move.
    for (const id of ids) {
      const block = plan.blocks[id]
      const j = block.startStaff
      const orig = plan.staffGeoms[j].topY
      const start = (orig + p.layout.deltaY[j]) * p.scale + p.offsetY
      const shift = (start + (stack.positions[j] - start) * weight - p.offsetY) / scale - orig
      for (let s = j; s <= block.endStaff; s++) {
        deltaY[s] = shift
        opacity[s] = visible[s] = 1
      }
    }
    const first = plan.blocks[ids[0]].startStaff
    const last = plan.blocks[ids[ids.length - 1]].endStaff
    const head = deltaY[first] - p.layout.deltaY[first]
    const worldTopY = plan.staffGeoms[first].topY + deltaY[first] - stack.topHead
    const worldBottomY = plan.staffGeoms[last].bottomY + deltaY[last] + stack.botFoot
    return {
      layout: {
        deltaY, opacity, visible, isIdentity: false,
        topAnchorDeltaY: p.layout.topAnchorDeltaY + head,
        worldTopY, worldBottomY, inkWorldTopY: worldTopY, inkWorldBottomY: worldBottomY,
      },
      scale, offsetY: p.offsetY, svgH: plan.hostH, playheadX: plan.playheadX,
      omissions: source.omissions, activeShotId: source.id, intent: source.intent, inTransition: true,
    }
  }

  // Phase 2: shared blocks glide — perspective-weighted (1/sqrt(scale)) convex screen-Y & scale glide.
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
