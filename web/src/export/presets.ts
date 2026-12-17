import type { MovementBundle, ScoreEdition, ScoreScrollMode } from '../core/types'
import type {
  AttributionSpec,
  ExportEditorialSettings,
  ExportPresetId,
  ExportVisualSettings,
  OutroCardSpec,
  TitleCardSpec,
} from './contracts'

export interface ResolvedPresetLayout {
  presetId: ExportPresetId
  mode: ScoreScrollMode
  preferredEdition: ScoreEdition
  visualSettings: ExportVisualSettings
}

export const DEFAULT_TITLE_CARD_DURATION_SEC = 3.0
export const DEFAULT_TITLE_CARD_FADEOUT_SEC = 0.4
export const DEFAULT_OUTRO_CARD_DURATION_SEC = 2.5
export const DEFAULT_OUTRO_CARD_FADEIN_SEC = 0.4

export const EXPORT_PRESET_IDS: readonly ExportPresetId[] = [
  'workbench-current',
  'concert-score',
  'study-commentary',
  'clean-paged',
] as const

export function isExportPresetId(v: unknown): v is ExportPresetId {
  return typeof v === 'string' && (EXPORT_PRESET_IDS as readonly string[]).includes(v)
}

/**
 * Resolve a deterministic named visual preset into concrete mode, preferred edition,
 * and frozen ExportVisualSettings. `workbench-current` requires live UI state and
 * is resolved directly by the Workbench adapter.
 */
export function resolveNamedPreset(
  presetId: Exclude<ExportPresetId, 'workbench-current'>
): ResolvedPresetLayout {
  switch (presetId) {
    case 'concert-score':
      return {
        presetId,
        mode: 'scroll',
        preferredEdition: 'full',
        visualSettings: {
          adaptiveCondense: true,
          condensationTransition: 'smooth',
          scrollFraming: 'fit-peak',
          commentaryLevel: 'beginner',
          activeMotifId: null,
          showMotifOverlay: true,
          sidebarOpen: false,
          sidebarWidth: 360,
          beatmapOpen: true,
          beatmapHeight: 68,
          beatmapColorBy: 'family',
          commentaryFontScale: 1,
          lyricsOpen: false,
        },
      }
    case 'study-commentary':
      return {
        presetId,
        mode: 'scroll',
        preferredEdition: 'study',
        visualSettings: {
          adaptiveCondense: true,
          condensationTransition: 'smooth',
          scrollFraming: 'fit-peak',
          commentaryLevel: 'beginner',
          activeMotifId: null,
          showMotifOverlay: true,
          sidebarOpen: true,
          sidebarWidth: 380,
          beatmapOpen: true,
          beatmapHeight: 68,
          beatmapColorBy: 'family',
          commentaryFontScale: 1,
          lyricsOpen: false,
        },
      }
    case 'clean-paged':
      return {
        presetId,
        mode: 'paged',
        preferredEdition: 'study',
        visualSettings: {
          adaptiveCondense: false,
          condensationTransition: 'snap',
          scrollFraming: 'fit-peak',
          commentaryLevel: 'beginner',
          activeMotifId: null,
          showMotifOverlay: false,
          sidebarOpen: false,
          sidebarWidth: 360,
          beatmapOpen: false,
          beatmapHeight: 68,
          beatmapColorBy: 'family',
          commentaryFontScale: 1,
          lyricsOpen: false,
        },
      }
  }
}

function cleanText(val: string | undefined, fallback: string): string {
  const trimmed = typeof val === 'string' ? val.trim() : ''
  return trimmed || fallback
}

/**
 * Freeze all optional title/outro/attribution text fields into concrete strings so
 * render fingerprints and resume runs never depend on future default-template changes.
 */
export function resolveEditorialSettings(params: {
  bundle: Pick<MovementBundle, 'work' | 'title' | 'tempoMarking'>
  recordingLabel: string
  edition: ScoreEdition
  editorial?: ExportEditorialSettings
}): ExportEditorialSettings | undefined {
  const { bundle, recordingLabel, edition, editorial } = params
  if (!editorial) return undefined

  const composerDefault = bundle.work.composer.split(' / ')[0].split(' · ')[0].trim()
  const editionDefault = edition === 'full' ? 'Full Score' : 'Study Score'

  let titleCard: TitleCardSpec | undefined
  if (editorial.titleCard) {
    const durationSec = Math.max(0.5, Math.min(15, editorial.titleCard.durationSec))
    const rawFade = editorial.titleCard.fadeOutSec ?? DEFAULT_TITLE_CARD_FADEOUT_SEC
    const fadeOutSec = Math.max(0, Math.min(durationSec * 0.5, rawFade))
    titleCard = {
      durationSec,
      fadeOutSec,
      composer: cleanText(editorial.titleCard.composer, composerDefault),
      workTitle: cleanText(editorial.titleCard.workTitle, bundle.work.title),
      movementTitle: cleanText(editorial.titleCard.movementTitle, bundle.title),
      tempoMarking: cleanText(editorial.titleCard.tempoMarking, bundle.tempoMarking ?? ''),
      recordingCredit: cleanText(editorial.titleCard.recordingCredit, recordingLabel),
      editionLabel: cleanText(editorial.titleCard.editionLabel, editionDefault),
    }
  }

  let outroCard: OutroCardSpec | undefined
  if (editorial.outroCard) {
    const durationSec = Math.max(0.5, Math.min(15, editorial.outroCard.durationSec))
    const rawFade = editorial.outroCard.fadeInSec ?? DEFAULT_OUTRO_CARD_FADEIN_SEC
    const fadeInSec = Math.max(0, Math.min(durationSec * 0.5, rawFade))
    outroCard = {
      durationSec,
      fadeInSec,
      heading: cleanText(editorial.outroCard.heading, `${bundle.work.title} · ${bundle.title}`),
      creditLine: cleanText(
        editorial.outroCard.creditLine,
        `${recordingLabel} · Engraved with Verovio · Fermata`
      ),
    }
  }

  let attribution: AttributionSpec | undefined
  if (editorial.attribution && editorial.attribution.text.trim()) {
    attribution = {
      text: editorial.attribution.text.trim().slice(0, 200),
      position: editorial.attribution.position ?? 'bottom-right',
    }
  }

  if (!editorial.presetId && !titleCard && !outroCard && !attribution) {
    return undefined
  }

  return {
    ...(editorial.presetId ? { presetId: editorial.presetId } : {}),
    ...(titleCard ? { titleCard } : {}),
    ...(outroCard ? { outroCard } : {}),
    ...(attribution ? { attribution } : {}),
  }
}
