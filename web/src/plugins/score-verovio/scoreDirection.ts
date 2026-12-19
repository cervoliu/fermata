import type {
  AlignmentPoint,
  CommentaryEntry,
  DirectionFile,
  DirectionShotIntent,
  DirectionShotSpec,
  FormSection,
  MeterSpec,
  MotifDef,
} from '../../core/types'
import {
  barBeatToTick,
  minMeasureOf,
  tickToTime,
  totalMovementTicks,
} from '../../core/tickMapper'
import type { PerformanceTimeline } from '../../core/performanceTimeline'
import type { MeasureGeom } from './scrollCamera'
import type { StaffGeom } from './staffGutter'
import { queryActiveStavesInRange, type StaffActivityIndex } from './staffActivity'
import {
  computeCenteredOffsetY,
  computeCompactedVerticalLayout,
  computeLayoutRequiredWorldH,
  computePlayheadXForScale,
  type CompactedVerticalLayout,
  type StaffInkEnvelope,
} from './staffCondensation'
import {
  findLastIndexAtOrBefore,
  type PartStaffMap,
  type SoundingStateEntry,
} from './timemapIndex'
import { planAutomaticDirection } from './autoDirectionPlanner'

/** Visual ergonomics targets (5-line staff height in CSS px at 1x viewport scale). */
export const DIRECTED_MIN_FOCUS_STAFF_PX = 24
export const DIRECTED_CONTEXT_ADMIT_STAFF_PX = 28
export const DIRECTED_TARGET_FOCUS_STAFF_PX = 34
export const DIRECTED_MAX_FOCUS_STAFF_PX = 44
export const DIRECTED_REUSE_MIN_STAFF_PX = 26
export const DIRECTED_REUSE_MAX_STAFF_PX = 44
export const DIRECTED_REUSE_REL_TOLERANCE = 0.14
export const DIRECTED_DEFAULT_TRANSITION_SEC = 0.85
export const DIRECTED_DEFAULT_LEAD_FINISH_SEC = 0.05

export interface OmittedStaffGap {
  readonly firstStaffIdx: number
  readonly lastStaffIdx: number
  /** Number of hidden staves in this contiguous gap that actually sound during this shot. */
  readonly soundingCount: number
  readonly totalHiddenCount: number
  readonly soundingLabels: readonly string[]
  readonly position: 'above' | 'between' | 'below'
  readonly prevVisibleStaffIdx: number
  readonly nextVisibleStaffIdx: number
  /** Smooth visibility weight in [0, 1] for quiet dissolve during transitions. */
  readonly opacity: number
}

export type DirectedTransitionKind = 'none' | 'anchored-fold'

export interface ResolvedDirectionShot {
  readonly id: string
  readonly intent: DirectionShotIntent
  readonly startSec: number
  readonly endSec: number
  readonly mStart: number
  readonly mEnd: number
  readonly transitionStartSec: number
  readonly transitionEndSec: number
  readonly transitionKind: DirectedTransitionKind
  readonly visibleMask: Uint8Array
  readonly primaryMask: Uint8Array
  readonly weights: Float32Array
  readonly layout: CompactedVerticalLayout
  readonly scale: number
  readonly offsetY: number
  readonly svgH: number
  readonly omissions: readonly OmittedStaffGap[]
}

export interface DirectedPresentationPlan {
  readonly durationSec: number
  readonly hostW: number
  readonly hostH: number
  readonly topPadPx: number
  readonly bottomPadPx: number
  readonly playheadX: number
  readonly staffCount: number
  readonly staffGeoms: readonly StaffGeom[]
  readonly origWorldTopY: number
  readonly origWorldBottomY: number
  readonly inkEnvelopes?: readonly StaffInkEnvelope[]
  readonly staffToGroupIdx: Int32Array
  readonly shots: readonly ResolvedDirectionShot[]
  readonly authored: boolean
}

export interface SampledDirectedFrame {
  readonly weights: Float32Array
  readonly layout: CompactedVerticalLayout
  readonly scale: number
  readonly offsetY: number
  readonly svgH: number
  readonly playheadX: number
  readonly omissions: readonly OmittedStaffGap[]
  readonly activeShotId: string
  readonly intent: DirectionShotIntent
  readonly inTransition: boolean
}

