import { resolveDisplayMusicXml } from '../core/scoreResources'
import type {
  AppUIState,
  MovementBundle,
  RecordingSlot,
} from '../core/types'
import type { LocaleCode } from '../i18n/types'
import type {
  CondensationTransitionMode,
  ExportVisualSettingsV2,
  FrozenMovement,
  FrozenRecording,
  FrozenScore,
  RenderSessionSnapshotV2,
  ScrollFramingMode,
} from './contracts'

function toHex(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf)
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0')
  }
  return out
}

async function sha256Bytes(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return toHex(digest)
}

function freezeMovement(bundle: MovementBundle): FrozenMovement {
  return {
    work: {
      workId: bundle.work.workId,
      title: bundle.work.title,
      composer: bundle.work.composer,
    },
    movementId: bundle.movementId,
    title: bundle.title,
    tempoMarking: bundle.tempoMarking,
    keySignature: bundle.keySignature,
    keyFifths: bundle.keyFifths,
    keyMode: bundle.keyMode,
    timeSignature: bundle.timeSignature,
    historicalNote: bundle.historicalNote,
    meter: {
      numerator: bundle.meter.numerator,
      denominator: bundle.meter.denominator,
      pickupBeats: bundle.meter.pickupBeats,
      totalMeasures: bundle.meter.totalMeasures,
    },
    enabledPlugins: [...bundle.enabledPlugins],
    scoreMeasureOffset: bundle.scoreMeasureOffset,
    partLabels: { ...bundle.partLabels },
    isExternalImport: bundle.isExternalImport ? true : undefined,
    form: bundle.form.map((sec) => ({
      ...sec,
      subs: sec.subs.map((sub) => ({ ...sub })),
    })),
    motifs: bundle.motifs.map((m) => ({
      ...m,
      occurrences: m.occurrences.map((o) => ({
        ...o,
        start: { ...o.start },
        end: { ...o.end },
        target: {
          families: [...o.target.families],
          ...(o.target.instruments ? { instruments: [...o.target.instruments] } : {}),
        },
      })),
    })),
    commentary: bundle.commentary.map((c) => ({
      ...c,
      focus: {
        families: [...c.focus.families],
        ...(c.focus.instruments ? { instruments: [...c.focus.instruments] } : {}),
      },
      motifIds: [...c.motifIds],
      beginner: { ...c.beginner },
      advanced: {
        ...c.advanced,
        ...(c.advanced.refs ? { refs: [...c.advanced.refs] } : {}),
      },
    })),
    beatmapFamilies: bundle.beatmapFamilies.map((f) => ({ ...f })),
    beatmapEvents: bundle.beatmapEvents.map((e) => ({ ...e })),
    lyrics: bundle.lyrics.map((l) => ({ ...l })),
  }
}

function freezeVisualSettings(
  ui: AppUIState,
  opts?: {
    condensationTransition?: CondensationTransitionMode
    scrollFraming?: ScrollFramingMode
  }
): ExportVisualSettingsV2 {
  return {
    scrollMode: ui.scrollMode,
    scoreEditionByMode: {
      scroll: ui.scoreEditionByMode.scroll,
      paged: ui.scoreEditionByMode.paged,
    },
    adaptiveCondense: ui.adaptiveCondense,
    commentaryLevel: ui.commentaryLevel,
    activeMotifId: ui.activeMotifId,
    showMotifOverlay: ui.showMotifOverlay,
    sidebarOpen: ui.sidebarOpen,
    sidebarWidth: ui.sidebarWidth,
    beatmapOpen: ui.beatmapOpen,
    beatmapHeight: ui.beatmapHeight,
    beatmapColorBy: ui.beatmapColorBy,
    commentaryFontScale: ui.commentaryFontScale,
    lyricsOpen: ui.lyricsOpen,
    condensationTransition: opts?.condensationTransition ?? 'smooth',
    scrollFraming: opts?.scrollFraming ?? 'fit-peak',
  }
}

export interface BuildSnapshotParams {
  bundle: MovementBundle
  ui: AppUIState
  locale: LocaleCode
  activeRecording: RecordingSlot
  condensationTransition?: CondensationTransitionMode
  scrollFraming?: ScrollFramingMode
  signal?: AbortSignal
}

export interface BuiltRenderSession {
  snapshot: RenderSessionSnapshotV2
  displayXml: string
  audioFile?: File
}

/**
 * Freeze the exact visible workbench presentation (localized bundle, resolved display XML,
 * active alignment + globalDelayMs, and allowlisted visual settings) into a RenderSessionSnapshotV2.
 */
export async function buildRenderSessionSnapshot(
  params: BuildSnapshotParams
): Promise<BuiltRenderSession> {
  const { bundle, ui, locale, activeRecording, condensationTransition, scrollFraming, signal } = params
  const requestedEdition = ui.scoreEditionByMode[ui.scrollMode]

  // Never silently downgrade from failed full edition to study edition during export
  const resolved = await resolveDisplayMusicXml(bundle, requestedEdition, signal)
  const xmlBytesArr = new TextEncoder().encode(resolved.xml)
  const xmlSha256 = await sha256Bytes(xmlBytesArr)

  const hasAudioFile = Boolean(!activeRecording.isDemoClock && activeRecording.sourceFile)
  let audioSha256: string | undefined
  if (hasAudioFile && activeRecording.sourceFile) {
    if (activeRecording.audioSha256) {
      audioSha256 = activeRecording.audioSha256
    } else {
      const buf = await activeRecording.sourceFile.arrayBuffer()
      audioSha256 = await sha256Bytes(new Uint8Array(buf))
    }
  }

  const scoreSource: FrozenScore['source'] = bundle.isExternalImport
    ? 'external'
    : bundle.fullScoreUrl
      ? 'catalog'
      : 'catalog-replacement'

  const frozenScore: FrozenScore = {
    edition: resolved.edition,
    mode: ui.scrollMode,
    source: scoreSource,
    xmlSha256,
    xmlBytes: xmlBytesArr.byteLength,
    normalizedForDisplay: true,
  }

  const frozenRecording: FrozenRecording = {
    id: activeRecording.id,
    label: activeRecording.label,
    durationSec: activeRecording.durationSec,
    alignment: activeRecording.alignment.map((p) => ({
      tick: p.tick,
      m: p.m,
      beat: p.beat,
      timeSec: p.timeSec,
      ...(p.isPin !== undefined ? { isPin: p.isPin } : {}),
      ...(p.note !== undefined ? { note: p.note } : {}),
      ...(p.confidence !== undefined ? { confidence: p.confidence } : {}),
    })),
    globalDelayMs: activeRecording.globalDelayMs,
    audioKind: hasAudioFile ? 'uploaded' : 'silence',
    syncState: activeRecording.syncState,
    ...(audioSha256 ? { audioSha256 } : {}),
  }

  const snapshot: RenderSessionSnapshotV2 = {
    schemaVersion: 2,
    locale,
    movement: freezeMovement(bundle),
    score: frozenScore,
    recording: frozenRecording,
    settings: freezeVisualSettings(ui, { condensationTransition, scrollFraming }),
    createdAt: new Date().toISOString(),
  }

  return {
    snapshot,
    displayXml: resolved.xml,
    audioFile: hasAudioFile ? activeRecording.sourceFile : undefined,
  }
}
