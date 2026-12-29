/**
 * Layer 3 Score Director: Unified Semi-Markov Configuration-Graph Longest-Path Planner (ADR-3..6).
 *
 * Replaces heuristic phrase segmentation, Jaccard cuts, unscaled fPeak, static chair weights,
 * and post-hoc short-solo/coalescing patches with ONE cohesive DAG optimization over complete,
 * physically certified fixed-scale display configurations `q = (R, h, P)` connected by exact
 * three-phase `Certificate === Sampler` transitions.
 */
import { log2Positive } from './directorAcousticSalience'
import type {
  DirectionFile,
  DirectionFocusShotSpec,
  DirectionShotIntent,
  DirectionShotSpec,
  FormSection,
  MeterSpec,
} from '../../core/types'
import { barBeatToTick, totalMovementTicks } from '../../core/tickMapper'
import {
  projectScoreSpanToOccurrences,
  type OccurrencePassageModel,
} from './occurrencePassageModel'
import {
  createPlacementSolver,
  DIRECTED_MIN_STAFF_PX,
  type PercussionReserve,
  type Placement,
  type PlacementSolver,
} from './placementSolver'
import type { SceneInkGeometry } from './staffInkProfiles'
import type { CameraKnot } from './scrollCamera'
import {
  computeOmittedGapsForMask,
  smootherstep,
  type DirectionDiagnostic,
  type PlannedShot,
  type PlannedTransition,
  type PresentationPlan,
} from './trajectorySampler'
import {
  MOTION_FADE_SEC,
  MOTION_MAX_VEL_PX_SEC,
  MOTION_MAX_ZOOM_RATE,
  peakQuinticLogZoomFactor,
  verifyThreePhaseWindows,
  certifyThreePhaseTransition,
  compileMotionRuns,
  computePlacementScreenY,
  verifyPlacementSubsetStrict,
  type ThreePhaseCertification,
} from './staffMotion'
import {
  DEFAULT_DIRECTOR_PARAMS,
  affineCuts,
  atomsStateEqual,
  blocksToMask,
  buildGapEvidenceAndKnots,
  buildWorldXAtSec,
  collectKnotRangeClauses,
  evalAtomRateContinuous,
  evalAtomsReward,
  evalKnotMergedReward,
  generateTopMSubsetsExactOrGuided,
  integrateStatic,
  weightedAtomRate,
  maskAnd,
  maskOr,
  maskAdd,
  maskBig,
  maskEq,
  maskHas,
  maskKey,
  maskPopcnt,
  maskSymDiffPopcnt,
  maskToBlocks,
  packedConfigKey,
  planningTimeline,
  readabilityAtPx,
  satisfiesClauses,
  solveMandatoryCoresBnB,
  type DirectorParams,
  type EvidenceAtom,
  type HardClause,
  type KnotTimeline,
  type Mask,
} from './directorEvidence'

interface PlanDirectedPresentationInput {
  readonly model: OccurrencePassageModel
  readonly solver: PlacementSolver
  /** Same layout rules with the percussion pads; defaults to `solver`. */
  readonly percussionSolver?: PlacementSolver
  readonly meter: MeterSpec
  readonly hostH: number
  readonly topPadPx: number
  readonly bottomPadPx: number
  /**
   * Smaller pads percussion rows may use. Pitched staves never take the room above `topPadPx` (the
   * bar badge and score labels live there); the room below `bottomPadPx` is kept for percussion only
   * in shots where percussion sounds.
   */
  readonly percussionTopPadPx?: number
  readonly percussionBottomPadPx?: number
  readonly origWorldTopY: number
  readonly origWorldBottomY: number
  readonly form?: readonly FormSection[]
  readonly direction?: DirectionFile
  readonly cameraKnots?: readonly CameraKnot[]
  readonly params?: Partial<DirectorParams>
}

export function runDirectedPlanning(input: Omit<PlanDirectedPresentationInput, 'solver' | 'percussionSolver'> & {
  readonly inkGeometry: SceneInkGeometry
  readonly medianStaffHeight: number
  readonly openingHeaderUnits: number
}): PresentationPlan {
  const { model } = input
  const solverFor = (topPadPx: number, bottomPadPx: number, percussionReserve?: PercussionReserve) => createPlacementSolver({
    staffGeoms: model.staffGeoms,
    measureGeoms: model.measureGeoms,
    inkTable: model.inkTable,
    blocks: model.roster.blocks,
    familyByBlock: model.roster.familyByBlock,
    inkGeometry: input.inkGeometry,
    medianStaffHeight: input.medianStaffHeight,
    openingHeaderUnits: input.openingHeaderUnits,
    origWorldTopY: input.origWorldTopY,
    origWorldBottomY: input.origWorldBottomY,
    hostH: input.hostH,
    topPadPx,
    bottomPadPx,
    percussionReserve,
  })
  const top = input.percussionTopPadPx ?? input.topPadPx
  const bottom = input.percussionBottomPadPx ?? input.bottomPadPx
  const solver = solverFor(input.topPadPx, bottom, bottom === input.bottomPadPx ? undefined : {
    bottomPx: input.bottomPadPx - bottom,
    worldXSpans: percussionXSpans(model, buildWorldXAtSec(model, input.cameraKnots)),
  })
  const percussionSolver = top === input.topPadPx && bottom === input.bottomPadPx ? solver : solverFor(top, bottom)
  return planDirectedPresentation({ ...input, solver, percussionSolver })
}

interface TransitionConfig {
  readonly id: number
  readonly mask: Mask
  /** Whole-pixel staff size the rows were placed at. */
  readonly px: number
  readonly scale: number
  readonly placement: Placement
  readonly screenY: Float64Array
}

interface CertifiedConfig extends TransitionConfig {
  readonly packed: bigint
  readonly posId: number
}

interface DagEdge {
  readonly i: number
  readonly j: number
  readonly t0: number
  readonly t1: number
  readonly fromConfig: CertifiedConfig | null
  readonly toConfig: CertifiedConfig
  readonly cert: ThreePhaseCertification
  readonly edgeWeight: number
}

type ScoredPath = { readonly edges: readonly {
  edgeWeight: number
  cert: Pick<ThreePhaseCertification, 'mode' | 't0' | 't3'>
}[] }

const rawObjective = (path: ScoredPath) => path.edges.reduce((sum,e) => sum + e.edgeWeight,0)
const motionCount = (path: ScoredPath) => path.edges.filter(e => e.cert.mode !== 'hold').length

export function improvesPolish(incumbent: ScoredPath, trial: ScoredPath): boolean {
  return motionCount(trial) <= motionCount(incumbent) &&
    rawObjective(trial) > rawObjective(incumbent) + 1e-6
}

interface TransitionPrefix {
  readonly valid: boolean
  readonly cert: ThreePhaseCertification
  readonly transReward: number
  readonly cost: number
  readonly transEndAtomIdx: number
  readonly headSettled: number
  readonly totalTrans: number
  readonly finish: number
}

// Shared by every DP pass over one gap. Positions and knot terms persist.
// Placements and transitions are memoized only while their start knot is
// open: later passes almost never ask for them again, and keeping them all
// grew the heap with every pass and every extra staff-size tier.
interface SharedDpCaches {
  readonly knotRewCache: Map<bigint, readonly [music: number, blank: number]>
  readonly positions: Map<number, CertifiedConfig[]>
  nextPosition: number
  /** Transition prefixes from the open start knot, by source then target position. */
  readonly transCache?: Map<number, Map<number, TransitionPrefix>>
  dynId: number
}

const clamp = (v: number, lo: number, hi: number): number => (v <= lo ? lo : v >= hi ? hi : v)
const retainedScratch: number[] = []
const SCRATCH_ALPHA = new Float64Array(64)
const GL3_NODES = [0.5 - Math.sqrt(0.6) * 0.5, 0.5, 0.5 + Math.sqrt(0.6) * 0.5]
const GL3_WEIGHTS = [5 / 18, 8 / 18, 5 / 18]
// On [0,1], GL4 integrates a quintic fade times a linear entrance exactly.
const GL4_NODES = [.06943184420297371, .33000947820757187, .6699905217924281, .9305681557970262]
const GL4_WEIGHTS = [.17392742256872693, .32607257743127307, .32607257743127307, .17392742256872693]

// GL3 is not additive on the logarithmic readability curve. Tabulate its
// zeroth and first primitives on normalized glide time. Subtracting two
// primitives gives additive weights for any affine leader, even at a knot.
const zoomCurves = new WeakMap<DirectorParams, Map<number, ReturnType<typeof buildZoomCurve>>>()

function buildZoomCurve(from: number, to: number, params: DirectorParams) {
  let cross = 1
  if ((from - 24) * (to - 24) < 0) {
    const target = (24 - from) / (to - from)
    let lo = 0, hi = 1
    for (let i = 0; i < 52; i++) {
      const mid = (lo + hi) / 2
      if (smootherstep(mid) < target) lo = mid
      else hi = mid
    }
    cross = (lo + hi) / 2
  }
  const n = 128
  const area = new Float64Array(n + 1), moment = new Float64Array(n + 1)
  function integrate(l: number, h: number, index: number) {
    let a = area[index], m = moment[index]
    while (l < h) {
      const end = l < cross ? Math.min(h, cross) : h
      for (let q = 0; q < 3; q++) {
        const u = l + (end - l) * GL3_NODES[q]
        const px = from + (to - from) * smootherstep(u)
        const w = (end - l) * GL3_WEIGHTS[q] * readabilityAtPx(px, params)
        a += w
        m += w * u
      }
      l = end
    }
    return { a, m }
  }
  for (let i = 0; i < n; i++) {
    const { a, m } = integrate(i / n, (i + 1) / n, i)
    area[i + 1] = a
    moment[i + 1] = m
  }
  return (u: number) => {
    const i = Math.floor(u * n)
    return integrate(i / n, u, i)
  }
}

function integrateZoom(
  at: EvidenceAtom, blocks: readonly number[], from: number, to: number, params: DirectorParams,
  start: number, duration: number, lo: number, hi: number
): number {
  let curves = zoomCurves.get(params)
  if (!curves) zoomCurves.set(params, curves = new Map())
  const key = from * 256 + to
  let primitive = curves.get(key)
  if (!primitive) curves.set(key, primitive = buildZoomCurve(from, to, params))
  const cuts = affineCuts(at, blocks, lo, hi)
  let left = primitive((lo - start) / duration)
  let total = 0
  for (let i = 1; i < (cuts?.length ?? 2); i++) {
    const end = cuts ? cuts[i] : hi
    if (end === lo) continue
    const right = primitive((end - start) / duration)
    const width = end - lo
    // For a tiny fraction of the glide, primitive subtraction can lose
    // the entire area. The midpoint error is cubic in that fraction.
    const tiny = width <= duration * 1e-8
    const area = tiny
      ? width * readabilityAtPx(from + (to - from) * smootherstep((lo - start + width / 2) / duration), params)
      : (right.a - left.a) * duration
    // Stay inside this leader's interval even for nearly coincident roots.
    const centroid = tiny || area === 0 ? width / 2 :
      clamp((right.m - left.m) * duration * duration / area - (lo - start), 0, width)
    const dt = lo - at.sSec - at.dur / 2 + centroid
    total += weightedAtomRate(at, blocks, null, area / width, params, dt) * width
    lo = end
    left = right
  }
  return total
}

export function createSharedDpCaches(): SharedDpCaches {
  return { positions: new Map(), nextPosition: 0, knotRewCache: new Map(), transCache: new Map(), dynId: 1 }
}

export function shotCfgBigKey(i: number, j: number, m: Mask): bigint {
  // Disjoint bitfields: mask [0..63], j [64..95], i [96..]
  return (BigInt(i) << 96n) | (BigInt(j) << 64n) | maskBig(m)
}

function knotTerms(shared: SharedDpCaches, tl: KnotTimeline, k: number, m: Mask, params: DirectorParams) {
  // Disjoint bitfields: mask [0..63], knot k [64..]
  const key = (BigInt(k) << 64n) | maskBig(m)
  let v = shared.knotRewCache.get(key)
  if (!v) shared.knotRewCache.set(key, v = evalKnotMergedReward(tl, k, m, params))
  return v
}

/**
 * Largest whole-pixel staff size in [DIRECTED_MIN_STAFF_PX, topPx] at which `blocks` fit over
 * the x-span, with the dependency closure taken at that size's window. A smaller size only
 * widens the window, so the stack never gets shorter: step down to what the height allows.
 */
function maxFitPx(solver: PlacementSolver, blocks: readonly number[], x0: number, x1: number, topPx: number) {
  const unit = solver.scaleForTier(1)
  for (let px = topPx; px >= DIRECTED_MIN_STAFF_PX;) {
    const scale = solver.scaleForTier(px)
    const win = solver.worldWindowForXSpan(x0, x1, scale)
    const closed = solver.hasDependencies ? solver.depClose(blocks, win).blocks : blocks
    const h = solver.hardHeightForWindow(closed, win)
    // A short visible staff fixes the scale from below; a smaller size cannot help.
    const lifted = solver.visibleFloor ? Math.max(scale, solver.visibleFloor(closed)) : scale
    const { availH } = solver.roomFor(win, scale)
    if (h * lifted <= availH + 1e-6) return { px, blocks: closed, win }
    if (lifted > scale) return null
    px = Math.min(px - 1, Math.floor((availH + 1e-6) / (h * unit) + 1e-9))
  }
  return null
}

function zoomSeconds(a: number, b: number): number {
  return peakQuinticLogZoomFactor(a, b) / MOTION_MAX_ZOOM_RATE
}

// Each interval contains at most one sign change. Keep exact zeros at
// internal boundaries too, including a stationary crossing.
function bracketedRoots(f: (t: number) => number, bounds: number[]): number[] {
  const roots: number[] = []
  let left = f(bounds[0])
  for (let i = 1; i < bounds.length; i++) {
    let a = bounds[i-1], b = bounds[i]
    const right = f(b)
    if (left === 0 && i > 1) roots.push(a)
    if ((left < 0 && right > 0) || (left > 0 && right < 0)) {
      for (let k = 0; k < 52; k++) {
        const mid = (a+b)/2
        if (mid === a || mid === b) break
        const value = f(mid)
        if (value === 0) {
          a = b = mid
          break
        }
        if ((value < 0) === (left < 0)) a = mid
        else b = mid
      }
      roots.push((a+b)/2)
    }
    left = right
  }
  return roots
}

interface FadeLine { c: number; m: number }

function addMixedCrossings(
  cuts: number[], a: number, b: number, lo: number, r: FadeLine, f: FadeLine,
  start: number, duration: number, outgoing: boolean
) {
  const F = (t: number) => f.c + f.m*(t-lo)
  const R = (t: number) => r.c + r.m*(t-lo)
  if (F(a) <= R(a) && F(b) <= R(b)) return // H ≤ 1 and F-R is affine
  const sign = outgoing ? -1 : 1
  const opacity = (u: number) => outgoing ? 1-smootherstep(u) : smootherstep(u)
  const gap = (t: number) => opacity((t-start)/duration)*F(t) - R(t)
  const slope = (t: number) => {
    const u = (t-start)/duration, v = u*(1-u)
    return sign*30*v*v*F(t)/duration + opacity(u)*f.m - r.m
  }
  // Removing the signed fade factor from g'' leaves the expression below.
  // Dividing it by u(1-u)F gives 1/u - 1/(1-u) + duration*f.m/F,
  // strictly decreasing for F > 0. Thus one split suffices for g',
  // whose roots in turn bracket every crossing of g, even close pairs.
  const curvature = (t: number) => {
    const u = (t-start)/duration
    return (1-2*u)*F(t) + u*(1-u)*duration*f.m
  }
  const turns = f.m === 0 && r.m === 0 ? [] :
    bracketedRoots(slope, [a, ...bracketedRoots(curvature, [a,b]), b])
  cuts.push(...bracketedRoots(gap, [a, ...turns, b]))
}

