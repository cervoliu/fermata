import {
  clipMeasureSpanToSegment,
  type PerformanceTimeline,
} from '../../core/performanceTimeline'
import { tickToTime } from '../../core/tickMapper'
import type {
  AlignmentPoint,
  CommentaryEntry,
  CommentaryLevel,
  MeterSpec,
  MotifDef,
} from '../../core/types'

export const COMMENTARY_AUTOHIDE_SEC_MIN = 6
export const COMMENTARY_AUTOHIDE_SEC_MAX = 30
const COMMENTARY_AUTOHIDE_AUTO_MIN_SEC = 8
const COMMENTARY_AUTOHIDE_AUTO_MAX_SEC = 22
export const COMMENTARY_AUTOHIDE_FADE_IN_SEC = 0.35
export const COMMENTARY_AUTOHIDE_FADE_OUT_SEC = 1.8
const COMMENTARY_AUTOHIDE_MIN_GAP_SEC = 3.0

interface CommentaryOccurrence {
  readonly key: string
  readonly entryIndex: number
  readonly entry: CommentaryEntry
  readonly segmentIndex: number
  readonly passIndex: number
  readonly perfTickStart: number
  readonly perfTickEnd: number
  readonly startSec: number
  readonly endSec: number
  readonly holdSec: number
  readonly shouldHide: boolean
  readonly prevWasHidden: boolean
}

type CommentaryVisibilityPhase = 'fading-in' | 'visible' | 'fading-out' | 'hidden'

interface CommentarySample {
  readonly occurrenceIndex: number
  readonly occurrence: CommentaryOccurrence
  /** Smooth visual visibility in [0, 1]. */
  readonly visibility: number
  readonly phase: CommentaryVisibilityPhase
  readonly elapsedSec: number
}

