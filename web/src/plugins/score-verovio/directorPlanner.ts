import type {
  DirectionFile,
  DirectionFocusShotSpec,
  DirectionShotIntent,
  DirectionShotSpec,
  DirectionTransitionPolicy,
  FormSection,
  MeterSpec,
} from '../../core/types'
import { findOccurrenceAtPerfTick } from './continuousScoreProjection'
import { barBeatToTick, totalMovementTicks } from '../../core/tickMapper'
import {
  computeStaffDoublingSimilarity,
  projectScoreSpanToOccurrences,
  type OccurrencePassageModel,
} from './occurrencePassageModel'
import {
  DIRECTED_MAX_STAFF_PX,
  DIRECTED_MIN_STAFF_PX,
  DIRECTED_TARGET_STAFF_PX,
  type Placement,
  type PlacementSolver,
} from './placementSolver'
import {
  compileShotTransition,
  fitShotBetweenExchanges,
  computeOmittedGapsForMask,
  TRANSITION_LEAD_FINISH_SEC,
  type DirectionDiagnostic,
  type PlannedShot,
  type PresentationPlan,
  type TransitionConstraints,
} from './trajectorySampler'

const MIN_AUTO_SHOT_SEC = 7.0
const MIN_AUTO_SHOT_BARS = 2
const MAX_UNSPLIT_SHOT_SEC = 28.0
const MIN_SPLIT_HALF_SEC = 8.0
const MIN_SPLIT_HALF_BARS = 3
const ORCHESTRATION_SHIFT_JACCARD = 0.45
const DOUBLING_CLUSTER_THRESHOLD = 0.65
const COMFORTABLE_STAFF_PX = 28
const SCALE_REUSE_REL_TOL = 0.14
const SHORT_GAP_INHERIT_SEC = 4.0
/** Minimum useful stationary reading time for an isolated solo bracketed by returning ensemble forces. */
const MIN_SOLO_STABLE_READ_SEC = 4.5
/** Estimated combined entry + exit transition overhead for evaluating short-solo churn. */
const SOLO_ROUNDTRIP_TRANSITION_SEC = 3.2

export interface PlanDirectedPresentationInput {
  readonly model: OccurrencePassageModel
  readonly solver: PlacementSolver
  readonly meter: MeterSpec
  readonly hostW: number
  readonly hostH: number
  readonly topPadPx: number
  readonly bottomPadPx: number
  readonly origWorldTopY: number
  readonly origWorldBottomY: number
  readonly form?: readonly FormSection[]
  readonly direction?: DirectionFile
}

interface CandidateBoundary {
  readonly tick: number
  readonly seq: number
  readonly timeSec: number
  readonly priority: number // 3 = form, 2.5 = motif, 1 = orchestration shift
}

interface AutoSpan {
  readonly id: string
  readonly seqStart: number
  readonly seqEnd: number
  readonly perfTickStart: number
  readonly perfTickEnd: number
  readonly startSec: number
  readonly endSec: number
}

interface PlacementCandidate {
  readonly intent: DirectionShotIntent
  readonly placement: Placement
  readonly primaryBlocks: readonly number[]
  readonly nodeCost: number
}

const clamp = (v: number, lo: number, hi: number): number => (v <= lo ? lo : v >= hi ? hi : v)

function blockActiveInRange(
  model: OccurrencePassageModel,
  bId: number,
  seqStart: number,
  seqEnd: number
): boolean {
  const blk = model.roster.blocks[bId]
  const S = model.staffCount
  for (let seq = seqStart; seq <= seqEnd; seq++) {
    const base = seq * S
    for (let s = blk.startStaff; s <= blk.endStaff; s++) {
      if (model.soundingFlag[base + s]) return true
    }
  }
  return false
}

function blockMelodicInSeq(model: OccurrencePassageModel, bId: number, seq: number): number {
  const blk = model.roster.blocks[bId]
  const base = seq * model.staffCount
  let best = 0
  for (let s = blk.startStaff; s <= blk.endStaff; s++) {
    const v = model.melodicScore[base + s]
    if (v > best) best = v
  }
  return best
}

function blockDoublingSimilarity(
  model: OccurrencePassageModel,
  seq: number,
  bA: number,
  bB: number
): number {
  if (bA === bB) return 1
  const blkA = model.roster.blocks[bA]
  const blkB = model.roster.blocks[bB]
  let best = 0
  for (let sA = blkA.startStaff; sA <= blkA.endStaff; sA++) {
    for (let sB = blkB.startStaff; sB <= blkB.endStaff; sB++) {
      const sim = computeStaffDoublingSimilarity(model, seq, sA, sB)
      if (sim > best) best = sim
    }
  }
  return best
}

function blockMeanPitchInRange(
  model: OccurrencePassageModel,
  bId: number,
  seqStart: number,
  seqEnd: number
): number {
  const blk = model.roster.blocks[bId]
  const S = model.staffCount
  let sum = 0
  let cnt = 0
  for (let seq = seqStart; seq <= seqEnd; seq++) {
    const base = seq * S
    for (let s = blk.startStaff; s <= blk.endStaff; s++) {
      const p = model.meanConcertMidi[base + s]
      if (Number.isFinite(p)) {
        sum += p
        cnt++
      }
    }
  }
  return cnt > 0 ? sum / cnt : -1000
}

// Duration inside the exact cue/shot intersection, including notes held
// across a boundary. For a grand staff rank the most active hand.
function soundingTicks(model: OccurrencePassageModel, id: number, span: TickSpan): number {
  const block = model.roster.blocks[id]
  let best = 0
  for (let s = block.startStaff; s <= block.endStaff; s++) {
    let ticks = 0
    for (let seq = span.seqStart; seq <= span.seqEnd; seq++) {
      for (const [on, off] of model.soundingIntervals[seq * model.staffCount + s]) {
        ticks += Math.max(0, Math.min(off, span.perfTickEnd) - Math.max(on, span.perfTickStart))
      }
    }
    best = Math.max(best, ticks)
  }
  return best
}

function jaccardBlocks(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 && b.length === 0) return 0
  const setA = new Set<number>(a)
  let inter = 0
  for (const x of b) {
    if (setA.has(x)) inter++
  }
  const union = setA.size + b.length - inter
  return union > 0 ? 1 - inter / union : 0
}

function barRangeActiveBlocks(
  model: OccurrencePassageModel,
  seqA: number,
  seqB: number
): number[] {
  const lo = clamp(seqA, 0, model.measureCount - 1)
  const hi = clamp(seqB, lo, model.measureCount - 1)
  const out: number[] = []
  for (let b = 0; b < model.blockCount; b++) {
    if (blockActiveInRange(model, b, lo, hi)) out.push(b)
  }
  return out
}

type TickSpan = Pick<AutoSpan, 'perfTickStart' | 'perfTickEnd' | 'seqStart' | 'seqEnd'>

// Geometry includes every touched measure. Adjacent shots may share a
// measure, but their half-open performance intervals must never overlap.
function tickSpan(model: OccurrencePassageModel, start: number, end: number): TickSpan {
  const first = findOccurrenceAtPerfTick(model.projection, start)
  const last = findOccurrenceAtPerfTick(model.projection, end - 1)
  if (!first || !last || start >= end) throw new Error('Invalid performance interval')
  return { perfTickStart: start, perfTickEnd: end, seqStart: first.seq, seqEnd: last.seq }
}

/**
 * Segment an uncovered performance occurrence range `[gapSeqStart, gapSeqEnd]` into musically
 * coherent phrases using form sections, motif entrances, and sharp orchestration shifts.
 */
