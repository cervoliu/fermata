import { FermataPlugin, PluginSlot } from '../core/types'
import { ScoreVerovioPlugin } from './score-verovio/ScoreVerovioPlugin'
import { CommentaryPlugin } from './multi-level-commentary/CommentaryPlugin'
import { BeatMapPlugin } from './orchestra-beatmap/BeatMapPlugin'
import { FormTimelinePlugin } from './form-timeline/FormTimelinePlugin'
import { VocalLyricsPlugin } from './vocal-lyrics/VocalLyricsPlugin'

export const PLUGIN_REGISTRY: Record<string, FermataPlugin> = {
  'score-verovio': {
    id: 'score-verovio',
    name: 'Verovio Score Engraving',
    slot: 'stage-main',
    Component: ScoreVerovioPlugin,
  },
  'orchestra-beatmap': {
    id: 'orchestra-beatmap',
    name: 'Orchestral BeatMap',
    slot: 'stage-aux',
    Component: BeatMapPlugin,
  },
  'vocal-lyrics': {
    id: 'vocal-lyrics',
    name: 'Vocal / Choral Lyrics Sync',
    slot: 'stage-aux',
    Component: VocalLyricsPlugin,
  },
  'multi-level-commentary': {
    id: 'multi-level-commentary',
    name: 'Multi-Level Commentary',
    slot: 'side-right',
    Component: CommentaryPlugin,
  },
  'form-timeline': {
    id: 'form-timeline',
    name: 'Two-Level Form Timeline',
    slot: 'bottom-timeline',
    Component: FormTimelinePlugin,
  },
}

export function resolvePluginsForSlot(
  enabledIds: string[],
  slot: PluginSlot
): FermataPlugin[] {
  return enabledIds
    .map((id) => PLUGIN_REGISTRY[id])
    .filter((plugin): plugin is FermataPlugin => Boolean(plugin && plugin.slot === slot))
}
