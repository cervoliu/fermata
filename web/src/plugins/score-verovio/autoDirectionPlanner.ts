import type {
  AlignmentPoint,
  CommentaryEntry,
  DirectionShotIntent,
  DirectionShotSpec,
  FormSection,
  MeterSpec,
  MotifDef,
} from '../../core/types'
import { barBeatToTick, minMeasureOf, tickToTime, totalMovementTicks } from '../../core/tickMapper'
import { scoreTickToPerfTick, type PerformanceTimeline } from '../../core/performanceTimeline'
import type { StaffGeom } from './staffGutter'
import type { StaffActivityIndex } from './staffActivity'
import {
  computeCompactedVerticalLayout,
  computeLayoutRequiredWorldH,
  type StaffInkEnvelope,
} from './staffCondensation'
import { resolveTargetStaffIndices, type PartStaffMap } from './timemapIndex'
import {
  DIRECTED_CONTEXT_ADMIT_STAFF_PX,
  DIRECTED_MAX_FOCUS_STAFF_PX,
  DIRECTED_MIN_FOCUS_STAFF_PX,
  DIRECTED_TARGET_FOCUS_STAFF_PX,
  urtextMeasureToUnfoldedSeq,
} from './scoreDirection'

const MIN_AUTO_SHOT_SEC = 7.0
const MIN_AUTO_SHOT_BARS_ORCH = 3
const MIN_AUTO_SHOT_BARS_MOTIF = 2
const MAX_UNSPLIT_SHOT_SEC = 28.0
const MIN_SPLIT_HALF_SEC = 8.0
const MIN_SPLIT_HALF_BARS = 3
const ORCHESTRATION_SHIFT_JACCARD = 0.45
const TUTTI_OVERVIEW_ACTIVE_RATIO = 0.72

export interface AutoDirectionPlannerInput {
  readonly staffGeoms: readonly StaffGeom[]
  readonly activityIndex: StaffActivityIndex
  /** Optional per-measure real-note masks (excluding rest-only fermata notation). */
  readonly realNoteMeasureActivity?: readonly Uint8Array[]
  readonly alignment: readonly AlignmentPoint[]
  readonly durationSec: number
  readonly globalDelayMs: number
  readonly availH: number
  readonly medianStaffHeight: number
  readonly origWorldTopY: number
  readonly origWorldBottomY: number
  readonly inkEnvelopes?: readonly StaffInkEnvelope[]
  readonly meter: MeterSpec
  readonly timeline?: PerformanceTimeline
  readonly form?: readonly FormSection[]
  readonly motifs?: readonly MotifDef[]
  readonly commentary?: readonly CommentaryEntry[]
  readonly partStaffMap?: PartStaffMap
}

interface CandidateBoundary {
  readonly m: number
  readonly timeSec: number
  readonly priority: number // 3 = form, 2 = motif, 1 = orchestration shift, 0 = fallback
}

interface PhraseSpan {
  readonly id: string
  readonly mStart: number
  readonly mEnd: number
  readonly startSec: number
  readonly endSec: number
}

interface ShotCandidate {
  readonly intent: DirectionShotIntent
  readonly visibleMask: Uint8Array
  readonly primaryMask: Uint8Array
  readonly scale: number
  readonly nodeCost: number
}

const clamp = (v: number, lo: number, hi: number): number => (v <= lo ? lo : v >= hi ? hi : v)

const LEAD_CHAIR_RE = /\b(solo|violin\s*(1|i)\b|vln\.?\s*(1|i)\b|soprano|tenor|flute\s*1\b|oboe\s*1\b|clarinet\s*1\b|horn\s*1\b|trumpet\s*1\b)/i
const STRING_CHOIR_RE = /\b(violin|vln\.?|viola|vla\.?|violoncello|cello|vc\.?|contrabass|double\s*bass|cb\.?)\b/i
const SECONDARY_CHAIR_RE = /\b(2|3|4|ii|iii|iv)\b/i
const BASS_FOUNDATION_RE = /\b(violoncello|cello|vc\.?|contrabass|double\s*bass|cb\.?|bassoon\s*1|tuba)\b/i