function segmentGapIntoSpans(
  model: OccurrencePassageModel,
  meter: MeterSpec,
  gap: TickSpan,
  form?: readonly FormSection[]
): AutoSpan[] {
  const occs = model.occurrences
  const { seqStart: gapSeqStart, seqEnd: gapSeqEnd, perfTickStart, perfTickEnd } = gap
  const byTick = new Map<number, CandidateBoundary>()
  const addBoundary = (seq: number, priority: number, tick = occs[seq].perfTickStart) => {
    if (tick <= perfTickStart || tick >= perfTickEnd) return
    if ((byTick.get(tick)?.priority ?? -Infinity) >= priority) return
    byTick.set(tick, { tick, seq, timeSec: model.secAtPerfTick(tick), priority })
  }

  // 1. Form section & subsection starts projected onto every performed occurrence
  const maxScoreTick = totalMovementTicks(meter)
  if (form) {
    for (const sec of form) {
      const sTick = clamp(barBeatToTick(sec.mStart, 1, meter), 0, maxScoreTick)
      for (const proj of projectScoreSpanToOccurrences(sTick, Math.min(maxScoreTick, sTick + 1), occs)) {
        addBoundary(proj.seqStart, 3)
      }
      for (const sub of sec.subs ?? []) {
        const subTick = clamp(barBeatToTick(sub.mStart, 1, meter), 0, maxScoreTick)
        for (const proj of projectScoreSpanToOccurrences(
          subTick,
          Math.min(maxScoreTick, subTick + 1),
          occs
        )) {
          addBoundary(proj.seqStart, 3)
        }
      }
    }
  }

  // 2. Active motif entrances (already projected onto performance occurrences!)
  for (const cue of model.cues) {
    if (cue.kind === 'motif') {
      // A pickup may introduce the next formal section before its barline.
      // Give that entrance the same priority so the earlier beat wins.
      const bar = occs[cue.seqStart]
      const pickup = cue.perfTickStart > bar.perfTickStart && cue.perfTickEnd > bar.perfTickEnd &&
        byTick.get(bar.perfTickEnd)?.priority === 3
      addBoundary(cue.seqStart, pickup ? 3 : cue.weight >= 1 ? 2.6 : 2.2, cue.perfTickStart)
    }
  }

  // 3. Sharp orchestration texture shifts & repeat-segment splices
  for (let seq = gapSeqStart + 2; seq <= gapSeqEnd - 1; seq++) {
    if (occs[seq].segmentIndex !== occs[seq - 1].segmentIndex) {
      addBoundary(seq, 2.8)
    }
    const before = barRangeActiveBlocks(model, seq - 2, seq - 1)
    const after = barRangeActiveBlocks(model, seq, Math.min(gapSeqEnd, seq + 1))
    const dist = jaccardBlocks(before, after)
    if (dist >= ORCHESTRATION_SHIFT_JACCARD) {
      addBoundary(seq, 1 + dist * 0.5)
    }
  }

  const sortedByPrio = Array.from(byTick.values()).sort((a, b) =>
    b.priority !== a.priority ? b.priority - a.priority : a.timeSec - b.timeSec
  )
  const chosen: CandidateBoundary[] = [
    { tick: perfTickStart, seq: gapSeqStart, timeSec: model.secAtPerfTick(perfTickStart), priority: 10 },
    { tick: perfTickEnd, seq: gapSeqEnd + 1, timeSec: model.secAtPerfTick(perfTickEnd), priority: 10 },
  ]

  for (const cand of sortedByPrio) {
    let tooClose = false
    for (const ex of chosen) {
      if (
        Math.abs(cand.timeSec - ex.timeSec) < MIN_AUTO_SHOT_SEC ||
        Math.abs(cand.seq - ex.seq) < MIN_AUTO_SHOT_BARS
      ) {
        tooClose = true
        break
      }
    }
    if (!tooClose) chosen.push(cand)
  }
  chosen.sort((a, b) => a.tick - b.tick)

  // Split overly long spans (>28s) only at genuine internal orchestration shifts
  const refined: CandidateBoundary[] = [chosen[0]]
  for (let i = 0; i < chosen.length - 1; i++) {
    const a = chosen[i]
    const b = chosen[i + 1]
    if (
      b.timeSec - a.timeSec > MAX_UNSPLIT_SHOT_SEC &&
      b.seq - a.seq >= MIN_SPLIT_HALF_BARS * 2
    ) {
      let bestSeq = -1
      let bestDist = 0.38
      for (let seq = a.seq + MIN_SPLIT_HALF_BARS; seq <= b.seq - MIN_SPLIT_HALF_BARS; seq++) {
        const t = model.secAtPerfTick(occs[seq].perfTickStart)
        if (t - a.timeSec < MIN_SPLIT_HALF_SEC || b.timeSec - t < MIN_SPLIT_HALF_SEC) continue
        const left = barRangeActiveBlocks(model, a.seq, seq - 1)
        const right = barRangeActiveBlocks(model, seq, b.seq - 1)
        const dist = jaccardBlocks(left, right)
        if (dist > bestDist) {
          bestDist = dist
          bestSeq = seq
        }
      }
      if (bestSeq !== -1) {
        refined.push({
          tick: occs[bestSeq].perfTickStart,
          seq: bestSeq,
          timeSec: model.secAtPerfTick(occs[bestSeq].perfTickStart),
          priority: 1,
        })
      }
    }
    refined.push(b)
  }

  const spans: AutoSpan[] = []
  for (let i = 0; i < refined.length - 1; i++) {
    const span = tickSpan(model, refined[i].tick, refined[i + 1].tick)
    spans.push({
      id: `auto-s${span.seqStart}-${span.seqEnd}-t${span.perfTickStart}`,
      ...span,
      startSec: refined[i].timeSec,
      endSec: refined[i + 1].timeSec,
    })
  }
  return spans
}

/**
 * Local complete-link doubling clustering of active blocks inside occurrence `seq`.
 * Avoids Facility-Location shadow-chair medoid bias and prevents transitive chaining.
 */
function buildCompleteLinkClusters(
  model: OccurrencePassageModel,
  seq: number,
  activeBlocks: readonly number[]
): number[][] {
  const clusters: number[][] = []
  // Order by descending melodic score, then descending concert pitch, then earlier score order (Chair 1 first)
  const ordered = [...activeBlocks].sort((a, b) => {
    const qa = blockMelodicInSeq(model, a, seq)
    const qb = blockMelodicInSeq(model, b, seq)
    if (Math.abs(qb - qa) > 1e-4) return qb - qa
    const pa = blockMeanPitchInRange(model, a, seq, seq)
    const pb = blockMeanPitchInRange(model, b, seq, seq)
    if (Math.abs(pb - pa) > 0.5) return pb - pa
    return a - b
  })

  for (const b of ordered) {
    let placed = false
    for (const cl of clusters) {
      let fitsAll = true
      for (const member of cl) {
        if (blockDoublingSimilarity(model, seq, b, member) < DOUBLING_CLUSTER_THRESHOLD) {
          fitsAll = false
          break
        }
      }
      if (fitsAll) {
        cl.push(b)
        placed = true
        break
      }
    }
    if (!placed) clusters.push([b])
  }
  return clusters
}

// One performed occurrence may need multiple instruments. Each instrument
// resolves to a single verified block or a list of semantic alternatives.
type MotifEntrance = readonly (readonly number[])[]

interface PassageScoringContext {
  readonly seqStart: number
  readonly seqEnd: number
  readonly activeBlocks: readonly number[]
  readonly entrances: readonly MotifEntrance[]
  readonly commentaryPreferredBlocks: ReadonlySet<number>
  readonly lowerContourBestBlock: number
  readonly upperContourBestBlock: number
  /** Per-bar complete-link clusters across [seqStart..seqEnd]. */
  readonly barClusters: readonly (readonly (readonly number[])[])[]
  /** Per-block peak melodic score across active subwindow, normalized. */
  readonly blockPeakScore: Float64Array
  readonly blockMeanPitch: Float64Array
  /** Upper bound F(activeBlocks) for normalized coverage regret. */
  readonly maxObjective: number
}

