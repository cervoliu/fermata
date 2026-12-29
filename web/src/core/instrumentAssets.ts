import woodwindsSvg from '@assets/instruments/woodwinds.svg?raw'
import fluteSvg from '@assets/instruments/flute.svg?raw'
import oboeSvg from '@assets/instruments/oboe.svg?raw'
import bassoonSvg from '@assets/instruments/bassoon.svg?raw'
import brassSvg from '@assets/instruments/brass.svg?raw'
import trumpetSvg from '@assets/instruments/trumpet.svg?raw'
import tromboneSvg from '@assets/instruments/trombone.svg?raw'
import tubaSvg from '@assets/instruments/tuba.svg?raw'
import stringsHighSvg from '@assets/instruments/strings_high.svg?raw'
import stringsLowSvg from '@assets/instruments/strings_low.svg?raw'
import violaSvg from '@assets/instruments/viola.svg?raw'
import celloSvg from '@assets/instruments/cello.svg?raw'
import contrabassSvg from '@assets/instruments/contrabass.svg?raw'
import harpKeysSvg from '@assets/instruments/harp_keys.svg?raw'
import pianoSvg from '@assets/instruments/piano.svg?raw'
import organSvg from '@assets/instruments/organ.svg?raw'
import percussionSvg from '@assets/instruments/percussion.svg?raw'
import vocalSvg from '@assets/instruments/vocal.svg?raw'
import ensembleSvg from '@assets/instruments/ensemble.svg?raw'

import type { InstrumentId, OrchestralFamilyId } from './types'
import { classifyPartFamily, FAMILY_DEFAULTS } from './partFamilies'
import {
  classifyInstrumentId,
  INSTRUMENT_TO_FAMILY,
  PERCUSSION_NAME_PATTERNS,
} from '../plugins/score-verovio/timemapIndex'
import type { UIKey } from '../i18n/en'

export type InstrumentIconId =
  | OrchestralFamilyId
  | 'flute'
  | 'oboe'
  | 'bassoon'
  | 'trumpet'
  | 'trombone'
  | 'tuba'
  | 'viola'
  | 'cello'
  | 'contrabass'
  | 'piano'
  | 'organ'

export const INSTRUMENT_ICON_SVG: Record<InstrumentIconId, string> = {
  woodwinds: woodwindsSvg,
  flute: fluteSvg,
  oboe: oboeSvg,
  bassoon: bassoonSvg,
  brass: brassSvg,
  trumpet: trumpetSvg,
  trombone: tromboneSvg,
  tuba: tubaSvg,
  strings_high: stringsHighSvg,
  strings_low: stringsLowSvg,
  viola: violaSvg,
  cello: celloSvg,
  contrabass: contrabassSvg,
  harp_keys: harpKeysSvg,
  piano: pianoSvg,
  organ: organSvg,
  percussion: percussionSvg,
  vocal: vocalSvg,
  ensemble: ensembleSvg,
}

const INSTRUMENT_ICON_MAP: Record<InstrumentId, InstrumentIconId> = {
  piccolo: 'flute',
  flute: 'flute',
  oboe: 'oboe',
  english_horn: 'oboe',
  clarinet: 'woodwinds',
  bass_clarinet: 'woodwinds',
  bassoon: 'bassoon',
  contrabassoon: 'bassoon',
  horn: 'brass',
  trumpet: 'trumpet',
  trombone: 'trombone',
  tuba: 'tuba',
  timpani: 'percussion',
  percussion: 'percussion',
  harp: 'harp_keys',
  piano: 'piano',
  celesta: 'piano',
  organ: 'organ',
  violin_1: 'strings_high',
  violin_2: 'strings_high',
  viola: 'viola',
  cello: 'cello',
  contrabass: 'contrabass',
  soprano: 'vocal',
  alto: 'vocal',
  tenor: 'vocal',
  bass_voice: 'vocal',
  choir: 'vocal',
}

/**
 * Exact / condensed orchestral family label patterns checked BEFORE individual instruments
 * so compound study-score labels like "Harp / Keys" or "Timpani / Perc." localize as their
 * family name rather than collapsing to a single instrument.
 */
const CONDENSED_FAMILY_PATTERNS: ReadonlyArray<[RegExp, OrchestralFamilyId]> = [
  [/^(woodwinds?|ww\.?|木管组?)$/i, 'woodwinds'],
  [/^(brass|br\.?|铜管与圆号|铜管组?)$/i, 'brass'],
  [/^(strings?\s*\(high\)|high\s*strings?|upper[\s-]strings?|高音弦乐)$/i, 'strings_high'],
  [/^(strings?\s*\(low\)|low\s*strings?|lower[\s-]strings?|低音弦乐)$/i, 'strings_low'],
  [/^(harp\s*[/&]\s*keys?|harp\s*[/&]\s*keyboards?|竖琴与键盘)$/i, 'harp_keys'],
  [/^(timpani\s*[/&]\s*perc\.?|timpani\s*[/&]\s*percussion|定音鼓与打击乐)$/i, 'percussion'],
  [/^(vocal\s*[/&]\s*choir|voice\s*[/&]\s*choir|声乐与合唱)$/i, 'vocal'],
  [/^(ensemble|tutti|合奏声部)$/i, 'ensemble'],
]