function resolveMeasureSec(
  m: number,
  meter: MeterSpec,
  alignment: readonly AlignmentPoint[],
  delaySec: number,
  durationSec: number,
  timeline?: PerformanceTimeline
): number {
  const maxTick = totalMovementTicks(meter)
  const rawScoreTick = clamp(barBeatToTick(m, 1, meter), 0, maxTick)
  const perfTick = timeline ? scoreTickToPerfTick(rawScoreTick, meter, timeline) : rawScoreTick
  return clamp(tickToTime(perfTick, alignment as AlignmentPoint[]) - delaySec, 0, durationSec)
}

function measureRangeMask(
  rows: readonly Uint8Array[],
  staffCount: number,
  firstSeq: number,
  lastSeq: number
): Uint8Array {
  const out = new Uint8Array(staffCount)
  if (rows.length === 0) return out
  const lo = clamp(firstSeq, 0, rows.length - 1)
  const hi = clamp(lastSeq, lo, rows.length - 1)
  for (let m = lo; m <= hi; m++) {
    const row = rows[m]
    for (let s = 0; s < staffCount; s++) {
      if (row[s]) out[s] = 1
    }
  }
  return out
}

function jaccardDistance(a: Uint8Array, b: Uint8Array): number {
  let inter = 0
  let union = 0
  for (let i = 0; i < a.length; i++) {
    const av = a[i] > 0 ? 1 : 0
    const bv = b[i] > 0 ? 1 : 0
    if (av & bv) inter++
    if (av | bv) union++
  }
  if (union === 0) return 0
  return 1 - inter / union
}