function addFadeCuts(
  cuts: number[], at: EvidenceAtom, blocks: readonly number[], retained: Mask,
  lo: number, hi: number, start: number, duration: number, outgoing: boolean
) {
  // Most rosters have no competing voices. A bit collision for cluster
  // IDs 32 apart only sends us through the full grouping below.
  let seen = 0, competing = false
  for (const b of blocks) {
    const cid = at.clusterId[b]
    if (cid < 0) continue
    const bit = 1 << cid
    if (seen & bit) {
      competing = true
      break
    }
    seen |= bit
  }
  if (!competing) return
  // Constant lines sharing one opacity cannot change order.
  let kept = 0, fading = 0, sloped = 0
  for (const b of blocks) {
    const id = at.clusterId[b]
    if (id < 0) continue
    if (maskHas(retained, b)) kept |= 1 << id
    else fading |= 1 << id
    if (at.entrySlope[b]) sloped |= 1 << id
  }
  if (!sloped && !(kept & fading)) return

  // Evidence atoms already split at onset, pulse end and decay end.
  // Express the same midpoint rates as evalAtomRateContinuous relative to lo.
  const dt = lo - at.sSec - at.dur/2
  const groups = new Map<number, { kept: FadeLine[]; fading: FadeLine[] }>()
  for (const b of blocks) {
    const cid = at.clusterId[b]
    if (cid < 0) continue
    let group = groups.get(cid)
    if (!group) {
      group = { kept: [], fading: [] }
      groups.set(cid, group)
    }
    const lines = maskHas(retained,b) ? group.kept : group.fading
    const m = at.entrySlope[b], c = at.v[b] + at.entry[b] + dt*m
    for (const other of lines) {
      if (m === other.m) continue
      const t = lo + (other.c-c)/(m-other.m)
      if (t > lo && t < hi) cuts.push(t)
    }
    lines.push({c,m})
  }
  if (cuts.length > 2) cuts.sort((a,b)=>a-b)
  // A common opacity preserves the order within each group. After the
  // affine splits its midpoint leader applies throughout the interval.
  const count = cuts.length
  for (const {kept,fading} of groups.values()) {
    if (!kept.length || !fading.length) continue
    for (let i = 1; i < count; i++) {
      const a = cuts[i-1], b = cuts[i]
      if (a === b) continue
      const x = (a+b)/2-lo
      const leader = (lines: FadeLine[]) => lines.reduce((l,r)=>l.c+l.m*x >= r.c+r.m*x ? l : r)
      addMixedCrossings(cuts,a,b,lo,leader(kept),leader(fading),start,duration,outgoing)
    }
  }
  if (cuts.length > count) cuts.sort((a,b)=>a-b)
}

// Only retained blocks have full opacity throughout the motion.
function retainsClauses(tl: KnotTimeline, aStart: number, retainedMask: Mask, start: number, finish: number): boolean {
  if (finish > tl.knotSec[tl.K]) return false
  // Only sub-tolerance misses need tracking. Each sorted OR-set has its
  // own run, broken by even one intervening atom without that requirement.
  let previous: Map<string, number> | undefined
  for (let a = aStart; a < tl.atoms.length; a++) {
    const at = tl.atoms[a]
    if (at.sSec >= finish) break
    const lo = Math.max(at.sSec, start), hi = Math.min(at.eSec, finish)
    if (hi <= lo) continue
    if (satisfiesClauses(retainedMask, at.clauses)) {
      previous = undefined
      continue
    }
    if (hi - lo > 1e-12) return false
    const current = new Map<string, number>()
    if (previous && Math.abs(at.sSec - tl.atoms[a - 1].eSec) > 1e-12) previous = undefined
    for (const cl of at.clauses) {
      if (cl.blocks.some(b => maskHas(retainedMask, b))) continue
      const key = cl.blocks.join(',')
      const runStart = previous?.get(key) ?? lo
      if (hi - runStart > 1e-12) return false
      current.set(key, runStart)
    }
    previous = current
  }
  return true
}

/**
 * Evaluate exact 3-phase transition certification + hard-clause visibility + bounded numerical
 * transition-phase reward integration (GL4 fades, GL3 zoom split at readability knots)
 * + exact analytical quintic retained-motion disturbance `(10/7) * sum(d^2) / (T_g * v_max^2)`.
 */
export function evaluateDagTransitionEdge(
  fromCfg: TransitionConfig,
  toCfg: TransitionConfig,
  tStart: number,
  tEnd: number,
  tl: KnotTimeline,
  aStart: number,
  aEnd: number,
  solver: PlacementSolver,
  model: OccurrencePassageModel,
  worldXAtSec: (sec: number) => number,
  params: DirectorParams,
  timing?: { totalTrans: number; finish: number }
): { valid: boolean; cert: ThreePhaseCertification; transReward: number; cost: number; transEndAtomIdx: number } {
  let cert = certifyThreePhaseTransition(
    fromCfg.placement,
    toCfg.placement,
    tStart,
    tEnd,
    solver,
    model.staffGeoms,
    model.roster.blocks,
    worldXAtSec,
    { fromScreenY: fromCfg.screenY, toScreenY: toCfg.screenY, skipGeometryCheck: true }
  )
  if (timing) {
    timing.totalTrans = cert.t3 - cert.t0
    timing.finish = tStart // Only glides must finish within the destination shot.
  }
  if (!cert.valid) {
    return { valid: false, cert, transReward: 0, cost: 1e9, transEndAtomIdx: aStart }
  }
  if (cert.mode === 'hold') {
    return { valid: true, cert, transReward: 0, cost: 0, transEndAtomIdx: aStart }
  }

  const retainedMask = maskAnd(fromCfg.mask, toCfg.mask)
  if (cert.t2 > cert.t1) {
    // Include rounding headroom when translating durations to absolute
    // times. The outgoing window was certified in checkFadeOutCached.
    const glide = Math.max(cert.t2 - cert.t1, zoomSeconds(fromCfg.scale, toCfg.scale)) + 1e-8
    const end = cert.t1 + glide, finish = end + (cert.t3-cert.t2)
    if (timing) timing.finish = finish
    if (finish > tEnd || !retainsClauses(tl, aStart, retainedMask, cert.t0, finish)) return { valid:false, cert, transReward:0, cost:1e9, transEndAtomIdx:aStart }
    const glideWin = solver.worldWindowForXSpan(worldXAtSec(cert.t1),worldXAtSec(end),Math.min(fromCfg.scale,toCfg.scale))
    // Incoming is covered by the full shot window, including the fade.
    const fadeWin = solver.hasDependencies && finish > end
      ? solver.worldWindowForXSpan(worldXAtSec(end),worldXAtSec(finish),toCfg.scale) : null
    const check = verifyThreePhaseWindows(fromCfg.placement,toCfg.placement,null,glideWin,fadeWin,
      solver,model.staffGeoms,model.roster.blocks,fromCfg.screenY,toCfg.screenY)
    if (!check.ok) return { valid:false, cert, transReward:0, cost:1e9, transEndAtomIdx:aStart }
    cert = { ...cert, t2:end, t3:finish, minGapMarginPx:Math.min(cert.minGapMarginPx,check.minGapMarginPx),
      maxInkDeficitPx:Math.max(cert.maxInkDeficitPx,check.maxInkDeficitPx) }
  } else if (!retainsClauses(tl, aStart, retainedMask, cert.t0, cert.t3)) {
    return { valid: false, cert, transReward: 0, cost: 1e9, transEndAtomIdx: aStart }
  } else if (cert.t3 > tEnd) {
    // Duration headroom can put the fade outside the checked shot window.
    const win = solver.worldWindowForXSpan(worldXAtSec(cert.t2), worldXAtSec(cert.t3), toCfg.scale)
    if (!verifyPlacementSubsetStrict(toCfg.placement, toCfg.placement.blocks, win, solver,
        model.staffGeoms, model.roster.blocks, toCfg.screenY).ok) {
      return { valid: false, cert, transReward: 0, cost: 1e9, transEndAtomIdx: aStart }
    }
  }
  const { t0, t1, t2, t3 } = cert
  const totalTrans = t3 - t0
  const retainedBlocks = retainedScratch
  retainedBlocks.length = 0
  for (const b of toCfg.placement.blocks) if (maskHas(retainedMask, b)) retainedBlocks.push(b)

  const tFadeOut = t1 - t0
  const tGlide = t2 - t1
  const tFadeIn = t3 - t2
  const samePx = fromCfg.px === toCfg.px

  let transReward = 0
  let afterAtomIdx = aStart
  if (totalTrans > 0) {
    const fromBlocks = fromCfg.placement.blocks
    const toBlocks = toCfg.placement.blocks
    const alphaBuf = tl.B <= 64 ? SCRATCH_ALPHA : new Float64Array(tl.B)
    // A following hold pays the settled reward past aEnd. Subtract that
    // same prefix in headSettled when charging the entire physical fade.
    const rewardEnd = t3 > tEnd ? tl.atoms.length : aEnd
    for (let a = aStart; a < rewardEnd; a++) {
      const at = tl.atoms[a]
      // The settled correction ends at the same affine boundary even when
      // an extra decision knot subdivides the atom containing t3.
      if (at.sSec >= t3 && (a === aStart || !atomsStateEqual(tl.atoms[a - 1], at))) break
      afterAtomIdx = a + 1
      for (let kind = 0; kind < 4; kind++) {
        const start = kind === 0 ? t0 : kind === 1 ? t1 : kind === 2 ? t2 : t3
        const end = kind === 0 ? t1 : kind === 1 ? t2 : kind === 2 ? t3 : at.eSec
        const lo0 = Math.max(at.sSec, start)
        const hi0 = Math.min(at.eSec, end)
        // Even a sub-picosecond overlap is charged by the settled head.
        if (hi0 <= lo0) continue
        if (kind === 3) {
          transReward += integrateStatic(at, toBlocks, toCfg.px, params, lo0, hi0)
        } else if (kind === 1) {
          transReward += samePx
            ? integrateStatic(at, retainedBlocks, fromCfg.px, params, lo0, hi0)
            : integrateZoom(at, retainedBlocks, fromCfg.px, toCfg.px, params, t1, tGlide, lo0, hi0)
        } else {
          const cuts = [lo0, hi0]
          addFadeCuts(cuts, at, kind === 0 ? fromBlocks : toBlocks, retainedMask,
            lo0, hi0, start, kind === 0 ? tFadeOut : tFadeIn, kind === 0)
          for (let ci = 0; ci + 1 < cuts.length; ci++) {
            const lo = cuts[ci], hi = cuts[ci + 1], ov = hi - lo
            if (ov === 0) continue
            let acc = 0
            for (let q = 0; q < GL4_NODES.length; q++) {
              // Keep the node offset separate for opacity. Adding it to
              // a long absolute timestamp first loses low bits of the fade.
              const offset = ov * GL4_NODES[q]
              const tq = lo + offset
              let rate: number
              if (kind === 0) {
                const fade = 1 - smootherstep((lo - t0 + offset) / tFadeOut)
                for (let bi = 0; bi < fromBlocks.length; bi++) {
                  const b = fromBlocks[bi]
                  alphaBuf[b] = maskHas(retainedMask, b) ? 1 : fade
                }
                rate = evalAtomRateContinuous(at, fromBlocks, alphaBuf, fromCfg.px, params, tq)
              } else {
                const fade = smootherstep((lo - t2 + offset) / tFadeIn)
                for (let bi = 0; bi < toBlocks.length; bi++) {
                  const b = toBlocks[bi]
                  alphaBuf[b] = maskHas(retainedMask, b) ? 1 : fade
                }
                rate = evalAtomRateContinuous(at, toBlocks, alphaBuf, toCfg.px, params, tq)
              }
              acc += GL4_WEIGHTS[q] * rate
            }
            transReward += acc * ov
          }
        }
      }
    }
  }

  const motionIntegral =
    tGlide > 1e-12
      ? ((10 / 7) * cert.sumSqRetainedDispPx) / (tGlide * MOTION_MAX_VEL_PX_SEC * MOTION_MAX_VEL_PX_SEC)
      : 0
  const swapCnt = maskSymDiffPopcnt(fromCfg.mask, toCfg.mask)
  const zoomNorm = Math.abs(log2Positive(toCfg.px / fromCfg.px)) / log2Positive(32 / 18)
  // A change costs only what it disturbs: rows the reader is following
  // move (saturating at about one staff), rows swap, the zoom changes.
  // A same-row swap that moves nothing costs only its swap term.
  const shift = cert.maxRetainedDispPx / toCfg.px
  // Discourage an attention-grabbing fade into dead space. Only the
  // excess before the first sounding instant counts. Credit the actual
  // time spent gliding, since the arriving staff is invisible then.
  // Clip once per edge. Keep the original summation direction so tiny
  // rest charges are never lost to subtraction of large prefix sums.
  let first = aStart
  while (first < tl.atoms.length && tl.atoms[first].eSec <= t2) first++
  let early = 0
  for (const b of toCfg.placement.blocks) {
    if (maskHas(retainedMask,b)) continue
    let idle = 0
    const stop = tl.nextSound[first * tl.B + b]
    for (let a = first; a < stop; a++) {
      const at = tl.atoms[a]
      if (at.sSec >= t2 + 6) break
      idle += at.excessRest[b] * (Math.min(at.eSec,t2+6) - Math.max(t2,at.sSec))
    }
    early += idle / (2 + idle)
  }
  // Leaving a long-resting voice late consumes the same attention
  // as introducing one too early. Measure silence in performance time.
  let late = 0
  for (const b of fromCfg.placement.blocks) {
    if (maskHas(retainedMask,b) || !tl.atoms[aStart].excessRest[b]) continue
    let idle = 0
    const stop = tl.prevSound[aStart * tl.B + b]
    for (let a = aStart - 1; a > stop; a--) {
      const at = tl.atoms[a]
      if (at.eSec <= t0 - 6) break
      idle += at.excessRest[b] * (at.eSec - Math.max(t0 - 6, at.sSec))
    }
    late += idle / (2 + idle)
  }
  // Taking away a line the reader may be following costs what that line is worth.
  let cut = 0
  const atStart = tl.atoms[aStart]
  for (const b of fromCfg.placement.blocks) {
    if (!maskHas(retainedMask, b) && atStart.sounding[b]) cut += atStart.v[b]
  }
  const cost =
    params.tauCut * cut +
    params.tauEvent * .12 * (early + late) +
    params.tauEvent * shift / (1 + shift) +
    params.tauSwap * swapCnt +
    params.tauZoom * zoomNorm +
    params.lambdaMotion * motionIntegral

  return { valid: true, cert, transReward, cost, transEndAtomIdx: afterAtomIdx }
}

/**
 * Single-pass topological Semi-Markov DAG DP over candidate row sets. An edge keeps the
 * incoming staff size (a hold or an in-place swap) or places its rows afresh at the largest
 * whole-pixel size that fits them over the edge, so each row set is valued at the size it allows.
 * Enforces full-edge `depClose` BEFORE clause validation, scoring, dominance, hold reuse, and pruning.
 */
