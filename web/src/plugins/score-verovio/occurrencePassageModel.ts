import type {
  AlignmentPoint,
  MeterSpec,
  DirectorCueSet,
  OrchestralFamilyId,
  SemanticTarget,
  StaffRef,
} from '../../core/types'
import { tickToTime, timeToTick, totalMovementTicks } from '../../core/tickMapper'
import {
  type ContinuousScoreProjection,
  type ScoreOccurrence,
} from './continuousScoreProjection'
import type { StaffGeom } from './staffGutter'
import type { MeasureGeom } from './scrollCamera'
import type { PartStaffMap, SoundingStateEntry } from './timemapIndex'
import { INSTRUMENT_TO_FAMILY } from './timemapIndex'
import type { MeasureInkTable, RigidBlock, StaffTopology } from './placementSolver'

/** 1-based General MIDI programs for true grand-staff instruments (matches pipeline/score_roster.py). */
const GRAND_STAFF_MIDI_PROGRAMS = new Set<number>([
  1, 2, 3, 4, 5, 6, 7, 8, 9, 17, 18, 19, 20, 21, 22, 23, 24, 47,
])

const GRAND_STAFF_SOUND_EXACT = new Set<string>([
  'pluck.harp',
  'pitched-percussion.marimba',
  'pitched-percussion.vibraphone',
  'pitched-percussion.celesta',
])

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

const DYN_LEVELS: Record<string, number> = {
  pppp: 0.5, ppp: 1, pp: 2, p: 3, mp: 4, mf: 5,
  f: 6, ff: 7, fff: 8, ffff: 8.5,
  fp: 6, sf: 6.5, sfz: 7, sffz: 7.5, fz: 6.5, rf: 6.5, rfz: 6.5,
}
const PROM_RE = /\b(hervortretend|hauptstimme|schalltrichter\s+auf|mit\s+aufgehobenem|marcato\s+assai|en\s+dehors|in\s+rilievo)\b/i
const EXPR_RE = /\b(espress|espr\.?|dolce|cantabile|mit\s+ausdruck|ausdrucksvoll|con\s+espressione|molto\s+espr|sehr\s+gesangvoll)\b/i
const SOLO_RE = /\b(solo|soli)\b/i
const PIZZ_RE = /\b(pizz\.?|pizzicato)\b/i
const ARCO_RE = /\b(arco)\b/i

export const NOTE_FLAG_TIE_STOP = 2
export const NOTE_FLAG_SLUR = 4
export const NOTE_FLAG_TREMOLO = 8
export const NOTE_FLAG_PIZZ = 16
export const NOTE_FLAG_PROMINENCE = 32
export const NOTE_FLAG_EXPRESSIVE = 64
export const NOTE_FLAG_SOLO = 128

interface PartRosterInfo {
  readonly partId: string
  readonly label: string
  readonly staffCount: number
  readonly topology: StaffTopology
  readonly midiProgram: number
  readonly instrumentSound: string
  readonly firstStaffIndex: number
}