const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g
const LATIN_WORD_RE = /[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g

function countReadingUnits(text: string): { cjkChars: number; latinWords: number } {
  if (!text) return { cjkChars: 0, latinWords: 0 }
  const cjkMatches = text.match(CJK_CHAR_RE)
  const latinMatches = text.match(LATIN_WORD_RE)
  return {
    cjkChars: cjkMatches ? cjkMatches.length : 0,
    latinWords: latinMatches ? latinMatches.length : 0,
  }
}

/**
 * Estimate a comfortable reading-while-listening hold duration (seconds) for a commentary card.
 * Accounts for CJK characters, English/Latin words, active motif items, and gaze-shift buffer.
 */
export function estimateCommentaryReadSec(
  entry: CommentaryEntry,
  level: CommentaryLevel,
  motifs: readonly MotifDef[]
): number {
  const content = level === 'beginner' ? entry.beginner : entry.advanced
  const primaryText = `${content.title ?? ''} ${content.body ?? ''}`
  const { cjkChars, latinWords } = countReadingUnits(primaryText)

  const activeMotifs = motifs.filter((m) => entry.motifIds.includes(m.id))
  const motifBonusSec = activeMotifs.length * 1.2

  // Comfortable reading-while-listening pace: ~6 CJK chars/s or ~3.2 English words/s + 3s gaze buffer
  const rawSec = 3.0 + cjkChars / 6.0 + latinWords / 3.2 + motifBonusSec
  const clamped = Math.max(
    COMMENTARY_AUTOHIDE_AUTO_MIN_SEC,
    Math.min(COMMENTARY_AUTOHIDE_AUTO_MAX_SEC, rawSec)
  )
  return Number(clamped.toFixed(2))
}

function smoothstep01(t: number): number {
  const x = Math.max(0, Math.min(1, t))
  return x * x * (3 - 2 * x)
}

/** Flatter at both ends than smoothstep: the fade-out eases away instead of starting with a drop. */
function smootherstep01(t: number): number {
  const x = Math.max(0, Math.min(1, t))
  return x * x * x * (x * (6 * x - 15) + 10)
}

interface BuildCommentaryScheduleParams {
  readonly entries: readonly CommentaryEntry[]
  readonly timeline: PerformanceTimeline
  readonly meter: MeterSpec
  readonly alignment: readonly AlignmentPoint[]
  readonly globalDelayMs: number
  readonly motifs: readonly MotifDef[]
  readonly level: CommentaryLevel
  /** Fixed hold duration in seconds, or `null` for automatic text-length estimation. */
  readonly fixedHoldSec: number | null
}

/**
 * Project Urtext commentary entries onto the active recording's monotonic performance timeline
 * and compute deterministic per-occurrence show/hide windows in audio seconds.
 */
export function buildCommentarySchedule(
  params: BuildCommentaryScheduleParams
): CommentaryOccurrence[] {
  const { entries, timeline, meter, alignment, globalDelayMs, motifs, level, fixedHoldSec } = params
  if (entries.length === 0) return []

  interface DraftOccurrence {
    entryIndex: number
    entry: CommentaryEntry
    segmentIndex: number
    perfTickStart: number
    perfTickEnd: number
  }

  const drafts: DraftOccurrence[] = []

  if (timeline.isIdentity) {
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]
      const seg = timeline.segments[0]
      if (!seg) continue
      const clipped = clipMeasureSpanToSegment(entry.mStart, entry.mEnd, seg, meter)
      if (!clipped) continue
      drafts.push({
        entryIndex: i,
        entry,
        segmentIndex: 0,
        perfTickStart: clipped.tickStart,
        perfTickEnd: clipped.tickEnd,
      })
    }
  } else {
    for (let sIdx = 0; sIdx < timeline.segments.length; sIdx++) {
      const seg = timeline.segments[sIdx]
      const prevSeg = sIdx > 0 ? timeline.segments[sIdx - 1] : null
      const isForwardSkipFromPrev = prevSeg !== null && seg.startM > prevSeg.endM

      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]
        const clipped = clipMeasureSpanToSegment(entry.mStart, entry.mEnd, seg, meter)
        if (!clipped) continue
        const prevDraft = drafts.length > 0 ? drafts[drafts.length - 1] : null
        if (isForwardSkipFromPrev && prevDraft && prevDraft.entryIndex === i) {
          prevDraft.perfTickEnd = clipped.tickEnd
        } else {
          drafts.push({
            entryIndex: i,
            entry,
            segmentIndex: sIdx,
            perfTickStart: clipped.tickStart,
            perfTickEnd: clipped.tickEnd,
          })
        }
      }
    }
  }

  drafts.sort((a, b) => a.perfTickStart - b.perfTickStart || a.entryIndex - b.entryIndex)

  const delaySec = (globalDelayMs || 0) / 1000
  const alignPts = alignment as AlignmentPoint[]
  const seenByEntry = new Map<number, number>()
  const occurrences: CommentaryOccurrence[] = []

  for (let i = 0; i < drafts.length; i++) {
    const d = drafts[i]
    const passIndex = (seenByEntry.get(d.entryIndex) ?? 0) + 1
    seenByEntry.set(d.entryIndex, passIndex)

    const startSec =
      alignPts.length > 0 ? Math.max(0, tickToTime(d.perfTickStart, alignPts) - delaySec) : 0
    const endSec =
      alignPts.length > 0
        ? Math.max(startSec, tickToTime(d.perfTickEnd, alignPts) - delaySec)
        : startSec
    const spanSec = endSec - startSec

    const holdSec =
      fixedHoldSec !== null && Number.isFinite(fixedHoldSec)
        ? Math.max(COMMENTARY_AUTOHIDE_SEC_MIN, Math.min(COMMENTARY_AUTOHIDE_SEC_MAX, fixedHoldSec))
        : estimateCommentaryReadSec(d.entry, level, motifs)

    // Anti-flicker hysteresis: never hide if the next commentary switch arrives within MIN_GAP_SEC
    const shouldHide =
      spanSec > holdSec + COMMENTARY_AUTOHIDE_FADE_OUT_SEC + COMMENTARY_AUTOHIDE_MIN_GAP_SEC
    const prevWasHidden = i > 0 ? occurrences[i - 1].shouldHide : false

    occurrences.push({
      key: `${d.entry.id}@${passIndex}`,
      entryIndex: d.entryIndex,
      entry: d.entry,
      segmentIndex: d.segmentIndex,
      passIndex,
      perfTickStart: d.perfTickStart,
      perfTickEnd: d.perfTickEnd,
      startSec,
      endSec,
      holdSec,
      shouldHide,
      prevWasHidden,
    })
  }

  return occurrences
}

