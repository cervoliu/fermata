import {
  BEATMAP_HEIGHT_DEFAULT,
  type MovementBundle,
  type ScoreEdition,
  type ScoreScrollMode,
} from '../core/types'
import type {
  AttributionSpec,
  EditorialCardScope,
  ExportEditorialSettings,
  ExportPresetId,
  ExportScope,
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
          overviewStaffPx: null,
          scrollFraming: 'directed',
          commentaryLevel: 'beginner',
          commentaryAutoHide: true,
          commentaryAutoHideSec: null,
          activeMotifId: null,
          showMotifOverlay: true,
          sidebarOpen: false,
          sidebarWidth: 360,
          beatmapOpen: true,
          beatmapHeight: BEATMAP_HEIGHT_DEFAULT,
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
          overviewStaffPx: null,
          scrollFraming: 'directed',
          commentaryLevel: 'beginner',
          commentaryAutoHide: true,
          commentaryAutoHideSec: null,
          activeMotifId: null,
          showMotifOverlay: true,
          sidebarOpen: true,
          sidebarWidth: 380,
          beatmapOpen: true,
          beatmapHeight: BEATMAP_HEIGHT_DEFAULT,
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
          overviewStaffPx: null,
          scrollFraming: 'overview',
          commentaryLevel: 'beginner',
          commentaryAutoHide: true,
          commentaryAutoHideSec: null,
          activeMotifId: null,
          showMotifOverlay: false,
          sidebarOpen: false,
          sidebarWidth: 360,
          beatmapOpen: false,
          beatmapHeight: BEATMAP_HEIGHT_DEFAULT,
          beatmapColorBy: 'family',
          commentaryFontScale: 1,
          lyricsOpen: false,
        },
      }
  }
}

function cleanRequiredText(val: string | undefined, fallback: string): string {
  const trimmed = typeof val === 'string' ? val.trim() : ''
  return trimmed || fallback
}

/**
 * Resolve optional credit text: `undefined` falls back to default, whereas an explicit
 * empty string (`""`) suppresses the credit intentionally (e.g. mixed-recording work export).
 */
function cleanOptionalText(val: string | undefined, fallback: string): string {
  if (val === undefined) return fallback.trim()
  return val.trim()
}

export interface DefaultEditorialPolicy {
  titleCard: boolean
  outroCard: boolean
  cardScope: EditorialCardScope
}

/**
 * Shared editorial default policy across CLI and Workbench:
 * - Full chaptered work -> work-level title + outro ON
 * - Full single movement / explicit split movement -> movement-level title + outro ON
 * - Preview / measure clips -> cards OFF
 */
export function resolveDefaultEditorialPolicy(params: {
  targetKind: 'work' | 'movement'
  scopeKind: ExportScope['kind']
}): DefaultEditorialPolicy {
  if (params.targetKind === 'work') {
    return { titleCard: true, outroCard: true, cardScope: 'work' }
  }
  if (params.scopeKind === 'full') {
    return { titleCard: true, outroCard: true, cardScope: 'movement' }
  }
  return { titleCard: false, outroCard: false, cardScope: 'movement' }
}

export interface BuildEditorialSettingsInput {
  targetKind: 'work' | 'movement'
  scopeKind: ExportScope['kind']
  presetId?: ExportPresetId
  titleCard?: boolean
  outroCard?: boolean
  titleDurationSec?: number
  outroDurationSec?: number
  recordingCredit?: string
  attribution?: AttributionSpec
}

export function buildEditorialSettingsForExport(
  input: BuildEditorialSettingsInput
): ExportEditorialSettings | undefined {
  const policy = resolveDefaultEditorialPolicy({
    targetKind: input.targetKind,
    scopeKind: input.scopeKind,
  })
  const includeTitle = input.titleCard ?? policy.titleCard
  const includeOutro = input.outroCard ?? policy.outroCard
  const attribution =
    input.attribution && input.attribution.text.trim()
      ? {
          text: input.attribution.text.trim(),
          ...(input.attribution.position ? { position: input.attribution.position } : {}),
        }
      : undefined

  if (!input.presetId && !includeTitle && !includeOutro && !attribution) {
    return undefined
  }

  return {
    ...(input.presetId ? { presetId: input.presetId } : {}),
    ...(includeTitle
      ? {
          titleCard: {
            scope: policy.cardScope,
            durationSec: input.titleDurationSec ?? DEFAULT_TITLE_CARD_DURATION_SEC,
            fadeOutSec: DEFAULT_TITLE_CARD_FADEOUT_SEC,
            ...(input.recordingCredit !== undefined
              ? { recordingCredit: input.recordingCredit }
              : {}),
          },
        }
      : {}),
    ...(includeOutro
      ? {
          outroCard: {
            scope: policy.cardScope,
            durationSec: input.outroDurationSec ?? DEFAULT_OUTRO_CARD_DURATION_SEC,
            fadeInSec: DEFAULT_OUTRO_CARD_FADEIN_SEC,
            ...(input.recordingCredit !== undefined
              ? { recordingCredit: input.recordingCredit }
              : {}),
          },
        }
      : {}),
    ...(attribution ? { attribution } : {}),
  }
}

