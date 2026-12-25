import { sha256Text } from '../../core/alignClient'
import { classifyPartFamily } from '../../core/musicXmlParser'
import { buildPerformanceTimeline } from '../../core/performanceTimeline'
import { barBeatToTick, measureEndTick, meterSpecKey, minMeasureOf, tickToTime } from '../../core/tickMapper'
import { TICKS_PER_QUARTER } from '../../core/types'
import type {
  AlignmentPoint, InstrumentId, MeasureSegment, MeterSpec, MotifDef, OrchestralFamilyId, PulseStripBlockMeta, PulseStripEventTable,
  PulseStripFrameSnapshot, PulseStripSceneSnapshot, ScoreEdition, ScorePulseStripBridge,
} from '../../core/types'
import type { ContinuousScoreProjection } from '../score-verovio/continuousScoreProjection'
import {
  GRAND_STAFF_MIDI_PROGRAMS, NOTE_FLAG_EXPRESSIVE, NOTE_FLAG_PIZZ, NOTE_FLAG_PROMINENCE, NOTE_FLAG_SLUR,
  NOTE_FLAG_SOLO, NOTE_FLAG_TIE_STOP, NOTE_FLAG_TREMOLO, NOTE_FLAG_UNPITCHED,
  type ExtractedScoreRoster, type OccurrencePassageModel, type PartRosterInfo, type SerializableNoteTable,
} from '../score-verovio/occurrencePassageModel'
import type { ScrollCamera } from '../score-verovio/scrollCamera'
import { classifyInstrumentId, INSTRUMENT_TO_FAMILY } from '../score-verovio/timemapIndex'

export const FAMILY_ORDER: readonly OrchestralFamilyId[] = [
  'woodwinds', 'brass', 'percussion', 'harp_keys', 'vocal', 'strings_high', 'strings_low', 'ensemble',
]

/** Notify canvas subscribers synchronously before the score acknowledges a frame. */
export function createPulseStripHub() {
  const listeners = new Set<() => void>()
  let active = false
  let scene: PulseStripSceneSnapshot | null = null
  let frame: PulseStripFrameSnapshot | null = null
  let revision = 0
  const notify = () => listeners.forEach(listener => listener())
  const bridge: ScorePulseStripBridge = {
    isActive: () => active,
    getScene: () => scene,
    getFrame: () => frame,
    subscribe(listener) {
      const first = listeners.size === 0
      listeners.add(listener)
      if (first) hub.onFirstSubscriber?.()
      return () => {
        if (listeners.delete(listener) && !listeners.size) hub.onLastSubscriber?.()
      }
    },
  }
  const hub = {
    bridge,
    hasSubscribers: () => listeners.size > 0,
    onFirstSubscriber: null as (() => void) | null,
    onLastSubscriber: null as (() => void) | null,
    setScene(next: PulseStripSceneSnapshot | null, enabled: boolean) {
      const nextActive = enabled && next !== null
      if (next === scene && nextActive === active) return
      frame = null
      scene = next
      active = nextActive
      notify()
    },
    publish(next: Omit<PulseStripFrameSnapshot, 'revision'>) {
      if (!active) return
      frame = { ...next, revision: ++revision }
      notify()
    },
  }
  return hub
}

const tags: Record<InstrumentId, string> = {
  piccolo: 'Picc', flute: 'Fl', oboe: 'Ob', english_horn: 'E.Hn', clarinet: 'Cl',
  bass_clarinet: 'B.Cl', bassoon: 'Bsn', contrabassoon: 'Cbsn', horn: 'Hn',
  trumpet: 'Trp', trombone: 'Trb', tuba: 'Tba', timpani: 'Timp', percussion: 'Perc',
  harp: 'Hp', piano: 'Pno', celesta: 'Cel', organ: 'Org', violin_1: 'Vln I',
  violin_2: 'Vln II', viola: 'Vla', cello: 'Vc', contrabass: 'Cb', soprano: 'Sop',
  alto: 'Alt', tenor: 'Ten', bass_voice: 'Bass', choir: 'Choir',
}

const percussionTags: [RegExp, string][] = [
  [/\b(cym\w*|becken|piatti)\b|钹/i, 'Cym'],
  [/\b(tri|triang\w*)\b|三角铁/i, 'Tri'],
  [/\b(bass\s*drum|b\.?\s*dr|gro[ßs]+e\s*trommel|gran\s*cassa)\b|大鼓/i, 'B.Dr'],
  [/\b(snare(\s*drum)?|side\s*drum|s\.?\s*dr|kleine\s*trommel)\b|小鼓/i, 'S.Dr'],
  [/\b(tam([ -]?tam)?|gong)\b|锣/i, 'Tam'],
  [/\bglock\w*|钟琴/i, 'Glock'],
  [/\bxyl\w*|木琴/i, 'Xyl'],
  [/\b(tamb\w*|schellentrommel)\b|铃鼓/i, 'Tamb'],
]

// Supplement the shared classifier for plurals, orchestral abbreviations and compound names.
const aliases: [RegExp, InstrumentId][] = [
  [/\b(english\s*horns?|englisches horn|cor anglais|e\.?\s*hn)\b|英国管/i, 'english_horn'],
  [/\b(bass[ -]?(clar\w*|klar\w*)|b\.?\s*cl)\b|低音单簧管/i, 'bass_clarinet'],
  [/\b(contrabassoons?|kontrafagott\w*|double\s*bassoons?|cbsn)\b|低音大管/i, 'contrabassoon'],
  [/\b(piccolos?|ottavino)\b|短笛/i, 'piccolo'],
  [/\b(flutes?|fluteall|flöten|flauti)\b|长笛/i, 'flute'],
  [/\boboes?\b|双簧管/i, 'oboe'],
  [/\b(clarinets?|klarinetten?|clarinetti|cl)\b|单簧管/i, 'clarinet'],
  [/\b(bassoons?|fagott[ei]|bsn)\b|大管/i, 'bassoon'],
  [/\b(trumpets?|trompeten?|trompetas?|trombe|trp)\b|小号/i, 'trumpet'],
  [/\b((?:bass\s*)?trombones?|posaunen?|trb)\b|长号/i, 'trombone'],
  [/\b(tubas?|tba)\b|大号/i, 'tuba'],
  [/\b(horns?|corni|trompas?|hn)\b|圆号/i, 'horn'],
  [/\b(timpani|kettledrums?)\b|定音鼓/i, 'timpani'],
  [/\b(harps?|harfen)\b|竖琴/i, 'harp'],
  [/\bpno\b|钢琴/i, 'piano'], [/\bcel\b|钢片琴/i, 'celesta'], [/\borg\b|管风琴/i, 'organ'],
  [/\b(?:zweite\w*|second[aeio]?s?|deuxi[èe]mes?)\s*(?:viol[ií]n\w*|violons?|geigen?)\b/i, 'violin_2'],
  [/\b(?:viol[ií]n\w*|violons?|geigen?)\s*(?:zweite\w*|second[aeio]?s?|deuxi[èe]mes?)\b/i, 'violin_2'],
  [/\b((viol[ií]n\w*|violons?|vln?|geigen?)\.?\s*(2|ii)|(?:2|ii)\.?\s*(viol[ií]n\w*|violons?))\b|第二小提琴|二提/i, 'violin_2'],
  [/\b(viol[ií]n\w*|violons?|vln?|geigen?)\b|小提琴/i, 'violin_1'],
  [/\b(violas?|bratschen)\b|中提琴/i, 'viola'],
  [/\b(cellos?|violoncelli)\b|大提琴/i, 'cello'],
  [/\b(contrabasses|double\s*bass(?:es)?|basses|kontrabässe)\b|低音提琴/i, 'contrabass'],
  [/\bsop\b|女高音/i, 'soprano'], [/女中音/i, 'alto'], [/\bten\b|男高音/i, 'tenor'],
  [/^bass(\s+(i+|\d+))?$/i, 'bass_voice'], [/合唱/i, 'choir'],
]

