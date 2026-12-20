import type {
  AlignmentPoint,
  CommentaryEntry,
  InstrumentId,
  MeterSpec,
  MotifDef,
  OrchestralFamilyId,
  SemanticTarget,
  StaffRef,
} from '../../core/types'
import { barBeatToTick, tickToTime, ticksPerBeat, totalMovementTicks } from '../../core/tickMapper'
import { findOccurrenceAtPerfTick, type ContinuousScoreProjection, type ScoreOccurrence } from './continuousScoreProjection'
import type { StaffGeom } from './staffGutter'
import type { MeasureGeom } from './scrollCamera'
import type { PartStaffMap, SoundingStateEntry } from './timemapIndex'
import { resolveTargetStaffIndices } from './timemapIndex'
import type { MeasureInkTable, RigidBlock, StaffTopology } from './placementSolver'

/** 1-based General MIDI programs for true grand-staff instruments (matches pipeline/score_roster.py). */
export const GRAND_STAFF_MIDI_PROGRAMS = new Set<number>([
  1, 2, 3, 4, 5, 6, 7, 8, 9, 17, 18, 19, 20, 21, 22, 23, 24, 47,
])

const GRAND_STAFF_NAME_RE =
  /\b(harp|harfe|arpa|piano|pianoforte|klavier|organ|orgel|celest[ae]|harpsichord|cembalo|marimba|vibraphone|accordion)\b/i