/**
 * Deterministically resolve the active commentary occurrence and its smooth [0, 1] visibility
 * for any `(perfTick, timeSec)` frame. Safe for 60fps interactive playback, scrubbing, and export.
 */
export function sampleCommentaryAtFrame(
  schedule: readonly CommentaryOccurrence[],
  perfTick: number,
  timeSec: number,
  autoHideEnabled: boolean
): CommentarySample | null {
  if (schedule.length === 0) return null

  let idx = -1
  for (let i = 0; i < schedule.length; i++) {
    const occ = schedule[i]
    if (perfTick >= occ.perfTickStart && perfTick < occ.perfTickEnd) {
      idx = i
      break
    }
  }
  if (idx < 0) {
    if (perfTick < schedule[0].perfTickStart) {
      idx = 0
    } else {
      // Between disjoint gaps or at terminal end, anchor to the latest started occurrence
      idx = 0
      for (let i = 0; i < schedule.length; i++) {
        if (schedule[i].perfTickStart <= perfTick) {
          idx = i
        } else {
          break
        }
      }
    }
  }

  const occ = schedule[idx]
  const elapsedSec = timeSec - occ.startSec

  if (!autoHideEnabled || !occ.shouldHide) {
    if (autoHideEnabled && occ.prevWasHidden && elapsedSec >= 0 && elapsedSec < COMMENTARY_AUTOHIDE_FADE_IN_SEC) {
      const vis = smoothstep01(elapsedSec / COMMENTARY_AUTOHIDE_FADE_IN_SEC)
      return {
        occurrenceIndex: idx,
        occurrence: occ,
        visibility: vis,
        phase: 'fading-in',
        elapsedSec,
      }
    }
    return {
      occurrenceIndex: idx,
      occurrence: occ,
      visibility: 1,
      phase: 'visible',
      elapsedSec,
    }
  }

  if (elapsedSec < 0) {
    return {
      occurrenceIndex: idx,
      occurrence: occ,
      visibility: 1,
      phase: 'visible',
      elapsedSec,
    }
  }

  if (occ.prevWasHidden && elapsedSec < COMMENTARY_AUTOHIDE_FADE_IN_SEC) {
    const vis = smoothstep01(elapsedSec / COMMENTARY_AUTOHIDE_FADE_IN_SEC)
    return {
      occurrenceIndex: idx,
      occurrence: occ,
      visibility: vis,
      phase: 'fading-in',
      elapsedSec,
    }
  }

  if (elapsedSec <= occ.holdSec) {
    return {
      occurrenceIndex: idx,
      occurrence: occ,
      visibility: 1,
      phase: 'visible',
      elapsedSec,
    }
  }

  const fadeOutEnd = occ.holdSec + COMMENTARY_AUTOHIDE_FADE_OUT_SEC
  if (elapsedSec < fadeOutEnd) {
    const vis = 1 - smootherstep01((elapsedSec - occ.holdSec) / COMMENTARY_AUTOHIDE_FADE_OUT_SEC)
    return {
      occurrenceIndex: idx,
      occurrence: occ,
      visibility: vis,
      phase: 'fading-out',
      elapsedSec,
    }
  }

  return {
    occurrenceIndex: idx,
    occurrence: occ,
    visibility: 0,
    phase: 'hidden',
    elapsedSec,
  }
}