export function runSemiMarkovDagDp(
  candByKnot: ReadonlyArray<ReadonlyArray<{ readonly mask: Mask }>>,
  model: OccurrencePassageModel,
  tl: KnotTimeline,
  solver: PlacementSolver,
  worldXAtSec: (sec: number) => number,
  params: DirectorParams,
  maxLookbackKnots: number,
  shared: SharedDpCaches,
  maxPosPerMask = 1,
  allowDisjoint = false,
  carry = true
): { ok: boolean; totalObjective: number; edges: DagEdge[]; firstBlockedKnot: number } {
  tl = planningTimeline(tl)
  const K = tl.K
  const B = tl.B
  const { transCache: transitions } = shared
  const topPx = Math.max(...params.tiersPx)
  const rOf = Array.from({ length: topPx + 1 }, (_, px) => readabilityAtPx(px, params))
  // Candidate generation labels row sets with sizes only as height budgets.
  const masksByKnot = candByKnot.map(list => [...new Map(list.map(c => [maskBig(c.mask), c.mask])).values()])

  const getKnotRew = (k: number, mask: Mask, px: number): number => {
    const [music, blank] = knotTerms(shared, tl, k, mask, params)
    return rOf[px] * music - blank
  }

  // The hash selects a bucket only. Compare the original Float64 transform
  // and each visible rigid block's Float32 translation, including signed zero.
  // The mask determines the sorted block order and all visible staff indices.
  const transform = new Float64Array(2)
  const bits = new Uint32Array(transform.buffer)
  const scalar = new Float32Array(transform.buffer)
  function config(P: Placement, px: number): CertifiedConfig {
    const mask = blocksToMask(P.blocks)
    const packed = packedConfigKey(px, mask)
    const blocks = model.roster.blocks
    let hash = Math.imul(mask.lo, 31) ^ mask.hi ^ px
    transform[0] = P.scale
    transform[1] = P.offsetY
    for (let k = 0; k < 4; k++) hash = Math.imul(hash ^ bits[k], 16777619)
    for (const b of P.blocks) {
      scalar[0] = P.layout.deltaY[blocks[b].startStaff]
      hash = Math.imul(hash ^ bits[0], 16777619)
    }
    let bucket = shared.positions.get(hash)
    if (!bucket) shared.positions.set(hash, bucket = [])
    let posId: number | undefined
    next: for (const prior of bucket) {
      const q = prior.placement
      if (packed !== prior.packed || !Object.is(P.scale, q.scale) || !Object.is(P.offsetY, q.offsetY)) continue
      for (const b of P.blocks) {
        const staff = blocks[b].startStaff
        if (!Object.is(P.layout.deltaY[staff], q.layout.deltaY[staff])) continue next
      }
      posId = prior.posId
      break
    }
    // Keep the actual placement, including its own shot window and hidden rows.
    const cfg = { id: shared.dynId++, mask, packed, posId: posId ?? shared.nextPosition++, px, scale: P.scale,
      placement: P, screenY: computePlacementScreenY(P, model.staffGeoms) }
    if (posId === undefined) bucket.push(cfg)
    return cfg
  }

  // Anchored swaps from the open start knot. `key` identifies the edge span
  // and closed rows; the anchor fixes the size.
  const anchors = new Map<number, Map<bigint, CertifiedConfig | null>>()
  function anchored(from: CertifiedConfig, key: bigint, blocks: readonly number[], win: readonly [number, number]) {
    if (!solver.placeFixedAnchored) return null
    let targets = anchors.get(from.posId)
    if (!targets) anchors.set(from.posId, targets = new Map())
    const hit = targets.get(key)
    if (hit !== undefined) return hit
    const p = solver.placeFixedAnchored(blocks, solver.scaleForTier(from.px), win, from.placement)
    const value = p && verifyPlacementSubsetStrict(p, blocks, win, solver,
      model.staffGeoms, model.roster.blocks).ok ? config(p, from.px) : null
    targets.set(key, value)
    return value
  }

  function transitionPrefix(from: CertifiedConfig, to: CertifiedConfig,
    tStart: number, tEnd: number, aStart: number, aEnd: number, horizon: boolean): TransitionPrefix {
    const timing = { totalTrans: 0, finish: tStart }
    const ev = evaluateDagTransitionEdge(from, to, tStart, tEnd, tl, aStart, aEnd,
      solver, model, worldXAtSec, params, horizon ? timing : undefined)
    const headSettled = ev.transEndAtomIdx > aStart
      ? evalAtomsReward(tl, aStart, ev.transEndAtomIdx, to.mask, to.px, params, to.placement.blocks)
      : 0
    return { ...ev, headSettled, totalTrans: timing.totalTrans, finish: timing.finish }
  }

  // The largest size at which `raw` fits over [i, j), and its closed rows there.
  const fits = new Map<bigint, ReturnType<typeof maxFitPx>>()
  const getFit = (i: number, j: number, raw: Mask) => {
    const key = shotCfgBigKey(i, j, raw)
    let fit = fits.get(key)
    if (fit === undefined) {
      const a0 = tl.knotAtomIdx[i], a1 = tl.knotAtomIdx[j]
      fits.set(key, fit = maxFitPx(solver, maskToBlocks(raw, B), tl.atoms[a0].x0, tl.atoms[a1 - 1].x1, topPx))
    }
    return fit
  }

  // Fresh placement of `raw` over [i, j) at the largest size that fits it.
  // A pass asks for each (i, j, raw) once.
  const getShotCfg = (i: number, j: number, raw: Mask): CertifiedConfig | null => {
    const fit = getFit(i, j, raw)
    if (!fit) return null
    const closedMask = blocksToMask(fit.blocks)
    for (let k = i; k < j; k++) if (!satisfiesClauses(closedMask, tl.knotClauses[k])) return null
    const P = solver.placeFixed(fit.blocks, solver.scaleForTier(fit.px), fit.win)
    return P && config(P, fit.px)
  }

  type StateKey = number | string
  interface DpState {
    cfg: CertifiedConfig
    score: number
    motionEnd: number
    prevKnot: number
    prevStateKey: StateKey
    edge: DagEdge
  }
  const statesByKnot: Array<Map<StateKey, DpState>> = Array.from({ length: K + 1 }, () => new Map())
  const bestPosScore: Array<Map<number, number>> = Array.from({ length: K + 1 }, () => new Map())

  // At most maxPosPerMask positions of one row set survive finalizeFrontier,
  // whatever their sizes. Once that many distinct positions dominate an upper
  // bound, no new position with that bound can enter the frontier, even if
  // anchoring succeeds.
  const leaders = Array.from({length: K+1}, () => new Map<bigint, DpState[]>())

  // A different summation order can move equal paths by a few ulps.
  // Use the relaxation tolerance throughout the beam so a tie keeps
  // its original insertion order, including the final path selection.
  const compareScores = (a: number, b: number) => Math.abs(a - b) <= 1e-9 ? 0 : b - a

  const relaxState = (j: number, cfg: CertifiedConfig, sc: number, prevKnot: number, prevKey: StateKey,
    edge: DagEdge, motionEnd = edge.cert.t3) => {
    const mBig = maskBig(cfg.mask)
    // Pending fades can only hold. Distinct finishes may straddle another
    // knot, so neither may displace a settled position or the other fade.
    const pending = motionEnd > tl.knotSec[j]
    const fullKey = pending ? `${cfg.posId}@${motionEnd}` : cfg.posId
    const map = statesByKnot[j]
    const existing = map.get(fullKey)
    if (existing) {
      if (sc > existing.score + 1e-9) {
        existing.cfg = cfg
        existing.score = sc
        existing.motionEnd = motionEnd
        existing.prevKnot = prevKnot
        existing.prevStateKey = prevKey
        existing.edge = edge
      }
    } else {
      map.set(fullKey, { cfg, score: sc, motionEnd, prevKnot, prevStateKey: prevKey, edge })
    }
    if (pending) return
    const state = map.get(fullKey)!
    let list = leaders[j].get(mBig)
    if (!list) { list = []; leaders[j].set(mBig,list) }
    if (!list.includes(state)) list.push(state)
    list.sort((a,b) => compareScores(a.score, b.score))
    if (list.length > maxPosPerMask) list.pop()
    const curBest = bestPosScore[j].get(cfg.posId) ?? -1e18
    if (sc > curBest) bestPosScore[j].set(cfg.posId, sc)
  }

  const finalizeFrontier = (i: number): Array<[StateKey, DpState]> => {
    const map = statesByKnot[i]
    if (map.size === 0) return []
    const byMask = new Map<bigint, Array<[StateKey, DpState]>>()
    const kept: Array<[StateKey, DpState]> = []
    for (const e of map.entries()) {
      if (e[1].motionEnd > tl.knotSec[i]) { kept.push(e); continue }
      const mBig = maskBig(e[1].cfg.mask)
      const list = byMask.get(mBig) ?? []
      list.push(e)
      byMask.set(mBig, list)
    }
    for (const list of byMask.values()) {
      list.sort((a, b) => compareScores(a[1].score, b[1].score))
      const lim = maxPosPerMask > 0 ? Math.min(maxPosPerMask, list.length) : list.length
      for (let k = 0; k < lim; k++) kept.push(list[k])
    }
    kept.sort((a, b) => compareScores(a[1].score, b[1].score))
    return kept
  }

  // Opening shots 0 -> j
  for (let j = 1; j <= Math.min(K, maxLookbackKnots); j++) {
    if (tl.knotSec[j] - tl.knotSec[0] > params.maxLookbackSec && j > 1) break
    for (const raw of masksByKnot[j]) {
      const shotCfg = getShotCfg(0, j, raw)
      if (!shotCfg) continue
      let rew = 0
      for (let k = 0; k < j; k++) rew += getKnotRew(k, shotCfg.mask, shotCfg.px)
      const holdCert: ThreePhaseCertification = {
        valid: true, mode: 'hold', t0: tl.knotSec[0], t1: tl.knotSec[0], t2: tl.knotSec[0], t3: tl.knotSec[0],
        maxRetainedDispPx: 0, sumSqRetainedDispPx: 0, minGapMarginPx: 999, maxInkDeficitPx: 0,
      }
      relaxState(j, shotCfg, rew, 0, -1, {
        i: 0, j, t0: tl.knotSec[0], t1: tl.knotSec[j],
        fromConfig: null, toConfig: shotCfg, cert: holdCert, edgeWeight: rew,
      })
    }
  }

  // Exact provably admissible fade-out upper bound over [t_i, t_i + MOTION_FADE_SEC]
  const exactMaxFadeOutMusic = new Float64Array(K)
  const r32 = readabilityAtPx(32, params)
  const eta = params.eta
  for (let i = 0; i < K; i++) {
    const t0 = tl.knotSec[i], a0 = tl.knotAtomIdx[i]
    let hi = 0
    for (let a = a0; a < tl.atoms.length && tl.atoms[a].sSec < t0 + MOTION_FADE_SEC + 1e-6; a++) {
      const at = tl.atoms[a]
      const ov = Math.min(at.eSec, t0 + MOTION_FADE_SEC) - Math.max(at.sSec, t0)
      if (ov <= 0 || at.numClusters <= 0) continue
      let uAll = 0
      const nc = at.numClusters
      const cMax = nc <= 64 ? SCRATCH_CL_MAX_DP : new Float64Array(nc)
      const cSum = nc <= 64 ? SCRATCH_CL_SUM_DP : new Float64Array(nc)
      for (let c = 0; c < nc; c++) { cMax[c] = 0; cSum[c] = 0 }
      for (let b = 0; b < B; b++) {
        const cid = at.clusterId[b]
        if (cid >= 0) {
          const vb = at.v[b] + at.entry[b] - at.entrySlope[b] * at.dur / 2
          if (vb > cMax[cid]) cMax[cid] = vb
          cSum[cid] += vb
        }
      }
      for (let c = 0; c < nc; c++) uAll += (1 - eta) * cMax[c] + eta * cSum[c]
      hi += r32 * uAll * ov
    }
    exactMaxFadeOutMusic[i] = hi
  }

  // After the longest possible glide the target is stationary. Only the
  // affected prefix can recover blank cost or benefit from a larger size.
  const headEnd = new Int32Array(K)
  const maxScale = Math.max(solver.scaleForTier(32),
    solver.visibleFloor?.(model.roster.blocks.map(b => b.id)) ?? 0)
  const maxMotion = 2 * MOTION_FADE_SEC + Math.max(
    zoomSeconds(solver.scaleForTier(18), maxScale), 1.875 * (solver.availH + .002) / MOTION_MAX_VEL_PX_SEC
  ) + 1e-8
  // Bound the extra music above atom means even if a cluster leader
  // changes during a fade. Each block can add at most half its rate range.
  const entrySlack = new Float64Array(K+1)
  for (let i = 0; i < K; i++) {
    // Bound by the full knot span, independent of observation cuts.
    const span = tl.knotSec[i+1] - tl.knotSec[i]
    let delta = 0
    for (let a = tl.knotAtomIdx[i]; a < tl.knotAtomIdx[i+1]; a++) {
      const at = tl.atoms[a]
      for (let b = 0; b < B; b++) delta -= at.entrySlope[b] * at.dur * span / 2
    }
    entrySlack[i+1] = entrySlack[i] + r32 * delta
    let j = i+1
    while (j < K && tl.knotSec[j] < tl.knotSec[i] + maxMotion) j++
    headEnd[i] = j
  }
  const exactToBlank = (aStart: number, aEnd: number, m: Mask): number => {
    const restPref = tl.prefRest
    let blkSec = 0
    for (let b = 0; b < B; b++) if (maskHas(m, b)) blkSec += restPref[aEnd * B + b] - restPref[aStart * B + b]
    return params.lambdaBlank * blkSec
  }

  // Outgoing windows are queried one start knot at a time.
  const fadeOutOkCache = new Map<CertifiedConfig, boolean>()
  const checkFadeOutCached = (i: number, fromCfg: CertifiedConfig): boolean => {
    const cached = fadeOutOkCache.get(fromCfg)
    if (cached !== undefined) return cached
    const t0 = tl.knotSec[i]
    const x0 = worldXAtSec(t0)
    const x1 = Math.max(x0, worldXAtSec(Math.min(tl.knotSec[K], t0 + MOTION_FADE_SEC)))
    const fW = solver.worldWindowForXSpan(x0, x1, fromCfg.scale)
    const ok = verifyPlacementSubsetStrict(
      fromCfg.placement, fromCfg.placement.blocks, fW, solver, model.staffGeoms, model.roster.blocks, fromCfg.screenY
    ).ok
    fadeOutOkCache.set(fromCfg, ok)
    return ok
  }

  // Readability-free static terms of one closed row set from the start knot.
  interface Running { lastJ: number; music: number; blank: number; headMusic: number; headBlank: number; toBlank: number }
  const runningRew = new Map<bigint, Running>()
  const runningClauseFail = new Set<bigint>()

  for (let i = 1; i < K; i++) {
    const frontier = finalizeFrontier(i)
    if (frontier.length === 0) continue
    const tStart = tl.knotSec[i]
    const aStart = tl.knotAtomIdx[i]
    const fadeMusicSlack = exactMaxFadeOutMusic[i]
    // A reachable placement can survive a scoring-window change without
    // being regenerated. Carry the leader directly across one interval.
    for (const [key, st] of frontier.slice(0, carry ? 1 : 0)) {
      const cfg = st.cfg
      if (!satisfiesClauses(cfg.mask, tl.knotClauses[i])) continue
      const win = solver.worldWindowForXSpan(tl.knotX[i], tl.knotX[i+1], cfg.scale)
      if (!verifyPlacementSubsetStrict(cfg.placement, cfg.placement.blocks, win, solver,
          model.staffGeoms, model.roster.blocks, cfg.screenY).ok) continue
      const reward = getKnotRew(i, cfg.mask, cfg.px)
      const cert: ThreePhaseCertification = {
        valid: true, mode: 'hold', t0: tStart, t1: tStart, t2: tStart, t3: tStart,
        maxRetainedDispPx: 0, sumSqRetainedDispPx: 0, minGapMarginPx: 999, maxInkDeficitPx: 0,
      }
      relaxState(i+1, cfg, st.score + reward, i, key, {
        i, j: i+1, t0: tStart, t1: tl.knotSec[i+1],
        fromConfig: cfg, toConfig: cfg, cert, edgeWeight: reward,
      }, st.motionEnd)
    }
    runningRew.clear()
    runningClauseFail.clear()
    fadeOutOkCache.clear()
    anchors.clear()
    transitions?.clear()

    for (let j = i + 1; j <= Math.min(K, i + maxLookbackKnots); j++) {
      const tEnd = tl.knotSec[j]
      const dur = tEnd - tStart
      if (dur > params.maxLookbackSec && j > i + 1) break
      const aEnd = tl.knotAtomIdx[j]
      const x0 = tl.atoms[aStart].x0
      const x1 = tl.atoms[aEnd - 1].x1
      const head = Math.min(j, headEnd[i])
      const movingSlack = entrySlack[head] - entrySlack[i]

      // Terms over [i, j), or null if the rows miss a hard clause. Once the
      // prefix is complete its terms are fixed for this start, even if j skips.
      const segment = (cm: Mask): Running | null => {
        const key = maskBig(cm)
        if (runningClauseFail.has(key)) return null
        const entry = runningRew.get(key)
        if (entry?.lastJ === j) return entry
        const run = entry ?? { lastJ: i, music: 0, blank: 0, headMusic: 0, headBlank: 0, toBlank: 0 }
        const headKnown = !!entry && entry.lastJ >= head
        for (let k = run.lastJ; k < j; k++) {
          if (!satisfiesClauses(cm, tl.knotClauses[k])) { runningClauseFail.add(key); return null }
          const [music, blank] = knotTerms(shared, tl, k, cm, params)
          run.music += music
          run.blank += blank
          if (k + 1 === head) { run.headMusic = run.music; run.headBlank = run.blank }
        }
        if (!headKnown) run.toBlank = exactToBlank(aStart, tl.knotAtomIdx[head], cm)
        run.lastJ = j
        runningRew.set(key, run)
        return run
      }

      for (const raw of masksByKnot[j]) {
        const rawBlocks = maskToBlocks(raw, B)
        const closures = new Map<number, Mask>()
        const closeAt = (px: number): Mask => {
          if (!solver.hasDependencies) return raw
          let m = closures.get(px)
          if (!m) {
            const win = solver.worldWindowForXSpan(x0, x1, solver.scaleForTier(px))
            closures.set(px, m = blocksToMask(solver.depClose(rawBlocks, win).blocks))
          }
          return m
        }
        const fit = getFit(i, j, raw)
        const fitPx = fit?.px ?? 0
        const fitMask = fit && blocksToMask(fit.blocks)
        let fresh: CertifiedConfig | null | undefined = undefined
        let freshBest = -1e18
        const resolveFresh = (): CertifiedConfig | null => {
          if (fresh === undefined) {
            fresh = getShotCfg(i, j, raw)
            if (fresh) {
              if (fresh.packed !== packedConfigKey(fresh.px, closeAt(fresh.px))) throw new Error('Unstable placement dependency closure')
              freshBest = bestPosScore[j].get(fresh.posId) ?? -1e18
            }
          }
          return fresh
        }

        const tryEdge = (prevKey: StateKey, prevSt: DpState, px: number, cm: Mask,
          resolve: () => CertifiedConfig | null, isFresh: boolean) => {
          const fromCfg = prevSt.cfg
          const seg = segment(cm)
          if (!seg) return
          const rTo = rOf[px]
          const segRew = rTo * seg.music - seg.blank
          const segMusicNonNeg = Math.max(0, rTo * seg.headMusic - seg.headBlank + seg.toBlank)
          const maxZoomBoost = px < 32 ? ((r32 - rTo) / rTo) * segMusicNonNeg : 0
          const bound = prevSt.score + segRew + fadeMusicSlack + seg.toBlank + maxZoomBoost + movingSlack
          // Exact O(1) placement-aware early skip for transitions sharing the fresh placement.
          if (isFresh && fresh !== undefined && (!fresh || bound <= freshBest + 1e-9)) return
          const top = leaders[j].get(maskBig(cm))
          const worst = top && top.length === maxPosPerMask ? top[top.length - 1].score : -Infinity
          if (bound < worst - 1e-9) return

          const sameR = maskEq(fromCfg.mask, cm)
          // A short row can lift two different sizes to one physical scale.
          const targetScale = solver.visibleFloor
            ? Math.max(solver.scaleForTier(px), solver.visibleFloor(maskToBlocks(cm, B))) : solver.scaleForTier(px)
          const sameScale = Math.abs(fromCfg.scale - targetScale) <= 1e-6
          if (!sameR || fromCfg.px !== px) {
            const retM = maskAnd(fromCfg.mask, cm)
            if (!allowDisjoint && !retM.lo && !retM.hi) return
            const hasOut = !maskEq(retM, fromCfg.mask)
            const hasIn = !maskEq(retM, cm)
            const minDur =
              (hasOut ? MOTION_FADE_SEC : 0) +
              (hasIn ? MOTION_FADE_SEC : 0) +
              (!sameScale && maskPopcnt(retM) > 0 ? MOTION_FADE_SEC : 0)
            if (minDur > dur + 1e-9) return
            if (hasOut && !checkFadeOutCached(i, fromCfg)) return
          }

          const lbCost =
            sameR && sameScale
              ? 0
              : params.tauSwap * maskSymDiffPopcnt(fromCfg.mask, cm) +
                params.tauZoom * (Math.abs(log2Positive(px / fromCfg.px)) / log2Positive(32 / 18))
          if (bound - lbCost < worst - 1e-9) return

          const toCfg = resolve()
          if (!toCfg) return
          // Exact placement-aware admissible pruning: ONLY compare against best score of the
          // IDENTICAL `(px, mask, posKey)` state (guaranteed identical future feasibility!).
          const destFullKey = toCfg.posId
          const existingPosBest = toCfg === fresh ? freshBest : (bestPosScore[j].get(destFullKey) ?? -1e18)
          const pairZoomBoost = fromCfg.px > px ? ((rOf[fromCfg.px] - rTo) / rTo) * segMusicNonNeg : 0
          const pairSlack = toCfg === fromCfg ? 0 : fadeMusicSlack + seg.toBlank + pairZoomBoost + movingSlack
          if (prevSt.score + segRew + pairSlack - lbCost <= existingPosBest + 1e-9) return

          // Cache only the motion and the settled prefix it replaces.
          // Segment reward belongs to this endpoint and DP pass.
          let tc: TransitionPrefix | undefined
          if (transitions) {
            let targets = transitions.get(fromCfg.posId)
            if (!targets) transitions.set(fromCfg.posId, targets = new Map())
            tc = targets.get(destFullKey)
            if (!tc) {
              tc = transitionPrefix(fromCfg, toCfg, tStart, tl.knotSec[K], aStart, tl.atoms.length, true)
              targets.set(destFullKey, tc)
            }
            if (tc.totalTrans > dur + 1e-9 || tc.finish > tEnd) return
          }
          // A knot may split the final affine run or a fade may overhang it.
          if (!tc || aEnd < tc.transEndAtomIdx || tc.cert.t3 > tEnd) {
            tc = transitionPrefix(fromCfg, toCfg, tStart, tEnd, aStart, aEnd, false)
          }
          if (!tc.valid) return
          const motionEnd = tc.cert.mode === 'hold' ? prevSt.motionEnd : tc.cert.t3
          const edgeRew = tc.cert.mode === 'hold' ? segRew : tc.transReward + (segRew - tc.headSettled) - tc.cost
          const candSc = prevSt.score + edgeRew
          relaxState(j, toCfg, candSc, i, prevKey, {
            i, j, t0: tStart, t1: tEnd,
            fromConfig: fromCfg, toConfig: toCfg, cert: tc.cert, edgeWeight: edgeRew,
          }, motionEnd)
          if (motionEnd <= tEnd && toCfg === fresh && candSc > freshBest) freshBest = candSc
        }

        for (let fp = 0; fp < frontier.length; fp++) {
          const [prevKey, prevSt] = frontier[fp]
          const fromCfg = prevSt.cfg
          const pending = prevSt.motionEnd > tStart
          // Keep the incoming size: hold the same rows, or swap rows in place.
          // Other rows that do not fit at the incoming size can only be placed afresh.
          const inMask = closeAt(fromCfg.px)
          const sameR = maskEq(fromCfg.mask, inMask)
          if (pending && !sameR) continue
          if (sameR || fromCfg.px <= fitPx) {
            const resolveInherit = (): CertifiedConfig | null => {
              if (sameR) {
                const spanW = solver.worldWindowForXSpan(x0, x1, fromCfg.scale)
                return verifyPlacementSubsetStrict(fromCfg.placement, fromCfg.placement.blocks, spanW,
                  solver, model.staffGeoms, model.roster.blocks, fromCfg.screenY).ok ? fromCfg : null
              }
              // Anchoring keeps the reader's place while rows trade seats. When rows only
              // leave, their seats would stay empty, so the rest are placed afresh instead.
              if (maskPopcnt(inMask) < maskPopcnt(fromCfg.mask)) return null
              const win = solver.worldWindowForXSpan(x0, x1, solver.scaleForTier(fromCfg.px))
              return anchored(fromCfg, shotCfgBigKey(i, j, inMask), maskToBlocks(inMask, B), win)
            }
            // At the same size a fresh placement only stands in for a failed hold or swap.
            if (fromCfg.px === fitPx) {
              tryEdge(prevKey, prevSt, fitPx, inMask, () => resolveInherit() ?? (pending ? null : resolveFresh()), false)
              continue
            }
            tryEdge(prevKey, prevSt, fromCfg.px, inMask, resolveInherit, false)
          }
          // Or place the rows afresh at the largest size they fit.
          if (pending || !fitMask) continue
          tryEdge(prevKey, prevSt, fitPx, fitMask, resolveFresh, true)
        }
      }
    }
  }

  let bestKey: StateKey = -1
  let bestSt: DpState | null = null
  for (const [k, st] of statesByKnot[K].entries()) {
    if (st.motionEnd > tl.knotSec[K]) continue
    if (!bestSt || st.score > bestSt.score + 1e-9) { bestSt = st; bestKey = k }
  }
  if (!bestSt) {
    let firstBlocked = -1
    for (let k = K; k > 0 && statesByKnot[k].size === 0; k--) firstBlocked = k
    return { ok: false, totalObjective: -1e18, edges: [], firstBlockedKnot: firstBlocked }
  }

  const edges: DagEdge[] = []
  let curK = K, curKey = bestKey
  while (curK > 0) {
    const st = statesByKnot[curK].get(curKey)!
    edges.push(st.edge)
    curK = st.prevKnot
    curKey = st.prevStateKey
  }
  edges.reverse()
  return { ok: true, totalObjective: bestSt.score, edges, firstBlockedKnot: -1 }
}