export function describePart(label: string, sound = '') {
  // Keep PDMX desk numbers together (12 vs 2). Match joined compounds in the aliases above.
  const name = label
    .replace(/(\p{L})(\d)/gu, '$1 $2')
    .replace(/(\d)(\p{L})/gu, '$1 $2')
  const percussion = percussionTags.find(([pattern]) => pattern.test(name))
    ?? percussionTags.find(([pattern]) => pattern.test(sound.replace(/[.-]/g, ' ')))
  const instrumentId = percussion ? 'percussion' :
    aliases.find(([pattern]) => pattern.test(name))?.[1] ?? classifyInstrumentId(name) ??
    classifyInstrumentId(sound.replace(/[.-]/g, ' '))
  const familyId = instrumentId ? INSTRUMENT_TO_FAMILY[instrumentId] : classifyPartFamily(name).id
  const shortTag = percussion?.[1] ?? (instrumentId ? tags[instrumentId] : pyStrip(label).slice(0, 6))
  return { instrumentId, familyId, shortTag }
}

// A sparse table gives the maximum release (and its row) in ANY range in O(1).
// Two overlapping power-of-two ranges cover it. Build once per event table.
function indexMaxEnd(ends: Float64Array) {
  const levels = [Uint32Array.from({ length: ends.length }, (_, i) => i)]
  for (let width = 2; width <= ends.length; width *= 2) {
    const prev = levels[levels.length - 1]
    const rows = new Uint32Array(ends.length - width + 1)
    for (let i = 0; i < rows.length; i++) {
      const a = prev[i], b = prev[i + width / 2]
      rows[i] = ends[a] >= ends[b] ? a : b
    }
    levels.push(rows)
  }
  return levels
}

/** Report overlaps in paint order. After one upper bound, each successful split
 * emits one event and creates at most two more queries, even for sparse drones.
 * Use an explicit stack because monotonically increasing ends can skew the splits. */
export function visiblePulseRows(events: PulseStripEventTable, left: number, right: number) {
  const { worldXStart, worldXEnd, maxEndIndex } = events
  let lo = 0
  let hi = bound(worldXStart, right, true)
  const pending: number[] = []
  const visible: number[] = []
  while (true) {
    while (lo < hi) {
      const level = 31 - Math.clz32(hi - lo)
      const rows = maxEndIndex[level]
      const a = rows[lo], b = rows[hi - 2 ** level]
      const peak = worldXEnd[a] >= worldXEnd[b] ? a : b
      if (worldXEnd[peak] < left) break
      pending.push(hi, peak)
      hi = peak
    }
    if (!pending.length) return visible
    const peak = pending.pop()!
    visible.push(peak)
    lo = peak + 1
    hi = pending.pop()!
  }
}

function child(el: Element, name: string) {
  for (const item of el.children) if (item.localName === name) return item
}

// Python str.isspace() includes NEL and the information separators, and excludes BOM.
const PY_WS = '[\\t\\n\\x0b\\x0c\\r\\x1c-\\x1f\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]'
const pyEdges = new RegExp('^' + PY_WS + '+|' + PY_WS + '+$', 'gu')
const pySpaces = new RegExp(PY_WS + '+', 'gu')
const pyStrip = (s: string) => s.replace(pyEdges, '')
const pyNormWs = (s: string) => pyStrip(s).replace(pySpaces, ' ')

function text(el: Element, name: string) {
  return pyStrip(child(el, name)?.textContent ?? '')
}

function partIdOf(el: Element) {
  return pyStrip(el.getAttribute('id') ?? '')
}

function children(el: Element, name: string) {
  return Array.from(el.children).filter(item => item.localName === name)
}

interface TieEndpoint {
  visit?: MeasureVisit
  explicitPass: boolean
}

interface TieIdentity {
  key: string
  start?: TieEndpoint
  stop?: TieEndpoint
}

function partStaffNumber(note: Element, part: PartRosterInfo) {
  const staff = Number.parseInt(text(note, 'staff'), 10) || 1
  return Math.max(1, Math.min(staff, part.staffCount))
}

function matchesTimeOnly(attr: string | null | undefined, passIndex: number): boolean {
  return !attr || !pyStrip(attr) || attr.split(',').some(pass => rosterInteger(pass, 0) === passIndex)
}

function endingNumbers(attr: string | null, maxVisits: number) {
  const numbers: number[] = []
  for (const item of attr?.split(',') ?? []) {
    const range = /^(\d+)(?: ?- ?(\d+))?$/.exec(pyNormWs(item))
    if (!range) continue
    const first = Number(range[1]), last = Number(range[2] ?? range[1])
    if (first < 1 || !Number.isSafeInteger(last)) continue
    // Even a very large range only needs one entry per possible visit.
    for (let n = first; n <= last && numbers.length < maxVisits; n++) numbers.push(n)
  }
  return numbers
}

function noteTie(note: Element, staffIdx: number, voice: string, concertMidi: number) {
  // Playback ties take precedence over their notation duplicates.
  const ties = children(note, 'tie')
  if (!ties.length) {
    for (const notation of children(note, 'notations')) ties.push(...children(notation, 'tied'))
  }
  if (!ties.length) return
  const start = ties.find(el => el.getAttribute('type') === 'start')
  const stop = ties.find(el => el.getAttribute('type') === 'stop')
  if (!start && !stop) return
  const unpitched = child(note, 'unpitched')
  const pitch = unpitched ?? child(note, 'pitch')
  if (!pitch) return
  const step = text(pitch, unpitched ? 'display-step' : 'step')
  const octave = text(pitch, unpitched ? 'display-octave' : 'octave')
  if (!unpitched && (!step || !octave)) return
  const sound = unpitched ? 'unpitched' : Number(text(pitch, 'alter'))
  const instrument = pyStrip(child(note, 'instrument')?.getAttribute('id') ?? '')
  const key = JSON.stringify([staffIdx, voice, instrument, step, octave, sound, concertMidi])
  // undefined means no endpoint. null means an endpoint on every pass.
  return { key, startTimeOnly: start?.getAttribute('time-only'), stopTimeOnly: stop?.getAttribute('time-only') }
}

function canJoinTie(prev: TieEndpoint, cur: TieEndpoint, onset: number) {
  const prevOcc = prev.visit, curOcc = cur.visit
  if (!prevOcc || !curOcc) return prevOcc === curOcc // XML-less fixtures have no visits.
  if (prevOcc.seq === curOcc.seq) return true
  if (prevOcc.seq + 1 !== curOcc.seq || onset !== curOcc.perfTickStart) return false
  // A backward repeat needs a pass qualifier on at least one matching endpoint.
  return curOcc.urtextM > prevOcc.urtextM || prev.explicitPass || cur.explicitPass
}