const STAFF_REF_RE = /^([^#\s]+)(?:#([1-9][0-9]*))?$/

const STEP_TO_SEMITONE: Record<string, number> = {
  C: 0,
  D: 2,
  E: 4,
  F: 5,
  G: 7,
  A: 9,
  B: 11,
}

export interface PartRosterInfo {
  readonly partId: string
  readonly label: string
  readonly staffCount: number
  readonly topology: StaffTopology
  readonly midiProgram: number
  readonly instrumentSound: string
  readonly firstStaffIndex: number
}

export interface StaffIdentity {
  readonly flatIndex: number
  readonly partId: string
  readonly staffInPart: number // 1-based
  readonly ref: StaffRef // `P12` or `P12#2`
  readonly label: string
  readonly topology: StaffTopology
  readonly blockId: number
}

export interface ExtractedScoreRoster {
  readonly canonicalText: string
  readonly parts: readonly PartRosterInfo[]
  readonly staves: readonly StaffIdentity[]
  readonly blocks: readonly RigidBlock[]
  readonly staffToBlockIdx: Int32Array
  readonly partById: ReadonlyMap<string, PartRosterInfo>
  /** Unambiguous first dot-segment of MusicXML `instrument-sound` per rigid block, or `null`. */
  readonly familyByBlock: readonly (string | null)[]
}

export interface ProjectedCue {
  readonly id: string
  readonly kind: 'motif' | 'commentary'
  readonly seqStart: number
  readonly seqEnd: number
  readonly perfTickStart: number
  readonly perfTickEnd: number
  readonly weight: number
  /**
   * Independent per-instrument alternative sets of block IDs (`R1`, `R2`, ...).
   * A motif targeting `["horn", "cello"]` yields two separate sets so satisfying cello never satisfies horn.
   */
  readonly requirementBlockSets: readonly (readonly number[])[]
  /** Fallback family-level block IDs when no specific instrument target matched. */
  readonly familyBlockIds: readonly number[]
}

export interface NoteEventSummary {
  readonly onsetTick: number // 480-TPQ perfTick
  readonly durTicks: number
  readonly concertMidi: number | null // null for unpitched percussion
  readonly isUnpitched: boolean
}

export interface OccurrencePassageModel {
  readonly projection: ContinuousScoreProjection
  readonly occurrences: readonly ScoreOccurrence[]
  readonly measureGeoms: readonly MeasureGeom[]
  readonly staffGeoms: readonly StaffGeom[]
  readonly inkTable: MeasureInkTable
  readonly roster: ExtractedScoreRoster
  readonly rosterHash: string
  readonly staffCount: number
  readonly blockCount: number
  readonly measureCount: number
  readonly durationSec: number
  /** Flat `[seq * staffCount + s]` fraction of measure duration sounding in [0, 1]. */
  readonly soundingFrac: Float32Array
  /** Flat `[seq * staffCount + s]` binary real-note sounding flag (0 | 1). */
  readonly soundingFlag: Uint8Array
  /** Flat `[seq * staffCount + s]` score-only melodic distinctiveness `q(seq, s)` in [0, 1]. */
  readonly melodicScore: Float32Array
  /** Flat `[seq * staffCount + s]` fraction of bar's sounding time spent as lowest concert pitch `L(t)`. */
  readonly lowerContourFrac: Float32Array
  /** Flat `[seq * staffCount + s]` fraction of bar's sounding time spent as highest concert pitch `H(t)`. */
  readonly upperContourFrac: Float32Array
  /** Flat `[seq * staffCount + s]` mean concert MIDI pitch (NaN if silent or unpitched). */
  readonly meanConcertMidi: Float32Array
  /** Flat `[seq * staffCount + s]` binary unpitched flag (1 if only unpitched percussion notes in bar). */
  readonly unpitchedFlag: Uint8Array
  /** Flat `[seq * staffCount + s]` earliest performed onset tick in bar (`-1` if silent). */
  readonly firstOnsetTick: Int32Array
  /** Flat `[seq * staffCount + s]` latest performed release tick in bar (`-1` if silent). */
  readonly lastOffTick: Int32Array
  /** Flat `[seq * staffCount + s]` merged sorted sounding intervals `[onsetTick, offTick]` per bar/staff. */
  readonly soundingIntervals: readonly (readonly (readonly [number, number])[])[]
  /** Exact latest release tick of `staffIdx` for any note sounding inside `[startPerfTick, endPerfTick)`. */
  readonly latestReleaseInInterval: (
    staffIdx: number,
    startPerfTick: number,
    endPerfTick: number
  ) => number | null
  /** Exact earliest onset tick of `staffIdx` for any note sounding inside `[startPerfTick, endPerfTick)`. */
  readonly earliestAttackInInterval: (
    staffIdx: number,
    startPerfTick: number,
    endPerfTick: number
  ) => number | null
  /** True iff no staff sounds within `[boundarySec - beforeSec, boundarySec + afterSec]`. */
  readonly hasSilenceAround: (
    boundaryPerfTick: number,
    beforeSec: number,
    afterSec: number
  ) => boolean
  /** Per `(seq, staff)` onset-aligned concert pitch-class keys (`qOnset * 16 + pc`) for doubling Dice. */
  readonly concertOnsetPcs: readonly (readonly number[])[]
  /** Per `(seq, staff)` signed melodic interval contour keys (`qOnset * 64 + clampedDelta`) for doubling fallback. */
  readonly intervalContours: readonly (readonly number[])[]
  /** Projected motif & commentary cues over performance occurrences. */
  readonly cues: readonly ProjectedCue[]
  /** Exact performance-tick to audio-seconds mapping (with globalDelayMs applied). */
  readonly secAtPerfTick: (perfTick: number) => number
  /** Exact sounding mask over a half-open performance tick interval `[startPerfTick, endPerfTick)`. */
  readonly soundingMaskForPerfInterval: (startPerfTick: number, endPerfTick: number) => Uint8Array
  /** Resolve a v2 canonical StaffRef (`P12` or `P12#k`) to block IDs, or null if invalid. */
  readonly resolveStaffRefToBlocks: (ref: StaffRef) => readonly number[] | null
}

export interface BuildOccurrencePassageModelInput {
  readonly projection: ContinuousScoreProjection
  readonly staffGeoms: readonly StaffGeom[]
  readonly measureGeoms: readonly MeasureGeom[]
  readonly inkTable: MeasureInkTable
  readonly alignment: readonly AlignmentPoint[]
  readonly durationSec: number
  readonly globalDelayMs: number
  readonly meter: MeterSpec
  /** Precomputed 16-hex SHA-256 of `roster.canonicalText` (matches Python `score_roster.py`). */
  readonly rosterHash?: string
  readonly partStaffMap?: PartStaffMap
  readonly motifs?: readonly MotifDef[]
  readonly motifStaffRosterHash?: string
  readonly commentary?: readonly CommentaryEntry[]
  readonly soundingStates?: readonly SoundingStateEntry[]
  readonly noteToStaffIdx?: ReadonlyMap<string, number>
  /** Optional synthetic activity fallback when `projection.musicXml` is empty in unit tests. */
  readonly fallbackMeasureActivity?: readonly Uint8Array[]
}

const clamp = (v: number, lo: number, hi: number): number => (v <= lo ? lo : v >= hi ? hi : v)
const normalizeWs = (s: string): string => s.trim().replace(/\s+/g, ' ')

function childText(parent: Element | null, tagName: string): string {
  if (!parent) return ''
  for (let i = 0; i < parent.children.length; i++) {
    const ch = parent.children[i]
    if (ch.localName === tagName) return ch.textContent ?? ''
  }
  return ''
}

function findDirectChild(parent: Element | null, tagName: string): Element | null {
  if (!parent) return null
  for (let i = 0; i < parent.children.length; i++) {
    const ch = parent.children[i]
    if (ch.localName === tagName) return ch
  }
  return null
}

function parseScorePartwiseDoc(musicXml: string): Document | null {
  if (!musicXml || typeof DOMParser === 'undefined') return null
  try {
    const parsed = new DOMParser().parseFromString(musicXml, 'application/xml')
    if (!parsed.querySelector('parsererror') && parsed.documentElement?.localName === 'score-partwise') {
      return parsed
    }
  } catch {
    return null
  }
  return null
}

function extractScoreRosterFromDoc(
  doc: Document | null,
  staffGeoms: readonly StaffGeom[] = []
): ExtractedScoreRoster {
  const parts: PartRosterInfo[] = []
  const staves: StaffIdentity[] = []
  const blocks: RigidBlock[] = []
  const familyByBlock: Array<string | null> = []
  const partById = new Map<string, PartRosterInfo>()
  const canonicalLines: string[] = []

  if (doc) {
    const partElsById = new Map<string, Element>()
    const root = doc.documentElement
    for (let i = 0; i < root.children.length; i++) {
      const el = root.children[i]
      if (el.localName === 'part') {
        const pid = (el.getAttribute('id') ?? '').trim()
        if (pid) partElsById.set(pid, el)
      }
    }

    const partList = findDirectChild(root, 'part-list')
    let flatIdx = 0
    if (partList) {
      for (let i = 0; i < partList.children.length; i++) {
        const sp = partList.children[i]
        if (sp.localName !== 'score-part') continue
        const pid = (sp.getAttribute('id') ?? '').trim()
        if (!pid) continue

        const label = normalizeWs(childText(sp, 'part-name'))
        const scoreInst = findDirectChild(sp, 'score-instrument')
        const instName = normalizeWs(childText(scoreInst, 'instrument-name'))
        const instSound = normalizeWs(childText(scoreInst, 'instrument-sound')).toLowerCase()

        // Collect all <score-instrument>/<instrument-sound> family prefixes for this part.
        // Only assign an automatic family when every declaration agrees (no guessing from labels).
        const soundFamilies = new Set<string>()
        for (let si = 0; si < sp.children.length; si++) {
          const ch = sp.children[si]
          if (ch.localName !== 'score-instrument') continue
          const rawSound = normalizeWs(childText(ch, 'instrument-sound')).toLowerCase()
          const prefix = rawSound.split('.')[0]?.trim()
          if (prefix) soundFamilies.add(prefix)
        }
        const partFamily = soundFamilies.size === 1 ? Array.from(soundFamilies)[0] : null

        const midiInst = findDirectChild(sp, 'midi-instrument')
        const mpRaw = Number.parseInt(childText(midiInst, 'midi-program').trim(), 10)
        const midiProgram = Number.isFinite(mpRaw) && mpRaw > 0 ? mpRaw : 0

        let staffCount = 1
        const pEl = partElsById.get(pid)
        if (pEl) {
          for (let m = 0; m < pEl.children.length; m++) {
            const mEl = pEl.children[m]
            if (mEl.localName !== 'measure') continue
            for (let c = 0; c < mEl.children.length; c++) {
              const aEl = mEl.children[c]
              if (aEl.localName !== 'attributes') continue
              const stVal = Number.parseInt(childText(aEl, 'staves').trim(), 10)
              if (Number.isFinite(stVal) && stVal > staffCount) staffCount = stVal
            }
          }
        }

        const isGrand =
          staffCount > 1 &&
          (GRAND_STAFF_MIDI_PROGRAMS.has(midiProgram) ||
            GRAND_STAFF_NAME_RE.test(`${label} ${instName} ${instSound}`))
        const topology: StaffTopology = isGrand ? 'grand' : staffCount > 1 ? 'divisi' : 'single'

        const pInfo: PartRosterInfo = {
          partId: pid,
          label,
          staffCount,
          topology,
          midiProgram,
          instrumentSound: instSound,
          firstStaffIndex: flatIdx,
        }
        parts.push(pInfo)
        partById.set(pid, pInfo)

        const idTag = instSound || (midiProgram > 0 ? '' : (label || instName).toLowerCase())
        canonicalLines.push(`${pid}:${staffCount}:${topology}:${midiProgram}:${idTag}`)

        if (topology === 'grand') {
          const blockId = blocks.length
          blocks.push({
            id: blockId,
            startStaff: flatIdx,
            endStaff: flatIdx + staffCount - 1,
            topology: 'grand',
            partId: pid,
            canonicalRef: pid,
          })
          familyByBlock.push(partFamily)
          for (let k = 1; k <= staffCount; k++) {
            const sgLabel = staffGeoms[flatIdx]?.label ?? `${label} (${k})`
            staves.push({
              flatIndex: flatIdx,
              partId: pid,
              staffInPart: k,
              ref: `${pid}#${k}`,
              label: sgLabel,
              topology: 'grand',
              blockId,
            })
            flatIdx++
          }
        } else {
          for (let k = 1; k <= staffCount; k++) {
            const blockId = blocks.length
            const ref = staffCount === 1 ? pid : `${pid}#${k}`
            blocks.push({
              id: blockId,
              startStaff: flatIdx,
              endStaff: flatIdx,
              topology,
              partId: pid,
              canonicalRef: ref,
            })
            familyByBlock.push(partFamily)
            const sgLabel = staffGeoms[flatIdx]?.label ?? (staffCount === 1 ? label : `${label} (${k})`)
            staves.push({
              flatIndex: flatIdx,
              partId: pid,
              staffInPart: k,
              ref,
              label: sgLabel,
              topology,
              blockId,
            })
            flatIdx++
          }
        }
      }
    }
  }

  // Fallback when MusicXML is absent or staffGeoms count differs (synthetic tests)
  if (staffGeoms.length > 0 && staves.length !== staffGeoms.length) {
    parts.length = 0
    staves.length = 0
    blocks.length = 0
    familyByBlock.length = 0
    partById.clear()
    canonicalLines.length = 0
    for (let s = 0; s < staffGeoms.length; s++) {
      const pid = `P${s + 1}`
      const label = staffGeoms[s].label
      const pInfo: PartRosterInfo = {
        partId: pid,
        label,
        staffCount: 1,
        topology: 'single',
        midiProgram: 0,
        instrumentSound: '',
        firstStaffIndex: s,
      }
      parts.push(pInfo)
      partById.set(pid, pInfo)
      blocks.push({
        id: s,
        startStaff: s,
        endStaff: s,
        topology: 'single',
        partId: pid,
        canonicalRef: pid,
      })
      familyByBlock.push(null)
      staves.push({
        flatIndex: s,
        partId: pid,
        staffInPart: 1,
        ref: pid,
        label,
        topology: 'single',
        blockId: s,
      })
      canonicalLines.push(`${pid}:1:single:0:${label.toLowerCase()}`)
    }
  }

  // Only emit distinct families when >= 2 families are declared across the ensemble
  const distinctFamilies = new Set(familyByBlock.filter((f): f is string => f !== null))
  if (distinctFamilies.size < 2) {
    familyByBlock.fill(null)
  }

  const staffToBlockIdx = new Int32Array(staves.length)
  for (let s = 0; s < staves.length; s++) {
    staffToBlockIdx[s] = staves[s].blockId
  }

  return {
    canonicalText: canonicalLines.join('\n'),
    parts,
    staves,
    blocks,
    staffToBlockIdx,
    partById,
    familyByBlock,
  }
}

/**
 * Extract ordered parts, flat staff identities, rigid grand-staff blocks, and canonical hash input
 * from MusicXML, matching `pipeline/score_roster.py` identically.
 */
export function extractScoreRosterFromXml(
  musicXml: string,
  staffGeoms: readonly StaffGeom[] = []
): ExtractedScoreRoster {
  return extractScoreRosterFromDoc(parseScorePartwiseDoc(musicXml), staffGeoms)
}

/**
 * Resolve a v2 canonical StaffRef (`P12` or `P12#k`) against an extracted roster.
 */
export function resolveStaffRefToBlockIds(
  ref: StaffRef,
  roster: ExtractedScoreRoster
): readonly number[] | null {
  const m = STAFF_REF_RE.exec(ref)
  if (!m) return null
  const partId = m[1]
  const staffStr = m[2]
  const pInfo = roster.partById.get(partId)
  if (!pInfo) return null

  if (pInfo.topology === 'grand') {
    if (staffStr !== undefined) return null
    return [roster.staffToBlockIdx[pInfo.firstStaffIndex]]
  }
  if (pInfo.staffCount === 1) {
    if (staffStr !== undefined) return null
    return [roster.staffToBlockIdx[pInfo.firstStaffIndex]]
  }
  if (staffStr === undefined) {
    const out: number[] = []
    for (let k = 0; k < pInfo.staffCount; k++) {
      out.push(roster.staffToBlockIdx[pInfo.firstStaffIndex + k])
    }
    return out
  }
  const stNum = Number.parseInt(staffStr, 10)
  if (!Number.isFinite(stNum) || stNum < 1 || stNum > pInfo.staffCount) return null
  return [roster.staffToBlockIdx[pInfo.firstStaffIndex + (stNum - 1)]]
}

interface RawBarNote {
  readonly onsetTick: number // perfTick
  readonly offTick: number // perfTick
  readonly tiedDurTicks: number // full tied note duration across barlines
  readonly concertMidi: number | null
  readonly isUnpitched: boolean
  readonly isTieStopOnly: boolean // true when tied from previous note (not a fresh attack)
}

function medianOf(values: readonly number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >>> 1
  return sorted.length % 2 === 1 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid])
}