const SCRATCH_CL_MAX_DP = new Float64Array(64)
const SCRATCH_CL_SUM_DP = new Float64Array(64)

interface TickSpan {
  readonly seqStart: number
  readonly seqEnd: number
  readonly perfTickStart: number
  readonly perfTickEnd: number
}

interface RawScheduledShot {
  readonly id: string
  readonly source: 'authored' | 'auto'
  readonly intent: DirectionShotIntent
  readonly seqStart: number
  readonly seqEnd: number
  readonly perfTickStart: number
  readonly perfTickEnd: number
  readonly startSec: number
  readonly endSec: number
  readonly placement: Placement
  readonly primaryBlocks: readonly number[]
  readonly evidence?: KnotTimeline
  readonly explicitCut: boolean
  readonly preCertified?: ThreePhaseCertification
}

function seqAtTimeSec(model: OccurrencePassageModel, timeSec: number): number {
  const occs = model.occurrences
  if (occs.length === 0) return 0
  let lo = 0, hi = occs.length - 1, best = 0
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (model.secAtPerfTick(occs[mid].perfTickStart) <= timeSec + 1e-6) { best = mid; lo = mid + 1 }
    else hi = mid - 1
  }
  return best
}

function perfTickAtTimeSec(model: OccurrencePassageModel, timeSec: number): number {
  return model.perfTickAtSec(timeSec)
}

function barRangeActiveBlocks(model: OccurrencePassageModel, seqStart: number, seqEnd: number): number[] {
  const B = model.blockCount
  const S = model.staffCount
  const out: number[] = []
  for (let b = 0; b < B; b++) {
    const blk = model.roster.blocks[b]
    let active = false
    for (let seq = seqStart; seq <= seqEnd && !active; seq++) {
      const base = seq * S
      for (let s = blk.startStaff; s <= blk.endStaff; s++) {
        if (model.soundingFlag[base + s]) { active = true; break }
      }
    }
    if (active) out.push(b)
  }
  return out
}

function blockSoundsInTickSpan(model: OccurrencePassageModel, bId: number, span: TickSpan): boolean {
  const blk = model.roster.blocks[bId]
  const S = model.staffCount
  for (let seq = span.seqStart; seq <= span.seqEnd; seq++) {
    const base = seq * S
    for (let s = blk.startStaff; s <= blk.endStaff; s++) {
      const ivs = model.soundingIntervals[base + s]
      for (let k = 0; k < ivs.length; k++) {
        if (ivs[k][1] > span.perfTickStart && ivs[k][0] < span.perfTickEnd) return true
      }
    }
  }
  return false
}

/**
 * Solve one automatic gap `[span.startSec, span.endSec]` via Phase A (nested monotone candidate portfolio +
 * Semi-Markov DAG DP) + Phase B (boundary micro-shift + neighbor-priced B&B refinement).
 */