interface StaffIdentity {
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

interface ProjectedCue {
  readonly id: string
  readonly exactStaves?: boolean
  readonly seqStart: number
  readonly seqEnd: number
  readonly perfTickStart: number
  readonly perfTickEnd: number
  readonly weight: number
  /**
   * Conjunction (`AND`) of alternative block-ID `OR`-sets (`R1`, `R2`, ...).
   * Preserves all authored multi-block `OR`-sets verbatim; applies explicit ADR-2 tutti-cluster
   * relaxation only to multi-singleton `occ.staves` entries within the same motif occurrence.
   */
  readonly requirementBlockSets: readonly (readonly number[])[]
}

/** Compact, structured-cloneable Struct-of-Arrays table of ALL exact 480-TPQ note events across all occurrences. */
interface SerializableNoteTable {
  readonly count: number
  readonly blockIdx: Uint16Array
  readonly seq: Uint32Array
  readonly onsetTick: Int32Array
  readonly offTick: Int32Array
  readonly concertMidi: Int16Array
  readonly dynamicLevel: Float32Array // -1 when absent
  readonly flags: Uint8Array
}

interface ExtractedEvidence {
  readonly noteTable: SerializableNoteTable
  readonly barEntropy: Float32Array // [seq * blockCount + b]
  readonly barPitchVar: Uint16Array // [seq * blockCount + b]
  readonly barProm: Uint8Array // [seq * blockCount + b]
  readonly barExpr: Uint8Array // [seq * blockCount + b]
  readonly barSolo: Uint8Array // [seq * blockCount + b]
  readonly soundingFlag: Uint8Array // [seq * staffCount + s]
  readonly soundingIntervals: readonly (readonly (readonly [number, number])[])[]
  /** Unpitched percussion strokes, `[seq * staffCount + s]`; kept out of the evidence above and the `+N` masks. */
  readonly unpitchedIntervals: readonly (readonly (readonly [number, number])[])[]
  /** Staves carrying only unpitched notes: the director never plans them, it only fits them into shot whitespace. */
  readonly unpitchedOnlyStaff: Uint8Array
}

/** Pure data payload transferable across Web Workers with zero DOM nodes and zero closures. */
export interface SerializablePassageModelData extends ExtractedEvidence {
  readonly projection: ContinuousScoreProjection // musicXml stripped to '' when sent to Worker
  readonly occurrences: readonly ScoreOccurrence[]
  readonly measureGeoms: readonly MeasureGeom[]
  readonly staffGeoms: readonly StaffGeom[]
  readonly inkTable: MeasureInkTable
  readonly roster: Omit<ExtractedScoreRoster, 'partById'>
  readonly rosterHash: string
  readonly staffCount: number
  readonly blockCount: number
  readonly measureCount: number
  readonly cues: readonly ProjectedCue[]
  /** Optional timemap-derived sounding staff masks for `soundingMaskForPerfInterval`. */
  readonly soundingStateTicks?: Int32Array
  readonly soundingStateMasks?: Uint8Array // [idx * staffCount + s]
}

export interface OccurrencePassageModel extends SerializablePassageModelData {
  readonly roster: ExtractedScoreRoster
  readonly durationSec: number
  readonly serializableData: SerializablePassageModelData
  readonly secAtPerfTick: (perfTick: number) => number
  readonly perfTickAtSec: (sec: number) => number
  readonly soundingMaskForPerfInterval: (startPerfTick: number, endPerfTick: number) => Uint8Array
  readonly resolveStaffRefToBlocks: (ref: StaffRef) => readonly number[] | null
}

interface BuildOccurrencePassageModelInput {
  readonly projection: ContinuousScoreProjection
  readonly staffGeoms: readonly StaffGeom[]
  readonly measureGeoms: readonly MeasureGeom[]
  readonly inkTable: MeasureInkTable
  readonly alignment: readonly AlignmentPoint[]
  readonly durationSec: number
  readonly globalDelayMs: number
  readonly meter: MeterSpec
  readonly rosterHash?: string
  readonly partStaffMap?: PartStaffMap
  readonly cueSets?: readonly DirectorCueSet[]
  readonly soundingStates?: readonly SoundingStateEntry[]
  readonly noteToStaffIdx?: ReadonlyMap<string, number>
}

const clamp = (v: number, lo: number, hi: number): number => (v <= lo ? lo : v >= hi ? hi : v)
const normalizeWs = (s: string): string => s.trim().replace(/\s+/g, ' ')

function findChild(el: Element, localName: string): Element | null {
  for (let i = 0; i < el.children.length; i++) {
    if (el.children[i].localName === localName) return el.children[i]
  }
  return null
}

function childText(el: Element, localName: string): string {
  const c = findChild(el, localName)
  return c ? (c.textContent ?? '') : ''
}

function parseScorePartwiseDoc(musicXml: string): Document | null {
  if (!musicXml || typeof DOMParser === 'undefined') return null
  try {
    const doc = new DOMParser().parseFromString(musicXml, 'application/xml')
    if (!doc.documentElement || doc.documentElement.localName !== 'score-partwise') return null
    return doc
  } catch {
    return null
  }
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

  if (doc && doc.documentElement) {
    const root = doc.documentElement
    const partElsById = new Map<string, Element>()
    let partListEl: Element | null = null
    for (let i = 0; i < root.children.length; i++) {
      const ch = root.children[i]
      if (ch.localName === 'part-list') {
        partListEl = ch
      } else if (ch.localName === 'part') {
        const pid = (ch.getAttribute('id') ?? '').trim()
        if (pid) partElsById.set(pid, ch)
      }
    }

    if (partListEl) {
      let flatIdx = 0
      for (let i = 0; i < partListEl.children.length; i++) {
        const sp = partListEl.children[i]
        if (sp.localName !== 'score-part') continue
        const pid = (sp.getAttribute('id') ?? '').trim()
        if (!pid) continue

        const firstChildPathText = (parent: Element, midTag: string, leafTag: string): string => {
          for (let k = 0; k < parent.children.length; k++) {
            const mid = parent.children[k]
            if (mid.localName !== midTag) continue
            const leaf = findChild(mid, leafTag)
            if (leaf) return leaf.textContent ?? ''
          }
          return ''
        }

        const label = normalizeWs(childText(sp, 'part-name'))
        const instName = normalizeWs(firstChildPathText(sp, 'score-instrument', 'instrument-name'))
        const instSound = normalizeWs(firstChildPathText(sp, 'score-instrument', 'instrument-sound')).toLowerCase()
        const soundFamilies = new Set<string>()
        for (let k = 0; k < sp.children.length; k++) {
          const ch = sp.children[k]
          if (ch.localName !== 'score-instrument') continue
          const snd = normalizeWs(childText(ch, 'instrument-sound')).toLowerCase()
          if (!snd) continue
          const prefix = snd.split('.', 1)[0]
          if (prefix) soundFamilies.add(prefix)
        }
        const partFamily = soundFamilies.size === 1 ? Array.from(soundFamilies)[0] : null

        const mpTxt = firstChildPathText(sp, 'midi-instrument', 'midi-program').trim()
        const mpRaw = mpTxt ? Number.parseInt(mpTxt, 10) : 0
        const midiProgram = Number.isFinite(mpRaw) && mpRaw > 0 ? mpRaw : 0

        let staffCount = 1
        const clefSigns = new Map<number, string>()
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
              if (clefSigns.size < 2) {
                for (let k = 0; k < aEl.children.length; k++) {
                  const clEl = aEl.children[k]
                  if (clEl.localName !== 'clef') continue
                  const num = Number.parseInt(clEl.getAttribute('number') ?? '1', 10)
                  const sign = childText(clEl, 'sign').trim().toUpperCase()
                  if (Number.isFinite(num) && sign && !clefSigns.has(num)) clefSigns.set(num, sign)
                }
              }
            }
          }
        }

        // ADR-1 strict label-independent topology (ZERO regex matching on display names):
        const hasMixedGfClefs =
          staffCount > 1 &&
          midiProgram === 0 &&
          !instSound &&
          clefSigns.get(1) === 'G' &&
          clefSigns.get(2) === 'F'
        const isGrand =
          staffCount > 1 &&
          (GRAND_STAFF_MIDI_PROGRAMS.has(midiProgram) ||
            instSound.startsWith('keyboard.') ||
            GRAND_STAFF_SOUND_EXACT.has(instSound) ||
            hasMixedGfClefs)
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
            const sgLabel =
              staffGeoms[flatIdx]?.label ?? (staffCount === 1 ? label : `${label} (${k})`)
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

  // Synthetic fallback when MusicXML is absent or staff count differs from DOM staves (unit tests)
  if (staves.length === 0 || (staffGeoms.length > 0 && staves.length !== staffGeoms.length)) {
    const count = staffGeoms.length > 0 ? staffGeoms.length : staves.length
    parts.length = 0
    staves.length = 0
    blocks.length = 0
    familyByBlock.length = 0
    partById.clear()
    canonicalLines.length = 0
    for (let s = 0; s < count; s++) {
      const pid = `P${s + 1}`
      const lbl = staffGeoms[s]?.label ?? pid
      const pInfo: PartRosterInfo = {
        partId: pid,
        label: lbl,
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
        label: lbl,
        topology: 'single',
        blockId: s,
      })
      canonicalLines.push(`${pid}:1:single:0:${lbl.toLowerCase()}`)
    }
  }

