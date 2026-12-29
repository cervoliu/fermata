import type { ComponentType } from 'react'
import type {
  AppUIState,
  DirectorCueSet,
  FermataPlugin,
  MovementBundle,
  PluginProps,
  PluginSlot,
  ScoreAnnotationLayer,
  ScoreMargin,
} from '../core/types'
import { ScoreVerovioPlugin } from './score-verovio/ScoreVerovioPlugin'
import { CommentaryPlugin } from './multi-level-commentary/CommentaryPlugin'
import { CommentarySettings } from './multi-level-commentary/CommentarySettings'
import { commentaryDataSpec, COMMENTARY_PLUGIN_ID, getCommentary } from './multi-level-commentary/commentaryData'
import { FormTimelinePlugin } from './form-timeline/FormTimelinePlugin'
import { VocalLyricsPlugin } from './vocal-lyrics/VocalLyricsPlugin'
import { LyricsSettings } from './vocal-lyrics/LyricsSettings'
import { getLyrics, LYRICS_PLUGIN_ID, lyricsDataSpec } from './vocal-lyrics/lyricsData'
import { motifPlugin } from './motifs/motifPlugin'
import { buildPercussionMargin, getPercussionMargin, PERCUSSION_PLUGIN_ID } from './percussion/percussionData'
import { HARMONY_PLUGIN_ID, harmonyDataSpec } from './harmony/harmonyData'

/** Every plugin this build knows; a movement enables some of them in `work.json` `enabledPlugins`. */
export const PLUGINS: readonly FermataPlugin[] = [
  {
    id: 'score-verovio',
    name: 'Verovio Score Engraving',
    views: { 'stage-main': ScoreVerovioPlugin },
  },
  motifPlugin,
  {
    id: PERCUSSION_PLUGIN_ID,
    name: 'Unpitched Percussion Line',
    scoreData: buildPercussionMargin,
    active: (bundle) => getPercussionMargin(bundle).marks.length > 0,
    views: {},
    scoreMargin: (bundle) => getPercussionMargin(bundle),
  },
  {
    id: LYRICS_PLUGIN_ID,
    name: 'Vocal / Choral Lyrics Sync',
    data: lyricsDataSpec,
    active: (bundle) => getLyrics(bundle).length > 0,
    views: { 'stage-aux': VocalLyricsPlugin, settings: LyricsSettings },
  },
  {
    id: COMMENTARY_PLUGIN_ID,
    name: 'Multi-Level Commentary',
    data: commentaryDataSpec,
    active: (bundle) => getCommentary(bundle).length > 0,
    views: { 'side-right': CommentaryPlugin, settings: CommentarySettings },
  },
  {
    // Data only for now: key areas and cadence tags get their views once the score-aligned bottom lane lands.
    id: HARMONY_PLUGIN_ID,
    name: 'Harmony Skeleton',
    data: harmonyDataSpec,
    views: {},
  },
  {
    id: 'form-timeline',
    name: 'Two-Level Form Timeline',
    views: { 'bottom-timeline': FormTimelinePlugin },
    captureViews: (bundle) => (bundle.form.length > 0 ? ['form-timeline'] : []),
  },
]

const PLUGIN_BY_ID = new Map(PLUGINS.map((p) => [p.id, p]))

function enabledPlugins(bundle: MovementBundle): FermataPlugin[] {
  return bundle.enabledPlugins.flatMap((id) => {
    const p = PLUGIN_BY_ID.get(id)
    return p && (p.active?.(bundle) ?? true) ? [p] : []
  })
}

export interface SlotView {
  readonly pluginId: string
  readonly Component: ComponentType<PluginProps>
}

/** Views the enabled, active plugins contribute to `slot`, in `enabledPlugins` order. */
export function resolveSlotViews(bundle: MovementBundle, slot: PluginSlot): SlotView[] {
  return enabledPlugins(bundle).flatMap((p) => {
    const Component = p.views[slot]
    return Component ? [{ pluginId: p.id, Component }] : []
  })
}

/** Capture views every enabled plugin needs ready before a frame is captured. */
export function resolveCaptureViews(bundle: MovementBundle, ui: AppUIState): string[] {
  return enabledPlugins(bundle).flatMap((p) => p.captureViews?.(bundle, ui) ?? [])
}

/** Score ink from every enabled plugin, in `enabledPlugins` order (earlier layers win on shared notes). */
export function resolveScoreLayers(bundle: MovementBundle, ui: AppUIState): ScoreAnnotationLayer[] {
  return enabledPlugins(bundle).flatMap((p) => p.scoreLayer?.(bundle, ui) ?? [])
}

/** Score margin marks from every enabled plugin. */
export function resolveScoreMargins(bundle: MovementBundle): ScoreMargin[] {
  return enabledPlugins(bundle).flatMap((p) => p.scoreMargin?.(bundle) ?? [])
}

/** Director cues from every enabled plugin. */
export function resolveDirectorCues(bundle: MovementBundle): DirectorCueSet[] {
  return enabledPlugins(bundle).flatMap((p) => p.directorCues?.(bundle) ?? [])
}