function solveAutoGapConfigGraph(
  model: OccurrencePassageModel,
  solver: PlacementSolver,
  worldXAtSec: (sec: number) => number,
  gapId: string,
  span: TickSpan & { startSec: number; endSec: number },
  formBoundarySecs: readonly number[],
  params: DirectorParams,
  diagnostics: DirectionDiagnostic[]
): RawScheduledShot[] {
  const B = model.blockCount
  const tStart = span.startSec
  const tEnd = span.endSec
  if (tEnd <= tStart + 1e-4) return []

  const tl = planningTimeline(buildGapEvidenceAndKnots(model, solver, tStart, tEnd, worldXAtSec, params, formBoundarySecs))
  const K = tl.K
  if (K === 0 || tl.atoms.length === 0) {
    const p = solver.fitOverview(span.seqStart, span.seqEnd)
    return [{
      id: `${gapId}:0`, source: 'auto', intent: 'overview',
      ...span, evidence: tl, placement: p, primaryBlocks: [], explicitCut: false,
    }]
  }

  const maxLbKnots = 8
  const shared = createSharedDpCaches()
  const topPx = Math.max(...params.tiersPx)
  const evalKnotSpanCached = (kLo: number, kHi: number, m: Mask, px: number): number => {
    const r = readabilityAtPx(px, params)
    let s = 0
    for (let kk = kLo; kk < kHi; kk++) {
      const [music, blank] = knotTerms(shared, tl, kk, m, params)
      s += r * music - blank
    }
    return s
  }

  const rankedByKnot: Array<Array<{ mask: Mask; tierPx: number }>> = Array.from({ length: K + 1 }, () => [])
  const minKeepByKnot = new Int32Array(K + 1)
  const candByKnot: Array<Array<{ mask: Mask; tierPx: number }>> = Array.from({ length: K + 1 }, () => [])
  const globalSpanClauses = tEnd - tStart <= params.maxLookbackSec + 1e-3 ? collectKnotRangeClauses(tl, 0, K) : null
  const isSmallEnsemble = B <= 10

  // Small-ensemble / condensed score global static hold check: if ALL active blocks fit comfortably across `[tStart, tEnd]`
  // at 24px or 32px, seed it as a protected candidate at every knot so small scores stay effortlessly calm!
  const allActiveBlocks = barRangeActiveBlocks(model, span.seqStart, span.seqEnd)
  const allActiveMask = blocksToMask(allActiveBlocks.length > 0 ? allActiveBlocks : Array.from({ length: B }, (_, i) => i))

  // Freeze each seed as the mandatory core of the incremental greedy
  // generator. Candidate admission still uses exact dependency closure.
  function complete(seed: Mask, core: Mask, a0: number, a1: number, tier: number,
    win: readonly [number,number], add: (mask: Mask) => void) {
    const bs = solver.depClose(maskToBlocks(maskOr(seed,core),B),win).blocks
    if (!bs.length || !solver.fitsFixed(bs,solver.scaleForTier(tier),win)) return
    const fixed = blocksToMask(bs)
    add(fixed)
    for (const m of generateTopMSubsetsExactOrGuided(model,tl,solver,a0,a1,tier,win,fixed,params,1,null,undefined,true)) add(m)
  }
  function pruneRest(seed: Mask, a0: number, a1: number) {
    let keep: Mask = { lo: 0, hi: 0 }
    for (const b of maskToBlocks(seed,B)) {
      if (tl.prefRest[a1*B+b] === tl.prefRest[a0*B+b] ||
          tl.prefSoundDur[a1*B+b] > tl.prefSoundDur[a0*B+b]) keep = maskAdd(keep,b)
    }
    return keep
  }
  // Preserve a connected way through full-ensemble rests, including a
  // long silent tail. An arbitrary first-staff fallback may be disjoint
  // from every reachable configuration at the final release.
  let lastSounding: Mask = { lo: 0, hi: 0 }
  // These are scored ensembles, independent of the ordering of protected
  // mandatory cores. Also carry the strongest longer-span ensemble.
  const predecessors = new Map<number, Mask[]>()
  let hadHardInfeasible = false
  for (let k = 1; k <= K; k++) {
    const a0 = tl.knotAtomIdx[k - 1]
    const a1 = tl.knotAtomIdx[k]
    const clauses = tl.knotClauses[k - 1]
    const x0 = tl.atoms[a0].x0
    const x1 = tl.atoms[a1 - 1].x1

    let silent = true
    for (let a = a1-1; a >= a0; a--) {
      const at = tl.atoms[a]
      if (!at.numClusters) continue
      silent = false
      lastSounding = { lo: 0, hi: 0 }
      for (let b = 0; b < B; b++) if (at.sounding[b]) lastSounding = maskAdd(lastSounding,b)
      break
    }

    // Sample the same power-law family in either direction. Choose the
    // nearest knot without crossing either physical or graph lookback.
    const horizon = (fraction: number, direction: -1 | 1) => {
      const start = direction < 0 ? k : k-1
      const target = params.maxLookbackSec * fraction * Math.sqrt(fraction)
      let end = start + direction
      while (Math.abs(end-start) < maxLbKnots) {
        const next = end + direction
        if (next < 0 || next > K) break
        const span = Math.abs(tl.knotSec[next] - tl.knotSec[start])
        if (span > params.maxLookbackSec || span + Math.abs(tl.knotSec[end] - tl.knotSec[start]) > 2*target) break
        end = next
      }
      return end
    }
    const kNear = horizon(1/3,-1), kMid = horizon(2/3,-1), kFar = horizon(1,-1)
    const kAhead = horizon(1/3,1)

    const aNear = tl.knotAtomIdx[kNear]
    const aMid = tl.knotAtomIdx[kMid]
    const aFar = tl.knotAtomIdx[kFar]
    const aAhead = tl.knotAtomIdx[kAhead]
    const spanUnionClauses = kNear < k - 1 ? collectKnotRangeClauses(tl, kNear, k) : null
    const nextClauses = k < K ? tl.knotClauses[k] : []

    const protectedList: Array<{ mask: Mask; tierPx: number }> = []
    const scoredList: Array<{ mask: Mask; tierPx: number; score: number }> = []
    const reserved = new Set<bigint>()
    const seen = new Set<bigint>()

    const addProt = (m: Mask, tierPx: number, scale: number, win: readonly [number, number]) => {
      if (maskPopcnt(m) === 0) return
      const closed = solver.depClose(maskToBlocks(m, B), win).blocks
      if (!solver.fitsFixed(closed, scale, win)) return
      const cm = blocksToMask(closed)
      if (!satisfiesClauses(cm, clauses)) return
      const dk = packedConfigKey(tierPx, cm)
      if (seen.has(dk)) return
      seen.add(dk)
      protectedList.push({ mask: cm, tierPx })
    }

    const addScored = (m: Mask, tierPx: number, scale: number, win: readonly [number, number]) => {
      if (maskPopcnt(m) === 0) return
      const closed = solver.depClose(maskToBlocks(m, B), win).blocks
      if (!solver.fitsFixed(closed, scale, win)) return
      const cm = blocksToMask(closed)
      if (!satisfiesClauses(cm, clauses)) return
      const dk = packedConfigKey(tierPx, cm)
      if (seen.has(dk)) return
      seen.add(dk)
      scoredList.push({ mask: cm, tierPx, score: evalKnotSpanCached(kNear, k, cm, tierPx) })
    }

    let anyTierOk = false
    let anyTierSearchLimit = false
    let minTierMuc: readonly HardClause[] | undefined
    let minTierWin: readonly [number, number] | null = null
    let minTierScale = solver.scaleForTier(DIRECTED_MIN_STAFF_PX)

    for (const tierPx of params.tiersPx) {
      const scale = solver.scaleForTier(tierPx)
      const win = solver.worldWindowForXSpan(x0, x1, scale)

      // Seed all-active static view when small enough to fit cleanly
      if (isSmallEnsemble || allActiveBlocks.length <= 8) {
        addProt(allActiveMask, tierPx, scale, win)
      }

      const coreRes = solveMandatoryCoresBnB(clauses, scale, win, solver, B, 6, params.maxBnBNodes)
      if (coreRes.status !== 'ok') {
        if (coreRes.status === 'search_limit') anyTierSearchLimit = true
        if (tierPx === DIRECTED_MIN_STAFF_PX) {
          minTierMuc = coreRes.muc
          minTierWin = win
          minTierScale = scale
        }
        continue
      }
      anyTierOk = true

      addProt(coreRes.cores[0], tierPx, scale, win)
      if (silent) addProt(lastSounding, tierPx, scale, win)

      if (spanUnionClauses && spanUnionClauses.length > clauses.length) {
        const uWin = solver.worldWindowForXSpan(tl.atoms[aNear].x0, x1, scale)
        const uRes = solveMandatoryCoresBnB(spanUnionClauses, scale, uWin, solver, B, 2, 400)
        if (uRes.status === 'ok') {
          addProt(uRes.cores[0], tierPx, scale, win)
          for (const m of generateTopMSubsetsExactOrGuided(model, tl, solver, aNear, a1, tierPx, uWin, uRes.cores[0], params, 2)) {
            addScored(m, tierPx, scale, win)
          }
        }
      }

      if (globalSpanClauses && k === K) {
        const gWin = solver.worldWindowForXSpan(tl.atoms[0].x0, tl.atoms[tl.atoms.length - 1].x1, scale)
        const gRes = solveMandatoryCoresBnB(globalSpanClauses, scale, gWin, solver, B, 2, 400)
        if (gRes.status === 'ok') {
          addProt(gRes.cores[0], tierPx, scale, win)
          for (const m of generateTopMSubsetsExactOrGuided(model, tl, solver, 0, tl.atoms.length, tierPx, gWin, gRes.cores[0], params, 2)) {
            addProt(m, tierPx, scale, win)
          }
        }
      }

      if (nextClauses.length > 0) {
        const brRes = solveMandatoryCoresBnB([...clauses, ...nextClauses], scale, win, solver, B, 2, 400)
        if (brRes.status === 'ok') {
          addProt(brRes.cores[0], tierPx, scale, win)
          for (const m of generateTopMSubsetsExactOrGuided(model, tl, solver, a0, aAhead, tierPx, win, brRes.cores[0], params, 2)) {
            addScored(m, tierPx, scale, win)
          }
        }
      }

      const seeds = new Map<bigint, { mask: Mask; pruned: boolean }>()
      for (const seed of predecessors.get(tierPx) ?? []) {
        for (const mask of [seed, pruneRest(seed,a0,a1), pruneRest(seed,a0,aAhead)]) {
          const key = packedConfigKey(tierPx, mask)
          if (!seeds.has(key) || !maskEq(seed, mask)) seeds.set(key, { mask, pruned: !maskEq(seed, mask) })
        }
      }
      const winners = new Map<boolean, { key: bigint; score: number }>()
      for (const { mask, pruned } of seeds.values()) {
        for (const end of aAhead === a1 ? [a1] : [a1, aAhead]) {
          complete(mask, coreRes.cores[0], a0, end, tierPx, win, m => {
            addScored(m, tierPx, scale, win)
            const score = evalKnotSpanCached(k-1, kAhead, m, tierPx)
            if (score > (winners.get(pruned)?.score ?? -Infinity) + 1e-9) {
              winners.set(pruned, { key: packedConfigKey(tierPx, m), score })
            }
          })
        }
      }
      for (const w of winners.values()) reserved.add(w.key)

      const nCoreUse = Math.min(2, coreRes.cores.length)
      const topMMain = isSmallEnsemble ? 4 : 2
      const topMSec = isSmallEnsemble ? 3 : 1
      for (let ci = 0; ci < nCoreUse; ci++) {
        const core = coreRes.cores[ci]
        if (isSmallEnsemble || k === 1 || clauses.length > 0 || aNear === a0) {
          for (const m of generateTopMSubsetsExactOrGuided(model, tl, solver, a0, a1, tierPx, win, core, params, topMSec)) {
            addScored(m, tierPx, scale, win)
          }
        }
        if (aNear < a0) {
          for (const m of generateTopMSubsetsExactOrGuided(model, tl, solver, aNear, a1, tierPx, win, core, params, topMMain)) {
            addScored(m, tierPx, scale, win)
          }
        }
        if (aMid < aNear) {
          for (const m of generateTopMSubsetsExactOrGuided(model, tl, solver, aMid, a1, tierPx, win, core, params, isSmallEnsemble ? topMMain : 1)) {
            addScored(m, tierPx, scale, win)
          }
        }
        if (isSmallEnsemble && aFar < aMid) {
          for (const m of generateTopMSubsetsExactOrGuided(model, tl, solver, aFar, a1, tierPx, win, core, params, topMSec)) {
            addScored(m, tierPx, scale, win)
          }
        }
        if (isSmallEnsemble && aAhead > a1) {
          for (const m of generateTopMSubsetsExactOrGuided(model, tl, solver, a0, aAhead, tierPx, win, core, params, topMSec)) {
            addScored(m, tierPx, scale, win)
          }
        }
      }
    }

    // ADR-6 sound all-tier diagnostic: emit INFEASIBLE_REQUIREMENTS ONLY when ALL tiers are proven infeasible!
    if (!anyTierOk) {
      const tK0 = tl.knotSec[k - 1]
      const tK1 = tl.knotSec[k]
      const tickRange: readonly [number, number] = [model.perfTickAtSec(tK0), model.perfTickAtSec(tK1)]
      if (anyTierSearchLimit) {
        diagnostics.push({
          code: 'SEARCH_LIMIT_REACHED',
          severity: 'warning',
          message: `Auto gap '${gapId}' core search hit node budget at ${tK0.toFixed(2)}s.`,
          conflictSecRange: [tK0, tK1],
          conflictTickRange: tickRange,
          availablePx: Number(solver.availH.toFixed(1)),
        })
      } else {
        hadHardInfeasible = true
        const mucClauses = minTierMuc ?? clauses
        // Compute minimum closed representative height (picking the lowest-height representative per OR clause, never naive union!)
        const repSet = new Set<number>()
        const winForReq = minTierWin ?? solver.worldWindowForXSpan(x0, x1, minTierScale)
        for (const cl of mucClauses) {
          if (cl.blocks.length === 1) {
            repSet.add(cl.blocks[0])
          } else if (cl.blocks.length > 1) {
            let bestB = cl.blocks[0]
            let bestH = Infinity
            for (const b of cl.blocks) {
              const bh = solver.hardHeightForWindow(solver.depClose([b], winForReq).blocks, winForReq)
              if (bh < bestH) { bestH = bh; bestB = b }
            }
            repSet.add(bestB)
          }
        }
        const repClosed = solver.depClose(Array.from(repSet).sort((a, b) => a - b), winForReq).blocks
        const reqPx =
          repClosed.length > 0 ? Number((solver.hardHeightForWindow(repClosed, winForReq) * minTierScale).toFixed(1)) : undefined
        const mucBlocks = Array.from(new Set(mucClauses.flatMap((c) => c.blocks))).sort((a, b) => a - b)
        diagnostics.push({
          code: 'INFEASIBLE_REQUIREMENTS',
          severity: 'warning',
          message: `Auto gap '${gapId}' has physically infeasible simultaneous hard requirements across all tiers at ${tK0.toFixed(2)}s (${reqPx ?? '?'}px > ${solver.availH.toFixed(0)}px at ${DIRECTED_MIN_STAFF_PX}px).`,
          conflictSecRange: [tK0, tK1],
          conflictTickRange: tickRange,
          mucRefs: mucBlocks.map((b) => model.roster.blocks[b]?.canonicalRef ?? `B${b}`),
          requiredPx: reqPx,
          availablePx: Number(solver.availH.toFixed(1)),
        })
      }
    }

    // Strictly nested global-score ranking (with 1 reserved slot per feasible tier)
    const bestPerTier = new Map<number, { mask: Mask; tierPx: number; score: number }>()
    for (const it of scoredList) {
      const cur = bestPerTier.get(it.tierPx)
      if (!cur || it.score > cur.score + 1e-7 || (Math.abs(it.score - cur.score) <= 1e-7 && maskKey(it.mask) < maskKey(cur.mask))) {
        bestPerTier.set(it.tierPx, it)
      }
    }
    scoredList.sort((u, v) =>
      Math.abs(v.score - u.score) > 1e-7
        ? v.score - u.score
        : u.tierPx !== v.tierPx
          ? u.tierPx - v.tierPx
          : maskKey(u.mask) < maskKey(v.mask) ? -1 : 1
    )
    const ranked: Array<{ mask: Mask; tierPx: number }> = [...protectedList]
    const rankedSeen = new Set<bigint>(protectedList.map((x) => packedConfigKey(x.tierPx, x.mask)))
    for (const t of params.tiersPx) {
      const bt = bestPerTier.get(t)
      if (bt) {
        const dk = packedConfigKey(bt.tierPx, bt.mask)
        if (!rankedSeen.has(dk)) { rankedSeen.add(dk); ranked.push({ mask: bt.mask, tierPx: bt.tierPx }) }
      }
    }
    predecessors.clear()
    for (const tier of params.tiersPx) {
      const full = scoredList.filter(c => c.tierPx === tier && maskPopcnt(c.mask) > 1)
      if (!full.length) continue
      const next = full.slice(0, 2).map(c => c.mask)
      let longScore = -Infinity, carry = next[0]
      for (const c of full) {
        const score = evalKnotSpanCached(kMid, k, c.mask, tier)
        if (score > longScore + 1e-9) { longScore = score; carry = c.mask }
      }
      if (!next.includes(carry)) next.push(carry)
      predecessors.set(tier, next)
    }
    for (const it of scoredList) {
      const key = packedConfigKey(it.tierPx, it.mask)
      if (reserved.has(key) && !rankedSeen.has(key)) {
        rankedSeen.add(key)
        ranked.push(it)
      }
    }
    minKeepByKnot[k] = ranked.length
    for (const it of scoredList) {
      const dk = packedConfigKey(it.tierPx, it.mask)
      if (!rankedSeen.has(dk)) { rankedSeen.add(dk); ranked.push({ mask: it.mask, tierPx: it.tierPx }) }
    }
    rankedByKnot[k] = ranked
    candByKnot[k] = ranked.slice(0, Math.max(minKeepByKnot[k], params.beamWidth))
  }

  // Phase A: widen the placement frontier only on exhaustion.
  let activeMaxPos = 1
  let dp = runSemiMarkovDagDp(candByKnot, model, tl, solver, worldXAtSec, params, maxLbKnots, shared, activeMaxPos)
  if (!dp.ok && !hadHardInfeasible) {
    const retryPlan: ReadonlyArray<readonly [number, number]> = [
      [Math.max(10, params.beamWidth), 1],
      [Math.max(12, params.beamWidth), 2],
      [Math.max(16, params.beamWidth), 3],
      [Math.max(24, params.beamWidth), 4],
    ]
    for (const [bw, mPos] of retryPlan) {
      let widened = false
      for (let k = 1; k <= K; k++) {
        const targetLen = Math.max(minKeepByKnot[k], bw)
        const nextSlice = rankedByKnot[k].slice(0, targetLen)
        if (nextSlice.length > candByKnot[k].length) {
          candByKnot[k] = nextSlice
          widened = true
        }
      }
      if (!widened && mPos <= activeMaxPos) continue
      activeMaxPos = mPos
      dp = runSemiMarkovDagDp(candByKnot, model, tl, solver, worldXAtSec, params, maxLbKnots, shared, activeMaxPos)
      if (dp.ok) break
    }
  }

  // A silent block can carry the picture across two incompatible solos.
  // Enumerate one-block extensions on both sides before relaxing connectivity.
  // The DP checks full-span geometry, dependencies and transition timing.
  const extended = new Set<number>()
  let previousStop = 0
  while (!dp.ok && !hadHardInfeasible) {
    const stop = dp.firstBlockedKnot
    if (stop <= previousStop) break
    previousStop = stop
    const blockedSec = tl.knotSec[stop]
    for (let k = 1; k <= K; k++) {
      if (tl.knotSec[k] < blockedSec - 6 || tl.knotSec[k-1] > blockedSec + 6) continue
      if (extended.has(k)) continue
      extended.add(k)
      const candidates = candByKnot[k]
      const known = new Set(candidates.map(c => packedConfigKey(c.tierPx, c.mask)))
      for (const { mask, tierPx } of candidates.slice()) {
        const scale = solver.scaleForTier(tierPx)
        const win = solver.worldWindowForXSpan(tl.knotX[k-1], tl.knotX[k], scale)
        for (let b = 0; b < B; b++) {
          if (maskHas(mask,b)) continue
          const ids = solver.depClose(maskToBlocks(maskAdd(mask,b), B), win).blocks
          const joint = blocksToMask(ids)
          const key = packedConfigKey(tierPx, joint)
          if (known.has(key) || !solver.fitsFixed(ids, scale, win)) continue
          known.add(key)
          candidates.push({ mask: joint, tierPx })
        }
      }
    }
    // Dense form knots must not truncate a physically feasible glide.
    dp = runSemiMarkovDagDp(candByKnot, model, tl, solver, worldXAtSec, params, K, shared, activeMaxPos)
  }
  let disjointFallback = false
  if (!dp.ok && !hadHardInfeasible) {
    disjointFallback = true
    dp = runSemiMarkovDagDp(candByKnot, model, tl, solver, worldXAtSec, params, maxLbKnots, shared, activeMaxPos, true)
  }

  // Keep a compact refinement graph. Preserve the actual solution,
  // including its hold endpoints, then re-open nearby timing choices.
  const refined = candByKnot.map(() => [] as { mask: Mask; tierPx: number }[])
  for (const e of dp.edges) {
    refined[e.j].push({ mask: e.toConfig.mask, tierPx: e.toConfig.px })
    if (e.cert.mode === 'hold') continue
    // Reconsider the best scored ensemble at actual reachable boundaries.
    for (const tier of params.tiersPx) {
      const best = candByKnot[e.j].find(c => c.tierPx === tier && maskPopcnt(c.mask) > 1)
      if (best && !refined[e.j].some(c=>c.tierPx === tier && maskEq(c.mask,best.mask))) refined[e.j].push(best)
    }
  }
  // Phase B: Boundary micro-shift (dependency-closed BEFORE clause check!) + neighbor-priced B&B augmentation.
  // On a widened search, also refine the complementary single-position path.
  if (dp.ok) {
    const pricedIntervalKeys = new Set<string>()
    let added = 0
    function settledIntervals(edges: readonly DagEdge[]) {
      const merged: DagEdge[] = []
      for (const e of edges) {
        const prev = merged[merged.length - 1]
        if (prev && e.cert.mode === 'hold' && e.toConfig === prev.toConfig) {
          merged[merged.length - 1] = { ...prev, j:e.j, t1:e.t1 }
        } else merged.push(e)
      }
      return merged
    }
    const seedPaths: Array<readonly DagEdge[]> = [settledIntervals(dp.edges)]
    if (activeMaxPos > 1) {
      const dpComp = runSemiMarkovDagDp(candByKnot, model, tl, solver, worldXAtSec, params, maxLbKnots, shared, 1)
      if (dpComp.ok && dpComp.edges.length > 0) seedPaths.push(settledIntervals(dpComp.edges))
    }
    const intervals: Array<{ i: number; j: number; prevMask: Mask | null; nextMask: Mask | null }> = []
    for (const edges of seedPaths) {
      for (let ei = 0; ei < edges.length; ei++) {
        const e = edges[ei]
        const m = e.toConfig.mask
        const t = e.toConfig.px
        const scale = solver.scaleForTier(t)
        const clean = pruneRest(m, tl.knotAtomIdx[e.i], tl.knotAtomIdx[e.j])
        if (!maskEq(m,clean) && maskPopcnt(clean) &&
            !refined[e.j].some(c => c.tierPx === t && maskEq(c.mask,clean))) {
          refined[e.j].push({ mask:clean, tierPx:t })
          added++
        }
        for (let dk = -4; dk <= 4; dk++) {
          const kj = e.j + dk
          if (kj < 1 || kj > K || Math.abs(tl.knotSec[kj]-e.t1) > 14) continue
          const kjA0 = tl.knotAtomIdx[kj - 1]
          const kjA1 = tl.knotAtomIdx[kj]
          const kjWin = solver.worldWindowForXSpan(tl.atoms[kjA0].x0, tl.atoms[kjA1 - 1].x1, scale)
          const closed = solver.depClose(maskToBlocks(m, B), kjWin).blocks
          const cm = blocksToMask(closed)
          if (!satisfiesClauses(cm, tl.knotClauses[kj - 1])) continue
          if (!solver.fitsFixed(closed, scale, kjWin)) continue
          if (!refined[kj].some((x) => x.tierPx === t && maskEq(x.mask, cm))) {
            refined[kj].push({ mask: cm, tierPx: t })
            added++
          }
        }
        const pushIv = (iK: number, jK: number, prevM: Mask | null, nextM: Mask | null) => {
          const ivKey = `${iK}:${jK}:${prevM ? maskKey(prevM) : '-'}:${nextM ? maskKey(nextM) : '-'}`
          if (pricedIntervalKeys.has(ivKey)) return
          pricedIntervalKeys.add(ivKey)
          intervals.push({ i: iK, j: jK, prevMask: prevM, nextMask: nextM })
        }
        pushIv(
          edges[ei].i,
          edges[ei].j,
          ei > 0 ? edges[ei - 1].toConfig.mask : null,
          ei + 1 < edges.length ? edges[ei + 1].toConfig.mask : null
        )
        if (ei + 1 < edges.length && edges[ei + 1].t1 - edges[ei].t0 <= params.maxLookbackSec) {
          pushIv(
            edges[ei].i,
            edges[ei + 1].j,
            ei > 0 ? edges[ei - 1].toConfig.mask : null,
            ei + 2 < edges.length ? edges[ei + 2].toConfig.mask : null
          )
        }
      }
    }
    // Salient arrivals can split a long hold. Include the outgoing
    // ensemble, its rest-pruned version, and the best ensemble spanning
    // the next arrival. Both sides are scored with the full hard clauses.
    const landmarks = [0]
    for (const at of tl.atoms) {
      if (!at.entry.some((v,b) => v - at.entrySlope[b] * at.dur / 2 >= 40)) continue
      let k = landmarks[landmarks.length - 1]
      while (k < K && tl.knotSec[k+1] <= at.sSec - 2.4) k++
      if (k <= landmarks[landmarks.length - 1] || at.sSec - tl.knotSec[k] > 4) continue
      if (tl.knotSec[k] - tl.knotSec[landmarks[landmarks.length-1]] < 5) continue
      landmarks.push(k)
    }
    landmarks.push(K)
    for (let l = 1; l < landmarks.length; l++) {
      const i = landmarks[l-1], j = landmarks[l]
      if (tl.knotSec[j] - tl.knotSec[i] > params.maxLookbackSec) continue
      const prev = dp.edges.find(e => e.j >= i)?.toConfig.mask ?? null
      const next = dp.edges.find(e => e.j > j)?.toConfig.mask ?? null
      intervals.push({ i, j, prevMask: prev, nextMask: next })
    }
    // Bound a sustained rest by its actual release and pre-arrival
    // decisions. A short inner phrase need not buy two extra cuts when
    // an existing ensemble can yield its vacant slot across the gap.
    for (const [release, arrival] of tl.breaks) {
      if (arrival-release > params.maxLookbackSec) continue
      let i = 1
      while (i < K && tl.knotSec[i] < release - 1e-9) i++
      const from = dp.edges.find(e => e.j >= i)?.toConfig
      if (!from || tl.knotSec[i] > release + 3) continue
      if (!refined[i].some(c => c.tierPx === from.px && maskEq(c.mask,from.mask))) refined[i].push({ mask: from.mask, tierPx: from.px })
      let j = i+1
      while (j < K && tl.knotSec[j+1] <= arrival - 2.4) j++
      if (j >= K || tl.knotSec[j] <= release) continue
      const next = dp.edges.find(e => e.j > j)?.toConfig.mask ?? null
      intervals.push({ i, j, prevMask:from.mask, nextMask:next })
      const before = dp.edges.filter(e => e.j < i && e.cert.mode !== 'hold').at(-1)
      const after = dp.edges.find(e => e.j > j && e.t1 >= arrival + 4)
      if (before) intervals.push({ i:before.i, j:i, prevMask:before.fromConfig?.mask ?? null, nextMask:from.mask })
      if (after) intervals.push({ i:j, j:after.j, prevMask:from.mask, nextMask:after.toConfig.mask })
    }
    for (const iv of intervals) {
      const a0 = tl.knotAtomIdx[iv.i], a1 = tl.knotAtomIdx[iv.j]
      const clauses = collectKnotRangeClauses(tl, iv.i, iv.j)
      const bonus = new Float64Array(B)
      for (let b = 0; b < B; b++) {
        let bon = 0
        if (iv.prevMask) bon += maskHas(iv.prevMask, b) ? params.tauSwap : -params.tauSwap
        if (iv.nextMask) bon += maskHas(iv.nextMask, b) ? params.tauSwap : -params.tauSwap
        bonus[b] = bon
      }
      const pushRefinedSpan = (mask: Mask, tierPx: number) => {
        const targets = [iv.j]
        if (tl.knotSec[iv.j] - tl.knotSec[iv.i] > params.maxLookbackSec) {
          for (const e of dp.edges) if (e.j > iv.i && e.j < iv.j) targets.push(e.j)
        }
        for (const kj of targets) {
          if (!refined[kj].some((x) => x.tierPx === tierPx && maskEq(x.mask, mask))) {
            refined[kj].push({ mask, tierPx })
            added++
          }
        }
      }
      const x0 = tl.atoms[a0].x0, x1 = tl.atoms[a1 - 1].x1
      for (const tierPx of params.tiersPx) {
        const scale = solver.scaleForTier(tierPx)
        const win = solver.worldWindowForXSpan(x0, x1, scale)
        const coreRes = solveMandatoryCoresBnB(clauses, scale, win, solver, B, 3, 500)
        if (coreRes.status !== 'ok') continue
        if (iv.prevMask) {
          const seeds = [iv.prevMask,pruneRest(iv.prevMask,a0,a1)]
          if (iv.nextMask) seeds.push(maskAnd(iv.prevMask,iv.nextMask))
          for (const seed of new Map(seeds.map(m => [maskKey(m),m])).values()) {
            complete(seed,coreRes.cores[0],a0,a1,tierPx,win,mask => pushRefinedSpan(mask, tierPx))
          }
        }
        for (const core of coreRes.cores.slice(0, 2)) {
          for (const m of generateTopMSubsetsExactOrGuided(model, tl, solver, a0, a1, tierPx, win, core, params, 1, bonus)) {
            const closed = solver.depClose(maskToBlocks(m, B), win).blocks
            if (!solver.fitsFixed(closed, scale, win)) continue
            pushRefinedSpan(blocksToMask(closed), tierPx)
          }
        }
      }
    }
    if (added > 0) {
      const dpNext = runSemiMarkovDagDp(refined, model, tl, solver, worldXAtSec, params, 48, shared, activeMaxPos, false, false)
      if (dpNext.ok && (disjointFallback || dpNext.totalObjective > dp.totalObjective + 1e-6)) {
        dp = dpNext
        disjointFallback = false
      }
    }
  }

  // Honest ADR-6 diagnostic if no path was found, followed by clean safe fallback layout
  if (!dp.ok || dp.edges.length === 0) {
    if (!hadHardInfeasible) {
      const kBlk = Math.max(0, Math.min(K, dp.firstBlockedKnot))
      const tBlk0 = tl.knotSec[Math.max(0, kBlk - 1)]
      const tBlk1 = tl.knotSec[kBlk]
      diagnostics.push({
        code: 'SEARCH_LIMIT_REACHED',
        severity: 'warning',
        conflictSecRange: [tBlk0, tBlk1],
        conflictTickRange: [model.perfTickAtSec(tBlk0), model.perfTickAtSec(tBlk1)],
        message: `Auto gap '${gapId}' candidate graph found no certified path past ${tBlk1.toFixed(2)}s; falling back to safe layout.`,
      })
    }
    // Prefer a readable >=18px fit of top active blocks before allowing below-min overview
    const fallbackP =
      (allActiveBlocks.length > 0
        ? solver.fit(span.seqStart, span.seqEnd, allActiveBlocks, { targetStaffPx: topPx, allowBelowMin: false })
        : null) ??
      (allActiveBlocks.length > 0
        ? solver.fit(span.seqStart, span.seqEnd, allActiveBlocks, { targetStaffPx: topPx, allowBelowMin: true })
        : null) ??
      solver.fitOverview(span.seqStart, span.seqEnd)
    return [{
      id: `${gapId}:fallback`, source: 'auto',
      intent: fallbackP.isOverviewIdentity ? 'overview' : 'focus',
      ...span, evidence: tl, placement: fallbackP, primaryBlocks: [], explicitCut: false,
    }]
  }

  // Revisit the actual, coalesced winning intervals. A block that was
  // profitable in a proposal window can have negative marginal utility
  // across the settled shot, once valued at the size its absence allows.
  // Keep all profitable lines fixed and offer the reduced rows both as they
  // are and with the vacancy refilled. Re-certify both neighbors before
  // accepting a change.
  const polish = candByKnot.map(() => [] as { mask: Mask; tierPx: number }[])
  let changed = false, start = 0
  for (let n = 0; n < dp.edges.length; n++) {
    const e = dp.edges[n], next = dp.edges[n+1]
    polish[e.j].push({ mask: e.toConfig.mask, tierPx: e.toConfig.px })
    if (next && next.cert.mode === 'hold' && next.toConfig === e.toConfig) continue
    const first = start
    const i = dp.edges[first].i, j = e.j
    start = n+1
    const { mask, px, scale } = e.toConfig
    const a0 = tl.knotAtomIdx[i], a1 = tl.knotAtomIdx[j]
    const win = solver.worldWindowForXSpan(tl.knotX[i],tl.knotX[j],scale)
    const clauses = collectKnotRangeClauses(tl,i,j)
    const value = (m: Mask) => {
      const fit = maxFitPx(solver, maskToBlocks(m,B), tl.atoms[a0].x0, tl.atoms[a1-1].x1, topPx)
      return fit ? evalKnotSpanCached(i,j,m,fit.px) : -Infinity
    }
    let seed = mask, score = value(mask)
    for (const b of e.toConfig.placement.blocks) {
      if (tl.prefRest[a1*B+b] === tl.prefRest[a0*B+b]) continue
      const ids = maskToBlocks(seed,B).filter(id => id !== b)
      if (!ids.length) continue
      const reduced = blocksToMask(solver.depClose(ids,win).blocks)
      if (!satisfiesClauses(reduced,clauses)) continue
      const v = value(reduced)
      if (v > score + 1e-6) { seed = reduced; score = v }
    }
    if (maskEq(seed,mask)) continue
    complete(seed,seed,a0,a1,px,win,m => {
      if (maskEq(m,mask)) return
      for (let s = first; s <= n; s++) {
        const kj = dp.edges[s].j
        if (!polish[kj].some(c => maskEq(c.mask, m))) polish[kj].push({ mask:m, tierPx:px })
      }
      changed = true
    })
  }
  if (changed) {
    const trial = runSemiMarkovDagDp(polish,model,tl,solver,worldXAtSec,params,Math.max(48,K),shared,activeMaxPos,false,false)
    if (trial.ok && improvesPolish(dp,trial)) dp = trial
  }

  // Coalesce consecutive zero-motion hold edges carrying the exact same Placement reference into one PlannedShot
  const shots: RawScheduledShot[] = []
  for (let ei = 0; ei < dp.edges.length; ei++) {
    const e = dp.edges[ei]
    const prev = shots.length > 0 ? shots[shots.length - 1] : null
    if (prev && e.cert.mode === 'hold' && prev.placement === e.toConfig.placement) {
      shots[shots.length - 1] = {
        ...prev,
        endSec: e.t1,
        seqEnd: ei === dp.edges.length - 1 ? span.seqEnd : seqAtTimeSec(model, Math.max(e.t0, e.t1 - 1e-4)),
        perfTickEnd: ei === dp.edges.length - 1 ? span.perfTickEnd : perfTickAtTimeSec(model, e.t1),
      }
      continue
    }
    const sStart = ei === 0 ? span.seqStart : seqAtTimeSec(model, e.t0)
    const sEnd = ei === dp.edges.length - 1 ? span.seqEnd : Math.max(sStart, seqAtTimeSec(model, Math.max(e.t0, e.t1 - 1e-4)))
    const pTick0 = ei === 0 ? span.perfTickStart : perfTickAtTimeSec(model, e.t0)
    const pTick1 = ei === dp.edges.length - 1 ? span.perfTickEnd : Math.max(pTick0 + 1, perfTickAtTimeSec(model, e.t1))
    shots.push({
      id: `${gapId}:${shots.length}`,
      source: 'auto',
      intent: 'focus',
      seqStart: sStart,
      seqEnd: sEnd,
      perfTickStart: pTick0,
      perfTickEnd: pTick1,
      startSec: e.t0,
      endSec: e.t1,
      evidence: tl,
      placement: e.toConfig.placement,
      primaryBlocks: e.toConfig.placement.blocks,
      explicitCut: false,
      preCertified: e.fromConfig ? e.cert : undefined,
    })
  }
  // Align the fade finish to the first incoming attack. A delay extends
  // the old hold, while an advance borrows time from it.
  let atom = 0
  align: for (let i = 1; i < shots.length; i++) {
    const prev = shots[i-1], shot = shots[i], cert = shot.preCertified
    if (!cert || cert.t3 <= cert.t2) continue
    const from = prev.placement, to = shot.placement
    const incoming = to.blocks.filter(b => !from.blocks.includes(b))
    if (!incoming.length) continue
    while (atom < tl.atoms.length && tl.atoms[atom].eSec <= cert.t0) atom++
    let attackIdx = -1
    for (let a = atom; a < tl.atoms.length; a++) {
      const at = tl.atoms[a]
      if (at.sSec > cert.t3 + 2.6 || at.sSec >= shot.endSec) break
      if (at.sSec >= cert.t0 && incoming.some(b => at.sounding[b])) { attackIdx = a; break }
    }
    if (attackIdx < 0) continue
    const attack = tl.atoms[attackIdx].sSec
    const delta = attack - cert.t3
    if (Math.abs(delta) <= 1e-6) continue
    const t0 = cert.t0 + delta, t1 = cert.t1 + delta, t2 = cert.t2 + delta
    const prevTransEnd = prev.preCertified?.t3 ?? prev.startSec
    if (delta < 0 && (t0 < prevTransEnd + 1e-4 || t0 <= prev.startSec + 1e-4)) continue

    const start = Math.min(cert.t0, t0)
    const retained = maskAnd(blocksToMask(from.blocks), blocksToMask(to.blocks))
    for (let a = attackIdx - 1; a >= 0 && tl.atoms[a].eSec > start; a--) {
      if (!satisfiesClauses(retained, tl.atoms[a].clauses)) continue align
    }
    const win = (l: number, r: number, scale: number) =>
      solver.worldWindowForXSpan(worldXAtSec(l), worldXAtSec(r), scale)
    const check = verifyThreePhaseWindows(from,to,win(start,t1,from.scale),
      t2 > t1 ? win(t1,t2,Math.min(from.scale,to.scale)) : null,
      win(t2,Math.max(attack,cert.t3),to.scale),solver,model.staffGeoms,model.roster.blocks)
    if (!check.ok) continue
    const tick = perfTickAtTimeSec(model,t0)
    if (tick <= prev.perfTickStart || tick >= shot.perfTickEnd) continue
    shots[i-1] = { ...prev, endSec:t0, perfTickEnd:tick, seqEnd:seqAtTimeSec(model,t0-1e-4) }
    shots[i] = { ...shot, startSec:t0, perfTickStart:tick, seqStart:seqAtTimeSec(model,t0),
      preCertified:{ ...cert, t0, t1, t2, t3:attack, minGapMarginPx:check.minGapMarginPx,
        maxInkDeficitPx:check.maxInkDeficitPx } }
  }
  return shots
}