function buildPassageScoringContext(
  model: OccurrencePassageModel,
  span: TickSpan
): PassageScoringContext {
  const { seqStart, seqEnd, perfTickStart, perfTickEnd } = span
  const B = model.blockCount
  const activeBlocks = model.roster.blocks
    .filter(block => soundingTicks(model, block.id, span) > 0)
    .map(block => block.id)
  const blockPeakScore = new Float64Array(B)
  const blockMeanPitch = new Float64Array(B)

  const lowerSum = new Float64Array(B)
  const upperSum = new Float64Array(B)
  const S = model.staffCount

  for (const b of activeBlocks) {
    blockMeanPitch[b] = blockMeanPitchInRange(model, b, seqStart, seqEnd)
    const blk = model.roster.blocks[b]
    let peak = 0
    for (let seq = seqStart; seq <= seqEnd; seq++) {
      const q = blockMelodicInSeq(model, b, seq)
      if (q > peak) peak = q
      const base = seq * S
      for (let s = blk.startStaff; s <= blk.endStaff; s++) {
        lowerSum[b] += model.lowerContourFrac[base + s]
        upperSum[b] += model.upperContourFrac[base + s]
      }
    }
    blockPeakScore[b] = peak
  }

  let lowerContourBestBlock = -1
  let bestLower = 0.05
  let upperContourBestBlock = -1
  let bestUpper = 0.05
  for (const b of activeBlocks) {
    if (lowerSum[b] > bestLower) {
      bestLower = lowerSum[b]
      lowerContourBestBlock = b
    }
    if (upperSum[b] > bestUpper) {
      bestUpper = upperSum[b]
      upperContourBestBlock = b
    }
  }

  // Keep simultaneous and successive entrances distinct, including within a single bar.
  const entrances: MotifEntrance[] = []
  const commentaryPreferredBlocks = new Set<number>()
  const activeSet = new Set<number>(activeBlocks)

  for (const cue of model.cues) {
    const start = Math.max(perfTickStart, cue.perfTickStart)
    const end = Math.min(perfTickEnd, cue.perfTickEnd)
    if (start >= end) continue
    if (cue.kind === 'motif') {
      const overlap = tickSpan(model, start, end)
      const requirements: number[][] = []
      const reqLists =
        cue.requirementBlockSets.length > 0
          ? cue.requirementBlockSets
          : cue.familyBlockIds.length > 0
            ? [cue.familyBlockIds]
            : []
      for (const req of reqLists) {
        const sounding = new Map(req.map(b => [b, soundingTicks(model, b, overlap)]))
        const eligible = req
          .filter(b => sounding.get(b)! > 0)
          .sort((a, b) => {
            const diff = sounding.get(b)! - sounding.get(a)!
            if (diff !== 0) return diff
            const qDiff = blockPeakScore[b] - blockPeakScore[a]
            if (Math.abs(qDiff) > 0.05) return qDiff
            const pDiff = blockMeanPitch[b] - blockMeanPitch[a]
            if (Math.abs(pDiff) > 1.0) return pDiff
            return a - b
          })
        // Distinct occurrences are independent listening tasks, even when
        // a single steady shot can cover all of their entrances.
        if (eligible.length) requirements.push(eligible)
      }
      if (requirements.length) entrances.push(requirements)
    } else {
      for (const req of cue.requirementBlockSets) {
        for (const b of req) if (activeSet.has(b)) commentaryPreferredBlocks.add(b)
      }
      for (const b of cue.familyBlockIds) {
        if (activeSet.has(b)) commentaryPreferredBlocks.add(b)
      }
    }
  }

  // Per-bar complete-link doubling clusters
  const barClusters: number[][][] = []
  for (let seq = seqStart; seq <= seqEnd; seq++) {
    const bar = { ...span, seqStart: seq, seqEnd: seq }
    const barActive = activeBlocks.filter(b => soundingTicks(model, b, bar) > 0)
    barClusters.push(buildCompleteLinkClusters(model, seq, barActive))
  }

  const ctx: PassageScoringContext = {
    seqStart,
    seqEnd,
    activeBlocks,
    entrances,
    commentaryPreferredBlocks,
    lowerContourBestBlock,
    upperContourBestBlock,
    barClusters,
    blockPeakScore,
    blockMeanPitch,
    maxObjective: 1,
  }
  const maxObjective = Math.max(1e-6, evaluateMusicalCoverage(model, ctx, activeBlocks))
  return { ...ctx, maxObjective }
}

/**
 * Concave temporal coverage over complete-link doubling clusters + deduplicated peak active salience
 * + commentary preference + explicit outer-contour retention.
 */
function evaluateMusicalCoverage(
  model: OccurrencePassageModel,
  ctx: PassageScoringContext,
  selectedBlocks: readonly number[]
): number {
  if (selectedBlocks.length === 0) return 0
  const selected = new Set<number>(selectedBlocks)
  const barCount = Math.max(1, ctx.seqEnd - ctx.seqStart + 1)

  let covSum = 0
  for (let bi = 0; bi < ctx.barClusters.length; bi++) {
    const seq = ctx.seqStart + bi
    const clusters = ctx.barClusters[bi]
    let barWeightSum = 0
    for (let ci = 0; ci < clusters.length; ci++) {
      const cl = clusters[ci]
      let bestQ = 0
      for (let k = 0; k < cl.length; k++) {
        const b = cl[k]
        if (!selected.has(b)) continue
        const q = blockMelodicInSeq(model, b, seq) + (ctx.commentaryPreferredBlocks.has(b) ? 0.18 : 0)
        if (q > bestQ) bestQ = q
      }
      barWeightSum += bestQ
    }
    covSum += Math.log(1 + 2.5 * barWeightSum)
  }
  const fCov = covSum / barCount

  // Peak active salience (protects short iconic solos from passage-mean dilution)
  let peakSum = 0
  for (const b of selectedBlocks) {
    peakSum += ctx.blockPeakScore[b]
  }
  const fPeak = ctx.activeBlocks.length > 0 ? peakSum / Math.max(1, Math.min(ctx.activeBlocks.length, 8)) : 0

  // Explicit motif requirement & outer-contour satisfaction bonuses
  // A tutti statement must not outweigh a solo response simply because
  // it is doubled on more staves.
  let motifFrac = 0
  for (const entrance of ctx.entrances) {
    const hits = entrance.filter(req => req.some(b => selected.has(b))).length
    motifFrac += hits / entrance.length
  }
  if (ctx.entrances.length) motifFrac /= ctx.entrances.length

  const outerBonus =
    (ctx.lowerContourBestBlock >= 0 && selected.has(ctx.lowerContourBestBlock) ? 0.35 : 0) +
    (ctx.upperContourBestBlock >= 0 && selected.has(ctx.upperContourBestBlock) ? 0.25 : 0)

  return 0.7 * fCov + 0.3 * fPeak + 0.8 * motifFrac + outerBonus
}

/**
 * Lexicographic block selector under an exact local height ceiling `maxWorldH` on `[visStart, visEnd]`:
 *   1. Mandatory authored blocks (always retained)
 *   2. Active per-instrument motif requirements (`R1`, `R2`, ...)
 *   3. Concert-pitch outer-voice frame (lowest bass foundation + highest upper contour)
 *   4. Greedy concave cluster coverage (relative to incremental placement height) + 1-pass exchange
 */