  const staffToBlockIdx = new Int32Array(staves.length)
  for (let i = 0; i < staves.length; i++) {
    staffToBlockIdx[i] = staves[i].blockId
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

export function extractScoreRosterFromXml(
  musicXml: string,
  staffGeoms: readonly StaffGeom[] = []
): ExtractedScoreRoster {
  return extractScoreRosterFromDoc(parseScorePartwiseDoc(musicXml), staffGeoms)
}

function resolveStaffRefToBlockIds(
  ref: StaffRef,
  roster: ExtractedScoreRoster
): readonly number[] | null {
  const m = STAFF_REF_RE.exec(ref.trim())
  if (!m) return null
  const pid = m[1]
  const staffNum = m[2] ? Number.parseInt(m[2], 10) : null
  const pInfo = roster.partById.get(pid)
  if (!pInfo) return null

  if (staffNum !== null) {
    if (staffNum < 1 || staffNum > pInfo.staffCount) return null
    const flatIdx = pInfo.firstStaffIndex + (staffNum - 1)
    if (flatIdx < 0 || flatIdx >= roster.staffToBlockIdx.length) return null
    return [roster.staffToBlockIdx[flatIdx]]
  }

  const ids = new Set<number>()
  for (let k = 0; k < pInfo.staffCount; k++) {
    const flatIdx = pInfo.firstStaffIndex + k
    if (flatIdx >= 0 && flatIdx < roster.staffToBlockIdx.length) {
      ids.add(roster.staffToBlockIdx[flatIdx])
    }
  }
  return ids.size > 0 ? Array.from(ids).sort((a, b) => a - b) : null
}

function mergeTickIntervals(raw: Array<[number, number]>): Array<[number, number]> {
  if (raw.length === 0) return []
  raw.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const out: Array<[number, number]> = [[raw[0][0], raw[0][1]]]
  for (let i = 1; i < raw.length; i++) {
    const prev = out[out.length - 1]
    if (raw[i][0] <= prev[1]) {
      if (raw[i][1] > prev[1]) prev[1] = raw[i][1]
    } else {
      out.push([raw[i][0], raw[i][1]])
    }
  }
  return out
}

/** Extract note events, performance markings, two-bar pitch statistics and sounding intervals. */
function extractObjectiveEvidenceFromDoc(
  doc: Document | null,
  occurrences: readonly ScoreOccurrence[],
  roster: ExtractedScoreRoster
): ExtractedEvidence {
  const M = occurrences.length
  const S = roster.staves.length
  const B = roster.blocks.length
  const staffToBlock = roster.staffToBlockIdx

  const evBlock: number[] = []
  const evSeq: number[] = []
  const evOn: number[] = []
  const evOff: number[] = []
  const evMidi: number[] = []
  const evDyn: number[] = []
  const evFlags: number[] = []

  const barMidiSeq: number[][] = Array.from({ length: M * B }, () => [])
  const barEntropy = new Float32Array(M * B)
  const barPitchVar = new Uint16Array(M * B)
  const barProm = new Uint8Array(M * B)
  const barExpr = new Uint8Array(M * B)
  const barSolo = new Uint8Array(M * B)

  const cellRawIntervals: Array<Array<[number, number]>> = Array.from({ length: M * S }, () => [])
  const cellUnpitchedIntervals: Array<Array<[number, number]>> = Array.from({ length: M * S }, () => [])
  const staffHasPitched = new Uint8Array(S)
  const staffHasUnpitched = new Uint8Array(S)
  if (doc && doc.documentElement && M > 0 && S > 0) {
    const partEls = new Map<string, Element>()
    const root = doc.documentElement
    for (let i = 0; i < root.children.length; i++) {
      const ch = root.children[i]
      if (ch.localName === 'part') {
        const pid = (ch.getAttribute('id') ?? '').trim()
        if (pid) partEls.set(pid, ch)
      }
    }

    for (const pInfo of roster.parts) {
      const pEl = partEls.get(pInfo.partId)
      if (!pEl) continue
      let divisions = 1
      let transposeSemi = 0
      const curDyn = new Float32Array(pInfo.staffCount).fill(-1)
      const curPizz = new Uint8Array(pInfo.staffCount)
      const promCarry = new Int32Array(pInfo.staffCount).fill(-99)
      const exprCarry = new Int32Array(pInfo.staffCount).fill(-99)
      const soloCarry = new Int32Array(pInfo.staffCount).fill(-99)
      const inSlur = new Int32Array(pInfo.staffCount)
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
            const dv = Number.parseFloat(childText(ch, 'divisions'))
            if (Number.isFinite(dv) && dv > 0) divisions = dv
            const tr = findChild(ch, 'transpose')
            if (tr) {
              const c = Number.parseInt(childText(tr, 'chromatic').trim(), 10)
              const o = Number.parseInt(childText(tr, 'octave-change').trim(), 10)
              transposeSemi = (Number.isFinite(c) ? c : 0) + 12 * (Number.isFinite(o) ? o : 0)
            }
          } else if (tag === 'backup') {
            const dv = Number.parseFloat(childText(ch, 'duration'))
            if (Number.isFinite(dv) && dv > 0) cursorDiv = Math.max(0, cursorDiv - dv)
            lastOnsetDiv = cursorDiv
          } else if (tag === 'forward') {
            const dv = Number.parseFloat(childText(ch, 'duration'))
            if (Number.isFinite(dv) && dv > 0) cursorDiv += dv
            lastOnsetDiv = cursorDiv
          } else if (tag === 'direction') {
            const stRaw = Number.parseInt(childText(ch, 'staff').trim(), 10)
            const sLo = Number.isFinite(stRaw) ? clamp(stRaw, 1, pInfo.staffCount) : 1
            const sHi = Number.isFinite(stRaw) ? sLo : pInfo.staffCount
            for (let di = 0; di < ch.children.length; di++) {
              const dt = ch.children[di]
              if (dt.localName !== 'direction-type') continue
              for (let k = 0; k < dt.children.length; k++) {
                const inner = dt.children[k]
                if (inner.localName === 'dynamics') {
                  for (let j = 0; j < inner.children.length; j++) {
                    const lvl = DYN_LEVELS[inner.children[j].localName]
                    if (lvl !== undefined) {
                      for (let s = sLo; s <= sHi; s++) curDyn[s - 1] = lvl
                    }
                  }
                } else if (inner.localName === 'words') {
                  const txt = (inner.textContent ?? '').trim()
                  if (!txt) continue
                  for (let s = sLo; s <= sHi; s++) {
                    const bId = staffToBlock[pInfo.firstStaffIndex + (s - 1)]
                    if (PROM_RE.test(txt)) { barProm[seq * B + bId] = 1; promCarry[s - 1] = seq + 3 }
                    if (EXPR_RE.test(txt)) { barExpr[seq * B + bId] = 1; exprCarry[s - 1] = seq + 3 }
                    if (SOLO_RE.test(txt) && !/^\s*1\s+solo\b/i.test(txt)) {
                      barSolo[seq * B + bId] = 1; soloCarry[s - 1] = seq + 3
                    }
                    if (PIZZ_RE.test(txt)) curPizz[s - 1] = 1
                    if (ARCO_RE.test(txt)) curPizz[s - 1] = 0
                  }
                }
              }
            }
          } else if (tag === 'note') {
            const isGrace = findChild(ch, 'grace') !== null
            const isChord = findChild(ch, 'chord') !== null
            const isRest = findChild(ch, 'rest') !== null
            const isCue = findChild(ch, 'cue') !== null
            const dv = isGrace ? 0 : Number.parseFloat(childText(ch, 'duration'))
            const durDiv = Number.isFinite(dv) && dv > 0 ? dv : 0
            const onsetDiv = isChord ? lastOnsetDiv : cursorDiv
            if (!isChord) {
              lastOnsetDiv = cursorDiv
              if (!isGrace) cursorDiv += durDiv
            }
            if (isRest || isCue || isGrace || durDiv <= 0) continue

            const stRaw = Number.parseInt(childText(ch, 'staff').trim(), 10)
            const stIdx = (Number.isFinite(stRaw) ? clamp(stRaw, 1, pInfo.staffCount) : 1) - 1
            const flatS = pInfo.firstStaffIndex + stIdx
            if (flatS < 0 || flatS >= S) continue
            const bId = staffToBlock[flatS]

            let isTieStop = false
            for (let ti = 0; ti < ch.children.length; ti++) {
              if (ch.children[ti].localName === 'tie' && ch.children[ti].getAttribute('type') === 'stop') {
                isTieStop = true
              }
            }

            const pitchEl = findChild(ch, 'pitch')
            let midi = -1
            if (pitchEl) {
              const step = childText(pitchEl, 'step').trim().toUpperCase()
              const oct = Number.parseInt(childText(pitchEl, 'octave').trim(), 10)
              const alt = Number.parseFloat(childText(pitchEl, 'alter').trim())
              if (STEP_TO_SEMITONE[step] !== undefined && Number.isFinite(oct)) {
                midi = Math.round((oct + 1) * 12 + STEP_TO_SEMITONE[step] + (Number.isFinite(alt) ? alt : 0) + transposeSemi)
              }
            }
            const onTick = clamp(mStart + Math.round((onsetDiv / divisions) * 480), mStart, mEnd)
            const offTick = clamp(mStart + Math.round(((onsetDiv + durDiv) / divisions) * 480), onTick + 1, mEnd)
            if (midi < 0 || findChild(ch, 'unpitched') !== null) {
              staffHasUnpitched[flatS] = 1
              cellUnpitchedIntervals[seq * S + flatS].push([onTick, offTick])
              continue
            }
            staffHasPitched[flatS] = 1

            let hasSlur = inSlur[stIdx] > 0
            let isTrem = false
            const notEl = findChild(ch, 'notations')
            if (notEl) {
              for (let ni = 0; ni < notEl.children.length; ni++) {
                const nch = notEl.children[ni]
                if (nch.localName === 'slur') {
                  const tp = nch.getAttribute('type')
                  if (tp === 'start') { inSlur[stIdx]++; hasSlur = true }
                  else if (tp === 'stop') { hasSlur = true; inSlur[stIdx] = Math.max(0, inSlur[stIdx] - 1) }
                } else if (nch.localName === 'ornaments' && findChild(nch, 'tremolo')) {
                  isTrem = true
                }
              }
            }

            const isProm = promCarry[stIdx] >= seq
            const isExpr = exprCarry[stIdx] >= seq
            const isSolo = soloCarry[stIdx] >= seq
            if (isProm) barProm[seq * B + bId] = 1
            if (isExpr) barExpr[seq * B + bId] = 1
            if (isSolo) barSolo[seq * B + bId] = 1

            const flags =
              (isTieStop ? NOTE_FLAG_TIE_STOP : 0) |
              (hasSlur ? NOTE_FLAG_SLUR : 0) |
              (isTrem ? NOTE_FLAG_TREMOLO : 0) |
              (curPizz[stIdx] ? NOTE_FLAG_PIZZ : 0) |
              (isProm ? NOTE_FLAG_PROMINENCE : 0) |
              (isExpr ? NOTE_FLAG_EXPRESSIVE : 0) |
              (isSolo ? NOTE_FLAG_SOLO : 0)

            evBlock.push(bId)
            evSeq.push(seq)
            evOn.push(onTick)
            evOff.push(offTick)
            evMidi.push(midi)
            evDyn.push(curDyn[stIdx])
            evFlags.push(flags)

            cellRawIntervals[seq * S + flatS].push([onTick, offTick])
            if (!isTieStop && !isChord) barMidiSeq[seq * B + bId].push(midi)
          }
        }
        seq++
      }
    }
  }

  // 2-bar sliding window interval Shannon entropy & pitch variety per (seq, block)
  for (let seq = 0; seq < M; seq++) {
    for (let b = 0; b < B; b++) {
      const idx = seq * B + b
      const notes = seq > 0 ? [...barMidiSeq[(seq - 1) * B + b], ...barMidiSeq[idx]] : barMidiSeq[idx]
      barPitchVar[idx] = new Set(notes).size
      if (notes.length >= 2) {
        const counts = new Map<number, number>()
        for (let k = 1; k < notes.length; k++) {
          const d = clamp(notes[k] - notes[k - 1], -24, 24)
          counts.set(d, (counts.get(d) ?? 0) + 1)
        }
        let ent = 0
        const tot = notes.length - 1
        for (const c of counts.values()) {
          const p = c / tot
          ent -= p * Math.log2(p)
        }
        barEntropy[idx] = ent
      }
    }
  }

  const soundingIntervals = cellRawIntervals.map(mergeTickIntervals)
  const soundingFlag = Uint8Array.from(soundingIntervals, intervals => intervals.length > 0 ? 1 : 0)

  const count = evBlock.length
  const noteTable: SerializableNoteTable = {
    count,
    blockIdx: Uint16Array.from(evBlock),
    seq: Uint32Array.from(evSeq),
    onsetTick: Int32Array.from(evOn),
    offTick: Int32Array.from(evOff),
    concertMidi: Int16Array.from(evMidi),
    dynamicLevel: Float32Array.from(evDyn),
    flags: Uint8Array.from(evFlags),
  }

  const unpitchedOnlyStaff = staffHasUnpitched.map((u, i) => (u && !staffHasPitched[i] ? 1 : 0))

  return {
    noteTable, barEntropy, barPitchVar, barProm, barExpr, barSolo,
    soundingFlag, soundingIntervals, unpitchedOnlyStaff,
    unpitchedIntervals: cellUnpitchedIntervals.map(mergeTickIntervals),
  }
}