export interface BuildDirectedPresentationPlanInput {
  readonly staffGeoms: readonly StaffGeom[]
  readonly measureGeoms: readonly MeasureGeom[]
  readonly activityIndex: StaffActivityIndex
  readonly alignment: readonly AlignmentPoint[]
  readonly durationSec: number
  readonly globalDelayMs: number
  readonly hostW: number
  readonly hostH: number
  readonly gutterWidth: number
  readonly topPadPx: number
  readonly bottomPadPx: number
  readonly openingHeaderUnits: number
  readonly medianStaffHeight: number
  readonly origWorldTopY: number
  readonly origWorldBottomY: number
  readonly inkEnvelopes?: readonly StaffInkEnvelope[]
  readonly meter: MeterSpec
  readonly timeline?: PerformanceTimeline
  readonly direction?: DirectionFile
  readonly form?: readonly FormSection[]
  readonly motifs?: readonly MotifDef[]
  readonly commentary?: readonly CommentaryEntry[]
  readonly partStaffMap?: PartStaffMap
  readonly realNoteMeasureActivity?: readonly Uint8Array[]
  readonly soundingStates?: readonly SoundingStateEntry[]
  readonly noteToStaffIdx?: ReadonlyMap<string, number>
}

const clamp = (v: number, lo: number, hi: number): number => (v <= lo ? lo : v >= hi ? hi : v)
const quantizeScaleFloor = (s: number): number =>
  Number((Math.floor(Math.max(0.001, s) * 1e6 + 1e-9) / 1e6).toFixed(6))

/** C2-continuous quintic smootherstep (zero velocity and zero acceleration at 0 and 1). */
export function smootherstep(u: number): number {
  const x = clamp(u, 0, 1)
  return x * x * x * (x * (x * 6 - 15) + 10)
}