function selectBlocksLexicographically(
  model: OccurrencePassageModel,
  solver: PlacementSolver,
  ctx: PassageScoringContext,
  visStart: number,
  visEnd: number,
  maxWorldH: number,
  mandatoryBlocks: readonly number[] = []
): number[] {
  const picked: number[] = []
  const pickedSet = new Set<number>()
  const mandatorySet = new Set<number>(mandatoryBlocks)

  const fitsWith = (candidateBlocks: readonly number[]): boolean =>
    solver.measureBlocksHeight(visStart, visEnd, candidateBlocks) <= maxWorldH + 0.5

  const addBlock = (b: number, force = false): boolean => {
    if (b < 0 || b >= model.blockCount || pickedSet.has(b)) return false
    const trial = [...picked, b]
    if (force || picked.length === 0 || fitsWith(trial)) {
      picked.push(b)
      pickedSet.add(b)
      return true
    }
    return false
  }

  // Step 1: Mandatory authored blocks
  for (const b of mandatoryBlocks) addBlock(b, true)

  // Step 2: Give each entrance a representative before filling doublings.
  // This also covers overlapping cues too close for separate shots.
  const represented = (entry: MotifEntrance, except?: number) =>
    entry.some(req => req.some(b => b !== except && pickedSet.has(b)))
  for (const entry of ctx.entrances) {
    if (!represented(entry)) entry.some(req => req.some(b => addBlock(b)))
  }
  for (const entry of ctx.entrances) {
    for (const req of entry) {
      if (!req.some(b => pickedSet.has(b))) req.some(b => addBlock(b))
    }
  }

  // Step 3: Reserve concert-pitch lower & upper structural contours (independent of doubling)
  if (ctx.lowerContourBestBlock >= 0 && !pickedSet.has(ctx.lowerContourBestBlock)) {
    addBlock(ctx.lowerContourBestBlock, false)
  }
  if (ctx.upperContourBestBlock >= 0 && !pickedSet.has(ctx.upperContourBestBlock)) {
    addBlock(ctx.upperContourBestBlock, false)
  }

  // Step 4: Greedy marginal gain per incremental placement height cost
  let curScore = evaluateMusicalCoverage(model, ctx, picked)
  let curHeight = picked.length > 0 ? solver.measureBlocksHeight(visStart, visEnd, picked) : 0

  while (picked.length < ctx.activeBlocks.length) {
    let bestB = -1
    let bestRatio = 1e-4
    let bestNewScore = curScore
    let bestNewHeight = curHeight

    for (const b of ctx.activeBlocks) {
      if (pickedSet.has(b)) continue
      const trial = [...picked, b]
      const nextH = solver.measureBlocksHeight(visStart, visEnd, trial)
      if (picked.length > 0 && nextH > maxWorldH + 0.5) continue
      const nextScore = evaluateMusicalCoverage(model, ctx, trial)
      const gain = nextScore - curScore
      if (gain <= 1e-4) continue
      const deltaH = Math.max(solver.medianStaffHeight * 0.5, nextH - curHeight)
      const costFactor = Math.sqrt(deltaH / solver.medianStaffHeight)
      // Deterministic Chair-1 / higher-register tie-breaker (no instrument-name regex)
      const tieBonus = (ctx.blockMeanPitch[b] > -500 ? ctx.blockMeanPitch[b] * 1e-5 : 0) - b * 1e-4
      const ratio = gain / costFactor + tieBonus
      if (ratio > bestRatio) {
        bestRatio = ratio
        bestB = b
        bestNewScore = nextScore
        bestNewHeight = nextH
      }
    }
    if (bestB === -1) break
    picked.push(bestB)
    pickedSet.add(bestB)
    curScore = bestNewScore
    curHeight = bestNewHeight
  }

  // Step 5: Single 1-for-1 exchange pass over non-mandatory blocks to polish greedy choice
  const nonMandatory = picked.filter((b) => !mandatorySet.has(b))
  const unpicked = ctx.activeBlocks.filter((b) => !pickedSet.has(b))
  if (nonMandatory.length > 0 && unpicked.length > 0) {
    let improved = true
    let passes = 0
    while (improved && passes < 2) {
      improved = false
      passes++
      for (let i = 0; i < picked.length; i++) {
        const outB = picked[i]
        if (mandatorySet.has(outB)) continue
        // An exchange may replace a doubling, but not the only visible
        // representative of an entrance with unrelated accompaniment.
        const dependent = ctx.entrances.filter(entry =>
          represented(entry) && !represented(entry, outB)
        )
        let bestIn = -1
        let bestScore = curScore + 0.015
        for (const inB of ctx.activeBlocks) {
          if (pickedSet.has(inB) || dependent.some(entry => !entry.some(req => req.includes(inB)))) continue
          const trial = [...picked]
          trial[i] = inB
          if (!fitsWith(trial)) continue
          const sc = evaluateMusicalCoverage(model, ctx, trial)
          if (sc > bestScore) {
            bestScore = sc
            bestIn = inB
          }
        }
        if (bestIn !== -1) {
          pickedSet.delete(outB)
          pickedSet.add(bestIn)
          picked[i] = bestIn
          curScore = bestScore
          improved = true
        }
      }
    }
  }

  return picked.sort((a, b) => a - b)
}

function measurePlacementScreenDrift(
  model: OccurrencePassageModel,
  prev: Placement,
  next: Placement
): number {
  let driftSum = 0
  let shared = 0
  for (let s = 0; s < model.staffCount; s++) {
    if (!prev.visibleMask[s] || !next.visibleMask[s]) continue
    const yA = (model.staffGeoms[s].centerY + prev.layout.deltaY[s]) * prev.scale + prev.offsetY
    const yB = (model.staffGeoms[s].centerY + next.layout.deltaY[s]) * next.scale + next.offsetY
    driftSum += Math.abs(yB - yA)
    shared++
  }
  return shared > 0 ? driftSum / shared : 120
}

// Keep this continuous at the readability threshold. A quantized 23.999px
// staff must not score better than a 27px one.
function focusCost(px: number): number {
  return Math.max(0, COMFORTABLE_STAFF_PX - px) * 0.12 + Math.max(0, DIRECTED_MIN_STAFF_PX - px) * 1.4
}

function buildAutoCandidatesForSpan(
  model: OccurrencePassageModel,
  solver: PlacementSolver,
  span: AutoSpan
): PlacementCandidate[] {
  const ctx = buildPassageScoringContext(model, span)
  if (ctx.activeBlocks.length === 0) {
    return [
      {
        intent: 'overview',
        placement: solver.fitOverview(span.seqStart, span.seqEnd),
        primaryBlocks: [],
        nodeCost: 0,
      },
    ]
  }

  const [visStart, visEnd] = solver.visibleSeqRangeForScale(
    span.seqStart,
    span.seqEnd,
    solver.minFocusScale
  )
  const candidates: PlacementCandidate[] = []
  const seenKeys = new Set<string>()

  const pushCandidate = (
    blocks: readonly number[],
    targetPx: number,
    intent: DirectionShotIntent,
    overridePlacement?: Placement
  ) => {
    const key = `${intent}:${blocks.join(',')}:${Math.round(targetPx)}`
    if (seenKeys.has(key)) return
    const placement =
      overridePlacement ??
      solver.fit(span.seqStart, span.seqEnd, blocks, {
        targetStaffPx: targetPx,
        allowBelowMin: intent === 'overview',
      })
    if (!placement) return
    seenKeys.add(key)

    const cov = evaluateMusicalCoverage(model, ctx, placement.blocks)
    const regret = clamp((ctx.maxObjective - cov) / ctx.maxObjective, 0, 1)

    const legibilityCost = intent === 'focus'
      ? focusCost(placement.staffPx)
      : placement.staffPx < 20 ? 6.0 : 1.2

    candidates.push({
      intent,
      placement,
      primaryBlocks: placement.blocks,
      nodeCost: regret * 10.0 + legibilityCost,
    })
  }

  // Candidate 1: All active blocks in this phrase whenever they stay >= 24px (e.g. Mozart / chamber)
  const allActiveHeight = solver.measureBlocksHeight(visStart, visEnd, ctx.activeBlocks)
  const allActivePx = (solver.availH / allActiveHeight) * solver.medianStaffHeight
  if (allActivePx >= DIRECTED_MIN_STAFF_PX - 0.5) {
    pushCandidate(
      ctx.activeBlocks,
      clamp(allActivePx, DIRECTED_MIN_STAFF_PX, DIRECTED_MAX_STAFF_PX),
      'focus'
    )
  }

  // Evaluate the knee of the readability cost as well as both extremes.
  // All three use the same musical priorities and screen-height budget.
  let denseBlocks: number[] = []
  for (const px of [COMFORTABLE_STAFF_PX, DIRECTED_TARGET_STAFF_PX, DIRECTED_MIN_STAFF_PX]) {
    const budget = solver.availH * solver.medianStaffHeight / px
    const ids = selectBlocksLexicographically(model, solver, ctx, visStart, visEnd, budget)
    if (ids.length) pushCandidate(ids, px, 'focus')
    if (px === DIRECTED_MIN_STAFF_PX) denseBlocks = ids
  }

  // Deliberate overview ONLY when the full orchestra remains >= 20px (never microscopic tutti)
  if (ctx.activeBlocks.length / Math.max(1, model.blockCount) >= 0.72) {
    const ovw = solver.fitOverview(span.seqStart, span.seqEnd)
    if (ovw.staffPx >= 20) {
      pushCandidate(ovw.blocks, ovw.staffPx, 'overview', ovw)
    }
  }

  if (candidates.length === 0) {
    // Emergency fallback: fit the single top block even if below 24px on tiny mobile viewports
    const fallbackBlocks = denseBlocks.length > 0 ? denseBlocks.slice(0, 1) : [ctx.activeBlocks[0]]
    const p = solver.fit(span.seqStart, span.seqEnd, fallbackBlocks, {
      targetStaffPx: DIRECTED_MIN_STAFF_PX,
      allowBelowMin: true,
    })
    if (p) {
      candidates.push({ intent: 'focus', placement: p, primaryBlocks: p.blocks, nodeCost: 10 })
    } else {
      candidates.push({
        intent: 'overview',
        placement: solver.fitOverview(span.seqStart, span.seqEnd),
        primaryBlocks: [],
        nodeCost: 10,
      })
    }
  }

  return candidates
}