function buildPhraseSpans(
  input: AutoDirectionPlannerInput,
  activityRows: readonly Uint8Array[]
): PhraseSpan[] {
  const { meter, alignment, durationSec, timeline, form, motifs, staffGeoms } = input
  const delaySec = (Number.isFinite(input.globalDelayMs) ? input.globalDelayMs : 0) / 1000
  const minM = minMeasureOf(meter)
  const maxM = meter.totalMeasures
  const staffCount = staffGeoms.length

  const byMeasure = new Map<number, CandidateBoundary>()
  const addBoundary = (m: number, priority: number) => {
    if (m <= minM || m > maxM) return
    const existing = byMeasure.get(m)
    if (existing && existing.priority >= priority) return
    byMeasure.set(m, {
      m,
      timeSec: resolveMeasureSec(m, meter, alignment, delaySec, durationSec, timeline),
      priority,
    })
  }

  // 1. Form section & subsection boundaries (highest structural authority)
  if (form) {
    for (const sec of form) {
      addBoundary(sec.mStart, 3)
      for (const sub of sec.subs ?? []) {
        addBoundary(sub.mStart, 3)
      }
    }
  }

  // 2. Significant motif entrances (captures thematic handoffs inside long subsections)
  if (motifs) {
    for (const motif of motifs) {
      for (const occ of motif.occurrences) {
        const prio =
          occ.role === 'exposition' || occ.role === 'climax' || occ.role === 'reminiscence'
            ? 2.4
            : 2.0
        addBoundary(occ.start.m, prio)
      }
    }
  }

  // 3. Sharp orchestration texture shifts (works even on unannotated external scores)
  const maxSeq = Math.max(0, activityRows.length - 1)
  if (activityRows.length >= 6 && staffCount > 1) {
    for (let m = minM + 2; m <= maxM - 2; m++) {
      const seq = urtextMeasureToUnfoldedSeq(m, minM, timeline, maxSeq)
      if (seq < 2 || seq + 1 > maxSeq) continue
      const before = measureRangeMask(activityRows, staffCount, seq - 2, seq - 1)
      const after = measureRangeMask(activityRows, staffCount, seq, seq + 1)
      const dist = jaccardDistance(before, after)
      if (dist >= ORCHESTRATION_SHIFT_JACCARD) {
        addBoundary(m, 1 + dist * 0.5)
      }
    }
  }

  // Greedily select well-spaced boundaries honoring priority and MIN_AUTO_SHOT_SEC
  const sortedByPrio = Array.from(byMeasure.values()).sort(
    (a, b) => (b.priority !== a.priority ? b.priority - a.priority : a.timeSec - b.timeSec)
  )
  const chosen: CandidateBoundary[] = [
    { m: minM, timeSec: 0, priority: 10 },
    { m: maxM + 1, timeSec: durationSec, priority: 10 },
  ]

  for (const cand of sortedByPrio) {
    // Enforce BOTH minimum duration in seconds AND minimum bar count (critical for slow Adagios
    // where a single bar can exceed 10 seconds — never isolate 1-bar micro-shots!)
    const minBars =
      cand.priority >= 3 ? 2 : cand.priority >= 2 ? MIN_AUTO_SHOT_BARS_MOTIF : MIN_AUTO_SHOT_BARS_ORCH
    let tooClose = false
    for (const ex of chosen) {
      if (
        Math.abs(cand.timeSec - ex.timeSec) < MIN_AUTO_SHOT_SEC ||
        Math.abs(cand.m - ex.m) < minBars
      ) {
        tooClose = true
        break
      }
    }
    if (!tooClose) {
      chosen.push(cand)
    }
  }
  chosen.sort((a, b) => a.m - b.m)

  // Split overly long intervals ONLY if there is a meaningful internal orchestration shift
  // AND both resulting halves span at least MIN_SPLIT_HALF_BARS measures and MIN_SPLIT_HALF_SEC seconds
  const refined: CandidateBoundary[] = [chosen[0]]
  for (let i = 0; i < chosen.length - 1; i++) {
    const a = chosen[i]
    const b = chosen[i + 1]
    if (
      b.timeSec - a.timeSec > MAX_UNSPLIT_SHOT_SEC &&
      b.m - a.m >= MIN_SPLIT_HALF_BARS * 2 &&
      activityRows.length > 0 &&
      staffCount > 1
    ) {
      let bestM = -1
      let bestDist = 0.38
      for (let m = a.m + MIN_SPLIT_HALF_BARS; m <= b.m - MIN_SPLIT_HALF_BARS; m++) {
        const t = resolveMeasureSec(m, meter, alignment, delaySec, durationSec, timeline)
        if (t - a.timeSec < MIN_SPLIT_HALF_SEC || b.timeSec - t < MIN_SPLIT_HALF_SEC) continue
        const seqStartA = urtextMeasureToUnfoldedSeq(a.m, minM, timeline, maxSeq)
        const seq = urtextMeasureToUnfoldedSeq(m, minM, timeline, maxSeq)
        const seqEndB = urtextMeasureToUnfoldedSeq(Math.max(m, b.m - 1), minM, timeline, maxSeq)
        if (seq <= seqStartA || seqEndB < seq) continue
        const leftMask = measureRangeMask(activityRows, staffCount, seqStartA, seq - 1)
        const rightMask = measureRangeMask(activityRows, staffCount, seq, seqEndB)
        const dist = jaccardDistance(leftMask, rightMask)
        if (dist > bestDist) {
          bestDist = dist
          bestM = m
        }
      }
      if (bestM !== -1) {
        refined.push({
          m: bestM,
          timeSec: resolveMeasureSec(bestM, meter, alignment, delaySec, durationSec, timeline),
          priority: 1,
        })
      }
    }
    refined.push(b)
  }

  const spans: PhraseSpan[] = []
  for (let i = 0; i < refined.length - 1; i++) {
    const mStart = refined[i].m
    const mEnd = Math.max(mStart, refined[i + 1].m - 1)
    spans.push({
      id: `auto-m${mStart}-${mEnd}`,
      mStart,
      mEnd,
      startSec: refined[i].timeSec,
      endSec: refined[i + 1].timeSec,
    })
  }
  return spans
}