type PulseAttacks = Pick<PulseStripEventTable,
  'count' | 'blockIdx' | 'staffIdx' | 'voices' | 'onsetTick' | 'offTick' | 'concertMidi' | 'flags' | 'dynamicLevel'>

interface XmlNotes {
  blockIdx: number[]
  staffIdx: number[]
  voices: string[]
  onsetTick: number[]
  offTick: number[]
  concertMidi: number[]
  dynamicLevel: number[]
  flags: number[]
}

function coalesceNotes(
  notes: XmlNotes | PulseAttacks,
  ties?: ReadonlyMap<number, TieIdentity>,
): PulseAttacks {
  const order = Uint32Array.from({ length: notes.onsetTick.length }, (_, i) => i)
  order.sort((a, b) => notes.onsetTick[a] - notes.onsetTick[b])
  const releases = new Map<string, { row: number, start: TieEndpoint }[]>()
  const attacks: number[] = []
  const ends: number[] = []
  const flags: number[] = []
  for (const i of order) {
    const onset = notes.onsetTick[i]
    const off = notes.offTick[i]
    if (off <= onset) continue
    const tie = ties?.get(i)
    const previous = tie?.stop ? releases.get(`${tie.key}/${onset}`)?.pop() : undefined
    let row = previous && tie?.stop && canJoinTie(previous.start, tie.stop, onset) ? previous.row : undefined
    if (row === undefined) {
      row = attacks.length
      attacks.push(i)
      flags.push(notes.flags[i])
    } else {
      flags[row] |= notes.flags[i] & ~NOTE_FLAG_TIE_STOP
    }
    ends[row] = off
    if (tie?.start) {
      const release = `${tie.key}/${off}`
      const rows = releases.get(release) ?? []
      rows.push({ row, start: tie.start })
      releases.set(release, rows)
    }
  }

  return {
    count: attacks.length,
    blockIdx: Uint16Array.from(attacks, i => notes.blockIdx[i]),
    staffIdx: Uint16Array.from(attacks, i => notes.staffIdx[i]),
    voices: attacks.map(i => notes.voices[i]),
    onsetTick: Int32Array.from(attacks, i => notes.onsetTick[i]), offTick: Int32Array.from(ends),
    concertMidi: Int16Array.from(attacks, i => notes.concertMidi[i]),
    dynamicLevel: Float32Array.from(attacks, i => notes.dynamicLevel[i]),
    flags: Uint8Array.from(flags),
  }
}

export function buildPulseEvents(
  notes: SerializableNoteTable, blocks: readonly PulseStripBlockMeta[],
  secAtTick: (tick: number) => number, xAtTick: (tick: number) => number,
  ties?: ReadonlyMap<number, TieIdentity>,
): PulseStripEventTable {
  // XML-less fixtures have no physical staff or voice identities.
  const attacks = coalesceNotes({
    ...notes, staffIdx: notes.blockIdx.map(b => blocks[b].startStaff), voices: new Array(notes.count).fill('1'),
  }, ties)
  return projectPulseEvents(attacks, blocks, secAtTick, xAtTick)
}

function projectPulseEvents(
  attacks: PulseAttacks, blocks: readonly PulseStripBlockMeta[],
  secAtTick: (tick: number) => number, xAtTick: (tick: number) => number,
): PulseStripEventTable {
  const { count } = attacks
  const events = {
    ...attacks, familyIdx: new Uint8Array(count),
    onsetSec: new Float64Array(count), offSec: new Float64Array(count),
    worldXStart: new Float64Array(count), worldXEnd: new Float64Array(count),
  }
  // Chords and tutti share endpoints. Invert the alignment spline just once per tick.
  const times = new Map<number, number>()
  const seconds = (tick: number) => {
    const cached = times.get(tick)
    if (cached !== undefined) return cached
    const sec = secAtTick(tick)
    times.set(tick, sec)
    return sec
  }
  for (let i = 0; i < count; i++) {
    events.familyIdx[i] = FAMILY_ORDER.indexOf(blocks[attacks.blockIdx[i]].familyId)
    const start = attacks.onsetTick[i], end = attacks.offTick[i]
    events.onsetSec[i] = seconds(start)
    events.offSec[i] = seconds(end)
    const x = events.worldXStart[i] = xAtTick(start)
    events.worldXEnd[i] = Math.max(x, xAtTick(end))
  }
  return { ...events, maxEndIndex: indexMaxEnd(events.worldXEnd) }
}

function markUnpitched(block: PulseStripBlockMeta) {
  block.isUnpitched = true
  if (block.familyId === 'ensemble') {
    block.familyId = 'percussion'
    block.instrumentId = 'percussion'
    block.shortTag = 'Perc'
  }
}

interface PartNames {
  label: string
  authoredLabel: string
}

const GRAND_STAFF_SOUND_EXACT = new Set([
  'pluck.harp', 'pitched-percussion.marimba', 'pitched-percussion.vibraphone', 'pitched-percussion.celesta',
])

function rosterInteger(value: string, fallback: number) {
  const normalized = pyStrip(value)
  return /^[+-]?\d+$/.test(normalized) && Number.isSafeInteger(Number(normalized)) ? Number(normalized) : fallback
}

type PulseRoster = Omit<ExtractedScoreRoster, 'familyByBlock'>

interface SourcePart extends PartRosterInfo {
  idTag: string
  multiStaffTopology: 'grand' | 'divisi'
}

function canonicalLine(part: SourcePart, count = part.staffCount, topology = part.topology) {
  return `${part.partId}:${count}:${topology}:${part.midiProgram}:${part.idTag}`
}