/**
 * Solve one authored v2 DirectionShot over `[seqStart, seqEnd]`.
 * ADR-6 fail-fast: ANY invalid/unknown `primary` StaffRef emits `DIRECTION_UNKNOWN_REF` and returns `null`
 * so the caller explicitly falls back to automatic DAG planning (zero silent 6-block stuffing!).
 */
function solveAuthoredShotPlacement(
  model: OccurrencePassageModel,
  solver: PlacementSolver,
  worldXAtSec: (sec: number) => number,
  spec: DirectionShotSpec,
  shotId: string,
  span: TickSpan,
  params: DirectorParams,
  diagnostics: DirectionDiagnostic[]
): { placement: Placement; primaryBlocks: number[]; intent: DirectionShotIntent } | null {
  const { seqStart, seqEnd } = span
  if (spec.intent === 'overview') {
    return { placement: solver.fitOverview(seqStart, seqEnd), primaryBlocks: [], intent: 'overview' }
  }

  const focusSpec = spec as DirectionFocusShotSpec
  const primaryBlocks: number[] = []
  const seen = new Set<number>()
  let hasInvalidPrimary = false

  for (const ref of focusSpec.primary) {
    const resolved = model.resolveStaffRefToBlocks(ref)
    if (!resolved) {
      hasInvalidPrimary = true
      diagnostics.push({
        code: 'DIRECTION_UNKNOWN_REF',
        severity: 'warning',
        shotId,
        message: `Authored shot '${shotId}' references unknown/invalid primary StaffRef '${ref}'; rejecting shot and falling back to automatic planning.`,
      })
      continue
    }
    for (const b of resolved) {
      if (!seen.has(b)) { seen.add(b); primaryBlocks.push(b) }
    }
  }

  // ADR-6 fail-fast: reject invalid authored shot instead of silently injecting arbitrary active blocks
  if (hasInvalidPrimary || primaryBlocks.length === 0) return null

  const sStart = model.secAtPerfTick(span.perfTickStart)
  const sEnd = Math.max(sStart + 0.05, model.secAtPerfTick(span.perfTickEnd))
  const x0 = worldXAtSec(sStart)
  const x1 = Math.max(x0, worldXAtSec(sEnd))

  // Check if primary fits at >= 18px floor
  const s18 = solver.scaleForTier(DIRECTED_MIN_STAFF_PX)
  const w18 = solver.worldWindowForXSpan(x0, x1, s18)
  const primaryFit18 = solver.placeFixed(primaryBlocks, s18, w18, [seqStart, seqEnd])
  if (!primaryFit18) {
    const degraded =
      solver.fit(seqStart, seqEnd, primaryBlocks, { targetStaffPx: DIRECTED_MIN_STAFF_PX, allowBelowMin: true }) ??
      solver.fitOverview(seqStart, seqEnd)
    const dropSuggestions: string[] = []
    for (const b of primaryBlocks) {
      const reduced = primaryBlocks.filter((x) => x !== b)
      if (reduced.length > 0 && solver.fitsFixed(reduced, s18, w18)) {
        dropSuggestions.push(model.roster.blocks[b].canonicalRef)
      }
    }
    diagnostics.push({
      code: 'DIRECTION_PRIMARY_BELOW_MIN',
      severity: 'warning',
      shotId,
      fittedStaffPx: Number(degraded.staffPx.toFixed(1)),
      minimumStaffPx: DIRECTED_MIN_STAFF_PX,
      suggestedDropRefs: dropSuggestions.slice(0, 4),
      message: `Authored shot '${shotId}' has ${primaryBlocks.length} primary blocks fitting at ${degraded.staffPx.toFixed(1)}px (< ${DIRECTED_MIN_STAFF_PX}px).`,
    })
    return { placement: degraded, primaryBlocks, intent: 'focus' }
  }

  // Admit priority-ordered context refs while staying >= 18px
  const admitted = [...primaryBlocks]
  if (focusSpec.context && focusSpec.context.length > 0) {
    for (const ref of focusSpec.context) {
      const resolved = model.resolveStaffRefToBlocks(ref)
      if (!resolved) {
        diagnostics.push({
          code: 'DIRECTION_UNKNOWN_REF',
          severity: 'warning',
          shotId,
          message: `Authored shot '${shotId}' context references unknown StaffRef '${ref}'.`,
        })
        continue
      }
      const isMultiDivisi = resolved.length > 1
      for (const b of resolved) {
        if (seen.has(b)) continue
        if (isMultiDivisi && !blockSoundsInTickSpan(model, b, span)) continue
        const trial = [...admitted, b].sort((u, v) => u - v)
        if (solver.fitsFixed(trial, s18, w18)) { admitted.push(b); seen.add(b) }
      }
    }
  }

  // Optional fill === 'auto': satisfy active motif hard clauses first (preserving independent entrances before doublings),
  // then complete remaining headroom with our order-invariant Top-M objective filler.
  let finalBlocks = admitted.sort((u, v) => u - v)
  if (focusSpec.fill === 'auto') {
    const tlShot = planningTimeline(buildGapEvidenceAndKnots(model, solver, sStart, sEnd, worldXAtSec, params))
    if (tlShot.atoms.length > 0) {
      let fillCore = blocksToMask(finalBlocks)
      // Reserve height for distinct cues before scoring optional extras.
      const bonus = new Float64Array(model.blockCount)
      const shotClauses = collectKnotRangeClauses(tlShot, 0, tlShot.K)
      // First try exact B&B core hitting primary + all active motif clauses simultaneously
      const coreWithPrimary = [
        ...finalBlocks.map((b) => ({ id: `pri:${b}`, source: 'prominence' as const, blocks: [b] })),
        ...shotClauses.filter((c) => c.source === 'motif'),
      ]
      let hitRes = solveMandatoryCoresBnB(coreWithPrimary, s18, w18, solver, model.blockCount, 8, 500)
      if (hitRes.status !== 'ok') {
        // Give each distinct cue a sounding representative before allowing
        // doublers to spend the remaining height. A fixed bonus alone can
        // be outweighed by a long shot or a very strong entrance.
        const required = coreWithPrimary.filter(c => c.source !== 'motif')
        for (const c of model.cues) {
          if (c.perfTickEnd <= span.perfTickStart || c.perfTickStart >= span.perfTickEnd) continue
          const cueSpan = {
            seqStart: Math.max(span.seqStart, c.seqStart),
            seqEnd: Math.min(span.seqEnd, c.seqEnd),
            perfTickStart: Math.max(span.perfTickStart, c.perfTickStart),
            perfTickEnd: Math.min(span.perfTickEnd, c.perfTickEnd),
          }
          const blocks = [...new Set(c.requirementBlockSets.flat())]
            .filter(b => blockSoundsInTickSpan(model, b, cueSpan)).sort((a,b) => a-b)
          if (!blocks.length) continue
          required.push({ id:c.id, source:'motif', blocks })
          for (const b of blocks) bonus[b] += 1 / blocks.length
        }
        hitRes = solveMandatoryCoresBnB(required, s18, w18, solver, model.blockCount, 8, 500)
      }
      if (hitRes.status === 'ok' && hitRes.cores.length > 0) {
        // Pick the highest-scoring minimal core so sounding chairs naturally win explicit OR clauses
        let bestCore = hitRes.cores[0]
        let bestCoreSc = evalAtomsReward(tlShot, 0, tlShot.atoms.length, bestCore, DIRECTED_MIN_STAFF_PX, params)
        for (let ci = 1; ci < hitRes.cores.length; ci++) {
          const sc = evalAtomsReward(tlShot, 0, tlShot.atoms.length, hitRes.cores[ci], DIRECTED_MIN_STAFF_PX, params)
          if (sc > bestCoreSc + 1e-7) { bestCoreSc = sc; bestCore = hitRes.cores[ci] }
        }
        fillCore = bestCore
      } else {
        for (let b = 0; b < bonus.length; b++) bonus[b] *= params.tauEvent
      }
      const filled = generateTopMSubsetsExactOrGuided(
        model, tlShot, solver, 0, tlShot.atoms.length, DIRECTED_MIN_STAFF_PX, w18, fillCore, params, 1, bonus
      )
      if (filled.length > 0) finalBlocks = maskToBlocks(filled[0], model.blockCount)
    }
  }

  // Take the largest whole-pixel size up to the top tier that fits `finalBlocks` cleanly
  for (let px = Math.max(...params.tiersPx); px >= DIRECTED_MIN_STAFF_PX; px--) {
    const s = solver.scaleForTier(px)
    const w = solver.worldWindowForXSpan(x0, x1, s)
    const p = solver.placeFixed(finalBlocks, s, w, [seqStart, seqEnd])
    if (p) return { placement: p, primaryBlocks, intent: 'focus' }
  }
  return { placement: primaryFit18, primaryBlocks, intent: 'focus' }
}