/**
 * Repetition index R in [0, 1] over successive `(Δpitch, Δonset)` tokens for periods k = 1..8.
 * Requires >= 2 complete repetitions (at least 2*k transitions) so sparse passages stay neutral (R = 0).
 */
function computeRepetitionRatio(tokens: readonly string[]): number {
  const n = tokens.length
  if (n < 4) return 0
  let best = 0
  const maxK = Math.min(8, Math.floor(n / 2))
  for (let k = 1; k <= maxK; k++) {
    const pairs = n - k
    if (pairs < k) continue // need at least 2 full periods of length k
    let matches = 0
    for (let i = k; i < n; i++) {
      if (tokens[i] === tokens[i - k]) matches++
    }
    const r = matches / pairs
    if (r > best) best = r
  }
  return best
}

function diceOverlapSorted(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || b.length === 0) return 0
  let i = 0
  let j = 0
  let inter = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      inter++
      i++
      j++
    } else if (a[i] < b[j]) {
      i++
    } else {
      j++
    }
  }
  return (2 * inter) / (a.length + b.length)
}

/**
 * Pairwise doubling similarity between two staves in occurrence `seq`:
 * Concert-pitch onset-PC Dice primary, discounted signed melodic interval contour fallback (0.8x).
 */
export function computeStaffDoublingSimilarity(
  model: OccurrencePassageModel,
  seq: number,
  sA: number,
  sB: number
): number {
  if (sA === sB) return 1
  const idxA = seq * model.staffCount + sA
  const idxB = seq * model.staffCount + sB
  const pcSim = diceOverlapSorted(model.concertOnsetPcs[idxA], model.concertOnsetPcs[idxB])
  const cA = model.intervalContours[idxA]
  const cB = model.intervalContours[idxB]
  const contourSim =
    cA.length >= 2 && cB.length >= 2 ? 0.8 * diceOverlapSorted(cA, cB) : 0
  return pcSim >= contourSim ? pcSim : contourSim
}

/**
 * Extract per-`(seq, staff)` exact concert-pitch note events directly from an already-parsed
 * unfolded normalized MusicXML Document (avoids redundant DOMParser passes).
 */