// Mirror pipeline/score_roster.py on the original part list, including silent
// measures that are absent from the performed (and engraved) projection.
function readSourceRoster(root: Element) {
  const partEls = new Map(children(root, 'part').map(el => [partIdOf(el), el]))
  const parts: SourcePart[] = []
  const staves: PulseRoster['staves'][number][] = []
  const blocks: PulseRoster['blocks'][number][] = []
  const names = new Map<string, PartNames>()
  for (const part of children(root, 'part-list').flatMap(list => children(list, 'score-part'))) {
    const partId = partIdOf(part)
    if (!partId) continue
    const firstText = (parent: string, tag: string) =>
      children(part, parent).map(el => child(el, tag)).find(Boolean)?.textContent ?? ''
    const partName = text(part, 'part-name')
    const label = pyNormWs(partName)
    const instrumentName = pyStrip(firstText('score-instrument', 'instrument-name'))
    const authoredLabel = label || pyNormWs(instrumentName)
    const instrumentSound = pyNormWs(firstText('score-instrument', 'instrument-sound')).toLowerCase()
    const midiProgram = Math.max(0, rosterInteger(firstText('midi-instrument', 'midi-program'), 0))
    names.set(partId, {
      label: partName || text(part, 'part-abbreviation') || instrumentName,
      authoredLabel,
    })

    const body = partEls.get(partId)
    let staffCount = 1
    const clefs = new Map<number, string>()
    for (const measure of body ? children(body, 'measure') : []) {
      for (const attributes of children(measure, 'attributes')) {
        for (const el of children(attributes, 'staves')) {
          staffCount = Math.max(staffCount, rosterInteger(el.textContent ?? '', 1))
        }
        if (midiProgram || instrumentSound || clefs.size >= 2) continue
        for (const clef of children(attributes, 'clef')) {
          const number = rosterInteger(clef.getAttribute('number') ?? '1', 1)
          const sign = text(clef, 'sign').toUpperCase()
          if (sign && !clefs.has(number)) clefs.set(number, sign)
        }
      }
    }
    const mixedGf = clefs.get(1) === 'G' && clefs.get(2) === 'F'
    const multiStaffTopology = GRAND_STAFF_MIDI_PROGRAMS.has(midiProgram) ||
      instrumentSound.startsWith('keyboard.') || GRAND_STAFF_SOUND_EXACT.has(instrumentSound) || mixedGf
      ? 'grand' : 'divisi'
    const topology = staffCount > 1 ? multiStaffTopology : 'single'
    const grand = topology === 'grand'
    const idTag = instrumentSound || (midiProgram ? '' : authoredLabel.toLowerCase())
    parts.push({ partId, label, staffCount, topology, midiProgram, instrumentSound, firstStaffIndex: staves.length,
      idTag, multiStaffTopology })
    for (let staffInPart = 1; staffInPart <= staffCount; staffInPart++) {
      const flatIndex = staves.length
      const ref = staffCount === 1 ? partId : `${partId}#${staffInPart}`
      if (!grand || staffInPart === 1) {
        blocks.push({
          id: blocks.length, startStaff: flatIndex, endStaff: grand ? flatIndex + staffCount - 1 : flatIndex,
          topology, partId, canonicalRef: grand ? partId : ref,
        })
      }
      staves.push({ flatIndex, partId, staffInPart, ref, topology, blockId: blocks.length - 1,
        label: staffCount === 1 ? label : `${label} (${staffInPart})` })
    }
  }
  return {
    canonicalText: parts.map(part => canonicalLine(part)).join('\n'), parts, blocks, staves, names,
    staffToBlockIdx: Int32Array.from(staves, s => s.blockId), partById: new Map(parts.map(p => [p.partId, p])),
  }
}

// Keep only the most recent source and share in-flight verification across views.
// The decoded DOM can be released immediately after extracting the roster.
let lastSource: { xml: string, roster: ReturnType<typeof readSourceRoster>, hash?: Promise<string | undefined> } | undefined

function sourceEntry(xml: string, root?: Element) {
  if (lastSource?.xml !== xml) {
    lastSource = { xml, roster: readSourceRoster(root ?? new DOMParser().parseFromString(xml, 'application/xml').documentElement) }
  }
  return lastSource
}

export function extractCanonicalSourceRoster(sourceMusicXml: string) {
  return sourceEntry(sourceMusicXml).roster
}

// Match the per-part MusicXML limit in timemapIndex.buildPartStaffMap.
const MAX_PART_STAVES = 16

