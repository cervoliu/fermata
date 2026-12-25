import type { VerovioTimemapEntry } from 'verovio/esm'
import {
  InstrumentId,
  MeterSpec,
  OrchestralFamilyId,
  SemanticTarget,
  TICKS_PER_QUARTER,
} from '../../core/types'
import { barBeatToTick, hasPickupMeasure, measureEndTick } from '../../core/tickMapper'
import { assertTimemapTicksValid } from '../../core/invariants'
import { classifyPartFamily } from '../../core/musicXmlParser'

export interface PartStaffMap {
  byInstrument: Map<InstrumentId, number[]>
  byFamily: Map<OrchestralFamilyId, number[]>
}

const INSTRUMENT_PATTERNS: Array<[RegExp, InstrumentId, OrchestralFamilyId]> = [
  [/\bpicc(olo)?\b/i, 'piccolo', 'woodwinds'],
  [/\bfl(ute|auto|öte|ote)?\b/i, 'flute', 'woodwinds'],
  [/\b(english\s*horn|cor\s*anglais|englischhorn)\b/i, 'english_horn', 'woodwinds'],
  [/\bob(oe|oa)?\b/i, 'oboe', 'woodwinds'],
  [/\bbass\s*clar(inet)?\b/i, 'bass_clarinet', 'woodwinds'],
  [/\b(clar(inet|inette)?|klarinette)\b/i, 'clarinet', 'woodwinds'],
  [/\b(contrabassoon|kontrafagott|double\s*bassoon)\b/i, 'contrabassoon', 'woodwinds'],
  [/\b(bassoon|fagott|fagotto)\b/i, 'bassoon', 'woodwinds'],
  [/\b(horn|corno|cor\b|hörner|hrn)\b/i, 'horn', 'brass'],
  [/\b(trumpet|tromba|trompete|tpt)\b/i, 'trumpet', 'brass'],
  [/\b(trombone|posaune|tbn)\b/i, 'trombone', 'brass'],
  [/\btuba\b/i, 'tuba', 'brass'],
  [/\b(timp(ani)?|pauken?)\b/i, 'timpani', 'percussion'],
  [/\b(perc(ussion)?|drum|cymbal|triangle|becken|schlagwerk|glockenspiel)\b/i, 'percussion', 'percussion'],
  [/\b(harp|harfe|arpa|hp\.?)\b/i, 'harp', 'harp_keys'],
  [/\b(piano|klavier|pianoforte)\b/i, 'piano', 'harp_keys'],
  [/\bcelest[ae]\b/i, 'celesta', 'harp_keys'],
  [/\b(organ|orgel)\b/i, 'organ', 'harp_keys'],
  [/\b(violin\s*2|violin\s*ii|vln\.?\s*2|vln\.?\s*ii|2\.?\s*violin)\b/i, 'violin_2', 'strings_high'],
  [/\b(violin\s*1|violin\s*i\b|vln\.?\s*1|vln\.?\s*i\b|1\.?\s*violin)\b/i, 'violin_1', 'strings_high'],
  [/\b(viola|bratsche|vla\.?)\b/i, 'viola', 'strings_low'],
  [/\b(violoncello|cello|vc\.?|vlc\.?)\b/i, 'cello', 'strings_low'],
  [/\b(contrabass|double\s*bass|kontrabass|cb\.?|kb\.?)\b/i, 'contrabass', 'strings_low'],
  [/\bsoprano\b/i, 'soprano', 'vocal'],
  [/\b(alto|alt|contralto|mezzo)\b/i, 'alto', 'vocal'],
  [/\btenor\b/i, 'tenor', 'vocal'],
  [/\b(bass\s*voice|baritone)\b/i, 'bass_voice', 'vocal'],
  [/\b(choir|chorus|chor)\b/i, 'choir', 'vocal'],
]

export const INSTRUMENT_TO_FAMILY: Record<InstrumentId, OrchestralFamilyId> =
  Object.fromEntries(
    INSTRUMENT_PATTERNS.map(([, inst, fam]) => [inst, fam])
  ) as Record<InstrumentId, OrchestralFamilyId>