function normalizeStaffToken(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/♭/g, 'b')
    .replace(/♯/g, '#')
    .replace(/\bii\b/g, '2')
    .replace(/\bi\b/g, '1')
    .replace(/\biii\b/g, '3')
    .replace(/\biv\b/g, '4')
    .replace(/[^a-z0-9#]+/g, ' ')
    .trim()
}

function resolveStaffSpecTokens(
  tokens: readonly string[] | undefined,
  staffGeoms: readonly StaffGeom[],
  activityIndex: StaffActivityIndex,
  partStaffMap?: PartStaffMap
): number[] {
  if (!tokens || tokens.length === 0 || staffGeoms.length === 0) return []
  const normLabels = staffGeoms.map((sg) => normalizeStaffToken(sg.label))
  const out: number[] = []
  const seen = new Set<number>()

  const addStaffWithGroup = (staffIdx: number) => {
    if (staffIdx < 0 || staffIdx >= staffGeoms.length) return
    const gIdx = activityIndex.staffToGroupIdx[staffIdx]
    const grp = activityIndex.staffGroups[gIdx] ?? [staffIdx]
    for (const member of grp) {
      if (!seen.has(member)) {
        seen.add(member)
        out.push(member)
      }
    }
  }

  for (const raw of tokens) {
    const trimmed = raw.trim()
    if (!trimmed) continue

    // 1. Exact normalized staff label match (e.g. "C Horn 1", "Flute 1", "Violoncello")
    const norm = normalizeStaffToken(trimmed)
    let matched = false
    for (let i = 0; i < normLabels.length; i++) {
      if (normLabels[i] === norm) {
        addStaffWithGroup(i)
        matched = true
      }
    }
    if (matched) continue

    // 2. Semantic instrument ID fallback via partStaffMap (e.g. "cello", "violin_1")
    const semMatches = partStaffMap?.byInstrument.get(trimmed as never)
    if (semMatches && semMatches.length > 0) {
      for (const s of semMatches) addStaffWithGroup(s)
      continue
    }

    // 3. Substring label match fallback (e.g. "Clarinet 1" -> "Bb Clarinet 1", "Horn 1" -> "C Horn 1")
    for (let i = 0; i < normLabels.length; i++) {
      if (normLabels[i].includes(norm) || norm.includes(normLabels[i])) {
        addStaffWithGroup(i)
      }
    }
  }

  return out
}

/**
 * Map a canonical Urtext measure number to its first unfolded 0-based measure sequence index
 * inside `activityIndex` (handles repeat/volta-unfolded continuous scores accurately).
 */
export function urtextMeasureToUnfoldedSeq(
  m: number,
  minM: number,
  timeline: PerformanceTimeline | undefined,
  maxSeq: number
): number {
  if (maxSeq <= 0) return 0
  if (!timeline || timeline.isIdentity || timeline.segments.length === 0) {
    return clamp(m - minM, 0, maxSeq)
  }
  let segOffset = 0
  for (const seg of timeline.segments) {
    if (m >= seg.startM && m <= seg.endM) {
      return clamp(segOffset + (m - seg.startM), 0, maxSeq)
    }
    segOffset += seg.endM - seg.startM + 1
  }
  return clamp(m - minM, 0, maxSeq)
}

interface ProjectedTimedShot {
  readonly spec: DirectionShotSpec
  readonly id: string
  readonly startPerfTick: number
  readonly endPerfTick: number
  startSec: number
  endSec: number
  readonly mStart: number
  readonly mEnd: number
  readonly seqStart: number
  readonly seqEnd: number
}

/**
 * Project Urtext score-anchored shot specs onto every performed segment of `PerformanceTimeline`
 * (including Pass 1, Pass 2 repeats, and volta skips) in exact chronological `perfTick` order.
 */
function projectShotSpecsToTimeline(
  rawSpecs: readonly DirectionShotSpec[],
  meter: MeterSpec,
  alignment: readonly AlignmentPoint[],
  delaySec: number,
  durationSec: number,
  maxSeq: number,
  timeline?: PerformanceTimeline
): ProjectedTimedShot[] {
  const maxScoreTick = totalMovementTicks(meter)
  const minM = minMeasureOf(meter)
  const alignPts = alignment as AlignmentPoint[]
  const out: ProjectedTimedShot[] = []

  if (!timeline || timeline.isIdentity || timeline.segments.length === 0) {
    for (const spec of rawSpecs) {
      const startTick = clamp(barBeatToTick(spec.start.m, spec.start.beat ?? 1, meter), 0, maxScoreTick)
      const endTick = clamp(barBeatToTick(spec.end.m, spec.end.beat ?? 1, meter), startTick, maxScoreTick)
      const mStart = spec.start.m
      const mEnd = Math.max(mStart, spec.end.m - (spec.end.beat === undefined || spec.end.beat <= 1 ? 1 : 0))
      const effectiveMStart = (spec.start.beat ?? 1) > 1 && mStart < mEnd ? mStart + 1 : mStart
      out.push({
        spec,
        id: spec.id,
        startPerfTick: startTick,
        endPerfTick: endTick,
        startSec: clamp(tickToTime(startTick, alignPts) - delaySec, 0, durationSec),
        endSec: clamp(tickToTime(endTick, alignPts) - delaySec, 0, durationSec),
        mStart,
        mEnd,
        seqStart: clamp(effectiveMStart - minM, 0, maxSeq),
        seqEnd: clamp(mEnd - minM, 0, maxSeq),
      })
    }
    out.sort((a, b) => a.startPerfTick - b.startPerfTick)
  } else {
    let segOffset = 0
    for (const seg of timeline.segments) {
      for (const spec of rawSpecs) {
        const rawStart = clamp(barBeatToTick(spec.start.m, spec.start.beat ?? 1, meter), 0, maxScoreTick)
        const rawEnd = clamp(barBeatToTick(spec.end.m, spec.end.beat ?? 1, meter), rawStart, maxScoreTick)
        const ovStart = Math.max(seg.scoreTickStart, rawStart)
        const ovEnd = Math.min(seg.scoreTickEnd, rawEnd)
        if (ovEnd <= ovStart) continue

        const startPerfTick = seg.perfTickStart + (ovStart - seg.scoreTickStart)
        const endPerfTick = seg.perfTickStart + (ovEnd - seg.scoreTickStart)
        const specMEnd = Math.max(
          spec.start.m,
          spec.end.m - (spec.end.beat === undefined || spec.end.beat <= 1 ? 1 : 0)
        )
        const mStart = Math.max(spec.start.m, seg.startM)
        const mEnd = Math.max(mStart, Math.min(specMEnd, seg.endM))
        const effectiveMStart =
          spec.start.m === mStart && (spec.start.beat ?? 1) > 1 && mStart < mEnd ? mStart + 1 : mStart

        out.push({
          spec,
          id: timeline.segments.length > 1 ? `${spec.id}#seg${seg.index}` : spec.id,
          startPerfTick,
          endPerfTick,
          startSec: clamp(tickToTime(startPerfTick, alignPts) - delaySec, 0, durationSec),
          endSec: clamp(tickToTime(endPerfTick, alignPts) - delaySec, 0, durationSec),
          mStart,
          mEnd,
          seqStart: clamp(segOffset + (effectiveMStart - seg.startM), 0, maxSeq),
          seqEnd: clamp(segOffset + (mEnd - seg.startM), 0, maxSeq),
        })
      }
      segOffset += seg.endM - seg.startM + 1
    }
    out.sort((a, b) => a.startPerfTick - b.startPerfTick)
  }

  if (out.length > 0) {
    out[0].startSec = 0
    for (let i = 0; i < out.length - 1; i++) {
      out[i].endSec = out[i + 1].startSec
    }
    out[out.length - 1].endSec = durationSec
  }
  return out
}

function computeSoundingMaskForTickRange(
  startPerfTick: number,
  endPerfTick: number,
  staffCount: number,
  soundingStates: readonly SoundingStateEntry[],
  noteToStaffIdx: ReadonlyMap<string, number>
): Uint8Array {
  const mask = new Uint8Array(staffCount)
  if (soundingStates.length === 0 || endPerfTick <= startPerfTick) return mask

  const mutableStates = soundingStates as SoundingStateEntry[]
  let idx = findLastIndexAtOrBefore(mutableStates, startPerfTick)
  if (idx < 0) idx = 0

  for (; idx < soundingStates.length; idx++) {
    const st = soundingStates[idx]
    if (st.tick >= endPerfTick) break
    // Only include a state before startPerfTick if it actually remains active into [startPerfTick, endPerfTick)
    const nextTick = idx + 1 < soundingStates.length ? soundingStates[idx + 1].tick : endPerfTick
    if (nextTick <= startPerfTick) continue
    for (const noteId of st.notesOn) {
      const s = noteToStaffIdx.get(noteId)
      if (s !== undefined && s >= 0 && s < staffCount) {
        mask[s] = 1
      }
    }
  }
  return mask
}

function computeOmittedGapsForMask(
  visibleMask: Uint8Array,
  soundingMask: Uint8Array,
  staffGeoms: readonly StaffGeom[],
  weights?: Float32Array
): OmittedStaffGap[] {
  const n = staffGeoms.length
  const gaps: OmittedStaffGap[] = []
  let i = 0
  while (i < n) {
    if (visibleMask[i] > 0) {
      i++
      continue
    }
    const start = i
    while (i < n && visibleMask[i] === 0) i++
    const end = i - 1

    const soundingLabels: string[] = []
    let maxW = 0
    for (let s = start; s <= end; s++) {
      if (soundingMask[s] > 0) {
        soundingLabels.push(staffGeoms[s].label)
      }
      if (weights && weights[s] > maxW) {
        maxW = weights[s]
      }
    }

    if (soundingLabels.length === 0) continue

    const prevVisible = start - 1
    const nextVisible = end + 1
    const position: OmittedStaffGap['position'] =
      prevVisible < 0 ? 'above' : nextVisible >= n ? 'below' : 'between'

    gaps.push({
      firstStaffIdx: start,
      lastStaffIdx: end,
      soundingCount: soundingLabels.length,
      totalHiddenCount: end - start + 1,
      soundingLabels,
      position,
      prevVisibleStaffIdx: prevVisible,
      nextVisibleStaffIdx: nextVisible < n ? nextVisible : -1,
      opacity: weights ? clamp(1 - maxW, 0, 1) : 1,
    })
  }
  return gaps
}

function clampOffsetYToInkBounds(
  desiredOffsetY: number,
  layout: CompactedVerticalLayout,
  scale: number,
  svgH: number,
  topPadPx: number,
  bottomPadPx: number
): number {
  const topY = Math.min(layout.worldTopY, layout.inkWorldTopY)
  const botY = Math.max(layout.worldBottomY, layout.inkWorldBottomY)
  const minY = topPadPx - topY * scale
  const maxY = svgH - bottomPadPx - botY * scale
  if (minY <= maxY) {
    return clamp(desiredOffsetY, minY, maxY)
  }
  return computeCenteredOffsetY(layout, scale, svgH, topPadPx, bottomPadPx)
}

/**
 * Compile an immutable, stateless, phrase-directed presentation plan over `[0, durationSec]`.
 * Combines selective staff visibility, readability-budget scale reuse, primary-staff vertical
 * anchoring, smooth safe transitions, and explicit sounding-omission markers.
 */
export function buildDirectedPresentationPlan(
  input: BuildDirectedPresentationPlanInput
): DirectedPresentationPlan {
  const safeDuration = Math.max(0, Number.isFinite(input.durationSec) ? input.durationSec : 0)
  const staffCount = input.staffGeoms.length
  const availH = Math.max(1, input.hostH - input.topPadPx - input.bottomPadPx)
  const safeMedianStaffH = Math.max(1, input.medianStaffHeight)
  const delaySec = (Number.isFinite(input.globalDelayMs) ? input.globalDelayMs : 0) / 1000

  const minFocusScale = quantizeScaleFloor(DIRECTED_MIN_FOCUS_STAFF_PX / safeMedianStaffH)
  const contextAdmitScale = quantizeScaleFloor(DIRECTED_CONTEXT_ADMIT_STAFF_PX / safeMedianStaffH)
  const targetFocusScale = quantizeScaleFloor(DIRECTED_TARGET_FOCUS_STAFF_PX / safeMedianStaffH)
  const maxFocusScale = quantizeScaleFloor(DIRECTED_MAX_FOCUS_STAFF_PX / safeMedianStaffH)
  const reuseMinScale = quantizeScaleFloor(DIRECTED_REUSE_MIN_STAFF_PX / safeMedianStaffH)
  const reuseMaxScale = quantizeScaleFloor(DIRECTED_REUSE_MAX_STAFF_PX / safeMedianStaffH)

  const hasAuthored = Boolean(input.direction && input.direction.shots.length > 0)
  const rawSpecs: readonly DirectionShotSpec[] = hasAuthored
    ? input.direction!.shots
    : planAutomaticDirection({
        staffGeoms: input.staffGeoms,
        activityIndex: input.activityIndex,
        realNoteMeasureActivity: input.realNoteMeasureActivity,
        alignment: input.alignment,
        durationSec: safeDuration,
        globalDelayMs: input.globalDelayMs,
        availH,
        medianStaffHeight: safeMedianStaffH,
        origWorldTopY: input.origWorldTopY,
        origWorldBottomY: input.origWorldBottomY,
        inkEnvelopes: input.inkEnvelopes,
        meter: input.meter,
        timeline: input.timeline,
        form: input.form,
        motifs: input.motifs,
        commentary: input.commentary,
        partStaffMap: input.partStaffMap,
      })

  const evalLayout = (weights: Float32Array): CompactedVerticalLayout =>
    computeCompactedVerticalLayout(
      input.staffGeoms,
      input.origWorldTopY,
      input.origWorldBottomY,
      weights,
      input.inkEnvelopes,
      input.activityIndex.staffToGroupIdx
    )

  const makeWeights = (mask: Uint8Array): Float32Array => {
    const w = new Float32Array(staffCount)
    for (let s = 0; s < staffCount; s++) w[s] = mask[s] ? 1 : 0
    return w
  }

  // Project score-space shot specs across every performed segment (including Pass 1 & Pass 2 repeats)
  const maxSeq = Math.max(0, input.activityIndex.measureCount - 1)
  const timedSpecs = projectShotSpecsToTimeline(
    rawSpecs,
    input.meter,
    input.alignment,
    delaySec,
    safeDuration,
    maxSeq,
    input.timeline
  )

  const shots: ResolvedDirectionShot[] = []
  let maxPlanScale = minFocusScale

  for (let i = 0; i < timedSpecs.length; i++) {
    const { spec, id, startPerfTick, endPerfTick, startSec, endSec, mStart, mEnd, seqStart, seqEnd } =
      timedSpecs[i]
    const intent: DirectionShotIntent = spec.intent ?? 'focus'

    let soundingMask: Uint8Array
    if (input.soundingStates && input.soundingStates.length > 0 && input.noteToStaffIdx) {
      soundingMask = computeSoundingMaskForTickRange(
        startPerfTick,
        endPerfTick,
        staffCount,
        input.soundingStates,
        input.noteToStaffIdx
      )
    } else if (input.activityIndex.measureCount > 0) {
      soundingMask = queryActiveStavesInRange(input.activityIndex, seqStart, Math.max(seqStart, seqEnd))
    } else {
      soundingMask = new Uint8Array(staffCount).fill(1)
    }

    const visibleMask = new Uint8Array(staffCount)
    const primaryMask = new Uint8Array(staffCount)

    if (intent === 'overview' || staffCount <= 1) {
      visibleMask.fill(1)
      for (const s of resolveStaffSpecTokens(spec.primary, input.staffGeoms, input.activityIndex, input.partStaffMap)) {
        primaryMask[s] = 1
      }
    } else {
      const primaryIdxs = resolveStaffSpecTokens(
        spec.primary,
        input.staffGeoms,
        input.activityIndex,
        input.partStaffMap
      )
      for (const s of primaryIdxs) {
        visibleMask[s] = 1
        primaryMask[s] = 1
      }
      // Safety: never allow an empty shot
      if (primaryIdxs.length === 0) {
        let anySounding = false
        for (let s = 0; s < staffCount; s++) {
          if (soundingMask[s]) {
            visibleMask[s] = 1
            anySounding = true
          }
        }
        if (!anySounding) visibleMask.fill(1)
      }

      // Greedily admit priority-ordered context groups while maintaining readable >= minFocusScale
      const contextIdxs = resolveStaffSpecTokens(
        spec.context,
        input.staffGeoms,
        input.activityIndex,
        input.partStaffMap
      )
      const addedGroups = new Set<number>()
      for (let s = 0; s < staffCount; s++) {
        if (visibleMask[s]) addedGroups.add(input.activityIndex.staffToGroupIdx[s])
      }

      for (const s of contextIdxs) {
        const gIdx = input.activityIndex.staffToGroupIdx[s]
        if (addedGroups.has(gIdx)) continue
        const grp = input.activityIndex.staffGroups[gIdx] ?? [s]
        const trialMask = new Uint8Array(visibleMask)
        for (const m of grp) trialMask[m] = 1
        const trialLayout = evalLayout(makeWeights(trialMask))
        const trialReqH = computeLayoutRequiredWorldH(trialLayout)
        if (trialReqH * contextAdmitScale <= availH + 0.5) {
          visibleMask.set(trialMask)
          addedGroups.add(gIdx)
        }
      }
    }

    const weights = makeWeights(visibleMask)
    const layout = evalLayout(weights)
    const reqWorldH = computeLayoutRequiredWorldH(layout)
    const fitScale = quantizeScaleFloor(availH / reqWorldH)

    // Choose calm, readable scale with strong preference for reusing previous shot's scale
    let idealScale: number
    if (intent === 'overview') {
      idealScale = Math.min(maxFocusScale, fitScale)
    } else {
      // Fit comfortably without ballooning sparse chamber passages above MAX_FOCUS_STAFF_PX
      idealScale = Math.min(maxFocusScale, Math.max(Math.min(fitScale, targetFocusScale), Math.min(fitScale, minFocusScale)))
      if (reqWorldH * idealScale > availH + 0.5) {
        idealScale = fitScale
      }
    }

    let scale = idealScale
    const prevShot = shots[shots.length - 1]
    if (prevShot && intent === prevShot.intent && intent === 'focus') {
      const prevFits = reqWorldH * prevShot.scale <= availH + 0.5
      const prevReadable = prevShot.scale >= reuseMinScale && prevShot.scale <= reuseMaxScale
      const relDiff = Math.abs(prevShot.scale - idealScale) / Math.max(1e-6, idealScale)
      if (prevFits && prevReadable && relDiff <= DIRECTED_REUSE_REL_TOLERANCE) {
        scale = prevShot.scale
      }
    }
    scale = Math.max(0.001, quantizeScaleFloor(scale))
    if (scale > maxPlanScale) maxPlanScale = scale

    const svgH = input.hostH
    const centeredOffsetY = computeCenteredOffsetY(
      layout,
      scale,
      svgH,
      input.topPadPx,
      input.bottomPadPx
    )

    // Anchor retained primary staves to minimize screen-Y jumps across shot transitions
    let offsetY = centeredOffsetY
    if (prevShot) {
      let anchorSum = 0
      let anchorCount = 0
      // Prefer shared staves that are primary in the incoming shot
      for (let s = 0; s < staffCount; s++) {
        if (prevShot.visibleMask[s] && visibleMask[s] && primaryMask[s]) {
          const prevScreenY = prevShot.layout.compactedCenterY[s] * prevShot.scale + prevShot.offsetY
          const desiredOffset = prevScreenY - layout.compactedCenterY[s] * scale
          anchorSum += desiredOffset
          anchorCount++
        }
      }
      // Fallback: any shared visible staff
      if (anchorCount === 0) {
        for (let s = 0; s < staffCount; s++) {
          if (prevShot.visibleMask[s] && visibleMask[s]) {
            const prevScreenY = prevShot.layout.compactedCenterY[s] * prevShot.scale + prevShot.offsetY
            const desiredOffset = prevScreenY - layout.compactedCenterY[s] * scale
            anchorSum += desiredOffset
            anchorCount++
          }
        }
      }
      if (anchorCount > 0) {
        const anchoredOffsetY = anchorSum / anchorCount
        // Gently blend 80% anchor + 20% center so composition never drifts permanently off-balance
        const blended = anchoredOffsetY * 0.8 + centeredOffsetY * 0.2
        offsetY = clampOffsetYToInkBounds(
          blended,
          layout,
          scale,
          svgH,
          input.topPadPx,
          input.bottomPadPx
        )
      }
    }

    // Determine transition kind & lead-in timing ahead of `startSec`
    let transitionKind: DirectedTransitionKind = 'none'
    let transitionStartSec = startSec
    let transitionEndSec = startSec
    if (prevShot) {
      let hasAdd = false
      let hasRemove = false
      for (let s = 0; s < staffCount; s++) {
        if (visibleMask[s] > prevShot.visibleMask[s]) hasAdd = true
        if (visibleMask[s] < prevShot.visibleMask[s]) hasRemove = true
      }
      const scaleDiff = Math.abs(scale - prevShot.scale) > 1e-5
      const offsetDiff = Math.abs(offsetY - prevShot.offsetY) > 0.5
      if (hasAdd || hasRemove || scaleDiff || offsetDiff) {
        transitionKind = 'anchored-fold'
        const prevDur = Math.max(0, prevShot.endSec - prevShot.startSec)
        const curDur = Math.max(0, endSec - startSec)
        const maxDur = Math.min(DIRECTED_DEFAULT_TRANSITION_SEC, prevDur * 0.45, Math.max(0.25, curDur * 0.45))
        const transDur = Math.max(0, maxDur)
        const leadFinish = spec.transitionLeadSec ?? DIRECTED_DEFAULT_LEAD_FINISH_SEC
        const latestEnd = clamp(startSec - leadFinish, prevShot.transitionEndSec, endSec)
        transitionEndSec = Math.max(prevShot.transitionEndSec, latestEnd)
        transitionStartSec = Math.max(prevShot.transitionEndSec, transitionEndSec - transDur)
      }
    }

    const omissions = computeOmittedGapsForMask(visibleMask, soundingMask, input.staffGeoms)

    shots.push({
      id,
      intent,
      startSec,
      endSec,
      mStart,
      mEnd,
      transitionStartSec,
      transitionEndSec,
      transitionKind,
      visibleMask,
      primaryMask,
      weights,
      layout,
      scale,
      offsetY,
      svgH,
      omissions,
    })
  }

  const playheadX = computePlayheadXForScale(
    input.gutterWidth,
    Math.max(80, input.hostW - input.gutterWidth),
    input.openingHeaderUnits,
    maxPlanScale
  )

  return {
    durationSec: safeDuration,
    hostW: input.hostW,
    hostH: input.hostH,
    topPadPx: input.topPadPx,
    bottomPadPx: input.bottomPadPx,
    playheadX,
    staffCount,
    staffGeoms: input.staffGeoms,
    origWorldTopY: input.origWorldTopY,
    origWorldBottomY: input.origWorldBottomY,
    inkEnvelopes: input.inkEnvelopes,
    staffToGroupIdx: input.activityIndex.staffToGroupIdx,
    shots,
    authored: hasAuthored,
  }
}

/**
 * Pure, stateless random-access sampler for `DirectedPresentationPlan`.
 * Within the body of every shot, returns exact pre-resolved constant geometry (zero jitter).
 * Across a transition window, evaluates a smooth staggered or anchored quintic ease strictly
 * clamped to ink bounds so zero notation ever clips.
 */
export function sampleDirectedPresentation(
  plan: DirectedPresentationPlan,
  timeSec: number
): SampledDirectedFrame {
  const t = clamp(Number.isFinite(timeSec) ? timeSec : 0, 0, plan.durationSec)
  const shots = plan.shots
  if (shots.length === 0) {
    const weights = new Float32Array(plan.staffCount).fill(1)
    const layout = computeCompactedVerticalLayout(
      plan.staffGeoms,
      plan.origWorldTopY,
      plan.origWorldBottomY,
      weights,
      plan.inkEnvelopes,
      plan.staffToGroupIdx
    )
    const availH = Math.max(1, plan.hostH - plan.topPadPx - plan.bottomPadPx)
    const scale = quantizeScaleFloor(availH / computeLayoutRequiredWorldH(layout))
    return {
      weights,
      layout,
      scale,
      offsetY: computeCenteredOffsetY(layout, scale, plan.hostH, plan.topPadPx, plan.bottomPadPx),
      svgH: plan.hostH,
      playheadX: plan.playheadX,
      omissions: [],
      activeShotId: 'fallback',
      intent: 'overview',
      inTransition: false,
    }
  }

  // Binary search for the latest shot whose `transitionStartSec <= t`
  let lo = 0
  let hi = shots.length - 1
  let idx = 0
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (shots[mid].transitionStartSec <= t) {
      idx = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }

  const shot = shots[idx]
  // Stationary body of shot (exact constant geometry!)
  if (
    idx === 0 ||
    shot.transitionKind === 'none' ||
    shot.transitionEndSec <= shot.transitionStartSec + 1e-6 ||
    t >= shot.transitionEndSec
  ) {
    return {
      weights: shot.weights,
      layout: shot.layout,
      scale: shot.scale,
      offsetY: shot.offsetY,
      svgH: shot.svgH,
      playheadX: plan.playheadX,
      omissions: shot.omissions,
      activeShotId: shot.id,
      intent: shot.intent,
      inTransition: false,
    }
  }

  // Active transition from shots[idx - 1] -> shots[idx]:
  // 3-phase decoupled choreography so exiting staves dissolve cleanly IN PLACE before space collapses,
  // retained staves glide smoothly into their new anchored positions, and entering staves materialize
  // IN PLACE after room has opened (zero upward-pulling ghost staves or overlapping notation).
  const prev = shots[idx - 1]
  const u = clamp(
    (t - shot.transitionStartSec) / (shot.transitionEndSec - shot.transitionStartSec),
    0,
    1
  )
  const layoutEase = smootherstep((u - 0.14) / 0.72)
  const outOpacity = 1 - smootherstep(u / 0.34)
  const inOpacity = smootherstep((u - 0.66) / 0.34)

  const weights = new Float32Array(plan.staffCount)
  const opacities = new Float32Array(plan.staffCount)
  for (let s = 0; s < plan.staffCount; s++) {
    const a = prev.weights[s]
    const b = shot.weights[s]
    weights[s] = a + (b - a) * layoutEase
    if (a > b) {
      opacities[s] = outOpacity
    } else if (b > a) {
      opacities[s] = inOpacity
    } else {
      opacities[s] = a
    }
  }

  const layout = computeCompactedVerticalLayout(
    plan.staffGeoms,
    plan.origWorldTopY,
    plan.origWorldBottomY,
    weights,
    plan.inkEnvelopes,
    plan.staffToGroupIdx,
    opacities
  )

  const availH = Math.max(1, plan.hostH - plan.topPadPx - plan.bottomPadPx)
  const reqWorldH = computeLayoutRequiredWorldH(layout)
  const interpScale = prev.scale + (shot.scale - prev.scale) * layoutEase
  const maxSafeScale = quantizeScaleFloor(availH / reqWorldH)
  const scale = Math.max(0.001, Math.min(interpScale, maxSafeScale))

  const desiredOffsetY = prev.offsetY + (shot.offsetY - prev.offsetY) * layoutEase
  const offsetY = clampOffsetYToInkBounds(
    desiredOffsetY,
    layout,
    scale,
    plan.hostH,
    plan.topPadPx,
    plan.bottomPadPx
  )

  // Quietly crossfade omission markers in lockstep with outgoing/incoming stave opacity phases
  const omissions: OmittedStaffGap[] = []
  if (outOpacity > 0.02) {
    for (const g of prev.omissions) {
      omissions.push({ ...g, opacity: g.opacity * outOpacity })
    }
  }
  if (inOpacity > 0.02) {
    for (const g of shot.omissions) {
      omissions.push({ ...g, opacity: g.opacity * inOpacity })
    }
  }

  return {
    weights,
    layout,
    scale,
    offsetY,
    svgH: plan.hostH,
    playheadX: plan.playheadX,
    omissions,
    activeShotId: u < 0.5 ? prev.id : shot.id,
    intent: u < 0.5 ? prev.intent : shot.intent,
    inTransition: true,
  }
}