interface RawScheduledSegment extends AutoSpan {
  readonly source: 'authored' | 'auto'
  readonly intent: DirectionShotIntent
  readonly placement: Placement
  readonly primaryBlocks: readonly number[]
  readonly transitionPolicy: DirectionTransitionPolicy
}

/**
 * Plan an uncovered gap `[gapSeqStart, gapSeqEnd]` using neighboring authored placements
 * as continuity constraints for Viterbi DP, and merging adjacent identical block sets.
 */
function planAutoGap(
  model: OccurrencePassageModel,
  solver: PlacementSolver,
  meter: MeterSpec,
  gap: TickSpan,
  leftNeighbor: Placement | undefined,
  rightNeighbor: Placement | undefined,
  form?: readonly FormSection[]
): RawScheduledSegment[] {
  const { seqStart: gapSeqStart, seqEnd: gapSeqEnd, perfTickStart, perfTickEnd } = gap
  const gapStartSec = model.secAtPerfTick(perfTickStart)
  const gapEndSec = model.secAtPerfTick(perfTickEnd)
  const gapDur = Math.max(0, gapEndSec - gapStartSec)

  // Very short uncovered gap adjacent to an authored focus placement: inherit compatible neighbor
  if (gapDur < SHORT_GAP_INHERIT_SEC && (leftNeighbor || rightNeighbor)) {
    const inheritFrom = leftNeighbor ?? rightNeighbor!
    const compatible = !inheritFrom.isOverviewIdentity && buildPassageScoringContext(model, gap)
      .entrances.every(entry => entry.every(req => req.some(b => inheritFrom.blocks.includes(b))))
    if (compatible) {
      const refit = solver.fit(gapSeqStart, gapSeqEnd, inheritFrom.blocks, {
        targetStaffPx: inheritFrom.staffPx,
        preferredScale: inheritFrom.scale,
        allowBelowMin: true,
        anchorTo: leftNeighbor,
      })
      if (refit) {
        return [
          {
            id: `auto-bridge-s${gapSeqStart}-${gapSeqEnd}-t${perfTickStart}`,
            source: 'auto',
            intent: 'focus',
            ...gap,
            startSec: gapStartSec,
            endSec: gapEndSec,
            placement: refit,
            primaryBlocks: refit.blocks,
            transitionPolicy: 'auto',
          },
        ]
      }
    }
  }

  const spans = segmentGapIntoSpans(model, meter, gap, form)
  const candsPerSpan = spans.map((sp) => buildAutoCandidatesForSpan(model, solver, sp))
  const P = spans.length

  const edgeTransitionCost = (prevP: Placement, nextP: Placement, prevInt: DirectionShotIntent, nextInt: DirectionShotIntent): number => {
    const churn = jaccardBlocks(prevP.blocks, nextP.blocks)
    const scaleRel = Math.abs(nextP.scale - prevP.scale) / Math.max(1e-6, prevP.scale)
    const driftNorm = Math.min(1, measurePlacementScreenDrift(model, prevP, nextP) / 140)
    const intentSwitch = prevInt !== nextInt ? 0.9 : 0
    return churn * 2.2 + driftNorm * 0.6 + (scaleRel > 0.12 ? scaleRel * 3.2 : 0) + intentSwitch
  }

  // Score the actual handoff while the whole sequence is still selectable.
  // A readable shot in isolation may require a much smaller scale next to
  // another roster. Count only the additional loss incurred by this edge.
  const handoffCost = (i: number, a: Placement, b: Placement) => {
    const prev = spans[i - 1]
    const next = spans[i]
    const tr = planTransition(model, solver, { ...prev, placement: a }, next, b, 'auto')
    if (!tr.exchange) return 0
    const { before, scale } = tr.exchange
    const px = scale * solver.medianStaffHeight
    let reversal = 0
    for (const id of tr.retained) {
      const j = model.roster.blocks[id].startStaff
      const y = model.staffGeoms[j].topY
      const from = (y + a.layout.deltaY[j]) * a.scale + a.offsetY
      const to = (y + b.layout.deltaY[j]) * b.scale + b.offsetY
      const at = before.positions[j]
      reversal = Math.max(reversal, Math.min(from, to) - at, at - Math.max(from, to))
    }
    return focusCost(px) - focusCost(Math.min(a.staffPx, b.staffPx)) + reversal / px
  }

  const dpCost: number[][] = candsPerSpan.map((cs) => new Array<number>(cs.length).fill(Number.POSITIVE_INFINITY))
  const dpPrev: number[][] = candsPerSpan.map((cs) => new Array<number>(cs.length).fill(-1))

  for (let c = 0; c < candsPerSpan[0].length; c++) {
    const cand = candsPerSpan[0][c]
    const leftEdge = leftNeighbor
      ? edgeTransitionCost(leftNeighbor, cand.placement, leftNeighbor.isOverviewIdentity ? 'overview' : 'focus', cand.intent)
      : 0
    dpCost[0][c] = cand.nodeCost + leftEdge
  }

  for (let i = 1; i < P; i++) {
    const prevCs = candsPerSpan[i - 1]
    const curCs = candsPerSpan[i]
    for (let c = 0; c < curCs.length; c++) {
      const cur = curCs[c]
      for (let p = 0; p < prevCs.length; p++) {
        const prev = prevCs[p]
        const total =
          dpCost[i - 1][p] +
          edgeTransitionCost(prev.placement, cur.placement, prev.intent, cur.intent) +
          handoffCost(i, prev.placement, cur.placement) +
          cur.nodeCost
        if (total < dpCost[i][c]) {
          dpCost[i][c] = total
          dpPrev[i][c] = p
        }
      }
    }
  }

  // Factor rightNeighbor continuity into final span selection
  let bestLast = 0
  let bestLastCost = Number.POSITIVE_INFINITY
  for (let c = 0; c < candsPerSpan[P - 1].length; c++) {
    const cand = candsPerSpan[P - 1][c]
    const rightEdge = rightNeighbor
      ? edgeTransitionCost(cand.placement, rightNeighbor, cand.intent, rightNeighbor.isOverviewIdentity ? 'overview' : 'focus')
      : 0
    const tot = dpCost[P - 1][c] + rightEdge
    if (tot < bestLastCost) {
      bestLastCost = tot
      bestLast = c
    }
  }

  const chosen: PlacementCandidate[] = new Array(P)
  let curIdx = bestLast
  for (let i = P - 1; i >= 0; i--) {
    chosen[i] = candsPerSpan[i][curIdx]
    curIdx = dpPrev[i][curIdx]
  }

  // Merge adjacent spans with identical block sets & intent, re-solving placement over merged span
  const merged: RawScheduledSegment[] = []
  for (let i = 0; i < P; i++) {
    const sp = spans[i]
    const ch = chosen[i]
    const prev = merged[merged.length - 1]
    const sameBlocks =
      prev &&
      prev.intent === ch.intent &&
      prev.placement.blocks.length === ch.placement.blocks.length &&
      prev.placement.blocks.every((b, idx) => b === ch.placement.blocks[idx])

    if (prev && sameBlocks) {
      const mergedPlacement =
        ch.intent === 'overview'
          ? solver.fitOverview(prev.seqStart, sp.seqEnd)
          : solver.fit(prev.seqStart, sp.seqEnd, prev.placement.blocks, {
              targetStaffPx: Math.min(prev.placement.staffPx, ch.placement.staffPx),
              allowBelowMin: true,
            }) ?? ch.placement
      merged[merged.length - 1] = {
        ...prev,
        id: `auto-s${prev.seqStart}-${sp.seqEnd}`,
        seqEnd: sp.seqEnd,
        perfTickEnd: sp.perfTickEnd,
        endSec: sp.endSec,
        placement: mergedPlacement,
      }
    } else {
      merged.push({
        id: sp.id,
        source: 'auto',
        intent: ch.intent,
        seqStart: sp.seqStart,
        seqEnd: sp.seqEnd,
        perfTickStart: sp.perfTickStart,
        perfTickEnd: sp.perfTickEnd,
        startSec: sp.startSec,
        endSec: sp.endSec,
        placement: ch.placement,
        primaryBlocks: ch.primaryBlocks,
        transitionPolicy: 'auto',
      })
    }
  }
  return retainShortSolosInAutoSegments(solver, merged)
}