// Verify the displayed XML first. Trimming a silent lead-in can change the
// staff counts and clef-derived topology, but leaves instrument identities intact.
export async function recoverAuthoritativeRoster(
  xml: string, motifs: readonly MotifDef[], expectedHash: string, signal?: AbortSignal,
) {
  const unverified = { rosterHash: undefined }
  if (!/^[0-9a-f]{16}$/.test(expectedHash) || !globalThis.crypto?.subtle) return unverified
  const direct = await computeCanonicalRosterHash(xml)
  if (!direct || signal?.aborted) return unverified
  const { parts, partById, staves } = extractCanonicalSourceRoster(xml)
  if (direct === expectedHash) return { rosterHash: direct, staffRefs: staves.map(s => s.ref) }

  const maxRef = new Map<string, number>()
  for (const motif of motifs) {
    for (const occurrence of motif.occurrences) {
      for (const ref of occurrence.staves ?? []) {
        const match = /^([^#\s]+)(?:#([1-9][0-9]*))?$/.exec(ref)
        if (!match || !partById.has(match[1])) return unverified
        if (match[2]) {
          const staff = Number(match[2])
          if (staff > MAX_PART_STAVES) return unverified
          maxRef.set(match[1], Math.max(maxRef.get(match[1]) ?? 0, staff))
        }
      }
    }
  }
  const lines = parts.map(part => canonicalLine(part))

  // A silent opening often declares the same extra staves for an entire
  // section. Try those layouts before enumerating individual desk changes.
  function* sectionVariants() {
    const sections = new Map<string, number[]>()
    parts.forEach((part, index) => {
      if (part.staffCount >= MAX_PART_STAVES) return
      const { instrumentId, familyId } = describePart(part.label, part.instrumentSound)
      for (const key of [instrumentId, 'family:' + familyId]) {
        if (!key) continue
        if (!sections.has(key)) sections.set(key, [])
        sections.get(key)!.push(index)
      }
    })
    const seen = new Set<string>()
    for (const indices of sections.values()) {
      if (indices.length < 2 || seen.has(indices.join())) continue
      seen.add(indices.join())
      for (const delta of [1, 2]) {
        if (indices.some(i => parts[i].staffCount + delta > MAX_PART_STAVES)) continue
        for (const i of indices) {
          const part = parts[i]
          lines[i] = canonicalLine(part, part.staffCount + delta, part.multiStaffTopology)
        }
        yield lines.join('\n')
      }
      for (const i of indices) lines[i] = canonicalLine(parts[i])
    }
  }
  const choices = parts.map((part, index) => {
    const alternatives: { count: number, line: string }[] = []
    const ref = maxRef.get(part.partId)
    const minimum = ref ? Math.max(2, ref) : 0
    const preferred = part.multiStaffTopology
    // The first G/F clefs can disappear even if the staff count stays the same.
    for (let count = Math.max(2, part.staffCount); count <= MAX_PART_STAVES; count++) {
      if (count !== part.staffCount) alternatives.push({ count, line: canonicalLine(part, count, preferred) })
      alternatives.push({ count, line: canonicalLine(part, count, preferred === 'grand' ? 'divisi' : 'grand') })
    }
    return { index, alternatives, required: minimum > part.staffCount, minimum }
  }).filter(choice => choice.alternatives.length)

  // Try every single part, including unreferenced parts. Bound the subsequent
  // Cartesian search and prioritize parts addressed by numbered staff refs.
  choices.sort((a, b) => Number(b.required) - Number(a.required) || b.minimum - a.minimum)
  const requiredCount = choices.filter(choice => choice.required).length
  const selected: typeof choices = []
  function* variants(at: number): Generator<string> {
    const { index, alternatives, minimum } = selected[at]
    const original = lines[index]
    for (const { count, line } of alternatives) {
      if (selected.length > 1 && count < minimum) continue
      lines[index] = line
      if (at + 1 === selected.length) yield lines.join('\n')
      else yield* variants(at + 1)
    }
    lines[index] = original
  }
  // Finish the numbered parts' combinations before trying unrelated parts.
  function* candidates(start: number, remaining: number): Generator<string> {
    for (let i = start; i <= choices.length - remaining; i++) {
      // A numbered reference to a missing staff forces this part into every combination.
      if (selected.length + remaining > 1 && start < requiredCount && i !== start) break
      selected.push(choices[i])
      if (remaining === 1) yield* variants(0)
      else yield* candidates(i + 1, remaining - 1)
      selected.pop()
    }
  }
  function* layouts() {
    yield* sectionVariants()
    // Reserve enough for every topology/count pairing of two numbered parts.
    let combinationsLeft = maxRef.size >= 2 ? (2 * MAX_PART_STAVES) ** 2 : 64
    for (let size = 1; size <= choices.length; size++) {
      if (size > 1 && size < requiredCount) continue
      for (const candidate of candidates(0, size)) {
        if (size > 1 && combinationsLeft-- <= 0) return
        yield candidate
      }
    }
  }
  for (const candidate of layouts()) {
    if (signal?.aborted) return unverified
    const hash = await sha256Text(candidate).catch(() => undefined)
    if (!hash) return unverified
    if (hash.slice(0, 16) !== expectedHash) continue
    // Keep indices in display order. A surviving single hand is still #1.
    const elevated = new Set(parts.filter((part, i) => lines[i] !== canonicalLine(part)).map(part => part.partId))
    const staffRefs = staves.map(({ ref, partId, staffInPart }) =>
      elevated.has(partId) ? `${partId}#${staffInPart}` : ref)
    return { rosterHash: expectedHash, staffRefs }
  }
  return unverified
}

export async function computeCanonicalRosterHash(sourceMusicXml: string) {
  if (!globalThis.crypto?.subtle) return undefined
  const entry = sourceEntry(sourceMusicXml)
  if (!entry.roster.canonicalText) return undefined
  // If verification is unavailable, keep semantic motif matching.
  return entry.hash ??= sha256Text(entry.roster.canonicalText).then(hash => hash.slice(0, 16)).catch(() => undefined)
}

function describeBlocks(
  roster: PulseRoster, notes: PulseAttacks | SerializableNoteTable,
  names?: ReadonlyMap<string, PartNames>, staffGeoms?: OccurrencePassageModel['staffGeoms'],
) {
  const blocks: PulseStripBlockMeta[] = roster.blocks.map(({ startStaff, endStaff, partId, canonicalRef }, blockIdx) => {
    const part = roster.partById.get(partId)
    const name = names?.get(partId)
    const label = name?.label || part?.label || staffGeoms?.[startStaff]?.label ||
      roster.staves[startStaff].label || partId
    return { blockIdx, startStaff, endStaff, partId, canonicalRef, label, authoredLabel: name?.authoredLabel,
      ...describePart(label, part?.instrumentSound), isUnpitched: false }
  })
  for (let i = 0; i < notes.count; i++) {
    if (notes.flags[i] & NOTE_FLAG_UNPITCHED) markUnpitched(blocks[notes.blockIdx[i]])
  }
  return blocks
}

// Match the passage model's MIDI, dynamics and expression flags in both strip modes.
const semitones: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }
const dynamicLevels: Record<string, number> = {
  pppp: 0.5, ppp: 1, pp: 2, p: 3, mp: 4, mf: 5, f: 6, ff: 7, fff: 8, ffff: 8.5,
  fp: 6, sf: 6.5, sfz: 7, sffz: 7.5, fz: 6.5, rf: 6.5, rfz: 6.5,
}

function concertPitch(note: Element, transpose: number) {
  const pitch = child(note, 'pitch')
  if (!pitch || child(note, 'unpitched')) return -1
  const step = semitones[text(pitch, 'step').toUpperCase()]
  const octave = Number.parseInt(text(pitch, 'octave'), 10)
  if (step === undefined || !Number.isFinite(octave)) return -1
  const midi = Math.round((octave + 1) * 12 + step + (Number(text(pitch, 'alter')) || 0) + transpose)
  return midi < 0 ? -1 : midi
}

function staffState() {
  return { dynamic: -1, pizz: false, slurs: 0, prominenceUntil: -1, expressiveUntil: -1, soloUntil: -1 }
}

type StaffState = ReturnType<typeof staffState>

function applyDirection(direction: Element, states: StaffState[], bar: number) {
  const staff = Number.parseInt(text(direction, 'staff'), 10)
  const targets = Number.isFinite(staff) ? [states[Math.max(1, Math.min(staff, states.length)) - 1]] : states
  for (const type of children(direction, 'direction-type')) {
    for (const item of type.children) {
      if (item.localName === 'dynamics') {
        for (const mark of item.children) {
          const level = dynamicLevels[mark.localName]
          if (level !== undefined) for (const state of targets) state.dynamic = level
        }
      } else if (item.localName === 'words') {
        const words = pyNormWs(item.textContent ?? '')
        for (const state of targets) {
          if (/\b(hervortretend|hauptstimme|schalltrichter\s+auf|mit\s+aufgehobenem|marcato\s+assai|en\s+dehors|in\s+rilievo)\b/i.test(words)) {
            state.prominenceUntil = bar + 3
          }
          if (/\b(espress|espr\.?|dolce|cantabile|mit\s+ausdruck|ausdrucksvoll|con\s+espressione|molto\s+espr|sehr\s+gesangvoll)\b/i.test(words)) {
            state.expressiveUntil = bar + 3
          }
          if (/\b(solo|soli)\b/i.test(words) && !/^1\s+solo\b/i.test(words)) state.soloUntil = bar + 3
          if (/\b(pizz\.?|pizzicato)\b/i.test(words)) state.pizz = true
          if (/\barco\b/i.test(words)) state.pizz = false
        }
      }
    }
  }
}

function directionFlags(state: StaffState, bar: number) {
  return (state.pizz ? NOTE_FLAG_PIZZ : 0) |
    (state.prominenceUntil >= bar ? NOTE_FLAG_PROMINENCE : 0) |
    (state.expressiveUntil >= bar ? NOTE_FLAG_EXPRESSIVE : 0) |
    (state.soloUntil >= bar ? NOTE_FLAG_SOLO : 0)
}

function notationFlags(note: Element, state: StaffState) {
  let flags = state.slurs ? NOTE_FLAG_SLUR : 0
  for (const item of child(note, 'notations')?.children ?? []) {
    if (item.localName === 'slur') {
      const type = item.getAttribute('type')
      if (type === 'start') state.slurs++
      if (type === 'stop') state.slurs = Math.max(0, state.slurs - 1)
      if (type === 'start' || type === 'stop') flags |= NOTE_FLAG_SLUR
    } else if (item.localName === 'ornaments' && child(item, 'tremolo')) {
      flags |= NOTE_FLAG_TREMOLO
    }
  }
  return flags
}

interface MeasureVisit {
  seq: number
  urtextM: number
  perfTickStart: number
  perfTickEnd: number
}

// Voltas apply to the whole score even when only one part prints the bracket.
function scoreEndings(parts: Element[][], visits: MeasureVisit[][]) {
  const maxVisits = visits.reduce((max, entries) => Math.max(max, entries.length), 0)
  const endings: (number[] | undefined)[] = []
  const leftForward: boolean[] = []
  const voltaStarts: boolean[] = []
  let active: number[] | undefined
  for (let bar = 0; bar < visits.length; bar++) {
    let endsHere = false
    for (const measures of parts) {
      const measure = measures[bar]
      if (!measure) continue
      for (const barline of children(measure, 'barline')) {
        for (const repeat of children(barline, 'repeat')) {
          const direction = repeat.getAttribute('direction')
          if (direction === 'forward' && barline.getAttribute('location') === 'left') leftForward[bar] = true
          if (direction === 'backward') endsHere = true
        }
        for (const ending of children(barline, 'ending')) {
          const type = ending.getAttribute('type')
          if (type === 'start') {
            const passes = endingNumbers(ending.getAttribute('number'), maxVisits)
            if (passes.length) {
              active = passes
              voltaStarts[bar] = true
            }
          }
          if (type === 'stop' || type === 'discontinue') endsHere = true
        }
      }
    }
    // Include the closing measure and track boundaries even in skipped bars.
    endings[bar] = active
    if (endsHere) active = undefined
  }
  // Match repeat_structure.py. An outer first ending may directly follow an inner last ending.
  const voltaGroupId: number[] = []
  let curGroupMaxPass = 0
  for (let bar = 0; bar < endings.length; bar++) {
    const ending = endings[bar]
    if (!ending) {
      curGroupMaxPass = 0
      continue
    }
    const fresh = !endings[bar - 1] || leftForward[bar] ||
      (voltaStarts[bar] && ending.includes(1) && curGroupMaxPass >= 1)
    voltaGroupId[bar] = fresh ? bar : voltaGroupId[bar - 1]
    curGroupMaxPass = Math.max(fresh ? 0 : curGroupMaxPass, ...ending)
  }
  return { endings, voltaGroupId }
}

// Projection passIndex is cumulative for navigation. MusicXML time-only restarts
// inside a nested repeat each time playback jumps back through its enclosing loop.
function localRepeatPasses(
  occurrences: readonly MeasureVisit[], first: number, { endings, voltaGroupId }: ReturnType<typeof scoreEndings>,
) {
  const passes: number[] = []
  const barVisits: number[] = []
  const voltaReturnByGroup = new Map<number, { target: number, seq: number }>()
  // All bars under one printed bracket share the same array from scoreEndings.
  const endingGroupVisits = new Map<number[], number>()
  const loops: { target: number, end: number, maxReached: number }[] = []
  let prevBar = -1
  for (const { seq, urtextM } of occurrences) {
    const bar = urtextM - first
    const backward = seq > 0 && bar <= prevBar
    if (backward) {
      const group = voltaGroupId[prevBar]
      if (group !== undefined) voltaReturnByGroup.set(group, { target: bar, seq })
      const beforePrev = seq >= 2 ? occurrences[seq - 2].urtextM - first : prevBar
      let repeated = false
      for (let i = loops.length - 1; i >= 0; i--) {
        const inner = loops[i]
        const sibling = group !== undefined && voltaGroupId[inner.end] === group
        if (inner.target === bar && (inner.end === prevBar || sibling)) {
          repeated = true
          continue
        }
        // A shared-start outer loop can have its own endings immediately
        // after the inner group. A forward skip can select another volta.
        const nested = bar < inner.target && inner.end <= prevBar
        const sharedStart = bar === inner.target && inner.end < prevBar && beforePrev === prevBar - 1
        if (!sibling && (nested || sharedStart)) {
          voltaReturnByGroup.delete(voltaGroupId[inner.end])
          for (let b = inner.target; b <= inner.maxReached; b++) {
            barVisits[b] = 0
            const ending = endings[b]
            if (ending) endingGroupVisits.delete(ending)
          }
          loops.splice(i, 1)
        }
      }
      if (!repeated) loops.push({ target: bar, end: prevBar, maxReached: prevBar })
    }
    barVisits[bar] = (barVisits[bar] ?? 0) + 1
    const ending = endings[bar]
    if (ending?.length) {
      // An alternate ending can extend past the backward barline. Ordinary
      // bars after the repeat still belong to the enclosing pass.
      for (const loop of loops) {
        if (voltaGroupId[bar] === voltaGroupId[loop.end]) loop.maxReached = Math.max(loop.maxReached, bar)
      }
      const entering = backward || endings[prevBar] !== ending
      const count = (endingGroupVisits.get(ending) ?? 0) + (entering ? 1 : 0)
      endingGroupVisits.set(ending, count)
      passes[seq] = ending[Math.min(count - 1, ending.length - 1)]
      // A complete set of endings can be performed again directly. The chosen
      // bracket identifies the local pass of the common bars leading into it.
      const group = voltaGroupId[bar]
      const returned = voltaReturnByGroup.get(group)
      if (entering && returned) {
        // Only this loop's common measures inherit the selected ending's pass.
        // Nested repeats keep their own local passes, including their common bars.
        for (let i = returned.seq; i < seq; i++) {
          const b = occurrences[i].urtextM - first
          if (b < returned.target || b >= bar || endings[b]) continue
          if (loops.some(inner => inner.target <= b && b <= inner.maxReached &&
            (inner.target > returned.target || (inner.target === returned.target && inner.end < group)))) continue
          passes[i] = passes[seq]
        }
        voltaReturnByGroup.delete(group)
      }
    } else {
      passes[seq] = barVisits[bar]
    }
    prevBar = bar
  }
  return passes
}

type StaffSpan = Pick<PartRosterInfo, 'firstStaffIndex' | 'staffCount'>

// A later <staves> change can expand the XML roster without adding a row
// to Verovio's continuous system. Only use the opening layout on an exact fit.
function openingStaffRows(root: Element, renderedStaffCount: number) {
  const rows = new Map<string, StaffSpan>()
  let total = 0
  for (const part of children(root, 'part')) {
    const first = child(part, 'measure')
    const staves = first && children(first, 'attributes').map(a => child(a, 'staves')).find(Boolean)
    const staffCount = Math.max(1, rosterInteger(staves?.textContent ?? '', 1))
    rows.set(partIdOf(part), { firstStaffIndex: total, staffCount })
    total += staffCount
  }
  return total === renderedStaffCount ? rows : undefined
}

/** Decode each source note once. The cursor and chord anchor are always in ticks,
 * so changing divisions affects only subsequent durations, including backups. */
function extractXmlAttacks(musicXml: string, occurrences: readonly MeasureVisit[], first?: number,
  opening?: { xml: string, count: number }) {
  const root = new DOMParser().parseFromString(musicXml, 'application/xml').documentElement
  const openingRows = opening && openingStaffRows(opening.xml === musicXml ? root :
    new DOMParser().parseFromString(opening.xml, 'application/xml').documentElement, opening.count)
  const { roster } = sourceEntry(musicXml, root)
  const parts = new Map(children(root, 'part').map(el => [partIdOf(el), children(el, 'measure')]))
  const visits: MeasureVisit[][] = []
  for (const occ of occurrences) {
    const bar = first === undefined ? occ.seq : occ.urtextM - first
    const entries = visits[bar] ??= []
    entries.push(occ)
  }
  // Unfolded XML already has one measure per occurrence and removes volta markings.
  const endings = first === undefined ? { endings: [], voltaGroupId: [] } : scoreEndings([...parts.values()], visits)
  const passes = localRepeatPasses(occurrences, first ?? 0, endings)
  const notes: XmlNotes = {
    onsetTick: [], offTick: [], blockIdx: [], staffIdx: [], voices: [], concertMidi: [], dynamicLevel: [], flags: [],
  }
  const ties = new Map<number, TieIdentity>()
  for (const part of roster.parts) {
    const measures = parts.get(part.partId)
    if (!measures) continue
    const states = Array.from({ length: part.staffCount }, staffState)
    let divisions = 1, baseTranspose = 0
    const staffTranspose = new Map<number, number>()
    for (const [bar, measure] of measures.entries()) {
      if (bar >= visits.length) break
      const transposes: { tick: number, order: number, staffNumber: number | null, chromatic: number }[] = []
      const directions: { tick: number, order: number, el: Element }[] = []
      const pending: {
        el: Element, staffNumber: number, on: number, off: number, notation: number
      }[] = []
      let cursor = 0, lastOnset = 0
      for (const el of measure.children) {
        const tag = el.localName
        if (tag === 'attributes') {
          const next = Number(text(el, 'divisions'))
          if (Number.isFinite(next) && next > 0) divisions = next
          for (const tr of children(el, 'transpose')) {
            const chromatic = (Number(text(tr, 'chromatic')) || 0) + 12 * (Number(text(tr, 'octave-change')) || 0)
            const number = tr.getAttribute('number')
            transposes.push({
              tick: Math.round(cursor), order: transposes.length,
              staffNumber: number === null ? null : Number(number), chromatic,
            })
          }
          continue
        }
        if (tag === 'direction') {
          const offsetTicks = (Number(text(el, 'offset')) || 0) * TICKS_PER_QUARTER / divisions
          directions.push({ tick: Math.round(cursor + offsetTicks), order: directions.length, el })
          continue
        }
        if (tag !== 'note' && tag !== 'backup' && tag !== 'forward') continue
        const duration = Number(text(el, 'duration')) * TICKS_PER_QUARTER / divisions
        if (!Number.isFinite(duration) || duration <= 0) continue
        if (tag !== 'note') {
          cursor = tag === 'backup' ? Math.max(0, cursor - duration) : cursor + duration
          lastOnset = cursor
          continue
        }
        if (child(el, 'grace')) continue
        if (!child(el, 'chord')) {
          lastOnset = cursor
          cursor += duration
        }
        if (child(el, 'rest') || child(el, 'cue')) continue
        const staffNumber = partStaffNumber(el, part)
        // Slur endpoints follow XML order, including in skipped bars.
        const notation = notationFlags(el, states[staffNumber - 1])
        if (!visits[bar]?.length) continue
        const on = Math.round(lastOnset)
        const off = Math.max(on + 1, Math.round(lastOnset + duration))
        pending.push({ el, staffNumber, on, off, notation })
      }

      // A backup can place a later voice before a change already seen in the XML.
      if (transposes.length || directions.length) {
        transposes.sort((a, b) => a.tick - b.tick || a.order - b.order)
        directions.sort((a, b) => a.tick - b.tick || a.order - b.order)
        pending.sort((a, b) => a.on - b.on)
      }
      let nextTranspose = 0, nextDirection = 0
      const applyThrough = (tick: number) => {
        while (nextDirection < directions.length && directions[nextDirection].tick <= tick) {
          applyDirection(directions[nextDirection++].el, states, bar)
        }
        while (nextTranspose < transposes.length && transposes[nextTranspose].tick <= tick) {
          const { staffNumber, chromatic } = transposes[nextTranspose++]
          if (staffNumber === null) {
            baseTranspose = chromatic
            staffTranspose.clear()
          } else {
            staffTranspose.set(staffNumber, chromatic)
          }
        }
      }
      for (const { el, staffNumber, on, off, notation } of pending) {
        applyThrough(on)
        const state = states[staffNumber - 1]
        const staff = part.firstStaffIndex + staffNumber - 1
        const voice = text(el, 'voice') || '1'
        const midi = concertPitch(el, staffTranspose.get(staffNumber) ?? baseTranspose)
        const noteTimeOnly = el.getAttribute('time-only')
        const tie = noteTie(el, staff, voice, midi)
        const flags = notation | directionFlags(state, bar) | (midi < 0 ? NOTE_FLAG_UNPITCHED : 0)
        for (const visit of visits[bar]) {
          const { perfTickStart, perfTickEnd } = visit
          const pass = passes[visit.seq]
          if (perfTickStart + on >= perfTickEnd || !matchesTimeOnly(noteTimeOnly, pass)) continue
          let visitFlags = flags
          if (tie) {
            const { key, startTimeOnly, stopTimeOnly } = tie
            const start = startTimeOnly !== undefined && matchesTimeOnly(startTimeOnly, pass)
              ? { visit, explicitPass: Boolean(pyStrip(noteTimeOnly ?? '') || pyStrip(startTimeOnly ?? '')) } : undefined
            const stop = stopTimeOnly !== undefined && matchesTimeOnly(stopTimeOnly, pass)
              ? { visit, explicitPass: Boolean(pyStrip(noteTimeOnly ?? '') || pyStrip(stopTimeOnly ?? '')) } : undefined
            if (start || stop) ties.set(notes.onsetTick.length, { key, start, stop })
            if (stop) visitFlags |= NOTE_FLAG_TIE_STOP
          }
          notes.onsetTick.push(perfTickStart + on)
          notes.offTick.push(Math.min(perfTickEnd, perfTickStart + off))
          notes.blockIdx.push(roster.staffToBlockIdx[staff])
          notes.staffIdx.push(staff)
          notes.voices.push(voice)
          notes.concertMidi.push(midi)
          notes.dynamicLevel.push(state.dynamic)
          notes.flags.push(visitFlags)
        }
      }
      // Carry changes after the last attack, including in skipped measures.
      applyThrough(Infinity)
    }
  }
  return { attacks: coalesceNotes(notes, ties), roster, openingRows }
}

// A timing rebind shares its projection and roster. Keep XML parsing off that path.
const followCache = new WeakMap<ContinuousScoreProjection, {
  xml: string, first: number | undefined, openingCount?: number, decoded: ReturnType<typeof extractXmlAttacks>
}>()

function followAttacks(
  projection: ContinuousScoreProjection, sourceXml: string | undefined, sourceMeter: MeterSpec, openingCount?: number,
) {
  const xml = sourceXml || projection.musicXml
  if (!xml) return null
  const first = sourceXml || projection.isIdentity ? minMeasureOf(sourceMeter) : undefined
  const cached = followCache.get(projection)
  if (cached?.xml === xml && cached.first === first && cached.openingCount === openingCount) return cached.decoded

  const decoded = extractXmlAttacks(xml, projection.occurrences, first,
    openingCount ? { xml: projection.musicXml, count: openingCount } : undefined)
  followCache.set(projection, { xml, first, openingCount, decoded })
  return decoded
}

/** Match passage timing without building director evidence. Unaligned scores use a linear demo clock. */
export function pulseTiming(
  alignment: readonly AlignmentPoint[], duration: number, globalDelayMs: number, totalPerfTicks: number,
) {
  const aligned = alignment.length >= 2
  const safeDuration = Number.isFinite(duration) ? duration : 0
  const durationSec = aligned ? Math.max(0, safeDuration) : Math.max(1, safeDuration || 60)
  const delaySec = Number.isFinite(globalDelayMs) ? globalDelayMs / 1000 : 0
  const secAtPerfTick = (tick: number) => {
    const time = aligned ? tickToTime(tick, alignment as AlignmentPoint[]) : tick / Math.max(1, totalPerfTicks) * durationSec
    return Math.min(durationSec, Math.max(0, time - delaySec))
  }
  return { durationSec, secAtPerfTick }
}

type PulseSceneInput = Pick<OccurrencePassageModel,
  'projection' | 'roster' | 'staffGeoms' | 'durationSec' | 'secAtPerfTick'> & {
  rosterHash?: string
  noteTable?: SerializableNoteTable
}

// The renderer numbers only the projected staves. Clamp within the same part
// first so a missing piano hand cannot borrow the next instrument's opacity.
function renderedStaffIndices(source: PulseRoster, rows: ReadonlyMap<string, StaffSpan>, count: number) {
  if (!count) return undefined
  const indices = Uint16Array.from(source.staves, staff => {
    const part = rows.get(staff.partId)
    const index = part ? part.firstStaffIndex + Math.min(staff.staffInPart, part.staffCount) - 1 : staff.flatIndex
    return Math.min(index, count - 1)
  })
  return indices.some((index, i) => index !== i) ? indices : undefined
}

export function buildPulseScene(
  model: PulseSceneInput, camera: ScrollCamera, edition: ScoreEdition, sceneKey: string,
  sourceXml?: string, sourceMeter: MeterSpec = model.projection.meter,
): PulseStripSceneSnapshot {
  const { durationSec, projection } = model
  const renderedStaffCount = model.staffGeoms.length
  const decoded = followAttacks(projection, sourceXml, sourceMeter,
    model.roster.staves.length === renderedStaffCount ? undefined : renderedStaffCount)
  const roster = decoded?.roster ?? model.roster
  const notes = decoded?.attacks ?? model.noteTable
  if (!notes) throw new Error('Pulse scene requires MusicXML or a note table')
  const blocks = describeBlocks(roster, notes, decoded?.roster.names, model.staffGeoms)
  const events = 'voices' in notes
    ? projectPulseEvents(notes, blocks, model.secAtPerfTick, camera.xAtTick)
    : buildPulseEvents(notes, blocks, model.secAtPerfTick, camera.xAtTick)
  return {
    sceneKey, sourceMusicXml: sourceXml || projection.musicXml, edition, rosterHash: model.rosterHash,
    staffCount: roster.staves.length, blockCount: blocks.length,
    durationSec, blocks, events,
    opacityStaffIdx: renderedStaffIndices(roster, decoded?.openingRows ?? model.roster.partById, renderedStaffCount),
    staffRefs: roster.staves.map(s => s.ref), totalPerfTicks: projection.totalPerfTicks,
    tickAtWorldX: camera.tickAtX, worldXAtTick: camera.xAtTick,
  }
}

/** Paged overviews need only performance ticks, without camera geometry or recording timing. */
export interface XmlOverviewScene extends Pick<PulseStripSceneSnapshot,
  'edition' | 'rosterHash' | 'staffRefs' | 'blocks' | 'totalPerfTicks'> {
  events: PulseAttacks
}

// Bound retention to the last score. Compare the XML directly to avoid copying it into a composite key.
let lastOverview: { musicXml: string, key: string, scene: XmlOverviewScene } | undefined

export function buildXmlOverviewScene(
  musicXml: string, meter: MeterSpec, segments?: readonly MeasureSegment[],
  edition: ScoreEdition = 'study', rosterHash?: string,
): XmlOverviewScene {
  const key = meterSpecKey(meter) + '|' + JSON.stringify([segments, edition, rosterHash])
  if (lastOverview?.musicXml === musicXml && lastOverview.key === key) return lastOverview.scene

  const timeline = buildPerformanceTimeline(meter, segments)
  const first = minMeasureOf(meter)
  const occurrences: MeasureVisit[] = []
  for (const segment of timeline.segments) {
    const offset = segment.perfTickStart - segment.scoreTickStart
    for (let m = segment.startM; m <= segment.endM; m++) {
      occurrences.push({
        perfTickStart: barBeatToTick(m, 1, meter) + offset, perfTickEnd: measureEndTick(m, meter) + offset,
        seq: occurrences.length, urtextM: m,
      })
    }
  }
  const { attacks: events, roster } = extractXmlAttacks(musicXml, occurrences, first)
  const blocks = describeBlocks(roster, events, roster.names)
  const scene = {
    edition, rosterHash, staffRefs: roster.staves.map(s => s.ref), blocks, events, totalPerfTicks: timeline.totalPerfTicks,
  }
  lastOverview = { musicXml, key, scene }
  return scene
}

/** Lower bound, or upper bound when inclusiveEnd is true. */
export function bound(values: Float64Array, x: number, inclusiveEnd = false): number {
  let lo = 0
  let hi = values.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (values[mid] < x || (inclusiveEnd && values[mid] === x)) lo = mid + 1
    else hi = mid
  }
  return lo
}