function resolveSemanticRequirementBlockSets(
  target: SemanticTarget,
  partStaffMap: PartStaffMap | undefined,
  roster: ExtractedScoreRoster
): number[][] {
  if (!partStaffMap) return []
  const requirementBlockSets: number[][] = []
  const matchedFamilies = new Set<OrchestralFamilyId>()
  const blocksFor = (staves: readonly number[] = []) => {
    const blocks = new Set<number>()
    for (const s of staves) {
      if (s >= 0 && s < roster.staffToBlockIdx.length) blocks.add(roster.staffToBlockIdx[s])
    }
    return Array.from(blocks).sort((a, b) => a - b)
  }

  for (const inst of target.instruments ?? []) {
    const blocks = blocksFor(partStaffMap.byInstrument.get(inst))
    if (blocks.length === 0) continue
    requirementBlockSets.push(blocks)
    matchedFamilies.add(INSTRUMENT_TO_FAMILY[inst])
  }
  for (const fam of target.families) {
    if (fam === 'ensemble' || matchedFamilies.has(fam)) continue
    const blocks = blocksFor(partStaffMap.byFamily.get(fam))
    if (blocks.length > 0) requirementBlockSets.push(blocks)
  }
  return requirementBlockSets
}

/**
 * Project Urtext score intervals `[scoreStart, scoreEnd)` onto contiguous runs of `occurrences`.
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

  let runStart = -1, runEnd = -1, runPerfStart = 0, runPerfEnd = 0, runSeg = -1, runPass = 1
  const flush = () => {
    if (runStart >= 0 && runPerfEnd > runPerfStart) {
      out.push({
        seqStart: runStart, seqEnd: runEnd,
        perfTickStart: runPerfStart, perfTickEnd: runPerfEnd,
        passIndex: runPass, segmentIndex: runSeg,
      })
    }
    runStart = -1
  }

  for (let i = 0; i < occurrences.length; i++) {
    const occ = occurrences[i]
    if (passFilter !== undefined && occ.passIndex !== passFilter) { flush(); continue }
    const lo = Math.max(scoreStart, occ.scoreTickStart)
    const hi = Math.min(scoreEnd, occ.scoreTickEnd)
    if (hi <= lo) { flush(); continue }
    const offset = occ.perfTickStart - occ.scoreTickStart
    const pLo = lo + offset
    const pHi = hi + offset
    if (runStart >= 0 && occ.segmentIndex === runSeg && i === runEnd + 1 && pLo === runPerfEnd) {
      runEnd = i
      runPerfEnd = pHi
    } else {
      flush()
      runStart = i; runEnd = i; runPerfStart = pLo; runPerfEnd = pHi
      runSeg = occ.segmentIndex; runPass = occ.passIndex
    }
  }
  flush()
  return out
}

/**
 * Hydrate a pure `SerializablePassageModelData` payload (e.g., inside `director.worker.ts`)
 * with zero DOM / `DOMParser` access, attaching timing & interval query methods cleanly.
 */
