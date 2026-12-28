import type { ComponentType } from 'react'
import type {
  AppUIState,
  DirectorCueSet,
  FermataPlugin,
  MovementBundle,
  PluginProps,
  PluginSlot,
  ScoreAnnotationLayer,
} from '../core/types'
import { ScoreVerovioPlugin } from './score-verovio/ScoreVerovioPlugin'
import { CommentaryPlugin } from './multi-level-commentary/CommentaryPlugin'
import { FormTimelinePlugin } from './form-timeline/FormTimelinePlugin'
import { VocalLyricsPlugin } from './vocal-lyrics/VocalLyricsPlugin'
import { motifPlugin } from './motifs/motifPlugin'

const PLUGINS: readonly FermataPlugin[] = [
  {
    id: 'score-verovio',
    name: 'Verovio Score Engraving',
    views: { 'stage-main': ScoreVerovioPlugin },
  },
  motifPlugin,
  {
    id: 'vocal-lyrics',
    name: 'Vocal / Choral Lyrics Sync',
    views: { 'stage-aux': VocalLyricsPlugin },
  },
  {
    id: 'multi-level-commentary',
    name: 'Multi-Level Commentary',
    views: { 'side-right': CommentaryPlugin },
  },
  {
    id: 'form-timeline',
    name: 'Two-Level Form Timeline',
    views: { 'bottom-timeline': FormTimelinePlugin },
    captureViews: (bundle) => (bundle.form.length > 0 ? ['form-timeline'] : []),
  },
]

const PLUGIN_BY_ID = new Map(PLUGINS.map((p) => [p.id, p]))

function enabledPlugins(enabledIds: readonly string[]): FermataPlugin[] {
  return enabledIds.flatMap((id) => PLUGIN_BY_ID.get(id) ?? [])
}

export interface SlotView {
  readonly pluginId: string
  readonly Component: ComponentType<PluginProps>
}

/** Views the enabled plugins contribute to `slot`, in `enabledPlugins` order. */
export function resolveSlotViews(enabledIds: readonly string[], slot: PluginSlot): SlotView[] {
  return enabledPlugins(enabledIds).flatMap((p) => {
    const Component = p.views[slot]
    return Component ? [{ pluginId: p.id, Component }] : []
  })
}

/** Capture views every enabled plugin needs ready before a frame is captured. */
export function resolveCaptureViews(bundle: MovementBundle, ui: AppUIState): string[] {
  return enabledPlugins(bundle.enabledPlugins).flatMap((p) => p.captureViews?.(bundle, ui) ?? [])
}

/** Score ink from every enabled plugin, in `enabledPlugins` order (earlier layers win on shared notes). */
export function resolveScoreLayers(bundle: MovementBundle, ui: AppUIState): ScoreAnnotationLayer[] {
  return enabledPlugins(bundle.enabledPlugins).flatMap((p) => p.scoreLayer?.(bundle, ui) ?? [])
}

/** Director cues from every enabled plugin. */
export function resolveDirectorCues(bundle: MovementBundle): DirectorCueSet[] {
  return enabledPlugins(bundle.enabledPlugins).flatMap((p) => p.directorCues?.(bundle) ?? [])
}