interface BlockActivity {
  starts: Float64Array
  ends: Float64Array
}

interface StaffActivity {
  blockIdx: number
  opacityStaff: number
  activity: BlockActivity
}

const activityCache = new WeakMap<PulseStripSceneSnapshot, StaffActivity[]>()

export function opacityStaffForEvent(scene: PulseStripSceneSnapshot, row: number) {
  const staff = scene.events.staffIdx[row]
  return scene.opacityStaffIdx?.[staff] ?? staff
}

/** A single source block can span independently folded staves in the performed score. */
export function indexBlockActivity(scene: PulseStripSceneSnapshot) {
  const cached = activityCache.get(scene)
  if (cached) return cached
  const { events } = scene
  const intervals = scene.blocks.map(() => new Map<number, { starts: number[], ends: number[] }>())
  for (let i = 0; i < events.count; i++) {
    const byStaff = intervals[events.blockIdx[i]]
    const staff = opacityStaffForEvent(scene, i)
    let spans = byStaff.get(staff)
    if (!spans) {
      spans = { starts: [], ends: [] }
      byStaff.set(staff, spans)
    }
    const { starts, ends } = spans
    const last = ends.length - 1
    if (last >= 0 && events.onsetSec[i] <= ends[last]) {
      ends[last] = Math.max(ends[last], events.offSec[i])
    } else {
      starts.push(events.onsetSec[i])
      ends.push(events.offSec[i])
    }
  }
  const activity = intervals.flatMap((byStaff, blockIdx) =>
    Array.from(byStaff, ([opacityStaff, { starts, ends }]) => ({
      blockIdx, opacityStaff, activity: { starts: Float64Array.from(starts), ends: Float64Array.from(ends) },
    })))
  activityCache.set(scene, activity)
  return activity
}

export function blockAlert(activity: BlockActivity, timeSec: number): 'sounding' | 'soon' | null {
  const next = bound(activity.starts, timeSec, true)
  if (next > 0 && activity.ends[next - 1] > timeSec) return 'sounding'
  return activity.starts[next] <= timeSec + 1.3 ? 'soon' : null
}