export function classifyInstrumentId(partName: string): InstrumentId | null {
  const trimmed = partName.trim()
  if (!trimmed) return null
  for (const [re, id] of INSTRUMENT_PATTERNS) {
    if (re.test(trimmed)) return id
  }
  return null
}

export interface SoundingStateEntry {
  tick: number
  mNum: number
  notesOn: string[]
}

export interface OnsetAnchorEntry {
  tick: number
  mNum: number
  attackIds: string[]
  restIds: string[]
}

export interface TimemapTables {
  soundingStates: SoundingStateEntry[]
  onsetAnchors: OnsetAnchorEntry[]
}

/**
 * Parse <part-list> from any MusicXML (built-in, reduced Study Score, or full orchestral .mxl)
 * into canonical InstrumentId and OrchestralFamilyId staff index maps.
 */
const UNSAFE_SVG_FAST_RE =
  /(?:<\s*(?:script|foreignobject)\b|\bon[a-z]+\s*=|\b(?:xlink:)?href\s*=\s*["']\s*(?!#))/i

/**
 * Strip executable tags, event handlers, and non-fragment href/xlink:href attributes
 * from Verovio SVG strings before innerHTML mounting (fast-path O(1) regex precheck).
 */
export function sanitizeVerovioSvg(svg: string): string {
  if (!svg || !UNSAFE_SVG_FAST_RE.test(svg)) return svg
  return svg
    .replace(/<\s*script\b[^>]*>[\s\S]*?<\s*\/\s*script\s*>/gi, '')
    .replace(/<\s*script\b[^>]*\/\s*>/gi, '')
    .replace(/<\s*foreignObject\b[^>]*>[\s\S]*?<\s*\/\s*foreignObject\s*>/gi, '')
    .replace(/<\s*foreignObject\b[^>]*\/\s*>/gi, '')
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/\s+(?:xlink:)?href\s*=\s*(?:"\s*(?!#)[^"]*"|'\s*(?!#)[^']*')/gi, '')
}

function indexPartsById(doc: Document): Map<string, Element> {
  const byId = new Map<string, Element>()
  const root = doc.documentElement
  if (!root) return byId
  for (let i = 0; i < root.children.length; i++) {
    const ch = root.children[i]
    if (ch.localName === 'part') {
      const id = ch.getAttribute('id')
      if (id) byId.set(id, ch)
    }
  }
  return byId
}

export function buildPartStaffMap(musicXml: string, parsedDoc?: Document): PartStaffMap {
  const byInstrument = new Map<InstrumentId, number[]>()
  const byFamily = new Map<OrchestralFamilyId, number[]>()

  try {
    const doc = parsedDoc ?? new DOMParser().parseFromString(musicXml, 'application/xml')
    const partsById = indexPartsById(doc)
    const scoreParts = Array.from(doc.querySelectorAll('part-list > score-part'))
    let staffCursor = 0
    scoreParts.forEach((sp) => {
      const id = sp.getAttribute('id') ?? ''
      const name = sp.querySelector('part-name')?.textContent?.trim() ?? ''
      const partEl = id ? partsById.get(id) ?? null : null
      const stavesText = partEl?.querySelector('attributes > staves')?.textContent
      const parsedStaves = stavesText ? Number.parseInt(stavesText, 10) : 1
      const stavesCount =
        Number.isFinite(parsedStaves) && parsedStaves > 0 ? Math.min(16, parsedStaves) : 1

      if (name) {
        const inst = classifyInstrumentId(name)
        const fam = inst ? INSTRUMENT_TO_FAMILY[inst] : classifyPartFamily(name).id
        for (let s = 0; s < stavesCount; s++) {
          const staffIdx = staffCursor + s
          if (inst) {
            const instList = byInstrument.get(inst) ?? []
            instList.push(staffIdx)
            byInstrument.set(inst, instList)
          }
          const famList = byFamily.get(fam) ?? []
          famList.push(staffIdx)
          byFamily.set(fam, famList)
        }
      }
      staffCursor += stavesCount
    })
  } catch {
    // Graceful fallback if external XML has quirks
  }
  return { byInstrument, byFamily }
}

const GRAND_STAFF_PART_RE =
  /\b(harp|harfe|arpa|hp\.?|piano|pianoforte|klavier|pno\.?|celest[ae]|organ|orgel|harpsichord|clavicembalo|cembalo|marimba|vibraphone|accordion)\b/i

/**
 * Extract 0-based staff index groups per MusicXML `<score-part>`.
 * Rigidly couples multi-staff grand-staff instruments (Harp, Piano, Organ, Celesta, etc.) so
 * left/right hands expand and collapse together, while keeping multi-staff orchestral section
 * parts (e.g. Horns 1–4, Clarinets 1–3, divisi Violas/Cellos) independent so resting sibling
 * staves can condense away cleanly. Cross-staff slurs/ties/beams are still coupled automatically
 * via `extraCoupledPairs` in `buildStaffActivityIndex`.
 */
export function extractStaffGroups(musicXml: string, parsedDoc?: Document): number[][] {
  const groups: number[][] = []
  try {
    const doc = parsedDoc ?? new DOMParser().parseFromString(musicXml, 'application/xml')
    const partsById = indexPartsById(doc)
    const scoreParts = Array.from(doc.querySelectorAll('part-list > score-part'))
    let staffCursor = 0
    for (const sp of scoreParts) {
      const id = sp.getAttribute('id') ?? ''
      const partEl = id ? partsById.get(id) ?? null : null
      const stavesText = partEl?.querySelector('attributes > staves')?.textContent
      const parsedStaves = stavesText ? Number.parseInt(stavesText, 10) : 1
      const stavesCount =
        Number.isFinite(parsedStaves) && parsedStaves > 0 ? Math.min(16, parsedStaves) : 1
      const label = [
        sp.querySelector('part-name')?.textContent ?? '',
        sp.querySelector('part-abbreviation')?.textContent ?? '',
        sp.querySelector('score-instrument > instrument-name')?.textContent ?? '',
      ].join(' ')
      const isGrandStaff = stavesCount > 1 && GRAND_STAFF_PART_RE.test(label)
      if (isGrandStaff) {
        const group: number[] = []
        for (let s = 0; s < stavesCount; s++) {
          group.push(staffCursor + s)
        }
        groups.push(group)
      } else {
        for (let s = 0; s < stavesCount; s++) {
          groups.push([staffCursor + s])
        }
      }
      staffCursor += stavesCount
    }
  } catch {
    // Graceful fallback
  }
  return groups
}

/**
 * Resolve a SemanticTarget to target staff indices across any score edition.
 * Resolves independently per requested family:
 *  - If exact instruments belonging to that family exist in the score, use those exact staves.
 *  - Otherwise fall back to the family's condensed staff(s).
 * This preserves mixed-resolution scores (e.g. condensed Woodwinds + named Violin I).
 */
export function resolveTargetStaffIndices(
  target: SemanticTarget,
  partStaffMap: PartStaffMap
): number[] {
  const matched = new Set<number>()
  const reqInsts = target.instruments ?? []

  for (const fam of target.families) {
    const famInsts = reqInsts.filter((inst) => INSTRUMENT_TO_FAMILY[inst] === fam)
    let famMatchedByInst = false
    for (const inst of famInsts) {
      const staves = partStaffMap.byInstrument.get(inst)
      if (staves && staves.length > 0) {
        famMatchedByInst = true
        for (const idx of staves) matched.add(idx)
      }
    }
    if (!famMatchedByInst && fam !== 'ensemble') {
      for (const idx of partStaffMap.byFamily.get(fam) ?? []) {
        matched.add(idx)
      }
    }
  }

  // Also include any requested instrument whose family wasn't explicitly listed
  for (const inst of reqInsts) {
    if (!target.families.includes(INSTRUMENT_TO_FAMILY[inst])) {
      for (const idx of partStaffMap.byInstrument.get(inst) ?? []) {
        matched.add(idx)
      }
    }
  }

  return Array.from(matched).sort((a, b) => a - b)
}

/**
 * Build TWO decoupled timemap tables from Verovio's renderToTimemap({ includeMeasures: true, includeRests: true }):
 * 1. soundingStates: cumulative sounding note IDs (for 60fps active-note highlighting)
 * 2. onsetAnchors: new attack/rest IDs ONLY (for monotonic playhead X interpolation without backward pull)
 *
 * Each measure is anchored independently to barBeatToTick(mNum, 1, meter) so Verovio
 * tuplet qstamp quirks cannot accumulate drift across long symphonic movements.
 */
export function buildTimemapTables(
  rawEntries: VerovioTimemapEntry[],
  measureIdToM: Map<string, number>,
  meter: MeterSpec
): TimemapTables {
  if (!rawEntries || rawEntries.length === 0) {
    return { soundingStates: [], onsetAnchors: [] }
  }

  const hasPickup = hasPickupMeasure(meter)
  let curM = hasPickup ? 0 : 1
  let measureStartQstamp = typeof rawEntries[0]?.qstamp === 'number' ? rawEntries[0].qstamp : 0
  let seenMeasureCount = 0

  const activeNotes = new Set<string>()
  const soundingStates: SoundingStateEntry[] = []
  const onsetAnchors: OnsetAnchorEntry[] = []

  for (const entry of rawEntries) {
    const qstamp = typeof entry.qstamp === 'number' && Number.isFinite(entry.qstamp) ? entry.qstamp : measureStartQstamp

    if (entry.measureOn) {
      const mapped = measureIdToM.get(entry.measureOn)
      if (mapped !== undefined) {
        curM = mapped
      } else if (seenMeasureCount > 0) {
        curM = curM + 1
      }
      seenMeasureCount++
      measureStartQstamp = qstamp
    }

    const barStart = barBeatToTick(curM, 1, meter)
    const barEnd = measureEndTick(curM, meter)
    const relTicks = Math.max(0, Math.round((qstamp - measureStartQstamp) * TICKS_PER_QUARTER))
    const attacks = entry.on ?? []
    const rests = entry.restsOn ?? []
    const isFinalBarEndOff =
      curM >= meter.totalMeasures && attacks.length === 0 && rests.length === 0
    // Reserve each canonical bar's exclusive `barEnd` for the next measure's downbeat so
    // Verovio over-long bar durations (e.g. m.149 -> m.150) never collide across bar boundaries.
    const maxInBarTick =
      !isFinalBarEndOff && barEnd > barStart ? barEnd - 1 : barEnd
    const tick = Math.min(maxInBarTick, barStart + relTicks)

    // Process offs BEFORE ons at the same timestamp
    if (entry.off) {
      for (const id of entry.off) activeNotes.delete(id)
    }
    if (entry.on) {
      for (const id of entry.on) activeNotes.add(id)
    }

    const snapshot = Array.from(activeNotes)
    const prevState = soundingStates[soundingStates.length - 1]
    if (prevState && prevState.tick === tick) {
      prevState.notesOn = snapshot
      prevState.mNum = curM
    } else if (!prevState || tick > prevState.tick) {
      soundingStates.push({ tick, mNum: curM, notesOn: snapshot })
    }

    if (attacks.length > 0 || rests.length > 0) {
      const prevAnchor = onsetAnchors[onsetAnchors.length - 1]
      if (prevAnchor && prevAnchor.tick === tick && prevAnchor.mNum === curM) {
        if (attacks.length > 0) prevAnchor.attackIds.push(...attacks)
        if (rests.length > 0) prevAnchor.restIds.push(...rests)
      } else if (!prevAnchor || tick > prevAnchor.tick) {
        onsetAnchors.push({
          tick,
          mNum: curM,
          attackIds: [...attacks],
          restIds: [...rests],
        })
      }
    }
  }

  assertTimemapTicksValid(soundingStates, meter, 'soundingStates')
  assertTimemapTicksValid(onsetAnchors, meter, 'onsetAnchors')
  return { soundingStates, onsetAnchors }
}

/** Binary search: return index of last entry with entry.tick <= tick, or -1 if none. */
export function findLastIndexAtOrBefore<T extends { tick: number }>(
  arr: T[],
  tick: number
): number {
  let lo = 0
  let hi = arr.length - 1
  let ans = -1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (arr[mid].tick <= tick) {
      ans = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return ans
}