function extractNotesFromUnfoldedDoc(
  doc: Document | null,
  occurrences: readonly ScoreOccurrence[],
  roster: ExtractedScoreRoster
): RawBarNote[][] | null {
  const M = occurrences.length
  const S = roster.staves.length
  if (!doc || M === 0 || S === 0) return null

  const root = doc.documentElement
  const partElsById = new Map<string, Element>()
  for (let i = 0; i < root.children.length; i++) {
    const el = root.children[i]
    if (el.localName === 'part') {
      const pid = (el.getAttribute('id') ?? '').trim()
      if (pid) partElsById.set(pid, el)
    }
  }

  // Mutable intermediate records so ties across barlines can accumulate total tied duration
  interface MutableNote {
    seq: number
    onsetTick: number
    offTick: number
    tiedDurTicks: number
    concertMidi: number | null
    isUnpitched: boolean
    isTieStopOnly: boolean
    tieRoot: MutableNote | null
  }

  const cells: MutableNote[][] = Array.from({ length: M * S }, () => [])

  for (const pInfo of roster.parts) {
    const pEl = partElsById.get(pInfo.partId)
    if (!pEl) continue

    let divisions = 1
    let transposeSemi = 0
    // Track open tied notes by `${staffInPart}:${concertMidi}`
    const openTies = new Map<string, MutableNote>()

    let seq = 0
    for (let mi = 0; mi < pEl.children.length && seq < M; mi++) {
      const mEl = pEl.children[mi]
      if (mEl.localName !== 'measure') continue
      const occ = occurrences[seq]
      const mStart = occ.perfTickStart
      const mEnd = occ.perfTickEnd

      let cursorDiv = 0
      let lastOnsetDiv = 0

      for (let ci = 0; ci < mEl.children.length; ci++) {
        const ch = mEl.children[ci]
        const tag = ch.localName
        if (tag === 'attributes') {
          const dVal = Number.parseFloat(childText(ch, 'divisions'))
          if (Number.isFinite(dVal) && dVal > 0) divisions = dVal
          const trEl = findDirectChild(ch, 'transpose')
          if (trEl) {
            const chrom = Number.parseInt(childText(trEl, 'chromatic').trim(), 10)
            const octChg = Number.parseInt(childText(trEl, 'octave-change').trim(), 10)
            transposeSemi =
              (Number.isFinite(chrom) ? chrom : 0) + 12 * (Number.isFinite(octChg) ? octChg : 0)
          }
        } else if (tag === 'backup') {
          const dVal = Number.parseFloat(childText(ch, 'duration'))
          if (Number.isFinite(dVal) && dVal > 0) cursorDiv = Math.max(0, cursorDiv - dVal)
          lastOnsetDiv = cursorDiv
        } else if (tag === 'forward') {
          const dVal = Number.parseFloat(childText(ch, 'duration'))
          if (Number.isFinite(dVal) && dVal > 0) cursorDiv += dVal
          lastOnsetDiv = cursorDiv
        } else if (tag === 'note') {
          const isGrace = findDirectChild(ch, 'grace') !== null
          const isChord = findDirectChild(ch, 'chord') !== null
          const isRest = findDirectChild(ch, 'rest') !== null
          const dVal = isGrace ? 0 : Number.parseFloat(childText(ch, 'duration'))
          const durDiv = Number.isFinite(dVal) && dVal > 0 ? dVal : 0

          const onsetDiv = isChord ? lastOnsetDiv : cursorDiv
          if (!isChord && !isGrace) {
            lastOnsetDiv = cursorDiv
            cursorDiv += durDiv
          }
          if (isRest || isGrace || durDiv <= 0) continue

          const stRaw = Number.parseInt(childText(ch, 'staff').trim(), 10)
          const stNum = Number.isFinite(stRaw) ? clamp(stRaw, 1, pInfo.staffCount) : 1
          const flatS = pInfo.firstStaffIndex + (stNum - 1)

          const pitchEl = findDirectChild(ch, 'pitch')
          const isUnpitched = pitchEl === null || findDirectChild(ch, 'unpitched') !== null
          let concertMidi: number | null = null
          if (!isUnpitched && pitchEl) {
            const step = childText(pitchEl, 'step').trim().toUpperCase()
            const oct = Number.parseInt(childText(pitchEl, 'octave').trim(), 10)
            const alter = Number.parseFloat(childText(pitchEl, 'alter').trim())
            const baseSemi = STEP_TO_SEMITONE[step]
            if (baseSemi !== undefined && Number.isFinite(oct)) {
              concertMidi =
                (oct + 1) * 12 + baseSemi + (Number.isFinite(alter) ? alter : 0) + transposeSemi
            }
          }

          let hasTieStart = false
          let hasTieStop = false
          for (let ti = 0; ti < ch.children.length; ti++) {
            const tEl = ch.children[ti]
            if (tEl.localName === 'tie') {
              const typ = tEl.getAttribute('type')
              if (typ === 'start') hasTieStart = true
              else if (typ === 'stop') hasTieStop = true
            }
          }

          const onTick = clamp(
            mStart + Math.round((onsetDiv / divisions) * 480),
            mStart,
            mEnd
          )
          const offTick = clamp(
            mStart + Math.round(((onsetDiv + durDiv) / divisions) * 480),
            onTick,
            mEnd
          )
          if (offTick <= onTick) continue
          const durTicks = offTick - onTick

          const tieKey = `${stNum}:${concertMidi ?? 'u'}`
          let tieRoot: MutableNote | null = null
          let isTieStopOnly = false
          if (hasTieStop) {
            const prev = openTies.get(tieKey)
            if (prev) {
              tieRoot = prev.tieRoot ?? prev
              tieRoot.tiedDurTicks += durTicks
              isTieStopOnly = true
            }
            if (!hasTieStart) openTies.delete(tieKey)
          }

          const rec: MutableNote = {
            seq,
            onsetTick: onTick,
            offTick,
            tiedDurTicks: tieRoot ? tieRoot.tiedDurTicks : durTicks,
            concertMidi,
            isUnpitched,
            isTieStopOnly,
            tieRoot,
          }
          if (hasTieStart) {
            openTies.set(tieKey, rec)
          }
          cells[seq * S + flatS].push(rec)
        }
      }
      seq++
    }
  }

  // Finalize tied durations back onto continuation segments so every bar sees the true tied duration
  return cells.map((list) =>
    list.map((r) => ({
      onsetTick: r.onsetTick,
      offTick: r.offTick,
      tiedDurTicks: r.tieRoot ? r.tieRoot.tiedDurTicks : r.tiedDurTicks,
      concertMidi: r.concertMidi,
      isUnpitched: r.isUnpitched,
      isTieStopOnly: r.isTieStopOnly,
    }))
  )
}

