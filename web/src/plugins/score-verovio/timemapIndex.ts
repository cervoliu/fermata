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
import { classifyPartFamily } from '../../core/partFamilies'

export interface PartStaffMap {
  byInstrument: Map<InstrumentId, number[]>
  byFamily: Map<OrchestralFamilyId, number[]>
}

/** Specific percussion instruments, for naming staves (all classify as `percussion`). */
export const PERCUSSION_NAME_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/glockenspiel|glock\b/i, 'glockenspiel'],
  [/xylophon/i, 'xylophone'],
  [/tubular\s*bells|röhrenglocken|campane|\bglocken\b|\bbells\b/i, 'tubular_bells'],
  [/triang/i, 'triangle'],
  [/cymbal|becken|piatti/i, 'cymbals'],
  [/bass\s*drum|gro(ss|ß)e\s*trommel|gran\s*cassa/i, 'bass_drum'],
  [/snare|side\s*drum|kleine\s*trommel|tamburo\s*militare|caisse\s*claire/i, 'snare_drum'],
  [/tam-?\s*tam|\bgong\b/i, 'tam_tam'],
  [/tambourin|tamburin/i, 'tambourine'],
  [/wood\s*blocks?|holzbl|holzklapper/i, 'wood_block'],
  [/cowbell|herdenglocken|kuhglocke/i, 'cowbell'],
  [/\brute\b/i, 'rute'],
]

const INSTRUMENT_PATTERNS: Array<[RegExp, InstrumentId, OrchestralFamilyId]> = [
  [/\bpicc(olo|oli)?\b/i, 'piccolo', 'woodwinds'],
  [/\bfl(utes?|aut[oi]|öten?|ote)?\b/i, 'flute', 'woodwinds'],
  [/\b(english\s*horn|cor\s*anglais|englisch(es)?\s*horn)\b/i, 'english_horn', 'woodwinds'],
  [/\bh?ob(oes?|oen|oi|oa)?\b/i, 'oboe', 'woodwinds'],
  [/\bbass\s*(clar(inet)?|klarinetten?)\b/i, 'bass_clarinet', 'woodwinds'],
  [/\b(clar(inets?|inette)?|klarinetten?)\b/i, 'clarinet', 'woodwinds'],
  [/\b(contrabassoon|(kontra|contra)-?\s*fagott|double\s*bassoon)\b/i, 'contrabassoon', 'woodwinds'],
  [/\b(bassoons?|fagott[eio]?)\b/i, 'bassoon', 'woodwinds'],
  [/\b(horn|corno|cor\b|hörner|hrn)\b/i, 'horn', 'brass'],
  [/\b(trumpets?|tromb[ae]|trompeten?|tpt)\b/i, 'trumpet', 'brass'],
  [/\b(trombones?|tromboni|posaunen?|tbn)\b/i, 'trombone', 'brass'],
  [/\b(bass)?tuba\b/i, 'tuba', 'brass'],
  [/\b(timp(ani)?|pauken?)\b/i, 'timpani', 'percussion'],
  [new RegExp(`\\b(perc(ussion)?|drum|schlagwerk)\\b|${PERCUSSION_NAME_PATTERNS.map(([re]) => re.source).join('|')}`, 'i'), 'percussion', 'percussion'],
  [/\b(harp|harfe|arpa|hp\.?)\b/i, 'harp', 'harp_keys'],
  [/\b(piano|klavier|pianoforte)\b/i, 'piano', 'harp_keys'],
  [/\bcelest[ae]\b/i, 'celesta', 'harp_keys'],
  [/\b(organ|orgel)\b/i, 'organ', 'harp_keys'],
  [/\b(violin\s*2|violin\s*ii|vln\.?\s*2|vln\.?\s*ii|2\.?\s*violin|zweite\s*violinen?)\b/i, 'violin_2', 'strings_high'],
  [/\b(violin\s*1|violin\s*i\b|vln\.?\s*1|vln\.?\s*i\b|1\.?\s*violin|erste\s*violinen?|solo\s*violine)\b/i, 'violin_1', 'strings_high'],
  [/\b(viola|violen|bratschen?|vla\.?)\b/i, 'viola', 'strings_low'],
  [/\b(violoncell[eio]|cell[oi]|vc\.?|vlc\.?)\b/i, 'cello', 'strings_low'],
  [/\b(contrabass|double\s*bass|kontrabass|(kontra)?bässe|cb\.?|kb\.?)\b/i, 'contrabass', 'strings_low'],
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

interface OnsetAnchorEntry {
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
 * Parse <part-list> from any MusicXML (built-in, condensed score, or full orchestral .mxl)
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