function scoreGroupsForPhrase(
  span: PhraseSpan,
  input: AutoDirectionPlannerInput,
  activityRows: readonly Uint8Array[]
): { groupScores: Float64Array; groupActiveFrac: Float64Array; activeStaffCount: number } {
  const { staffGeoms, activityIndex, meter, timeline, motifs, commentary, partStaffMap } = input
  const staffCount = staffGeoms.length
  const groupCount = activityIndex.staffGroups.length
  const minM = minMeasureOf(meter)
  const maxSeq = Math.max(0, activityRows.length - 1)
  const barCount = Math.max(1, span.mEnd - span.mStart + 1)

  const staffActiveBars = new Int32Array(staffCount)
  for (let m = span.mStart; m <= span.mEnd; m++) {
    const seq = urtextMeasureToUnfoldedSeq(m, minM, timeline, maxSeq)
    const row = activityRows[seq]
    if (!row) continue
    for (let s = 0; s < staffCount; s++) {
      if (row[s]) staffActiveBars[s]++
    }
  }

  // Fresh entrance bonus: silent in previous 2 bars and active at start of this phrase
  const staffFreshEntrance = new Uint8Array(staffCount)
  const firstSeq = urtextMeasureToUnfoldedSeq(span.mStart, minM, timeline, maxSeq)
  const nextSeq = urtextMeasureToUnfoldedSeq(Math.min(span.mEnd, span.mStart + 1), minM, timeline, maxSeq)
  if (firstSeq >= 2 && firstSeq < activityRows.length) {
    for (let s = 0; s < staffCount; s++) {
      const wasSilent = !activityRows[firstSeq - 1][s] && !activityRows[firstSeq - 2][s]
      const nowEnters =
        Boolean(activityRows[firstSeq][s]) ||
        (span.mEnd > span.mStart && nextSeq < activityRows.length && Boolean(activityRows[nextSeq][s]))
      if (wasSilent && nowEnters) staffFreshEntrance[s] = 1
    }
  }

  // Motif & commentary semantic salience (weighted inversely by target breadth so solos beat tutti tags)
  const staffMotifBonus = new Float64Array(staffCount)
  if (motifs && partStaffMap) {
    for (const motif of motifs) {
      for (const occ of motif.occurrences) {
        if (occ.end.m < span.mStart || occ.start.m > span.mEnd) continue
        const overlapBars = Math.min(span.mEnd, occ.end.m) - Math.max(span.mStart, occ.start.m) + 1
        const overlapFrac = clamp(overlapBars / barCount, 0.15, 1)
        const targets = resolveTargetStaffIndices(occ.target, partStaffMap)
        if (targets.length === 0) continue
        const breadthFactor = targets.length <= 2 ? 1.35 : targets.length <= 5 ? 1.0 : 0.65
        const roleWeight =
          occ.role === 'exposition' || occ.role === 'climax' || occ.role === 'reminiscence'
            ? 5.0
            : 3.6
        const bonus = roleWeight * breadthFactor * overlapFrac
        for (const s of targets) {
          if (s >= 0 && s < staffCount && staffActiveBars[s] > 0) {
            staffMotifBonus[s] = Math.max(staffMotifBonus[s], bonus)
          }
        }
      }
    }
  }

  const staffCommentaryBonus = new Float64Array(staffCount)
  if (commentary && partStaffMap) {
    for (const entry of commentary) {
      if (entry.mEnd < span.mStart || entry.mStart > span.mEnd) continue
      const targets = resolveTargetStaffIndices(entry.focus, partStaffMap)
      if (targets.length === 0) continue
      const breadthFactor = targets.length <= 3 ? 1.0 : 0.55
      const bonus = 2.0 * breadthFactor
      for (const s of targets) {
        if (s >= 0 && s < staffCount && staffActiveBars[s] > 0) {
          staffCommentaryBonus[s] = Math.max(staffCommentaryBonus[s], bonus)
        }
      }
    }
  }

  const groupScores = new Float64Array(groupCount)
  const groupActiveFrac = new Float64Array(groupCount)
  let activeStaffCount = 0

  for (let g = 0; g < groupCount; g++) {
    const grp = activityIndex.staffGroups[g]
    let maxFrac = 0
    let bestScore = 0
    for (const s of grp) {
      const frac = staffActiveBars[s] / barCount
      if (frac <= 0) continue
      activeStaffCount++
      if (frac > maxFrac) maxFrac = frac

      const label = staffGeoms[s].label
      const motifWeight = staffMotifBonus[s] * (0.35 + 0.65 * frac)
      let score = 1.0 + 2.6 * frac + motifWeight + staffCommentaryBonus[s] * (0.5 + 0.5 * frac)
      if (staffFreshEntrance[s]) score += 1.0
      if (LEAD_CHAIR_RE.test(label)) score += 1.3
      else if (BASS_FOUNDATION_RE.test(label) && frac >= 0.35) score += 0.45
      else if (SECONDARY_CHAIR_RE.test(label) && !STRING_CHOIR_RE.test(label)) score -= 0.6
      if (STRING_CHOIR_RE.test(label) && frac >= 0.5) score += 1.4

      if (score > bestScore) bestScore = score
    }
    groupActiveFrac[g] = maxFrac
    groupScores[g] = maxFrac > 0 ? Math.max(0.2, bestScore) : 0
  }

  return { groupScores, groupActiveFrac, activeStaffCount }
}

