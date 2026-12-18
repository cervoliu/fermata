import {
  barBeatToTick,
  measureEndTick,
  measureTicks,
  minMeasureOf,
  ticksPerBeat,
  tickToBarBeat,
  totalMovementTicks,
} from './tickMapper'
import type {
  BeatMapEvent,
  FormSection,
  FormSubSection,
  MeasureSegment,
  MeterSpec,
} from './types'

export interface CompiledSegment {
  readonly index: number
  readonly startM: number
  readonly endM: number
  readonly scoreTickStart: number
  readonly scoreTickEnd: number
  readonly perfTickStart: number
  readonly perfTickEnd: number
}

export interface PerformanceTimeline {
  readonly isIdentity: boolean
  readonly segments: readonly CompiledSegment[]
  readonly totalPerfTicks: number
  readonly totalScoreTicks: number
}

export interface ResolvedScorePosition {
  readonly perfTick: number
  readonly scoreTick: number
  readonly m: number
  readonly beat: number
  readonly beatProgress: number
  readonly segmentIndex: number
  /** 1-indexed visit count of Urtext measure `m` at this segment */
  readonly passIndex: number
  /** True at or past the terminal end of the performance timeline. */
  readonly isTerminal: boolean
}

export function coalesceMeasureSegments(
  segments: readonly MeasureSegment[]
): MeasureSegment[] {
  const out: MeasureSegment[] = []
  for (const [startM, endM] of segments) {
    if (endM < startM) continue
    const prev = out[out.length - 1]
    if (prev && prev[1] + 1 === startM) {
      out[out.length - 1] = [prev[0], endM]
    } else {
      out.push([startM, endM])
    }
  }
  return out
}

export function isValidMeasureSegments(
  segments: unknown,
  meter: MeterSpec
): segments is MeasureSegment[] {
  if (!Array.isArray(segments) || segments.length === 0) return false
  const minM = minMeasureOf(meter)
  const maxM = meter.totalMeasures
  for (const item of segments) {
    if (!Array.isArray(item) || item.length !== 2) return false
    const [a, b] = item
    if (
      !Number.isInteger(a) ||
      !Number.isInteger(b) ||
      a > b ||
      a < minM ||
      b > maxM
    ) {
      return false
    }
  }
  return true
}

export function buildPerformanceTimeline(
  meter: MeterSpec,
  rawSegments?: readonly MeasureSegment[]
): PerformanceTimeline {
  const minM = minMeasureOf(meter)
  const maxM = meter.totalMeasures
  const totalScoreTicks = totalMovementTicks(meter)

  if (rawSegments !== undefined && !isValidMeasureSegments(rawSegments, meter)) {
    throw new Error(
      `Invalid performance segments for canonical range [${minM}, ${maxM}]`
    )
  }

  const effectiveRaw: readonly MeasureSegment[] =
    rawSegments !== undefined ? coalesceMeasureSegments(rawSegments) : [[minM, maxM]]

  const isIdentity =
    effectiveRaw.length === 1 &&
    effectiveRaw[0][0] === minM &&
    effectiveRaw[0][1] === maxM

  const compiled: CompiledSegment[] = []
  let perfCursor = 0
  for (let i = 0; i < effectiveRaw.length; i++) {
    const [startM, endM] = effectiveRaw[i]
    const scoreTickStart = barBeatToTick(startM, 1, meter)
    const scoreTickEnd = measureEndTick(endM, meter)
    const durTicks = scoreTickEnd - scoreTickStart
    compiled.push({
      index: i,
      startM,
      endM,
      scoreTickStart,
      scoreTickEnd,
      perfTickStart: perfCursor,
      perfTickEnd: perfCursor + durTicks,
    })
    perfCursor += durTicks
  }

  return {
    isIdentity,
    segments: compiled,
    totalPerfTicks: perfCursor,
    totalScoreTicks,
  }
}

export function countPassIndexForMeasure(
  timeline: PerformanceTimeline,
  segmentIndex: number,
  m: number
): number {
  let pass = 1
  const limit = Math.min(segmentIndex, timeline.segments.length - 1)
  for (let i = 0; i < limit; i++) {
    const s = timeline.segments[i]
    if (s.startM <= m && m <= s.endM) {
      pass++
    }
  }
  return pass
}