/**
 * Short-solo retention (inspired by tofucurd `retain_short_solos`):
 * When a brief solo (`<= 1` block) is bracketed by two larger auto focus ensembles sharing
 * returning non-solo forces, and subtracting entry/exit transitions leaves less than
 * `MIN_SOLO_STABLE_READ_SEC` of stationary reading time, keep the solo inside the surrounding
 * ensemble layout instead of zooming in and immediately collapsing back out.
 */
function retainShortSolosInAutoSegments(
  solver: PlacementSolver,
  segments: readonly RawScheduledSegment[]
): RawScheduledSegment[] {
  if (segments.length < 3) return [...segments]
  const out = [...segments]
  let i = 1
  while (i < out.length - 1) {
    const solo = out[i]
    if (
      solo.source !== 'auto' ||
      solo.intent !== 'focus' ||
      solo.placement.blocks.length !== 1
    ) {
      i++
      continue
    }
    const left = out[i - 1]
    const right = out[i + 1]
    if (
      left.intent !== 'focus' ||
      right.intent !== 'focus' ||
      left.placement.blocks.length <= 1 ||
      right.placement.blocks.length <= 1
    ) {
      i++
      continue
    }

    const soloBlock = solo.placement.blocks[0]
    const leftSet = new Set<number>(left.placement.blocks)
    const hasReturningForce = right.placement.blocks.some(
      (b) => b !== soloBlock && leftSet.has(b)
    )
    const stableReadSec = solo.endSec - solo.startSec - SOLO_ROUNDTRIP_TRANSITION_SEC
    if (!hasReturningForce || stableReadSec >= MIN_SOLO_STABLE_READ_SEC) {
      i++
      continue
    }

    const sameSurroundings =
      left.placement.blocks.length === right.placement.blocks.length &&
      left.placement.blocks.every((b, idx) => b === right.placement.blocks[idx])
    const unionBlocks = Array.from(
      new Set<number>([...left.placement.blocks, soloBlock, ...right.placement.blocks])
    ).sort((a, b) => a - b)

    if (sameSurroundings) {
      const mergedPlacement = solver.fit(left.seqStart, right.seqEnd, unionBlocks, {
        targetStaffPx: Math.min(left.placement.staffPx, right.placement.staffPx),
        allowBelowMin: false,
      })
      if (mergedPlacement) {
        out.splice(i - 1, 3, {
          ...left,
          id: `auto-s${left.seqStart}-${right.seqEnd}`,
          seqEnd: right.seqEnd,
          perfTickEnd: right.perfTickEnd,
          endSec: right.endSec,
          placement: mergedPlacement,
          primaryBlocks: mergedPlacement.blocks,
        })
        continue
      }
    }

    // If left & right ensembles differ, keep the solo inside the returning intersection + solo
    const returningUnion = Array.from(
      new Set<number>([
        soloBlock,
        ...right.placement.blocks.filter((b) => leftSet.has(b)),
      ])
    ).sort((a, b) => a - b)
    if (returningUnion.length > 1) {
      const retainedPlacement = solver.fit(solo.seqStart, solo.seqEnd, returningUnion, {
        targetStaffPx: Math.min(left.placement.staffPx, right.placement.staffPx),
        allowBelowMin: false,
      })
      if (retainedPlacement) {
        out[i] = {
          ...solo,
          placement: retainedPlacement,
          primaryBlocks: retainedPlacement.blocks,
        }
      }
    }
    i++
  }
  return out
}

/**
 * Derive musical transition timing guards around the boundary between `prevSeg` and `curSeg`
 * using exact performed note intervals strictly clipped to each shot's `[perfTickStart, perfTickEnd)`.
 */
function computeBoundaryTransitionConstraints(
  model: OccurrencePassageModel,
  prevSeg: AutoSpan,
  prevBlocks: readonly number[],
  curSeg: AutoSpan,
  nextBlocks: readonly number[],
  boundarySec: number
): TransitionConstraints {
  const prevSet = new Set<number>(prevBlocks)
  const nextSet = new Set<number>(nextBlocks)

  // 1. Latest release time of any outgoing block strictly inside prevSeg's [perfTickStart, perfTickEnd)
  const releases = new Map<number, number>()
  const attacks = new Map<number, number>()
  let latestOutgoingReleaseSec: number | undefined
  for (const b of prevBlocks) {
    if (nextSet.has(b)) continue
    const blk = model.roster.blocks[b]
    for (let s = blk.startStaff; s <= blk.endStaff; s++) {
      const offTick = model.latestReleaseInInterval(s, prevSeg.perfTickStart, prevSeg.perfTickEnd)
      if (offTick !== null) {
        const sec = model.secAtPerfTick(offTick)
        releases.set(b, Math.max(releases.get(b) ?? -Infinity, sec))
        if (latestOutgoingReleaseSec === undefined || sec > latestOutgoingReleaseSec) {
          latestOutgoingReleaseSec = sec
        }
      }
    }
  }

  // 2. Earliest attack time of any incoming block strictly inside curSeg's [perfTickStart, perfTickEnd)
  let earliestIncomingAttackSec: number | undefined
  for (const b of nextBlocks) {
    if (prevSet.has(b)) continue
    const blk = model.roster.blocks[b]
    for (let s = blk.startStaff; s <= blk.endStaff; s++) {
      const onTick = model.earliestAttackInInterval(s, curSeg.perfTickStart, curSeg.perfTickEnd)
      if (onTick !== null) {
        const sec = model.secAtPerfTick(onTick)
        attacks.set(b, Math.min(attacks.get(b) ?? Infinity, sec))
        if (earliestIncomingAttackSec === undefined || sec < earliestIncomingAttackSec) {
          earliestIncomingAttackSec = sec
        }
      }
    }
  }

  // 3. Multi-measure silence proof across the boundary (permits soft fade-cut on disjoint shots)
  const silentBoundary = model.hasSilenceAround(curSeg.perfTickStart, 0.35, 0.35)

  return {
    releases, attacks,
    earliestOutgoingFadeSec: latestOutgoingReleaseSec,
    latestIncomingReadySec:
      earliestIncomingAttackSec !== undefined
        ? Math.max(
            boundarySec - TRANSITION_LEAD_FINISH_SEC,
            earliestIncomingAttackSec - TRANSITION_LEAD_FINISH_SEC
          )
        : undefined,
    silentBoundary,
  }
}

/** Candidate scoring and playback must use the same timing and ink geometry. */
function planTransition(
  model: OccurrencePassageModel, solver: PlacementSolver,
  prev: (AutoSpan & Pick<PlannedShot, 'placement'> & Partial<Pick<PlannedShot, 'transition'>>) | undefined,
  next: AutoSpan, placement: Placement, policy: DirectionTransitionPolicy
) {
  const constraints = prev && computeBoundaryTransitionConstraints(
    model, prev, prev.placement.blocks, next, placement.blocks, next.startSec
  )
  return compileShotTransition(
    prev, placement, next.startSec, next.endSec, policy, constraints,
    model.roster.blocks, model.staffGeoms,
    (start, end) => {
      const scale = Math.min(prev?.placement.scale ?? placement.scale, placement.scale)
      const window = solver.visibleWorldBoundsForScale(
        findSeqAtTimeSec(model, start), findSeqAtTimeSec(model, end), scale
      )
      return {
        top: solver.topPadPx, bottom: solver.topPadPx + solver.availH,
        stack: ids => solver.exchangeStack(ids, window),
      }
    }
  )
}

/**
 * Find the performed occurrence index covering audio time `timeSec`.
 */
