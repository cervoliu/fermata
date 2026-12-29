import { resolveScoreAnchor, totalMovementTicks } from '../../core/tickMapper'
import type { MeterSpec, MovementBundle, PluginDataSpec, ScoreAnchor, ScoreLabel, Translate } from '../../core/types'
import { pluginData } from '../pluginData'

export const HARMONY_PLUGIN_ID = 'harmony'

/** Cadences (PAC/IAC/HC/DC/PC) and tension points, read relative to the key area they sit in. */
export type HarmonyMarkerKind = 'PAC' | 'IAC' | 'HC' | 'DC' | 'PC' | 'V-pedal' | 'V/V' | 'sequence'

export interface KeyArea {
  /** Tonal centre spelled as in form.json, e.g. `E♭ major`. */
  readonly key: string
  readonly tickStart: number
  /** Half-open: the next area's start, or the movement end. */
  readonly tickEnd: number
}

export interface HarmonyMarker {
  readonly kind: HarmonyMarkerKind
  readonly tick: number
  /** Half-open end of a span marker (`V-pedal`, `sequence`). */
  readonly tickEnd?: number
}

export interface HarmonyData {
  readonly keyAreas: readonly KeyArea[]
  readonly markers: readonly HarmonyMarker[]
}

interface RawHarmonyFile {
  keyAreas: Array<{ at: ScoreAnchor; key: string }>
  markers: Array<{ at: ScoreAnchor; kind: HarmonyMarkerKind; end?: ScoreAnchor }>
}

const EMPTY: HarmonyData = { keyAreas: [], markers: [] }

export function getHarmony(bundle: MovementBundle): HarmonyData {
  return pluginData(bundle, HARMONY_PLUGIN_ID, EMPTY)
}

function compileHarmony(raw: RawHarmonyFile, meter: MeterSpec): HarmonyData {
  const starts = raw.keyAreas.map((a) => resolveScoreAnchor(a.at, meter, 'start'))
  const total = totalMovementTicks(meter)
  return {
    keyAreas: raw.keyAreas.map((a, i) => ({ key: a.key, tickStart: starts[i], tickEnd: starts[i + 1] ?? total })),
    markers: raw.markers.map((m) => ({
      kind: m.kind,
      tick: resolveScoreAnchor(m.at, meter, 'start'),
      ...(m.end ? { tickEnd: resolveScoreAnchor(m.end, meter, 'end') } : {}),
    })),
  }
}

/** `guide/harmony.json` holds no free text, so there is nothing to localize. */
export const harmonyDataSpec: PluginDataSpec = {
  key: 'harmony',
  load: (raw, meter) => (raw ? compileHarmony(raw as RawHarmonyFile, meter) : EMPTY),
}

/** Tag text for a marker: the score's own abbreviations, the same in every language. */
const MARKER_TEXT: Record<HarmonyMarkerKind, string> = {
  PAC: 'PAC', IAC: 'IAC', HC: 'HC', DC: 'DC', PC: 'PC', 'V/V': 'V/V', 'V-pedal': 'V ped.', sequence: 'seq.',
}

/** "E♭ major" → localized key name ("E♭ 大调"; minor keys keep the lowercase tonic where the locale uses it). */
export function keyName(key: string, t: Translate): string {
  const [tonic, mode] = key.split(' ')
  return mode === 'minor'
    ? t('harmony.keyMinor', { tonic, tonicLower: tonic.toLowerCase() })
    : t('harmony.keyMajor', { tonic })
}

/** Section starts (id and key; the timeline carries the full name), key changes, then cadence and tension tags. */
export function harmonyScoreLabels(bundle: MovementBundle, t: Translate): ScoreLabel[] {
  const { keyAreas, markers } = getHarmony(bundle)
  if (keyAreas.length === 0) return []
  const keyAt = (tick: number) => keyAreas.find((a) => tick >= a.tickStart && tick < a.tickEnd) ?? keyAreas[0]
  const sectionTicks = new Set(bundle.form.map((s) => s.tickStart))
  return [
    ...bundle.form.map((s): ScoreLabel => ({ tick: s.tickStart, text: `${s.id}  ${keyName(keyAt(s.tickStart).key, t)}`, kind: 'section' })),
    ...keyAreas
      .filter((a) => !sectionTicks.has(a.tickStart))
      .map((a): ScoreLabel => ({ tick: a.tickStart, text: keyName(a.key, t), kind: 'key' })),
    ...markers.map((m): ScoreLabel => ({ tick: m.tick, ...(m.tickEnd !== undefined ? { tickEnd: m.tickEnd } : {}), text: MARKER_TEXT[m.kind], kind: 'mark' })),
  ]
}