export function perfTickToScorePosition(
  perfTick: number,
  meter: MeterSpec,
  timeline: PerformanceTimeline
): ResolvedScorePosition {
  const maxPerf = timeline.totalPerfTicks
  const clamped = Math.max(0, Math.min(maxPerf, perfTick))

  const isTerminal = maxPerf > 0 && clamped >= maxPerf

  if (timeline.isIdentity) {
    const { m, beat, beatProgress } = tickToBarBeat(clamped, meter)
    return {
      perfTick: clamped,
      scoreTick: clamped,
      m,
      beat,
      beatProgress,
      segmentIndex: 0,
      passIndex: 1,
      isTerminal,
    }
  }

  const segs = timeline.segments
  const lastSeg = segs[segs.length - 1]
  if (isTerminal) {
    const endNum = Math.max(
      1,
      Math.ceil(measureTicks(lastSeg.endM, meter) / ticksPerBeat(meter, lastSeg.endM))
    )
    return {
      perfTick: maxPerf,
      scoreTick: lastSeg.scoreTickEnd,
      m: lastSeg.endM,
      beat: endNum,
      beatProgress: 1,
      segmentIndex: lastSeg.index,
      passIndex: countPassIndexForMeasure(timeline, lastSeg.index, lastSeg.endM),
      isTerminal: true,
    }
  }

  // Binary search for segment containing `clamped`
  let lo = 0
  let hi = segs.length - 1
  let seg = segs[0]
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const cand = segs[mid]
    if (clamped < cand.perfTickStart) {
      hi = mid - 1
    } else if (clamped >= cand.perfTickEnd) {
      lo = mid + 1
    } else {
      seg = cand
      break
    }
  }

  const delta = clamped - seg.perfTickStart
  const scoreTick = Math.min(seg.scoreTickEnd, seg.scoreTickStart + delta)
  const rawPos = tickToBarBeat(scoreTick, meter)
  const m = Math.max(seg.startM, Math.min(seg.endM, rawPos.m))
  const passIndex = countPassIndexForMeasure(timeline, seg.index, m)
  return {
    perfTick: clamped,
    scoreTick,
    m,
    beat: rawPos.beat,
    beatProgress: rawPos.beatProgress,
    segmentIndex: seg.index,
    passIndex,
    isTerminal: false,
  }
}

export function scoreTickToPerfTick(
  scoreTick: number,
  meter: MeterSpec,
  timeline: PerformanceTimeline,
  opts?: { preferredSegmentIndex?: number; preferredPassIndex?: number }
): number {
  const clampedScore = Math.max(0, Math.min(timeline.totalScoreTicks, scoreTick))
  if (timeline.isIdentity) return clampedScore

  const segs = timeline.segments
  const matches: CompiledSegment[] = []
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i]
    if (clampedScore >= s.scoreTickStart && clampedScore < s.scoreTickEnd) {
      matches.push(s)
    }
  }
  if (matches.length === 0) {
    const last = segs[segs.length - 1]
    if (clampedScore === last.scoreTickEnd) {
      return last.perfTickEnd
    }
  }

  if (matches.length > 0) {
    let chosen: CompiledSegment | undefined
    if (opts?.preferredSegmentIndex !== undefined) {
      chosen = matches.find((s) => s.index === opts.preferredSegmentIndex)
    }
    if (!chosen && opts?.preferredPassIndex !== undefined) {
      const mHere = tickToBarBeat(clampedScore, meter).m
      chosen = matches.find(
        (s) => countPassIndexForMeasure(timeline, s.index, mHere) === opts.preferredPassIndex
      )
    }
    if (!chosen && opts?.preferredSegmentIndex !== undefined) {
      const pref = opts.preferredSegmentIndex
      chosen = matches.reduce((best, cur) =>
        Math.abs(cur.index - pref) < Math.abs(best.index - pref) ? cur : best
      )
    }
    const target = chosen ?? matches[0]
    return target.perfTickStart + (clampedScore - target.scoreTickStart)
  }

  // Skipped-bar fallback (e.g. clicking 1st-ending m.71 on a repeat-skipped recording):
  // snap cleanly to the first segment starting after `clampedScore`, else the preceding segment end.
  const nextSeg = segs.find((s) => s.scoreTickStart >= clampedScore)
  if (nextSeg) return nextSeg.perfTickStart
  const prevSeg = [...segs].reverse().find((s) => s.scoreTickEnd <= clampedScore)
  return prevSeg ? prevSeg.perfTickEnd : 0
}

const PASS_CIRCLED = ['', '①', '②', '③', '④', '⑤']
export function formatPassBadge(passIndex: number): string {
  if (passIndex <= 1) return ''
  return PASS_CIRCLED[passIndex] ?? `(${passIndex})`
}

export interface ProjectedFormSubSection extends FormSubSection {
  readonly segmentIndex: number
}

export interface ProjectedFormSection extends Omit<FormSection, 'subs'> {
  readonly segmentIndex: number
  readonly passIndex: number
  readonly subs: ProjectedFormSubSection[]
}

/**
 * Clip an Urtext inclusive measure span `[mStart, mEnd]` onto a compiled performance segment
 * and return its projected performance-tick range (or null when disjoint).
 */