function resolveSemanticRequirementBlockSets(
  target: SemanticTarget,
  partStaffMap: PartStaffMap | undefined,
  roster: ExtractedScoreRoster
): { requirementBlockSets: number[][]; familyBlockIds: number[] } {
  const requirementBlockSets: number[][] = []
  const familyBlocks = new Set<number>()
  if (!partStaffMap) return { requirementBlockSets, familyBlockIds: [] }

  // Each explicit instrument in `target.instruments` becomes an independent requirement set R_k
  if (target.instruments && target.instruments.length > 0) {
    for (const inst of target.instruments as readonly InstrumentId[]) {
      const staffIdxs = partStaffMap.byInstrument.get(inst) ?? []
      if (staffIdxs.length === 0) continue
      const blockSet = new Set<number>()
      for (const s of staffIdxs) {
        if (s >= 0 && s < roster.staffToBlockIdx.length) {
          blockSet.add(roster.staffToBlockIdx[s])
        }
      }
      if (blockSet.size > 0) {
        requirementBlockSets.push(Array.from(blockSet).sort((a, b) => a - b))
      }
    }
  }

  // Family targets (excluding 'ensemble') provide lower-priority coverage preferences
  for (const fam of target.families as readonly OrchestralFamilyId[]) {
    if (fam === 'ensemble') continue
    const staffIdxs = partStaffMap.byFamily.get(fam) ?? []
    for (const s of staffIdxs) {
      if (s >= 0 && s < roster.staffToBlockIdx.length) {
        familyBlocks.add(roster.staffToBlockIdx[s])
      }
    }
  }

  // Fallback to resolveTargetStaffIndices when custom target maps exist
  if (requirementBlockSets.length === 0 && familyBlocks.size === 0) {
    const idxs = resolveTargetStaffIndices(target, partStaffMap)
    for (const s of idxs) {
      if (s >= 0 && s < roster.staffToBlockIdx.length) {
        familyBlocks.add(roster.staffToBlockIdx[s])
      }
    }
  }

  return {
    requirementBlockSets,
    familyBlockIds: Array.from(familyBlocks).sort((a, b) => a - b),
  }
}

/**
 * Project Urtext score intervals `[scoreStart, scoreEnd)` onto contiguous runs of `occurrences`
 * (covering every performed repeat pass cleanly without reconstructing segment math).
 */
export function projectScoreSpanToOccurrences(
  scoreStart: number,
  scoreEnd: number,
  occurrences: readonly ScoreOccurrence[],
  passFilter?: number
): Array<{
  readonly seqStart: number
  readonly seqEnd: number
  readonly perfTickStart: number
  readonly perfTickEnd: number
  readonly passIndex: number
  readonly segmentIndex: number
}> {
  const out: Array<{
    readonly seqStart: number
    readonly seqEnd: number
    readonly perfTickStart: number
    readonly perfTickEnd: number
    readonly passIndex: number
    readonly segmentIndex: number
  }> = []
  if (scoreEnd <= scoreStart || occurrences.length === 0) return out

  let runStart = -1
  let runEnd = -1
  let runPerfStart = 0
  let runPerfEnd = 0
  let runSeg = -1
  let runPass = 1

  const flush = () => {
    if (runStart >= 0 && runPerfEnd > runPerfStart) {
      out.push({
        seqStart: runStart,
        seqEnd: runEnd,
        perfTickStart: runPerfStart,
        perfTickEnd: runPerfEnd,
        passIndex: runPass,
        segmentIndex: runSeg,
      })
    }
    runStart = -1
  }

  for (let i = 0; i < occurrences.length; i++) {
    const occ = occurrences[i]
    if (passFilter !== undefined && occ.passIndex !== passFilter) {
      flush()
      continue
    }
    const lo = Math.max(scoreStart, occ.scoreTickStart)
    const hi = Math.min(scoreEnd, occ.scoreTickEnd)
    if (hi <= lo) {
      flush()
      continue
    }
    const offset = occ.perfTickStart - occ.scoreTickStart
    const pLo = lo + offset
    const pHi = hi + offset
    if (runStart >= 0 && occ.segmentIndex === runSeg && i === runEnd + 1 && pLo === runPerfEnd) {
      runEnd = i
      runPerfEnd = pHi
    } else {
      flush()
      runStart = i
      runEnd = i
      runPerfStart = pLo
      runPerfEnd = pHi
      runSeg = occ.segmentIndex
      runPass = occ.passIndex
    }
  }
  flush()
  return out
}

/**
 * Build the Layer 1 `OccurrencePassageModel` — single source of truth for roster identity,
 * concert-pitch outer voices, non-busyness melodic distinctiveness, doubling fingerprints,
 * and projected motif/commentary cues across every performed occurrence.
 */