/** Blocks that are one unpitched-only staff: they never enter the plan, only `insertPercussionRows`. */
function percussionBlocks(model: OccurrencePassageModel): number[] {
  return model.roster.blocks
    .filter((blk) => blk.startStaff === blk.endStaff && model.unpitchedOnlyStaff[blk.startStaff])
    .map((blk) => blk.id)
}

/** Sorted, merged world-x spans of the playhead while any percussion row sounds. */
function percussionXSpans(model: OccurrencePassageModel, worldXAtSec: (sec: number) => number): [number, number][] {
  const S = model.staffCount
  const raw: [number, number][] = []
  for (const b of percussionBlocks(model)) {
    const s = model.roster.blocks[b].startStaff
    for (let seq = 0; seq < model.occurrences.length; seq++) {
      for (const [a, z] of model.unpitchedIntervals[seq * S + s]) {
        raw.push([worldXAtSec(model.secAtPerfTick(a)), worldXAtSec(model.secAtPerfTick(z))])
      }
    }
  }
  raw.sort((p, q) => p[0] - q[0])
  const spans: [number, number][] = []
  for (const [x0, x1] of raw) {
    const last = spans[spans.length - 1]
    if (last && x0 <= last[1]) last[1] = Math.max(last[1], x1)
    else spans.push([x0, x1])
  }
  return spans
}

/**
 * Unpitched percussion never enters the plan. The plan keeps `solver`'s percussion reserve clear in
 * shots where percussion sounds, and pitched staves use that room everywhere else. Afterwards each
 * sounding percussion row joins its shot at the shot's own scale, always between its score-order
 * neighbours (placements stack blocks in score order): in place if the planned rows have room around
 * it, else by re-spacing them, else by letting the stack use `percussionSolver`'s smaller pads (the
 * reserve and the row under the bar badge). No pitched voice is ever displaced. Rows that would break
 * a certified transition are taken out again, later shot first.
 */