function findSeqAtTimeSec(model: OccurrencePassageModel, timeSec: number): number {
  const M = model.measureCount
  if (M <= 1) return 0
  let lo = 0
  let hi = M - 1
  let best = 0
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const midStart = model.secAtPerfTick(model.occurrences[mid].perfTickStart)
    if (midStart <= timeSec) {
      best = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return best
}

/**
 * Verify whether a placement satisfies hard pairwise clearance for every adjacent retained-block
 * pair over `worldWindow` AND covers `worldWindow` within its solved inspection window.
 */
function placementNeedsTransitionRefit(
  model: OccurrencePassageModel,
  solver: PlacementSolver,
  placement: Placement,
  retainedBlocks: readonly number[],
  transWindow: readonly [number, number]
): boolean {
  if (placement.isOverviewIdentity || transWindow[1] <= transWindow[0]) return false
  const [wLeft, wRight] = transWindow
  const [pLeft, pRight] = placement.worldWindow
  if (wLeft < pLeft - 1 || wRight > pRight + 1) {
    return true
  }
  // Check newly adjacent retained blocks (when intermediate departing/entering blocks are invisible in Phase 2)
  for (let i = 0; i < retainedBlocks.length - 1; i++) {
    const bA = retainedBlocks[i]
    const bB = retainedBlocks[i + 1]
    const blkA = model.roster.blocks[bA]
    const blkB = model.roster.blocks[bB]
    if (!blkA || !blkB) continue
    const botA = model.staffGeoms[blkA.endStaff].bottomY + placement.layout.deltaY[blkA.endStaff]
    const topB = model.staffGeoms[blkB.startStaff].topY + placement.layout.deltaY[blkB.startStaff]
    const actualGap = topB - botA
    const requiredGap = solver.measurePairGapForWorldWindow(bA, bB, transWindow)
    if (actualGap + 1 < requiredGap) {
      return true
    }
  }
  return false
}

/**
 * Solve one authored v2 DirectionShot over `[seqStart, seqEnd]`:
 *   - `overview`: exact native Verovio identity placement
 *   - `focus`: required `primary` (never silently dropped; emits diagnostic if <24px)
 *     -> priority-ordered `context` -> optional `fill: 'auto'` completion
 */
function solveAuthoredShotPlacement(
  model: OccurrencePassageModel,
  solver: PlacementSolver,
  spec: DirectionShotSpec,
  shotId: string,
  span: TickSpan,
  diagnostics: DirectionDiagnostic[]
): { placement: Placement; primaryBlocks: number[]; intent: DirectionShotIntent } {
  const { seqStart, seqEnd } = span
  if (spec.intent === 'overview') {
    return {
      placement: solver.fitOverview(seqStart, seqEnd),
      primaryBlocks: [],
      intent: 'overview',
    }
  }

  const focusSpec = spec as DirectionFocusShotSpec
  const primaryBlocks: number[] = []
  const seen = new Set<number>()

  for (const ref of focusSpec.primary) {
    const resolved = model.resolveStaffRefToBlocks(ref)
    if (!resolved) {
      diagnostics.push({
        code: 'DIRECTION_UNKNOWN_REF',
        severity: 'warning',
        shotId,
        message: `Authored shot '${shotId}' references unknown/invalid StaffRef '${ref}'.`,
      })
      continue
    }
    for (const b of resolved) {
      if (!seen.has(b)) {
        seen.add(b)
        primaryBlocks.push(b)
      }
    }
  }

  // Fallback if all refs were invalid: pick active staves cleanly
  if (primaryBlocks.length === 0) {
    const active = barRangeActiveBlocks(model, seqStart, seqEnd)
    for (const b of active.slice(0, 6)) {
      seen.add(b)
      primaryBlocks.push(b)
    }
    if (primaryBlocks.length === 0) {
      return {
        placement: solver.fitOverview(seqStart, seqEnd),
        primaryBlocks: [],
        intent: 'overview',
      }
    }
  }

  // Check if primary alone meets the 24px readability floor
  const [visStart, visEnd] = solver.visibleSeqRangeForScale(seqStart, seqEnd, solver.minFocusScale)
  const minMaxH = solver.availH / solver.minFocusScale
  const primaryFit = solver.fit(seqStart, seqEnd, primaryBlocks, {
    targetStaffPx: DIRECTED_TARGET_STAFF_PX,
    allowBelowMin: false,
  })

  if (!primaryFit) {
    // Never silently drop authored primary: render all primary at safe fit scale & emit diagnostic
    const degraded =
      solver.fit(seqStart, seqEnd, primaryBlocks, {
        targetStaffPx: DIRECTED_MIN_STAFF_PX,
        allowBelowMin: true,
      }) ?? solver.fitOverview(seqStart, seqEnd)

    // Suggest concrete single-block removals that bring the shot back above 24px
    const dropSuggestions: string[] = []
    for (const b of primaryBlocks) {
      const reduced = primaryBlocks.filter((x) => x !== b)
      if (reduced.length > 0 && solver.measureBlocksHeight(visStart, visEnd, reduced) <= minMaxH + 0.5) {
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

  // Admit priority-ordered context refs while staying >= 24px (skip silent multi-staff divisi members;
  // oversized candidate does not block smaller subsequent candidates)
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
        if (isMultiDivisi && !soundingTicks(model, b, span)) continue
        const trial = [...admitted, b]
        if (solver.measureBlocksHeight(visStart, visEnd, trial) <= minMaxH + 0.5) {
          admitted.push(b)
          seen.add(b)
        }
      }
    }
  }

  // Optional fill === 'auto': let the lexicographic planner complete remaining musical coverage >= 24px
  let finalBlocks = admitted
  if (focusSpec.fill === 'auto') {
    const ctx = buildPassageScoringContext(model, span)
    finalBlocks = selectBlocksLexicographically(
      model,
      solver,
      ctx,
      visStart,
      visEnd,
      minMaxH,
      admitted
    )
  }

  const finalPlacement =
    solver.fit(seqStart, seqEnd, finalBlocks, {
      targetStaffPx: DIRECTED_TARGET_STAFF_PX,
      allowBelowMin: true,
    }) ?? primaryFit

  return { placement: finalPlacement, primaryBlocks, intent: 'focus' }
}

/**
 * Layer 3 entry point: compiles one unified `PresentationPlan` from `OccurrencePassageModel` +
 * `PlacementSolver` + optional v2 `DirectionFile` (sparse editorial overrides or full curation).
 */
export function planDirectedPresentation(input: PlanDirectedPresentationInput): PresentationPlan {
  const { model, solver, meter, form } = input
  const diagnostics: DirectionDiagnostic[] = []
  const occs = model.occurrences
  const M = occs.length

  if (M === 0 || model.staffCount === 0) {
    return {
      durationSec: model.durationSec,
      hostW: input.hostW,
      hostH: input.hostH,
      topPadPx: input.topPadPx,
      bottomPadPx: input.bottomPadPx,
      playheadX: solver.playheadX,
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

  // Validate optional v2 direction file roster binding
  let activeDirection: DirectionFile | undefined = input.direction
  if (
    activeDirection &&
    (!model.rosterHash || activeDirection.staffRosterHash !== model.rosterHash)
  ) {
    diagnostics.push({
      code: 'DIRECTION_ROSTER_HASH_MISMATCH',
      severity: 'warning',
      message: `direction.json staffRosterHash (${activeDirection.staffRosterHash}) does not match full score (${model.rosterHash}); falling back to automatic direction.`,
    })
    activeDirection = undefined
  }

  // 1. Project authored shots onto performance occurrences
  const authoredItems: RawScheduledSegment[] = []
  const maxScoreTick = totalMovementTicks(meter)

  if (activeDirection && activeDirection.shots.length > 0) {
    for (const spec of activeDirection.shots) {
      const rawStart = clamp(barBeatToTick(spec.start.m, spec.start.beat ?? 1, meter), 0, maxScoreTick)
      const rawEnd = clamp(
        spec.end.m === meter.totalMeasures + 1
          ? maxScoreTick
          : barBeatToTick(spec.end.m, spec.end.beat ?? 1, meter),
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
        const solved = solveAuthoredShotPlacement(
          model,
          solver,
          spec,
          shotId,
          span,
          diagnostics
        )
        authoredItems.push({
          id: shotId,
          source: 'authored',
          transitionPolicy: spec.transition ?? 'auto',
          seqStart: span.seqStart,
          seqEnd: span.seqEnd,
          perfTickStart: span.perfTickStart,
          perfTickEnd: span.perfTickEnd,
          startSec: model.secAtPerfTick(span.perfTickStart),
          endSec: model.secAtPerfTick(span.perfTickEnd),
          placement: solved.placement,
          primaryBlocks: solved.primaryBlocks,
          intent: solved.intent,
        })
      }
    }
    authoredItems.sort((a, b) => a.perfTickStart - b.perfTickStart)
  }

  // 2. Partition timeline into interleaved authored segments and auto-planned uncovered gaps
  const rawSegments: RawScheduledSegment[] = []
  let cursor = 0
  const fillUntil = (end: number, right?: Placement) => {
    if (end <= cursor) return
    const left = rawSegments[rawSegments.length - 1]?.placement
    rawSegments.push(...planAutoGap(model, solver, meter, tickSpan(model, cursor, end), left, right, form))
  }
  for (const item of authoredItems) {
    fillUntil(item.perfTickStart, item.placement)
    rawSegments.push(item)
    cursor = item.perfTickEnd
  }
  fillUntil(model.projection.totalPerfTicks)

  // 3. Multi-pass convergence: accumulate neighboring transition windows per shot and resolve
  // placements to fixed-point convergence BEFORE final transition, omission, and diagnostic emission.
  const N = rawSegments.length
  const primaryMasks: Uint8Array[] = rawSegments.map((seg) => {
    const mask = new Uint8Array(model.staffCount)
    for (const b of seg.primaryBlocks) {
      const blk = model.roster.blocks[b]
      for (let s = blk.startStaff; s <= blk.endStaff; s++) mask[s] = 1
    }
    return mask
  })
  const startSecs: number[] = rawSegments.map((seg, i) => (i === 0 ? 0 : seg.startSec))
  const endSecs: number[] = rawSegments.map((seg, i) => (i === N - 1 ? model.durationSec : seg.endSec))

  const unionWindow = (
    a: readonly [number, number] | undefined,
    b: readonly [number, number]
  ): readonly [number, number] =>
    a ? [Math.min(a[0], b[0]), Math.max(a[1], b[1])] : b

  const scaleCaps = new Float64Array(N).fill(Infinity)
  const solveShotWithExtraWindow = (
    i: number,
    prevPlacement: Placement | undefined,
    extraWin: readonly [number, number] | undefined
  ): Placement => {
    const seg = rawSegments[i]
    if (seg.intent !== 'focus') return seg.placement
    let preferredScale: number | undefined
    if (prevPlacement && !prevPlacement.isOverviewIdentity) {
      const relDiff =
        Math.abs(prevPlacement.scale - seg.placement.scale) /
        Math.max(1e-6, seg.placement.scale)
      if (relDiff <= SCALE_REUSE_REL_TOL) {
        preferredScale = prevPlacement.scale
      }
    }
    return (
      solver.fit(seg.seqStart, seg.seqEnd, seg.placement.blocks, {
        targetStaffPx: seg.placement.staffPx,
        maxScale: Math.min(solver.maxFocusScale, scaleCaps[i]),
        preferredScale,
        allowBelowMin: true,
        anchorTo: prevPlacement,
        primaryMask: primaryMasks[i],
        extraWorldWindow: extraWin,
      }) ?? seg.placement
    )
  }

  const extraWindows: Array<readonly [number, number] | undefined> = new Array(N).fill(undefined)
  const placements: Placement[] = new Array(N)
  for (let i = 0; i < N; i++) {
    placements[i] = solveShotWithExtraWindow(i, i > 0 ? placements[i - 1] : undefined, undefined)
  }

  const compileAllTransitions = (curPlacements: readonly Placement[]) => {
    const tentative: PlannedShot[] = []
    for (let i = 0; i < N; i++) {
      const seg = rawSegments[i]
      const prevShot = i > 0 ? tentative[i - 1] : undefined
      const transition = planTransition(
        model, solver, prevShot, { ...seg, startSec: startSecs[i], endSec: endSecs[i] },
        curPlacements[i], seg.transitionPolicy
      )
      tentative.push({
        id: seg.id,
        intent: seg.intent,
        source: seg.source,
        seqStart: seg.seqStart,
        seqEnd: seg.seqEnd,
        perfTickStart: seg.perfTickStart,
        perfTickEnd: seg.perfTickEnd,
        startSec: startSecs[i],
        endSec: endSecs[i],
        placement: curPlacements[i],
        primaryMask: primaryMasks[i],
        omissions: [],
        transition,
      })
    }
    return tentative
  }

  // Iterate up to 6 passes until every move transition's full viewport window & retained pairs converge
  for (let iter = 0; iter < 6; iter++) {
    const tentative = compileAllTransitions(placements)
    let anyChanged = false

    for (let i = 1; i < N; i++) {
      const tr = tentative[i].transition
      if (tr.kind !== 'move' || tr.retained.length === 0) continue
      const trSeqLo = findSeqAtTimeSec(model, tr.startSec)
      const trSeqHi = Math.max(trSeqLo, findSeqAtTimeSec(model, tr.endSec))
      const minTrScale = tr.exchange?.scale ?? Math.min(placements[i - 1].scale, placements[i].scale)
      if (tr.exchange && minTrScale < Math.min(placements[i - 1].scale, placements[i].scale) - 1e-6) {
        const denser = placements[i - 1].blocks.length > placements[i].blocks.length ? i - 1 : i
        if (rawSegments[denser].intent === 'focus') {
          scaleCaps[denser] = Math.min(scaleCaps[denser], minTrScale)
        }
      }
      const transWindow = solver.visibleWorldBoundsForScale(trSeqLo, trSeqHi, minTrScale)

      for (const j of [i - 1, i]) {
        const old = placements[j]
        if (rawSegments[j].intent !== 'focus') continue
        if (old.scale <= scaleCaps[j] &&
            !placementNeedsTransitionRefit(model, solver, old, tr.retained, transWindow)) continue
        extraWindows[j] = unionWindow(extraWindows[j], transWindow)
        const refit = solveShotWithExtraWindow(j, placements[j - 1], extraWindows[j])
        if (refit.scale !== old.scale || refit.blocks.length !== old.blocks.length ||
            refit.worldWindow[0] !== old.worldWindow[0] || refit.worldWindow[1] !== old.worldWindow[1]) {
          placements[j] = refit
          anyChanged = true
        }
      }
    }

    if (!anyChanged) break
  }

  // Final pass: build converged PlannedShot list with exact omissions, transitions & diagnostics
  const convergedShots = compileAllTransitions(placements)
  const existingBelowMinShots = new Set(
    diagnostics
      .filter((d) => d.code === 'DIRECTION_PRIMARY_BELOW_MIN' && d.shotId)
      .map((d) => d.shotId!)
  )
  const shots: PlannedShot[] = convergedShots.map((shot, i) => {
    const soundingMask = model.soundingMaskForPerfInterval(shot.perfTickStart, shot.perfTickEnd)
    const omissions = computeOmittedGapsForMask(
      shot.placement.visibleMask,
      soundingMask,
      model.staffGeoms
    )
    if (
      shot.source === 'authored' &&
      shot.intent === 'focus' &&
      shot.placement.staffPx < DIRECTED_MIN_STAFF_PX - 0.05 &&
      !existingBelowMinShots.has(shot.id)
    ) {
      existingBelowMinShots.add(shot.id)
      diagnostics.push({
        code: 'DIRECTION_PRIMARY_BELOW_MIN',
        severity: 'warning',
        shotId: shot.id,
        fittedStaffPx: Number(shot.placement.staffPx.toFixed(1)),
        minimumStaffPx: DIRECTED_MIN_STAFF_PX,
        message: `Authored shot '${shot.id}' converged to ${shot.placement.staffPx.toFixed(1)}px (< ${DIRECTED_MIN_STAFF_PX}px) after transition-window safety refit.`,
      })
    }
    const placement = fitShotBetweenExchanges(convergedShots, i, solver, model.roster.blocks, model.staffGeoms)
    return { ...shot, placement, omissions }
  })

  return {
    durationSec: model.durationSec,
    hostW: input.hostW,
    hostH: input.hostH,
    topPadPx: input.topPadPx,
    bottomPadPx: input.bottomPadPx,
    playheadX: solver.playheadX,
    staffCount: model.staffCount,
    staffGeoms: model.staffGeoms,
    blocks: model.roster.blocks,
    origWorldTopY: input.origWorldTopY,
    origWorldBottomY: input.origWorldBottomY,
    shots,
    diagnostics,
    authored: authoredItems.length > 0,
  }
}