export function buildOccurrencePassageModel(
  input: BuildOccurrencePassageModelInput
): OccurrencePassageModel {
  const { projection, staffGeoms, measureGeoms, inkTable, alignment, meter } = input
  const occurrences = projection.occurrences
  const M = occurrences.length
  const S = staffGeoms.length

  const xmlDoc = parseScorePartwiseDoc(projection.musicXml)
  const roster = extractScoreRosterFromDoc(xmlDoc, staffGeoms)
  const rosterHash = input.rosterHash ?? ''

  const soundingFrac = new Float32Array(M * S)
  const soundingFlag = new Uint8Array(M * S)
  const melodicScore = new Float32Array(M * S)
  const lowerContourFrac = new Float32Array(M * S)
  const upperContourFrac = new Float32Array(M * S)
  const meanConcertMidi = new Float32Array(M * S).fill(Number.NaN)
  const unpitchedFlag = new Uint8Array(M * S)
  const firstOnsetTick = new Int32Array(M * S).fill(-1)
  const lastOffTick = new Int32Array(M * S).fill(-1)
  const soundingIntervals: Array<Array<readonly [number, number]>> = Array.from(
    { length: M * S },
    () => []
  )
  const concertOnsetPcs: number[][] = Array.from({ length: M * S }, () => [])
  const intervalContours: number[][] = Array.from({ length: M * S }, () => [])

  const xmlNotes = extractNotesFromUnfoldedDoc(xmlDoc, occurrences, roster)

  if (xmlNotes) {
    // 1. Per-bar soundingFrac, concert pitch, onset PC sets, interval contours, and outer-voice L(t)/H(t)
    const lastTopMidiByStaff = new Float64Array(S).fill(Number.NaN)
    const lastOnsetTickByStaff = new Float64Array(S).fill(Number.NaN)
    const barTokens: string[][][] = Array.from({ length: M }, () =>
      Array.from({ length: S }, () => [])
    )
    const barTiedDurs: number[][][] = Array.from({ length: M }, () =>
      Array.from({ length: S }, () => [])
    )

    for (let seq = 0; seq < M; seq++) {
      const occ = occurrences[seq]
      const barStart = occ.perfTickStart
      const barEnd = occ.perfTickEnd
      const barDur = Math.max(1, barEnd - barStart)

      // Collect event breakpoints across all staves in this bar for exact concert-pitch L(t) / H(t)
      const timePts = new Set<number>([barStart, barEnd])
      const staffPitchedNotes: Array<Array<{ on: number; off: number; midi: number }>> = Array.from(
        { length: S },
        () => []
      )

      for (let s = 0; s < S; s++) {
        const list = xmlNotes[seq * S + s]
        if (!list || list.length === 0) continue

        // Merge sounding intervals for exact soundingFrac and mid-measure boundary timing guards
        const ivs = list
          .map((n) => [n.onsetTick, n.offTick] as const)
          .sort((a, b) => a[0] - b[0])
        const mergedIvs: Array<readonly [number, number]> = []
        let soundTicks = 0
        let curA = ivs[0][0]
        let curB = ivs[0][1]
        for (let k = 1; k < ivs.length; k++) {
          if (ivs[k][0] <= curB) {
            if (ivs[k][1] > curB) curB = ivs[k][1]
          } else {
            mergedIvs.push([curA, curB])
            soundTicks += curB - curA
            curA = ivs[k][0]
            curB = ivs[k][1]
          }
        }
        mergedIvs.push([curA, curB])
        soundTicks += curB - curA

        const cellIdx = seq * S + s
        soundingFrac[cellIdx] = clamp(soundTicks / barDur, 0, 1)
        soundingFlag[cellIdx] = soundTicks > 0 ? 1 : 0
        if (soundTicks > 0) {
          firstOnsetTick[cellIdx] = mergedIvs[0][0]
          lastOffTick[cellIdx] = mergedIvs[mergedIvs.length - 1][1]
          soundingIntervals[cellIdx] = mergedIvs
        }

        // Group simultaneous chord onsets by quantized tick (60-tick = 32nd-note grid)
        let pitchedCount = 0
        let midiSum = 0
        let sawUnpitched = false
        const pcKeySet = new Set<number>()
        const contourKeySet = new Set<number>()
        const byOnset = new Map<number, { topMidi: number | null; dur: number }>()

        for (const n of list) {
          if (n.isUnpitched || n.concertMidi === null) {
            sawUnpitched = true
          } else {
            pitchedCount++
            midiSum += n.concertMidi
            timePts.add(n.onsetTick)
            timePts.add(n.offTick)
            staffPitchedNotes[s].push({ on: n.onsetTick, off: n.offTick, midi: n.concertMidi })
          }
          if (!n.isTieStopOnly) {
            barTiedDurs[seq][s].push(n.tiedDurTicks)
            const qOnset = Math.round((n.onsetTick - barStart) / 60)
            if (n.concertMidi !== null) {
              const pc = ((Math.round(n.concertMidi) % 12) + 12) % 12
              pcKeySet.add(qOnset * 16 + pc)
            }
            const prev = byOnset.get(n.onsetTick)
            if (!prev) {
              byOnset.set(n.onsetTick, { topMidi: n.concertMidi, dur: n.tiedDurTicks })
            } else if (
              n.concertMidi !== null &&
              (prev.topMidi === null || n.concertMidi > prev.topMidi)
            ) {
              prev.topMidi = n.concertMidi
            }
          }
        }

        if (pitchedCount > 0) {
          meanConcertMidi[cellIdx] = midiSum / pitchedCount
          unpitchedFlag[cellIdx] = 0
        } else if (sawUnpitched) {
          unpitchedFlag[cellIdx] = 1
        }

        // Build chronological onset transition tokens `(Δpitch, Δonset)` for repetition & signed contour
        const sortedOnsets = Array.from(byOnset.entries()).sort((a, b) => a[0] - b[0])
        for (const [onTick, info] of sortedOnsets) {
          if (info.topMidi !== null) {
            const prevMidi = lastTopMidiByStaff[s]
            const prevOn = lastOnsetTickByStaff[s]
            if (Number.isFinite(prevMidi)) {
              const dp = Math.round(info.topMidi - prevMidi)
              const qOnset = Math.round((onTick - barStart) / 60)
              const clampedDp = clamp(dp, -24, 24) + 24
              contourKeySet.add(qOnset * 64 + clampedDp)
              const dtQ = Number.isFinite(prevOn) ? Math.round((onTick - prevOn) / 60) : 0
              barTokens[seq][s].push(`${dp}:${dtQ}`)
            }
            lastTopMidiByStaff[s] = info.topMidi
            lastOnsetTickByStaff[s] = onTick
          }
        }

        concertOnsetPcs[cellIdx] = Array.from(pcKeySet).sort((a, b) => a - b)
        intervalContours[cellIdx] = Array.from(contourKeySet).sort((a, b) => a - b)
      }

      // Compute exact duration-weighted lower L(t) and upper H(t) concert-pitch contour occupancy
      const pts = Array.from(timePts).sort((a, b) => a - b)
      let totalPitchedTicks = 0
      const lowTicks = new Float64Array(S)
      const highTicks = new Float64Array(S)

      for (let pi = 0; pi < pts.length - 1; pi++) {
        const a = pts[pi]
        const b = pts[pi + 1]
        const dt = b - a
        if (dt <= 0) continue
        const mid = a + dt * 0.5

        let minMidi = Number.POSITIVE_INFINITY
        let maxMidi = Number.NEGATIVE_INFINITY
        for (let s = 0; s < S; s++) {
          const arr = staffPitchedNotes[s]
          for (let k = 0; k < arr.length; k++) {
            if (arr[k].on <= mid && arr[k].off >= mid) {
              if (arr[k].midi < minMidi) minMidi = arr[k].midi
              if (arr[k].midi > maxMidi) maxMidi = arr[k].midi
            }
          }
        }
        if (!Number.isFinite(minMidi)) continue
        totalPitchedTicks += dt
        for (let s = 0; s < S; s++) {
          const arr = staffPitchedNotes[s]
          let hasLow = false
          let hasHigh = false
          for (let k = 0; k < arr.length; k++) {
            if (arr[k].on <= mid && arr[k].off >= mid) {
              if (arr[k].midi <= minMidi + 0.5) hasLow = true
              if (arr[k].midi >= maxMidi - 0.5) hasHigh = true
            }
          }
          if (hasLow) lowTicks[s] += dt
          if (hasHigh) highTicks[s] += dt
        }
      }

      if (totalPitchedTicks > 0) {
        for (let s = 0; s < S; s++) {
          lowerContourFrac[seq * S + s] = lowTicks[s] / totalPitchedTicks
          upperContourFrac[seq * S + s] = highTicks[s] / totalPitchedTicks
        }
      }
    }

    // 2. Score-only melodic distinctiveness q(seq, s) over a 2-bar local rolling window
    for (let seq = 0; seq < M; seq++) {
      const occ = occurrences[seq]
      const beatTicks = Math.max(120, ticksPerBeat(meter, occ.urtextM))
      for (let s = 0; s < S; s++) {
        const cellIdx = seq * S + s
        if (!soundingFlag[cellIdx]) {
          melodicScore[cellIdx] = 0
          continue
        }
        const wasSilentPrev2 =
          seq >= 2
            ? !soundingFlag[(seq - 1) * S + s] && !soundingFlag[(seq - 2) * S + s]
            : seq === 1
              ? !soundingFlag[s]
              : false
        const E = wasSilentPrev2 ? 1 : 0

        if (unpitchedFlag[cellIdx]) {
          melodicScore[cellIdx] = 0.15 + 0.1 * E
          continue
        }

        // Gather tied durations & transition tokens across [max(0, seq-1) .. seq] (~2-bar local window)
        const durs: number[] = []
        const toks: string[] = []
        for (let w = Math.max(0, seq - 1); w <= seq; w++) {
          for (const d of barTiedDurs[w][s]) durs.push(d)
          for (const t of barTokens[w][s]) toks.push(t)
        }
        // Sustained tie-continuation bar with no fresh onset: treat full bar duration as sustained
        const medDur = durs.length > 0 ? medianOf(durs) : Math.max(beatTicks, occ.perfTickEnd - occ.perfTickStart)
        const D = Math.min(1, Math.sqrt(Math.max(0, medDur) / beatTicks))
        const R = computeRepetitionRatio(toks)
        const V = 1 - R
        melodicScore[cellIdx] = 0.25 + 0.35 * D + 0.3 * V + 0.1 * E
      }
    }
  } else if (input.fallbackMeasureActivity) {
    // Synthetic test fallback without full MusicXML
    const rows = input.fallbackMeasureActivity
    for (let seq = 0; seq < M; seq++) {
      const row = rows[Math.min(seq, rows.length - 1)]
      if (!row) continue
      let topS = -1
      let botS = -1
      for (let s = 0; s < S; s++) {
        if (row[s]) {
          if (topS === -1) topS = s
          botS = s
          const idx = seq * S + s
          soundingFrac[idx] = 1
          soundingFlag[idx] = 1
          melodicScore[idx] = 0.65
          firstOnsetTick[idx] = occurrences[seq].perfTickStart
          lastOffTick[idx] = occurrences[seq].perfTickEnd
          soundingIntervals[idx] = [[occurrences[seq].perfTickStart, occurrences[seq].perfTickEnd]]
        }
      }
      if (topS >= 0) upperContourFrac[seq * S + topS] = 1
      if (botS >= 0) lowerContourFrac[seq * S + botS] = 1
    }
  }

  // 3. Project motifs & commentary onto performance occurrences
  const cues: ProjectedCue[] = []
  const maxScoreTick = totalMovementTicks(meter)

  if (input.motifs && input.motifs.length > 0) {
    const canUseExactStaves =
      Boolean(rosterHash && input.motifStaffRosterHash && rosterHash === input.motifStaffRosterHash)
    const staffIndexByRef = new Map<string, number>()
    if (canUseExactStaves) {
      for (const st of roster.staves) {
        staffIndexByRef.set(st.ref, st.flatIndex)
      }
    }

    for (const motif of input.motifs) {
      for (const occ of motif.occurrences) {
        const rawStart = clamp(
          Number.isFinite(occ.tickStart)
            ? occ.tickStart
            : barBeatToTick(occ.start.m, occ.start.beat ?? 1, meter),
          0,
          maxScoreTick
        )
        const rawEnd = clamp(
          Number.isFinite(occ.tickEnd)
            ? occ.tickEnd
            : barBeatToTick(occ.end.m, occ.end.beat ?? 1, meter),
          rawStart + 1,
          maxScoreTick
        )

        let requirementBlockSets: number[][] = []
        let familyBlockIds: number[] = []
        if (canUseExactStaves && occ.staves && occ.staves.length > 0) {
          const seenBlocks = new Set<number>()
          for (const sref of occ.staves) {
            const sIdx = staffIndexByRef.get(sref)
            if (sIdx === undefined || sIdx < 0 || sIdx >= roster.staffToBlockIdx.length) continue
            const bId = roster.staffToBlockIdx[sIdx]
            if (!seenBlocks.has(bId)) {
              seenBlocks.add(bId)
              requirementBlockSets.push([bId])
            }
          }
        }
        if (requirementBlockSets.length === 0 && familyBlockIds.length === 0) {
          const sem = resolveSemanticRequirementBlockSets(occ.target, input.partStaffMap, roster)
          requirementBlockSets = sem.requirementBlockSets
          familyBlockIds = sem.familyBlockIds
        }
        if (requirementBlockSets.length === 0 && familyBlockIds.length === 0) continue
        const weight =
          occ.role === 'exposition' || occ.role === 'climax' || occ.role === 'reminiscence'
            ? 1.0
            : 0.75
        for (const span of projectScoreSpanToOccurrences(rawStart, rawEnd, occurrences)) {
          cues.push({
            id: `${motif.id}:${occ.id}:p${span.passIndex}`,
            kind: 'motif',
            seqStart: span.seqStart,
            seqEnd: span.seqEnd,
            perfTickStart: span.perfTickStart,
            perfTickEnd: span.perfTickEnd,
            weight,
            requirementBlockSets,
            familyBlockIds,
          })
        }
      }
    }
  }

  if (input.commentary && input.commentary.length > 0) {
    for (const entry of input.commentary) {
      const rawStart = clamp(barBeatToTick(entry.mStart, 1, meter), 0, maxScoreTick)
      const rawEnd = clamp(barBeatToTick(entry.mEnd + 1, 1, meter), rawStart + 1, maxScoreTick)
      const { requirementBlockSets, familyBlockIds } = resolveSemanticRequirementBlockSets(
        entry.focus,
        input.partStaffMap,
        roster
      )
      if (requirementBlockSets.length === 0 && familyBlockIds.length === 0) continue
      for (const span of projectScoreSpanToOccurrences(rawStart, rawEnd, occurrences)) {
        cues.push({
          id: `comm:${entry.id}:p${span.passIndex}`,
          kind: 'commentary',
          seqStart: span.seqStart,
          seqEnd: span.seqEnd,
          perfTickStart: span.perfTickStart,
          perfTickEnd: span.perfTickEnd,
          weight: 0.45,
          requirementBlockSets,
          familyBlockIds,
        })
      }
    }
  }

  // One performed timeline, independent of guide grouping and repeat order.
  cues.sort((a, b) => a.perfTickStart - b.perfTickStart || b.weight - a.weight ||
    a.perfTickEnd - b.perfTickEnd || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

  const soundingMaskForPerfInterval = (startPerfTick: number, endPerfTick: number): Uint8Array => {
    const mask = new Uint8Array(S)
    if (endPerfTick <= startPerfTick) return mask
    const states = input.soundingStates
    const noteMap = input.noteToStaffIdx
    if (states && states.length > 0 && noteMap) {
      // Binary search for latest state with tick <= startPerfTick
      let lo = 0
      let hi = states.length - 1
      let idx = -1
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1
        if (states[mid].tick <= startPerfTick) {
          idx = mid
          lo = mid + 1
        } else {
          hi = mid - 1
        }
      }
      const markIds = (ids: readonly string[]) => {
        for (let k = 0; k < ids.length; k++) {
          const s = noteMap.get(ids[k])
          if (s !== undefined && s >= 0 && s < S) mask[s] = 1
        }
      }
      if (idx >= 0) markIds(states[idx].notesOn)
      for (let i = idx + 1; i < states.length && states[i].tick < endPerfTick; i++) {
        markIds(states[i].notesOn)
      }
      return mask
    }
    // The first and last measures may only partly belong to this shot.
    for (let seq = 0; seq < M; seq++) {
      const occ = occurrences[seq]
      if (occ.perfTickEnd <= startPerfTick) continue
      if (occ.perfTickStart >= endPerfTick) break
      const base = seq * S
      for (let s = 0; s < S; s++) {
        if (soundingIntervals[base + s].some(([a, b]) => a < endPerfTick && b > startPerfTick)) mask[s] = 1
      }
    }
    return mask
  }

  const findFirstSeqIntersectingTick = (tick: number) =>
    findOccurrenceAtPerfTick(projection, Math.max(0, tick))?.seq ?? M

  const latestReleaseInInterval = (
    staffIdx: number,
    startPerfTick: number,
    endPerfTick: number
  ): number | null => {
    if (staffIdx < 0 || staffIdx >= S || endPerfTick <= startPerfTick || M === 0) return null
    let best: number | null = null
    const startSeq = findFirstSeqIntersectingTick(startPerfTick)
    for (let seq = startSeq; seq < M; seq++) {
      const occ = occurrences[seq]
      if (occ.perfTickStart >= endPerfTick) break
      const ivs = soundingIntervals[seq * S + staffIdx]
      for (let k = 0; k < ivs.length; k++) {
        const [a, b] = ivs[k]
        if (b <= startPerfTick || a >= endPerfTick) continue
        const clippedOff = Math.min(b, endPerfTick)
        if (best === null || clippedOff > best) best = clippedOff
      }
    }
    return best
  }

  const earliestAttackInInterval = (
    staffIdx: number,
    startPerfTick: number,
    endPerfTick: number
  ): number | null => {
    if (staffIdx < 0 || staffIdx >= S || endPerfTick <= startPerfTick || M === 0) return null
    const startSeq = findFirstSeqIntersectingTick(startPerfTick)
    for (let seq = startSeq; seq < M; seq++) {
      const occ = occurrences[seq]
      if (occ.perfTickStart >= endPerfTick) break
      const ivs = soundingIntervals[seq * S + staffIdx]
      for (let k = 0; k < ivs.length; k++) {
        const [a, b] = ivs[k]
        if (b <= startPerfTick || a >= endPerfTick) continue
        return Math.max(a, startPerfTick)
      }
    }
    return null
  }

  return rebindPassageModelTiming({
    projection,
    occurrences,
    measureGeoms,
    staffGeoms,
    inkTable,
    roster,
    rosterHash,
    staffCount: S,
    blockCount: roster.blocks.length,
    measureCount: M,
    soundingFrac,
    soundingFlag,
    melodicScore,
    lowerContourFrac,
    upperContourFrac,
    meanConcertMidi,
    unpitchedFlag,
    firstOnsetTick,
    lastOffTick,
    soundingIntervals,
    concertOnsetPcs,
    intervalContours,
    cues,
    soundingMaskForPerfInterval,
    latestReleaseInInterval,
    earliestAttackInInterval,
    resolveStaffRefToBlocks: (ref: StaffRef) => resolveStaffRefToBlockIds(ref, roster),
  }, alignment, input.durationSec, input.globalDelayMs)
}