/**
 * Slice work-level editorial settings for movement `index` of `count` in a single chaptered work MP4:
 * - Movement 0 receives the work-level titleCard (only).
 * - Movement `count - 1` receives the work-level outroCard (only).
 * - Interior boundaries receive neither card (seamless attacca continuity).
 * - When `count === 1`, movement 0 receives both titleCard and outroCard.
 */
export function editorialForWorkMovement(
  editorial: ExportEditorialSettings | undefined,
  index: number,
  count: number
): ExportEditorialSettings | undefined {
  if (!editorial) return undefined
  const { titleCard, outroCard, ...shared } = editorial
  const nextTitle =
    index === 0 && titleCard ? { ...titleCard, scope: 'work' as const } : undefined
  const nextOutro =
    index === count - 1 && outroCard ? { ...outroCard, scope: 'work' as const } : undefined

  if (!shared.presetId && !shared.attribution && !nextTitle && !nextOutro) {
    return undefined
  }

  return {
    ...shared,
    ...(nextTitle ? { titleCard: nextTitle } : {}),
    ...(nextOutro ? { outroCard: nextOutro } : {}),
  }
}

/**
 * Derive a truthful shared recording credit across all movements of a work.
 * If every movement shares the exact same non-empty recording label, return it;
 * if movements use different recordings, return `""` so work cards never miscredit the whole work.
 */
export function resolveSharedWorkRecordingCredit(
  labels: readonly string[],
  explicitOverride?: string
): string {
  if (explicitOverride !== undefined) {
    return explicitOverride.trim()
  }
  const normalized = Array.from(
    new Set(labels.map((l) => l.trim()).filter((l) => l.length > 0))
  )
  return normalized.length === 1 ? normalized[0] : ''
}

/**
 * Freeze all optional title/outro/attribution text fields into concrete strings so
 * render fingerprints and resume runs never depend on future default-template changes.
 */
export function resolveEditorialSettings(params: {
  bundle: Pick<MovementBundle, 'work' | 'title' | 'tempoMarking'>
  recordingLabel: string
  editorial?: ExportEditorialSettings
}): ExportEditorialSettings | undefined {
  const { bundle, recordingLabel, editorial } = params
  if (!editorial) return undefined

  const composerDefault = bundle.work.composer.split(' / ')[0].split(' · ')[0].trim()

  let titleCard: TitleCardSpec | undefined
  if (editorial.titleCard) {
    const scope: EditorialCardScope = editorial.titleCard.scope ?? 'movement'
    const durationSec = Math.max(0.5, Math.min(15, editorial.titleCard.durationSec))
    const rawFade = editorial.titleCard.fadeOutSec ?? DEFAULT_TITLE_CARD_FADEOUT_SEC
    const fadeOutSec = Math.max(0, Math.min(durationSec * 0.5, rawFade))
    const recordingCredit = cleanOptionalText(editorial.titleCard.recordingCredit, recordingLabel)
    if (scope === 'work') {
      titleCard = {
        scope: 'work',
        durationSec,
        fadeOutSec,
        composer: cleanRequiredText(editorial.titleCard.composer, composerDefault),
        workTitle: cleanRequiredText(editorial.titleCard.workTitle, bundle.work.title),
        ...(recordingCredit ? { recordingCredit } : {}),
      }
    } else {
      titleCard = {
        scope: 'movement',
        durationSec,
        fadeOutSec,
        composer: cleanRequiredText(editorial.titleCard.composer, composerDefault),
        workTitle: cleanRequiredText(editorial.titleCard.workTitle, bundle.work.title),
        movementTitle: cleanRequiredText(editorial.titleCard.movementTitle, bundle.title),
        tempoMarking: cleanOptionalText(editorial.titleCard.tempoMarking, bundle.tempoMarking ?? ''),
        ...(recordingCredit ? { recordingCredit } : {}),
      }
    }
  }

  let outroCard: OutroCardSpec | undefined
  if (editorial.outroCard) {
    const scope: EditorialCardScope = editorial.outroCard.scope ?? 'movement'
    const durationSec = Math.max(0.5, Math.min(15, editorial.outroCard.durationSec))
    const rawFade = editorial.outroCard.fadeInSec ?? DEFAULT_OUTRO_CARD_FADEIN_SEC
    const fadeInSec = Math.max(0, Math.min(durationSec * 0.5, rawFade))
    const recordingCredit = cleanOptionalText(editorial.outroCard.recordingCredit, recordingLabel)
    if (scope === 'work') {
      outroCard = {
        scope: 'work',
        durationSec,
        fadeInSec,
        workTitle: cleanRequiredText(editorial.outroCard.workTitle, bundle.work.title),
        ...(recordingCredit ? { recordingCredit } : {}),
      }
    } else {
      outroCard = {
        scope: 'movement',
        durationSec,
        fadeInSec,
        workTitle: cleanRequiredText(editorial.outroCard.workTitle, bundle.work.title),
        movementTitle: cleanRequiredText(editorial.outroCard.movementTitle, bundle.title),
        ...(recordingCredit ? { recordingCredit } : {}),
      }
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