function matchCondensedFamilyLabel(rawLabel: string): OrchestralFamilyId | null {
  const trimmed = rawLabel.trim()
  if (!trimmed) return null
  for (const [re, famId] of CONDENSED_FAMILY_PATTERNS) {
    if (re.test(trimmed)) return famId
  }
  return null
}

interface StaffVisualSpec {
  iconId: InstrumentIconId
  familyId: OrchestralFamilyId
  color: string
}

/**
 * Resolve the Urtext icon asset and orchestral family color for any raw MusicXML staff label.
 */
export function resolveStaffVisual(rawLabel: string): StaffVisualSpec {
  const condensed = matchCondensedFamilyLabel(rawLabel)
  if (condensed) {
    return {
      iconId: condensed,
      familyId: condensed,
      color: FAMILY_DEFAULTS[condensed].color,
    }
  }

  const instId = classifyInstrumentId(rawLabel)
  if (instId) {
    const familyId = INSTRUMENT_TO_FAMILY[instId]
    return {
      iconId: INSTRUMENT_ICON_MAP[instId],
      familyId,
      color: FAMILY_DEFAULTS[familyId].color,
    }
  }

  const fam = classifyPartFamily(rawLabel)
  return {
    iconId: fam.id,
    familyId: fam.id,
    color: fam.color,
  }
}

const LEADING_PITCH_PREFIX_RE = /^\s*([A-G](?:[b#♭♯]))\s+(?=[A-Za-z])/

const TRAILING_QUALIFIER_RE =
  /((?:\s+(?:in\s+[A-G](?:[b#♭♯]|-?flat|-?sharp)?|[IVX]+|\d+(?:\s*[,&/–—-]\s*\d+)*|\((?:RH|LH|upper|lower|treble|bass|\d+)\)))+)\s*$/i

const GENERIC_VIOLIN_RE = /^\s*(violins?|vln\.?|geige|violino|小提琴)\b/i

function formatPitchPrefix(raw: string): string {
  return raw.replace(/b$/, '♭').replace(/#$/, '♯')
}

/**
 * Localize a raw MusicXML/Verovio staff label using fermata's active i18n dictionary.
 * Preserves unrecognized custom part names verbatim, retains leading transposition prefixes
 * (e.g. "Eb Clarinet" -> "E♭ Clarinet" / "E♭ 单簧管"), and retains compound trailing qualifiers
 * (e.g. "Horn I" -> "圆号 I", "Harp I (1)" -> "竖琴 I (1)").
 */
export function localizeStaffLabel(
  rawLabel: string,
  t: (key: UIKey) => string
): string {
  const trimmed = rawLabel.trim()
  if (!trimmed) return rawLabel

  // 1. Condensed study-score family labels (e.g. "Woodwinds", "Strings (High)", "Harp / Keys")
  const condensed = matchCondensedFamilyLabel(trimmed)
  if (condensed) {
    return t(`family.${condensed}` as UIKey)
  }

  // 2. Named orchestral instruments
  const instId = classifyInstrumentId(trimmed)
  if (instId === 'percussion') {
    // Name the actual instrument (Glockenspiel, Triangle, ...) rather than the family.
    const specific = PERCUSSION_NAME_PATTERNS.find(([re]) => re.test(trimmed))
    if (!specific) return trimmed.replace(/\.$/, '')
    const suffixMatch = TRAILING_QUALIFIER_RE.exec(trimmed)
    return `${t(`percussion.${specific[1]}` as UIKey)}${suffixMatch ? suffixMatch[1] : ''}`
  }
  if (instId) {
    const baseName = t(`instrument.${instId}` as UIKey)
    if (instId === 'violin_1' || instId === 'violin_2') {
      return baseName
    }
    const leadMatch = LEADING_PITCH_PREFIX_RE.exec(trimmed)
    const prefix = leadMatch ? `${formatPitchPrefix(leadMatch[1])} ` : ''
    const suffixMatch = TRAILING_QUALIFIER_RE.exec(trimmed)
    const suffix = suffixMatch ? suffixMatch[1] : ''
    return `${prefix}${baseName}${suffix}`
  }

  // 3. Generic unnumbered Violin part
  if (GENERIC_VIOLIN_RE.test(trimmed)) {
    const baseName = t('instrument.violin')
    const suffixMatch = TRAILING_QUALIFIER_RE.exec(trimmed)
    return suffixMatch ? `${baseName}${suffixMatch[1]}` : baseName
  }

  // 4. Preserve custom / unrecognized labels verbatim
  return rawLabel
}
