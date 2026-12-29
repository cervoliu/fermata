import { resolveScoreAnchor, totalMovementTicks } from '../../core/tickMapper'
import type { MeterSpec, MovementBundle, PluginDataSpec, ScoreAnchor } from '../../core/types'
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