/**
 * O(1) timing rebind for a cached `OccurrencePassageModel` when switching recordings or nudging
 * `globalDelayMs` without re-parsing MusicXML or recomputing per-bar musical analysis.
 */
export function rebindPassageModelTiming(
  model: Omit<OccurrencePassageModel, 'durationSec' | 'secAtPerfTick' | 'hasSilenceAround'>,
  alignment: readonly AlignmentPoint[],
  durationSec: number,
  globalDelayMs: number
): OccurrencePassageModel {
  const safeDuration = Math.max(0, Number.isFinite(durationSec) ? durationSec : 0)
  const delaySec = (Number.isFinite(globalDelayMs) ? globalDelayMs : 0) / 1000
  const secAtPerfTick = (perfTick: number) =>
    clamp(tickToTime(perfTick, alignment as AlignmentPoint[]) - delaySec, 0, safeDuration)

  // Bind every seconds-based query together, including the guard for
  // silent transitions. A cached score can be played at a different tempo.
  const { projection, measureCount: M, staffCount: S, occurrences, soundingIntervals } = model
  const firstSeqAt = (tick: number) => findOccurrenceAtPerfTick(projection, tick)?.seq ?? M
  const hasSilenceAround = (
    boundaryPerfTick: number,
    beforeSec: number,
    afterSec: number
  ): boolean => {
    if (M === 0 || S === 0) return true
    const bSec = secAtPerfTick(boundaryPerfTick)
    const startSeq = Math.min(M - 1, firstSeqAt(boundaryPerfTick))

    // Walk backward across as many measures as needed until proving `beforeSec` of true silence
    for (let seq = startSeq; seq >= 0; seq--) {
      const occ = occurrences[seq]
      if (occ.perfTickStart >= boundaryPerfTick) continue
      const barEndSec = secAtPerfTick(Math.min(occ.perfTickEnd, boundaryPerfTick))
      if (bSec - barEndSec >= beforeSec) break
      const base = seq * S
      for (let s = 0; s < S; s++) {
        const ivs = soundingIntervals[base + s]
        for (let k = ivs.length - 1; k >= 0; k--) {
          const [a, b] = ivs[k]
          if (a >= boundaryPerfTick) continue
          const relSec = secAtPerfTick(Math.min(b, boundaryPerfTick))
          if (bSec - relSec < beforeSec - 1e-6) return false
          break
        }
      }
      if (bSec - secAtPerfTick(occ.perfTickStart) >= beforeSec) break
    }

    // Walk forward across as many measures as needed until proving `afterSec` of true silence
    for (let seq = startSeq; seq < M; seq++) {
      const occ = occurrences[seq]
      if (occ.perfTickEnd <= boundaryPerfTick) continue
      const barStartSec = secAtPerfTick(Math.max(occ.perfTickStart, boundaryPerfTick))
      if (barStartSec - bSec >= afterSec) break
      const base = seq * S
      for (let s = 0; s < S; s++) {
        const ivs = soundingIntervals[base + s]
        for (let k = 0; k < ivs.length; k++) {
          const [a, b] = ivs[k]
          if (b <= boundaryPerfTick) continue
          const onSec = secAtPerfTick(Math.max(a, boundaryPerfTick))
          if (onSec - bSec < afterSec - 1e-6) return false
          break
        }
      }
      if (secAtPerfTick(occ.perfTickEnd) - bSec >= afterSec) break
    }

    return true
  }

  return { ...model, durationSec: safeDuration, secAtPerfTick, hasSilenceAround }
}