function insertPercussionRows(
  shots: RawScheduledShot[],
  model: OccurrencePassageModel,
  solver: PlacementSolver,
  percussionSolver: PlacementSolver,
  worldXAtSec: (sec: number) => number
): void {
  const S = model.staffCount
  const blocks = model.roster.blocks
  const percussion = percussionBlocks(model)
  if (percussion.length === 0 || !solver.placeFixedAnchored) return

  const soundingTicks = (b: number, shot: RawScheduledShot): number => {
    const s = blocks[b].startStaff
    let ticks = 0
    for (let seq = shot.seqStart; seq <= shot.seqEnd; seq++) {
      for (const [a, z] of model.unpitchedIntervals[seq * S + s]) {
        ticks += Math.max(0, Math.min(z, shot.perfTickEnd) - Math.max(a, shot.perfTickStart))
      }
    }
    return ticks
  }

  const planned = shots.map((shot) => shot.placement)
  shots.forEach((shot, i) => {
    let p = shot.placement
    if (shot.intent === 'overview' || p.isOverviewIdentity) return
    const candidates = percussion
      .map((b) => [b, soundingTicks(b, shot)] as const)
      .filter(([b, ticks]) => ticks > 0 && !p.blocks.includes(b))
      .sort((x, y) => y[1] - x[1] || x[0] - y[0])
    for (const [b] of candidates) {
      const ids = [...p.blocks, b]
      p = solver.placeFixedAnchored!(ids, p.scale, p.worldWindow, p, p.seqRange) ??
        solver.placeFixed(ids, p.scale, p.worldWindow, p.seqRange) ??
        percussionSolver.placeFixed(ids, p.scale, p.worldWindow, p.seqRange) ?? p
    }
    if (p !== planned[i]) shots[i] = { ...shot, placement: p }
  })

  const win = (l: number, r: number, scale: number) => solver.worldWindowForXSpan(worldXAtSec(l), worldXAtSec(r), scale)
  const holds = (i: number): boolean => {
    const c = shots[i].preCertified
    if (!c) return true
    const from = shots[i - 1].placement, to = shots[i].placement
    if (from === planned[i - 1] && to === planned[i]) return true
    // A certified hold has no motion to fade a row in or out with.
    if (c.mode === 'hold') return sameBlocks(from.blocks, to.blocks)
    return verifyThreePhaseWindows(from, to, win(c.t0, c.t1, from.scale),
      c.t2 > c.t1 ? win(c.t1, c.t2, Math.min(from.scale, to.scale)) : null,
      win(c.t2, c.t3, to.scale), percussionSolver, model.staffGeoms, blocks).ok
  }
  for (let changed = true; changed;) {
    changed = false
    for (let i = 1; i < shots.length; i++) {
      if (holds(i)) continue
      const k = shots[i].placement !== planned[i] ? i : i - 1
      shots[k] = { ...shots[k], placement: planned[k] }
      changed = true
    }
  }
}

function sameBlocks(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i])
}

/**
 * Layer 3 entry point: compiles one unified `PresentationPlan` from `OccurrencePassageModel` +
 * `PlacementSolver` + optional v2 `DirectionFile`.
 */
export function planDirectedPresentation(input: PlanDirectedPresentationInput): PresentationPlan {
  const { model, solver, meter, form } = input
  const params: DirectorParams = { ...DEFAULT_DIRECTOR_PARAMS, ...(input.params ?? {}) }
  const diagnostics: DirectionDiagnostic[] = []
  const occs = model.occurrences
  const M = occs.length

  if (M === 0 || model.staffCount === 0) {
    return {
      durationSec: model.durationSec,
      hostH: input.hostH,
      topPadPx: input.topPadPx,
      bottomPadPx: input.bottomPadPx,
      staffCount: model.staffCount,
      staffGeoms: model.staffGeoms,
      blocks: model.roster.blocks,
      origWorldTopY: input.origWorldTopY,
      origWorldBottomY: input.origWorldBottomY,
      shots: [],
      diagnostics,
      authored: false,
    }
  }

  const worldXAtSec = buildWorldXAtSec(model, input.cameraKnots)

  let activeDirection: DirectionFile | undefined = input.direction
  if (activeDirection && (!model.rosterHash || activeDirection.staffRosterHash !== model.rosterHash)) {
    diagnostics.push({
      code: 'DIRECTION_ROSTER_HASH_MISMATCH',
      severity: 'warning',
      message: `direction.json staffRosterHash (${activeDirection.staffRosterHash}) does not match full score (${model.rosterHash}); falling back to automatic direction.`,
    })
    activeDirection = undefined
  }

  // Collect form section boundaries (mandatory decision knots in automatic gaps)
  const maxScoreTick = totalMovementTicks(meter)
  const formBoundarySecs: number[] = []
  if (form && form.length > 0) {
    for (const sec of form) {
      const st = clamp(barBeatToTick(sec.mStart, 1, meter), 0, maxScoreTick)
      const en = clamp(barBeatToTick(sec.mEnd + 1, 1, meter), st, maxScoreTick)
      for (const sp of projectScoreSpanToOccurrences(st, en, occs)) {
        formBoundarySecs.push(model.secAtPerfTick(sp.perfTickStart))
      }
    }
  }

  // 1. Project & solve valid authored shots (rejecting invalid primary refs cleanly per ADR-6)
  const authoredItems: RawScheduledShot[] = []
  if (activeDirection && activeDirection.shots.length > 0) {
    for (const spec of activeDirection.shots) {
      const rawStart = clamp(barBeatToTick(spec.start.m, spec.start.beat ?? 1, meter), 0, maxScoreTick)
      const rawEnd = clamp(
        spec.end.m === meter.totalMeasures + 1 ? maxScoreTick : barBeatToTick(spec.end.m, spec.end.beat ?? 1, meter),
        rawStart,
        maxScoreTick
      )
      if (rawEnd <= rawStart) continue
      const projected = projectScoreSpanToOccurrences(rawStart, rawEnd, occs, spec.pass)
      if (projected.length === 0 && spec.pass !== undefined) {
        diagnostics.push({
          code: 'DIRECTION_PASS_UNUSED',
          severity: 'warning',
          shotId: spec.id,
          message: `Authored shot '${spec.id}' targets pass ${spec.pass}, which does not occur in this recording.`,
        })
        continue
      }
      for (let k = 0; k < projected.length; k++) {
        const span = projected[k]
        const shotId = projected.length > 1 ? `${spec.id}#p${span.passIndex}` : spec.id
        const solved = solveAuthoredShotPlacement(model, solver, worldXAtSec, spec, shotId, span, params, diagnostics)
        if (!solved) continue // Rejected invalid shot -> gap will be planned automatically!
        const startSec = model.secAtPerfTick(span.perfTickStart)
        const endSec = Math.max(startSec + 0.05, model.secAtPerfTick(span.perfTickEnd))
        authoredItems.push({
          id: shotId,
          source: 'authored',
          intent: solved.intent,
          seqStart: span.seqStart,
          seqEnd: span.seqEnd,
          perfTickStart: span.perfTickStart,
          perfTickEnd: span.perfTickEnd,
          startSec,
          endSec,
          placement: solved.placement,
          primaryBlocks: solved.primaryBlocks,
          explicitCut: spec.transition === 'cut',
        })
      }
    }
  }
  authoredItems.sort((a, b) => a.perfTickStart - b.perfTickStart || a.perfTickEnd - b.perfTickEnd)

  // 2. Fill every non-authored gap across `[0, durationSec]` using our unified Semi-Markov DAG solver
  const totalPerfTicks = occs[M - 1].perfTickEnd
  const rawTimeline: RawScheduledShot[] = []
  let cursorTick = 0
  let cursorSec = 0
  let gapIdx = 0

  for (const item of authoredItems) {
    if (item.perfTickStart > cursorTick + 1 && item.startSec > cursorSec + 0.05) {
      const gapSeq0 = seqAtTimeSec(model, cursorSec)
      const gapSeq1 = Math.max(gapSeq0, seqAtTimeSec(model, Math.max(cursorSec, item.startSec - 1e-4)))
      const gapShots = solveAutoGapConfigGraph(
        model, solver, worldXAtSec, `auto:g${gapIdx++}`,
        { seqStart: gapSeq0, seqEnd: gapSeq1, perfTickStart: cursorTick, perfTickEnd: item.perfTickStart, startSec: cursorSec, endSec: item.startSec },
        formBoundarySecs, params, diagnostics
      )
      rawTimeline.push(...gapShots)
    }
    rawTimeline.push(item)
    cursorTick = Math.max(cursorTick, item.perfTickEnd)
    cursorSec = Math.max(cursorSec, item.endSec)
  }

  if (cursorSec < model.durationSec - 0.05) {
    const gapSeq0 = seqAtTimeSec(model, cursorSec)
    const gapShots = solveAutoGapConfigGraph(
      model, solver, worldXAtSec, `auto:g${gapIdx++}`,
      { seqStart: gapSeq0, seqEnd: M - 1, perfTickStart: cursorTick, perfTickEnd: totalPerfTicks, startSec: cursorSec, endSec: model.durationSec },
      formBoundarySecs, params, diagnostics
    )
    rawTimeline.push(...gapShots)
  }

  if (rawTimeline.length === 0) {
    const fallbackP = solver.fitOverview(0, M - 1)
    rawTimeline.push({
      id: 'auto:overview', source: 'auto', intent: 'overview',
      seqStart: 0, seqEnd: M - 1, perfTickStart: 0, perfTickEnd: totalPerfTicks,
      startSec: 0, endSec: model.durationSec, placement: fallbackP, primaryBlocks: [], explicitCut: false,
    })
  }

  // Ensure exact continuous coverage [0, durationSec]
  rawTimeline[0] = { ...rawTimeline[0], startSec: 0, perfTickStart: 0, seqStart: 0 }
  rawTimeline[rawTimeline.length - 1] = {
    ...rawTimeline[rawTimeline.length - 1],
    endSec: model.durationSec,
    perfTickEnd: totalPerfTicks,
    seqEnd: M - 1,
  }

  insertPercussionRows(rawTimeline, model, solver, input.percussionSolver ?? solver, worldXAtSec)

  // 3. Build `PlannedShot[]` + `preCertified` transition map and compile `MotionRun[]`
  const preCertified = new Map<number, ThreePhaseCertification>()
  const shots: PlannedShot[] = rawTimeline.map((seg, idx) => {
    const primaryMask = new Uint8Array(model.staffCount)
    for (const b of seg.primaryBlocks) {
      const blk = model.roster.blocks[b]
      if (!blk) continue
      for (let s = blk.startStaff; s <= blk.endStaff; s++) primaryMask[s] = 1
    }
    const sounding = model.soundingMaskForPerfInterval(seg.perfTickStart, seg.perfTickEnd)
    const omissions = computeOmittedGapsForMask(seg.placement.visibleMask, sounding, model.staffGeoms)

    let transition: PlannedTransition
    if (idx === 0) {
      transition = { kind: 'none', startSec: seg.startSec, endSec: seg.startSec, outgoing: [], retained: [...seg.placement.blocks], incoming: [] }
    } else {
      const prevBlocks = rawTimeline[idx - 1].placement.blocks
      const curBlocks = seg.placement.blocks
      const prevSet = new Set<number>(prevBlocks)
      const curSet = new Set<number>(curBlocks)
      const outgoing = prevBlocks.filter((b) => !curSet.has(b))
      const retained = prevBlocks.filter((b) => curSet.has(b))
      const incoming = curBlocks.filter((b) => !prevSet.has(b))
      if (seg.explicitCut) {
        transition = { kind: 'cut', startSec: seg.startSec, endSec: seg.startSec, outgoing, retained, incoming }
      } else {
        if (seg.preCertified) preCertified.set(idx, seg.preCertified)
        const t0 = seg.preCertified ? seg.preCertified.t0 : seg.startSec
        const t3 = seg.preCertified ? seg.preCertified.t3 : seg.startSec
        transition = { kind: 'move', startSec: t0, endSec: t3, outgoing, retained, incoming }
      }
    }

    return {
      id: seg.id,
      intent: seg.intent,
      source: seg.source,
      seqStart: seg.seqStart,
      seqEnd: seg.seqEnd,
      perfTickStart: seg.perfTickStart,
      perfTickEnd: seg.perfTickEnd,
      startSec: seg.startSec,
      endSec: seg.endSec,
      placement: seg.placement,
      primaryMask,
      sounding,
      omissions,
      transition,
    }
  })

  // Certify against the percussion pad: rows a percussion stroke raised into it are legitimate.
  const compile = () => compileMotionRuns(shots, model.staffGeoms, model.roster.blocks, input.percussionSolver ?? solver, worldXAtSec, preCertified)
  let compiled = compile()
  // Check the compiler's actual lead or shifted fallback. Pin each unsafe
  // boundary once, then let the compiler serialize any subsequent J-cuts.
  if (authoredItems.length) {
    for (;;) {
      const before = preCertified.size
      for (const run of compiled.runs) for (const motion of run.transitions) {
        const idx = motion.toShotIndex
        const prev = rawTimeline[idx - 1], seg = rawTimeline[idx]
        if (prev.source === seg.source || preCertified.has(idx)) continue
        const tl = prev.evidence ?? seg.evidence!
        const retained = blocksToMask(shots[idx].transition.retained)
        const safe = (start: number, end: number) =>
          retainsClauses(tl, 0, retained, Math.max(start, tl.knotSec[0]), Math.min(end, tl.knotSec[tl.K]))
        if (safe(motion.t0, motion.t3)) continue
        const allowBelowMin =
          prev.intent === 'overview' ||
          seg.intent === 'overview' ||
          prev.placement.staffPx < DIRECTED_MIN_STAFF_PX - 0.05 ||
          seg.placement.staffPx < DIRECTED_MIN_STAFF_PX - 0.05
        const direct = certifyThreePhaseTransition(prev.placement, seg.placement, seg.startSec, seg.endSec,
          solver, model.staffGeoms, model.roster.blocks, worldXAtSec, { allowBelowMin })
        // An invalid certificate requests the compiler's diagnosed cut.
        const valid = direct.valid && direct.t3 <= seg.endSec && safe(direct.t0, direct.t3)
        preCertified.set(idx, valid ? direct : { ...direct, valid: false })
      }
      if (preCertified.size === before) break
      compiled = compile()
    }
  }
  for (const run of compiled.runs) {
    for (const motion of run.transitions) {
      const idx = motion.toShotIndex
      const sh = shots[idx]
      if (sh && sh.transition.kind === 'move') {
        shots[idx] = { ...sh, transition: { ...sh.transition, startSec: motion.t0, endSec: motion.t3 } }
      }
    }
  }
  for (const cutIdx of compiled.promotedCutShotIndices) {
    const prevShot = cutIdx > 0 ? shots[cutIdx - 1] : null
    const curShot = shots[cutIdx]
    if (!curShot) continue
    diagnostics.push({
      code: 'NO_FEASIBLE_TRANSITION',
      severity: 'warning',
      shotId: curShot.id,
      conflictSecRange: [prevShot ? prevShot.startSec : curShot.startSec, curShot.endSec],
      conflictTickRange: [prevShot ? prevShot.perfTickStart : curShot.perfTickStart, curShot.perfTickEnd],
      message: `No physically certifiable 3-phase transition into shot '${curShot.id}' at ${curShot.startSec.toFixed(2)}s; promoted to clean cut.`,
    })
  }
  const finalShots =
    compiled.promotedCutShotIndices.length === 0
      ? shots
      : shots.map((sh, idx) =>
          compiled.promotedCutShotIndices.includes(idx)
            ? { ...sh, transition: { ...sh.transition, kind: 'cut' as const, startSec: sh.startSec, endSec: sh.startSec } }
            : sh
        )

  return {
    durationSec: model.durationSec,
    hostH: input.hostH,
    topPadPx: input.topPadPx,
    bottomPadPx: input.bottomPadPx,
    staffCount: model.staffCount,
    staffGeoms: model.staffGeoms,
    blocks: model.roster.blocks,
    origWorldTopY: input.origWorldTopY,
    origWorldBottomY: input.origWorldBottomY,
    shots: finalShots,
    motion: compiled.runs,
    diagnostics,
    authored: authoredItems.length > 0,
  }
}