export function hydratePassageModel(
  data: SerializablePassageModelData,
  alignment: readonly AlignmentPoint[],
  durationSec: number,
  globalDelayMs: number
): OccurrencePassageModel {
  const partById = new Map<string, PartRosterInfo>()
  for (const p of data.roster.parts) partById.set(p.partId, p)
  const roster: ExtractedScoreRoster = { ...data.roster, partById }

  const { occurrences, measureCount: M, staffCount: S, soundingIntervals } = data

  const soundingMaskForPerfInterval = (startPerfTick: number, endPerfTick: number): Uint8Array => {
    const mask = new Uint8Array(S)
    if (endPerfTick <= startPerfTick) return mask
    const stTicks = data.soundingStateTicks
    const stMasks = data.soundingStateMasks
    if (stTicks && stMasks && stTicks.length > 0) {
      let lo = 0, hi = stTicks.length - 1, idx = -1
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1
        if (stTicks[mid] <= startPerfTick) { idx = mid; lo = mid + 1 }
        else hi = mid - 1
      }
      const orRow = (rowIdx: number) => {
        const base = rowIdx * S
        for (let s = 0; s < S; s++) if (stMasks[base + s]) mask[s] = 1
      }
      if (idx >= 0) orRow(idx)
      for (let i = idx + 1; i < stTicks.length && stTicks[i] < endPerfTick; i++) orRow(i)
      return mask
    }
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

  return rebindPassageModelTiming(
    {
      ...data,
      roster,
      serializableData: data,
      soundingMaskForPerfInterval,
      resolveStaffRefToBlocks: (ref: StaffRef) => resolveStaffRefToBlockIds(ref, roster),
    },
    alignment,
    durationSec,
    globalDelayMs
  )
}