function buildMaskFromGroups(
  staffCount: number,
  staffGroups: readonly (readonly number[])[],
  chosenGroups: readonly number[]
): Uint8Array {
  const mask = new Uint8Array(staffCount)
  for (const g of chosenGroups) {
    for (const s of staffGroups[g]) mask[s] = 1
  }
  return mask
}

function maskEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/**
 * Deterministic phrase-level automatic score director using musical salience scoring and
 * global continuity dynamic programming. Produces calm, readable, non-contiguous shots for
 * any orchestral score (15–31+ staves) without requiring a hand-authored `direction.json`.
 */
export function planAutomaticDirection(input: AutoDirectionPlannerInput): DirectionShotSpec[] {
  const { staffGeoms, activityIndex, availH, medianStaffHeight } = input
  const staffCount = staffGeoms.length
  const groupCount = activityIndex.staffGroups.length
  const activityRows = input.realNoteMeasureActivity ?? activityIndex.measureActivity

  if (staffCount <= 1 || groupCount <= 1 || activityRows.length === 0) {
    return [
      {
        id: 'auto-full',
        start: { m: minMeasureOf(input.meter), beat: 1 },
        end: { m: input.meter.totalMeasures + 1, beat: 1 },
        primary: staffGeoms.map((sg) => sg.label),
        intent: 'overview',
      },
    ]
  }

  const safeMedianH = Math.max(1, medianStaffHeight)
  const minFocusScale = DIRECTED_MIN_FOCUS_STAFF_PX / safeMedianH
  const admitFocusScale = DIRECTED_CONTEXT_ADMIT_STAFF_PX / safeMedianH
  const targetFocusScale = DIRECTED_TARGET_FOCUS_STAFF_PX / safeMedianH
  const maxFocusScale = DIRECTED_MAX_FOCUS_STAFF_PX / safeMedianH

  const evalReqH = (mask: Uint8Array): number => {
    const w = new Float32Array(staffCount)
    for (let s = 0; s < staffCount; s++) w[s] = mask[s] ? 1 : 0
    const layout = computeCompactedVerticalLayout(
      staffGeoms,
      input.origWorldTopY,
      input.origWorldBottomY,
      w,
      input.inkEnvelopes,
      activityIndex.staffToGroupIdx
    )
    return computeLayoutRequiredWorldH(layout)
  }

  const spans = buildPhraseSpans(input, activityRows)
  const candidatesPerSpan: ShotCandidate[][] = []

  for (let i = 0; i < spans.length; i++) {
    const span = spans[i]
    const { groupScores, activeStaffCount } = scoreGroupsForPhrase(span, input, activityRows)
    const activeGroups: number[] = []
    let totalSalience = 0
    for (let g = 0; g < groupCount; g++) {
      if (groupScores[g] > 0) {
        activeGroups.push(g)
        totalSalience += groupScores[g]
      }
    }

    // Silent phrase fallback: inherit all staves cleanly (resolved later via DP churn penalty)
    if (activeGroups.length === 0) {
      const allMask = new Uint8Array(staffCount).fill(1)
      const reqH = evalReqH(allMask)
      candidatesPerSpan.push([
        {
          intent: 'overview',
          visibleMask: allMask,
          primaryMask: allMask,
          scale: Math.min(maxFocusScale, availH / reqH),
          nodeCost: 0,
        },
      ])
      continue
    }

    const sortedGroups = [...activeGroups].sort((a, b) => groupScores[b] - groupScores[a])
    const candidates: ShotCandidate[] = []
    const pushUnique = (cand: ShotCandidate) => {
      if (!candidates.some((c) => c.intent === cand.intent && maskEqual(c.visibleMask, cand.visibleMask))) {
        candidates.push(cand)
      }
    }

    // Precompute per-measure sounding string groups in this phrase so no measure shows
    // exclusively resting strings while hiding the strings actually playing in that bar.
    const minM = minMeasureOf(input.meter)
    const maxSeq = Math.max(0, activityRows.length - 1)
    const barActiveStringGroups: number[][] = []
    for (let m = span.mStart; m <= span.mEnd; m++) {
      const seq = urtextMeasureToUnfoldedSeq(m, minM, input.timeline, maxSeq)
      const row = activityRows[seq]
      if (!row) continue
      const strGroups: number[] = []
      for (const g of activeGroups) {
        const grp = activityIndex.staffGroups[g]
        if (grp.some((s) => row[s] && STRING_CHOIR_RE.test(staffGeoms[s].label))) {
          strGroups.push(g)
        }
      }
      if (strGroups.length > 0) barActiveStringGroups.push(strGroups)
    }

    const scoreCandidate = (
      visibleMask: Uint8Array,
      intent: DirectionShotIntent
    ): { scale: number; nodeCost: number } => {
      const reqH = evalReqH(visibleMask)
      const fitScale = availH / reqH
      const scale =
        intent === 'overview'
          ? Math.min(maxFocusScale, fitScale)
          : Math.min(maxFocusScale, Math.min(fitScale, Math.max(targetFocusScale, fitScale * 0.92)))
      const staffPx = scale * safeMedianH

      let omittedSalience = 0
      for (const g of activeGroups) {
        const rep = activityIndex.staffGroups[g][0]
        if (!visibleMask[rep]) omittedSalience += groupScores[g]
      }
      const omittedFrac = totalSalience > 0 ? omittedSalience / totalSalience : 0

      // Penalize any measure where sounding strings are completely omitted while other staves show rests
      let uncoveredStringBars = 0
      for (const strGroups of barActiveStringGroups) {
        const anyCovered = strGroups.some((g) => visibleMask[activityIndex.staffGroups[g][0]] > 0)
        if (!anyCovered) uncoveredStringBars++
      }
      const stringGapPenalty =
        barActiveStringGroups.length > 0
          ? (uncoveredStringBars / barActiveStringGroups.length) * 6.0
          : 0

      let legibilityCost = 0
      if (intent === 'focus') {
        if (staffPx < DIRECTED_MIN_FOCUS_STAFF_PX) {
          legibilityCost += (DIRECTED_MIN_FOCUS_STAFF_PX - staffPx) * 1.4
        } else if (staffPx < 28) {
          legibilityCost += (28 - staffPx) * 0.14
        }
      } else {
        // Overview is deliberate for genuine massive tutti; mildly discouraged otherwise
        legibilityCost += staffPx < 16 ? 2.2 : 1.0
        if (activeStaffCount / staffCount < TUTTI_OVERVIEW_ACTIVE_RATIO) {
          legibilityCost += 5.0
        }
      }

      const nodeCost = omittedFrac * 9.5 + stringGapPenalty + legibilityCost
      return { scale, nodeCost }
    }

    const greedyFill = (targetScale: number, seedGroups?: readonly number[]): Uint8Array => {
      const picked: number[] = []
      const seen = new Set<number>()
      const tryAdd = (g: number, force = false) => {
        if (seen.has(g)) return
        const trialMask = buildMaskFromGroups(staffCount, activityIndex.staffGroups, [...picked, g])
        if (force || picked.length === 0 || evalReqH(trialMask) * targetScale <= availH + 0.5) {
          picked.push(g)
          seen.add(g)
        }
      }
      if (seedGroups) {
        for (const g of seedGroups) tryAdd(g)
      }
      tryAdd(sortedGroups[0], picked.length === 0)
      for (let k = 0; k < sortedGroups.length; k++) {
        tryAdd(sortedGroups[k])
      }
      return buildMaskFromGroups(staffCount, activityIndex.staffGroups, picked)
    }

    // Candidate 1: All active staves in this phrase (ideal whenever it stays readable!)
    const allActiveMask = buildMaskFromGroups(staffCount, activityIndex.staffGroups, activeGroups)
    const allActiveFitPx = (availH / evalReqH(allActiveMask)) * safeMedianH
    if (allActiveFitPx >= DIRECTED_MIN_FOCUS_STAFF_PX - 1) {
      const { scale, nodeCost } = scoreCandidate(allActiveMask, 'focus')
      pushUnique({
        intent: 'focus',
        visibleMask: allActiveMask,
        primaryMask: allActiveMask,
        scale,
        nodeCost,
      })
    }

    // Candidate 2: Crisp readable focus (~28px staff height)
    const coreMask = greedyFill(admitFocusScale)
    {
      const { scale, nodeCost } = scoreCandidate(coreMask, 'focus')
      pushUnique({
        intent: 'focus',
        visibleMask: coreMask,
        primaryMask: coreMask,
        scale,
        nodeCost,
      })
    }

    // Candidate 3: Expanded readable focus (~24px staff height) when dense passages omit many voices
    const expandedMask = greedyFill(minFocusScale)
    if (!maskEqual(expandedMask, coreMask)) {
      const { scale, nodeCost } = scoreCandidate(expandedMask, 'focus')
      pushUnique({
        intent: 'focus',
        visibleMask: expandedMask,
        primaryMask: expandedMask,
        scale,
        nodeCost,
      })
    }

    // Candidate 3b: Per-bar string-coverage seed when any bar in the phrase has 0 sounding strings
    // covered by coreMask (e.g. Mahler 9 m.63 where Violin I/Cello rest and Violin II/Viola sing).
    if (barActiveStringGroups.length > 0) {
      const coverSeeds: number[] = []
      const coverSeen = new Set<number>()
      for (const strGroups of barActiveStringGroups) {
        const covered = strGroups.some((g) => coreMask[activityIndex.staffGroups[g][0]] > 0)
        if (!covered) {
          const bestForBar = [...strGroups].sort((a, b) => groupScores[b] - groupScores[a])[0]
          if (bestForBar !== undefined && !coverSeen.has(bestForBar)) {
            coverSeeds.push(bestForBar)
            coverSeen.add(bestForBar)
          }
        }
      }
      if (coverSeeds.length > 0) {
        const seededMask = greedyFill(minFocusScale, [sortedGroups[0], ...coverSeeds])
        const { scale, nodeCost } = scoreCandidate(seededMask, 'focus')
        pushUnique({
          intent: 'focus',
          visibleMask: seededMask,
          primaryMask: seededMask,
          scale,
          nodeCost,
        })
      }
    }

    // Candidate 4: Deliberate full-orchestra overview ONLY when the full orchestra still renders
    // legibly (>= 20px/staff, e.g. classical/medium scores). For 24–31 staff scores, automatic
    // directed mode protects readability via selective focus; explicit `overview` remains available
    // via authored `direction.json` or the user's Overview presentation mode.
    if (activeStaffCount / staffCount >= TUTTI_OVERVIEW_ACTIVE_RATIO && allActiveFitPx < DIRECTED_MIN_FOCUS_STAFF_PX) {
      const fullMask = new Uint8Array(staffCount).fill(1)
      const fullFitPx = (availH / evalReqH(fullMask)) * safeMedianH
      if (fullFitPx >= 20) {
        const { scale, nodeCost } = scoreCandidate(fullMask, 'overview')
        pushUnique({
          intent: 'overview',
          visibleMask: fullMask,
          primaryMask: coreMask,
          scale,
          nodeCost: nodeCost + 2.5,
        })
      }
    }

    candidatesPerSpan.push(candidates)
  }

  // Global continuity dynamic programming across phrases
  const P = spans.length
  const dpCost: number[][] = candidatesPerSpan.map((cands) => new Array<number>(cands.length).fill(Number.POSITIVE_INFINITY))
  const dpPrev: number[][] = candidatesPerSpan.map((cands) => new Array<number>(cands.length).fill(-1))

  for (let c = 0; c < candidatesPerSpan[0].length; c++) {
    dpCost[0][c] = candidatesPerSpan[0][c].nodeCost
  }

  for (let i = 1; i < P; i++) {
    const prevCands = candidatesPerSpan[i - 1]
    const curCands = candidatesPerSpan[i]
    for (let c = 0; c < curCands.length; c++) {
      const cur = curCands[c]
      for (let p = 0; p < prevCands.length; p++) {
        const prev = prevCands[p]
        const churn = jaccardDistance(prev.visibleMask, cur.visibleMask)
        const scaleRel = Math.abs(cur.scale - prev.scale) / Math.max(1e-6, prev.scale)
        const intentSwitch = prev.intent !== cur.intent ? 0.8 : 0
        const edgeCost = churn * 2.4 + (scaleRel > 0.12 ? scaleRel * 3.5 : 0) + intentSwitch
        const total = dpCost[i - 1][p] + edgeCost + cur.nodeCost
        if (total < dpCost[i][c]) {
          dpCost[i][c] = total
          dpPrev[i][c] = p
        }
      }
    }
  }

  // Backtrack optimal sequence
  let bestLast = 0
  for (let c = 1; c < dpCost[P - 1].length; c++) {
    if (dpCost[P - 1][c] < dpCost[P - 1][bestLast]) bestLast = c
  }
  const chosenCands: ShotCandidate[] = new Array(P)
  let curIdx = bestLast
  for (let i = P - 1; i >= 0; i--) {
    chosenCands[i] = candidatesPerSpan[i][curIdx]
    curIdx = dpPrev[i][curIdx]
  }

  // Merge adjacent phrases that resolved to identical visibleMask & intent (calmest possible UX!)
  const specs: DirectionShotSpec[] = []
  for (let i = 0; i < P; i++) {
    const span = spans[i]
    const cand = chosenCands[i]
    const labels: string[] = []
    for (let s = 0; s < staffCount; s++) {
      if (cand.visibleMask[s]) labels.push(staffGeoms[s].label)
    }

    const prevSpec = specs[specs.length - 1]
    if (
      prevSpec &&
      prevSpec.intent === cand.intent &&
      prevSpec.primary.length === labels.length &&
      prevSpec.primary.every((l, idx) => l === labels[idx])
    ) {
      prevSpec.end = { m: span.mEnd + 1, beat: 1 }
    } else {
      specs.push({
        id: span.id,
        start: { m: span.mStart, beat: 1 },
        end: { m: span.mEnd + 1, beat: 1 },
        primary: labels,
        intent: cand.intent,
      })
    }
  }

  return specs
}