export function clipMeasureSpanToSegment(
  mStart: number,
  mEnd: number,
  seg: CompiledSegment,
  meter: MeterSpec
): { mStart: number; mEnd: number; tickStart: number; tickEnd: number } | null {
  const cStart = Math.max(seg.startM, mStart)
  const cEnd = Math.min(seg.endM, mEnd)
  if (cStart > cEnd) return null
  const scoreStart = barBeatToTick(cStart, 1, meter)
  const scoreEnd = measureEndTick(cEnd, meter)
  return {
    mStart: cStart,
    mEnd: cEnd,
    tickStart: seg.perfTickStart + (scoreStart - seg.scoreTickStart),
    tickEnd: seg.perfTickStart + (scoreEnd - seg.scoreTickStart),
  }
}

/**
 * Project Urtext FormSections onto monotonic performance timeline ticks.
 * Coalesces contiguous same-section slices across forward skips (e.g. skipped 1st ending),
 * and labels repeated occurrences with quiet pass suffixes (`①`, `②`).
 */
export function projectFormToPerformance(
  sections: readonly FormSection[],
  timeline: PerformanceTimeline,
  meter: MeterSpec
): ProjectedFormSection[] {
  if (timeline.isIdentity) {
    return sections.map((sec) => ({
      ...sec,
      segmentIndex: 0,
      passIndex: 1,
      subs: sec.subs.map((sub) => ({ ...sub, segmentIndex: 0 })),
    }))
  }

  interface DraftSection {
    urtext: FormSection
    segmentIndex: number
    mStart: number
    mEnd: number
    tickStart: number
    tickEnd: number
    subs: ProjectedFormSubSection[]
  }

  const drafts: DraftSection[] = []

  for (let sIdx = 0; sIdx < timeline.segments.length; sIdx++) {
    const seg = timeline.segments[sIdx]
    const prevSeg = sIdx > 0 ? timeline.segments[sIdx - 1] : null
    const isForwardSkipFromPrev = prevSeg !== null && seg.startM > prevSeg.endM

    for (const sec of sections) {
      const clippedSec = clipMeasureSpanToSegment(sec.mStart, sec.mEnd, seg, meter)
      if (!clippedSec) continue

      const projectedSubs: ProjectedFormSubSection[] = []
      for (const sub of sec.subs) {
        const clippedSub = clipMeasureSpanToSegment(
          Math.max(clippedSec.mStart, sub.mStart),
          Math.min(clippedSec.mEnd, sub.mEnd),
          seg,
          meter
        )
        if (!clippedSub) continue
        projectedSubs.push({
          ...sub,
          id: `${sub.id}@${sIdx}`,
          segmentIndex: sIdx,
          ...clippedSub,
        })
      }

      const prevDraft = drafts.length > 0 ? drafts[drafts.length - 1] : null
      if (isForwardSkipFromPrev && prevDraft && prevDraft.urtext.id === sec.id) {
        prevDraft.mEnd = clippedSec.mEnd
        prevDraft.tickEnd = clippedSec.tickEnd
        prevDraft.subs.push(...projectedSubs)
      } else {
        drafts.push({
          urtext: sec,
          segmentIndex: sIdx,
          ...clippedSec,
          subs: projectedSubs,
        })
      }
    }
  }

  const totalCountById = new Map<string, number>()
  for (const d of drafts) {
    totalCountById.set(d.urtext.id, (totalCountById.get(d.urtext.id) ?? 0) + 1)
  }
  const seenCountById = new Map<string, number>()

  return drafts.map((d) => {
    const pass = (seenCountById.get(d.urtext.id) ?? 0) + 1
    seenCountById.set(d.urtext.id, pass)
    const repeated = (totalCountById.get(d.urtext.id) ?? 1) > 1
    const suffix = repeated ? ` ${PASS_CIRCLED[pass] ?? `(${pass})`}` : ''
    return {
      ...d.urtext,
      id: repeated ? `${d.urtext.id}@${pass}` : d.urtext.id,
      label: `${d.urtext.label}${suffix}`,
      shortLabel: `${d.urtext.shortLabel}${suffix}`,
      mStart: d.mStart,
      mEnd: d.mEnd,
      tickStart: d.tickStart,
      tickEnd: d.tickEnd,
      subs: d.subs,
      segmentIndex: d.segmentIndex,
      passIndex: pass,
    }
  })
}

/**
 * Project Urtext BeatMapEvents onto monotonic performance timeline ticks.
 */
export function projectBeatmapToPerformance(
  events: readonly BeatMapEvent[],
  timeline: PerformanceTimeline,
  meter: MeterSpec
): BeatMapEvent[] {
  if (timeline.isIdentity) return [...events]

  const out: BeatMapEvent[] = []
  for (const seg of timeline.segments) {
    for (const ev of events) {
      const clipped = clipMeasureSpanToSegment(ev.mStart, ev.mEnd, seg, meter)
      if (!clipped) continue
      out.push({ ...ev, ...clipped })
    }
  }
  return out
}