/**
 * Build Layer 1 `OccurrencePassageModel` (main thread, where `DOMParser` is available).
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
  const ev = extractObjectiveEvidenceFromDoc(xmlDoc, occurrences, roster)

  // Project plugin director cues across performance occurrences
  const cues: ProjectedCue[] = []
  const maxScoreTick = totalMovementTicks(meter)
  const staffIndexByRef = new Map<string, number>()
  for (const st of roster.staves) staffIndexByRef.set(st.ref, st.flatIndex)

  for (const cueSet of input.cueSets ?? []) {
    const canUseExactStaves = Boolean(rosterHash && cueSet.rosterHash && rosterHash === cueSet.rosterHash)
    for (const cue of cueSet.cues) {
      const rawStart = clamp(cue.tickStart, 0, Math.max(0, maxScoreTick - 1))
      const rawEnd = clamp(cue.tickEnd, rawStart + 1, maxScoreTick)

      const exactBlocks: number[] = []
      if (canUseExactStaves && cue.staves && cue.staves.length > 0) {
        const seen = new Set<number>()
        for (const sref of cue.staves) {
          const sIdx = staffIndexByRef.get(sref)
          if (sIdx === undefined || sIdx < 0 || sIdx >= roster.staffToBlockIdx.length) continue
          const bId = roster.staffToBlockIdx[sIdx]
          if (!seen.has(bId)) { seen.add(bId); exactBlocks.push(bId) }
        }
      }
      // Keep exact singletons separate until R4 applies per-atom tutti clustering.
      const exactStaves = exactBlocks.length > 0
      const requirementBlockSets = exactStaves
        ? exactBlocks.map((b) => [b])
        : resolveSemanticRequirementBlockSets(cue.target, input.partStaffMap, roster)
      if (requirementBlockSets.length === 0) continue

      for (const span of projectScoreSpanToOccurrences(rawStart, rawEnd, occurrences)) {
        cues.push({
          id: `${cue.id}:p${span.passIndex}`,
          exactStaves,
          seqStart: span.seqStart,
          seqEnd: span.seqEnd,
          perfTickStart: span.perfTickStart,
          perfTickEnd: span.perfTickEnd,
          weight: cue.weight,
          requirementBlockSets,
        })
      }
    }
  }

  cues.sort(
    (a, b) =>
      a.perfTickStart - b.perfTickStart ||
      b.weight - a.weight ||
      a.perfTickEnd - b.perfTickEnd ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  )

  // Pack optional timemap sounding states into compact TypedArrays for Worker transfer
  let soundingStateTicks: Int32Array | undefined
  let soundingStateMasks: Uint8Array | undefined
  if (input.soundingStates && input.soundingStates.length > 0 && input.noteToStaffIdx && S > 0) {
    const nSt = input.soundingStates.length
    soundingStateTicks = new Int32Array(nSt)
    soundingStateMasks = new Uint8Array(nSt * S)
    for (let i = 0; i < nSt; i++) {
      const st = input.soundingStates[i]
      soundingStateTicks[i] = st.tick
      const base = i * S
      for (let k = 0; k < st.notesOn.length; k++) {
        const s = input.noteToStaffIdx.get(st.notesOn[k])
        if (s !== undefined && s >= 0 && s < S && !ev.unpitchedOnlyStaff[s]) soundingStateMasks[base + s] = 1
      }
    }
  }

  const { partById: _omitMap, ...serializableRoster } = roster
  void _omitMap
  // Strip megabyte musicXml from serializable worker payload
  const strippedProjection: ContinuousScoreProjection = { ...projection, musicXml: '' }

  const data: SerializablePassageModelData = {
    projection: strippedProjection,
    occurrences,
    measureGeoms,
    staffGeoms,
    inkTable,
    roster: serializableRoster,
    rosterHash,
    staffCount: S,
    blockCount: roster.blocks.length,
    measureCount: M,
    ...ev,
    cues,
    soundingStateTicks,
    soundingStateMasks,
  }

  // Keep full original projection on main-thread model while exposing stripped `serializableData` for Worker transfer
  const hydrated = hydratePassageModel(data, alignment, input.durationSec, input.globalDelayMs)
  return { ...hydrated, projection }
}

/**
 * O(1) timing rebind for a cached `OccurrencePassageModel` when switching recordings or nudging
 * `globalDelayMs` without re-parsing MusicXML or recomputing note extraction.
 */
export function rebindPassageModelTiming(
  model: Omit<OccurrencePassageModel, 'durationSec' | 'secAtPerfTick' | 'perfTickAtSec'>,
  alignment: readonly AlignmentPoint[],
  durationSec: number,
  globalDelayMs: number
): OccurrencePassageModel {
  const safeDuration = Math.max(0, Number.isFinite(durationSec) ? durationSec : 0)
  const delaySec = (Number.isFinite(globalDelayMs) ? globalDelayMs : 0) / 1000
  const maxPerfTick =
    model.occurrences.length > 0
      ? model.occurrences[model.occurrences.length - 1].perfTickEnd
      : alignment.length > 0
        ? alignment[alignment.length - 1].tick
        : 0
  const secAtPerfTick = (perfTick: number) =>
    clamp(tickToTime(perfTick, alignment as AlignmentPoint[]) - delaySec, 0, safeDuration)
  const perfTickAtSec = (sec: number) => {
    if (alignment.length === 0) return 0
    return clamp(Math.round(timeToTick(sec + delaySec, alignment as AlignmentPoint[])), 0, Math.max(0, maxPerfTick))
  }

  return { ...model, durationSec: safeDuration, secAtPerfTick, perfTickAtSec }
}
