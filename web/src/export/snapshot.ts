import { resolveDisplayMusicXml } from '../core/scoreResources'
import type {
  AlignmentPoint,
  AppUIState,
  MovementBundle,
  RecordingSlot,
  ScoreEdition,
  ScoreScrollMode,
  WorkAudioRef,
} from '../core/types'
import type { LocaleCode } from '../i18n/types'
import {
  EXPORT_SCHEMA_VERSION,
  type ExportEditorialSettings,
  type ExportVisualSettings,
  type FrozenAudio,
  type FrozenMovement,
  type FrozenRecording,
  type FrozenScore,
  type RenderSessionSnapshot,
  type ScrollFramingMode,
} from './contracts'
import { resolveEditorialSettings } from './presets'

function toHex(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf)
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0')
  }
  return out
}

export async function sha256Bytes(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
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
      totalMeasures: bundle.meter.totalMeasures,
      ...(bundle.meter.changes && bundle.meter.changes.length > 0
        ? { changes: bundle.meter.changes.map((c) => ({ m: c.m, numerator: c.numerator, denominator: c.denominator })) }
        : {}),
      ...(bundle.meter.irregularBars && bundle.meter.irregularBars.length > 0
        ? { irregularBars: bundle.meter.irregularBars.map((b) => ({ m: b.m, ticks: b.ticks })) }
        : {}),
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
        ...(o.staves ? { staves: [...o.staves] } : {}),
        ...(o.voices
          ? {
              voices: Object.fromEntries(
                Object.entries(o.voices).map(([k, v]) => [k, [...v]])
              ),
            }
          : {}),
        target: {
          families: [...o.target.families],
          ...(o.target.instruments ? { instruments: [...o.target.instruments] } : {}),
        },
      })),
    })),
    ...(bundle.motifStaffRosterHash ? { motifStaffRosterHash: bundle.motifStaffRosterHash } : {}),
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
    ...(bundle.direction
      ? {
          direction: {
            schemaVersion: bundle.direction.schemaVersion,
            staffRosterHash: bundle.direction.staffRosterHash,
            shots: bundle.direction.shots.map((sh) =>
              sh.intent === 'overview'
                ? {
                    ...sh,
                    start: { ...sh.start },
                    end: { ...sh.end },
                  }
                : {
                    ...sh,
                    start: { ...sh.start },
                    end: { ...sh.end },
                    primary: [...sh.primary],
                    ...(sh.context ? { context: [...sh.context] } : {}),
                  }
            ),
          },
        }
      : {}),
  }
}

function freezeVisualSettings(
  ui: Pick<
    AppUIState,
    | 'overviewStaffPx'
    | 'commentaryLevel'
    | 'activeMotifId'
    | 'showMotifOverlay'
    | 'sidebarOpen'
    | 'sidebarWidth'
    | 'beatmapOpen'
    | 'beatmapHeight'
    | 'beatmapColorBy'
    | 'commentaryFontScale'
    | 'lyricsOpen'
  > &
    Partial<Pick<AppUIState, 'commentaryAutoHide' | 'commentaryAutoHideSec'>>,
  opts?: {
    scrollFraming?: ScrollFramingMode
  }
): ExportVisualSettings {
  return {
    overviewStaffPx: ui.overviewStaffPx,
    commentaryLevel: ui.commentaryLevel,
    commentaryAutoHide: ui.commentaryAutoHide ?? true,
    commentaryAutoHideSec: ui.commentaryAutoHideSec ?? null,
    activeMotifId: ui.activeMotifId,
    showMotifOverlay: ui.showMotifOverlay,
    sidebarOpen: ui.sidebarOpen,
    sidebarWidth: ui.sidebarWidth,
    beatmapOpen: ui.beatmapOpen,
    beatmapHeight: ui.beatmapHeight,
    beatmapColorBy: ui.beatmapColorBy,
    commentaryFontScale: ui.commentaryFontScale,
    lyricsOpen: ui.lyricsOpen,
    scrollFraming: opts?.scrollFraming ?? 'directed',
  }
}

/**
 * Pure, file-handle-independent recording descriptor shared by Workbench and headless CLI.
 * Audio bytes live either in a browser File (Workbench) or on disk in Node (CLI), never transferred over Playwright.
 */
export interface PreparedRecording {
  id: string
  label: string
  durationSec: number
  alignment: AlignmentPoint[]
  segments?: readonly import('../core/types').MeasureSegment[]
  globalDelayMs: number
  audio: FrozenAudio
  syncState?: RecordingSlot['syncState']
}

export async function prepareRecordingFromSlot(
  activeRecording: RecordingSlot
): Promise<{ recording: PreparedRecording; audioFile?: File; workAudioRef?: WorkAudioRef }> {
  const hasWorkAudio = Boolean(!activeRecording.isDemoClock && activeRecording.workAudioRef)
  const hasAudioFile = Boolean(!activeRecording.isDemoClock && activeRecording.sourceFile)
  let audio: FrozenAudio = { kind: 'silence' }
  if (hasWorkAudio && activeRecording.workAudioRef) {
    const sha256 = activeRecording.audioSha256
    if (!sha256 || !/^[0-9a-f]{64}$/i.test(sha256)) {
      throw new Error('Missing verified SHA-256 digest for local work audio recording')
    }
    audio = { kind: 'uploaded', sha256: sha256.toLowerCase() }
  } else if (hasAudioFile && activeRecording.sourceFile) {
    let sha256 = activeRecording.audioSha256
    if (!sha256) {
      const buf = await activeRecording.sourceFile.arrayBuffer()
      sha256 = await sha256Bytes(new Uint8Array(buf))
    }
    audio = { kind: 'uploaded', sha256: sha256.toLowerCase() }
  }

  return {
    recording: {
      id: activeRecording.id,
      label: activeRecording.label,
      durationSec: activeRecording.durationSec,
      alignment: activeRecording.alignment,
      ...(activeRecording.segments && activeRecording.segments.length > 0
        ? { segments: activeRecording.segments }
        : {}),
      globalDelayMs: activeRecording.globalDelayMs,
      audio,
      syncState: activeRecording.syncState,
    },
    audioFile: !hasWorkAudio && hasAudioFile ? activeRecording.sourceFile : undefined,
    workAudioRef: hasWorkAudio ? activeRecording.workAudioRef : undefined,
  }
}

export interface BuildSnapshotFromPreparedParams {
  bundle: MovementBundle
  locale: LocaleCode
  mode: ScoreScrollMode
  requestedEdition: ScoreEdition
  recording: PreparedRecording
  visualSettings: Omit<ExportVisualSettings, 'scrollFraming'>
  scrollFraming?: ScrollFramingMode
  editorial?: ExportEditorialSettings
  signal?: AbortSignal
}

export interface BuiltPreparedSession {
  snapshot: RenderSessionSnapshot
  displayXml: string
}

/**
 * Core snapshot builder shared by Workbench UI and headless CLI prep.
 * Resolves and hashes the exact display MusicXML without requiring a browser `File` handle for audio.
 */
export async function buildRenderSessionSnapshotFromPrepared(
  params: BuildSnapshotFromPreparedParams
): Promise<BuiltPreparedSession> {
  const {
    bundle,
    locale,
    mode,
    requestedEdition,
    recording,
    visualSettings,
    scrollFraming,
    editorial,
    signal,
  } = params

  // Never silently downgrade from failed full edition to study edition during export
  const resolved = await resolveDisplayMusicXml(bundle, requestedEdition, signal)
  const xmlBytesArr = new TextEncoder().encode(resolved.xml)
  const xmlSha256 = await sha256Bytes(xmlBytesArr)

  const scoreSource: FrozenScore['source'] = bundle.isExternalImport
    ? 'external'
    : bundle.fullScoreUrl
      ? 'catalog'
      : 'catalog-replacement'

  const frozenScore: FrozenScore = {
    edition: resolved.edition,
    mode,
    source: scoreSource,
    xmlSha256,
    xmlBytes: xmlBytesArr.byteLength,
    normalizedForDisplay: true,
  }

  const frozenRecording: FrozenRecording = {
    id: recording.id,
    label: recording.label,
    durationSec: recording.durationSec,
    alignment: recording.alignment.map((p) => ({
      tick: p.tick,
      m: p.m,
      beat: p.beat,
      timeSec: p.timeSec,
      ...(p.pass !== undefined ? { pass: p.pass } : {}),
      ...(p.isPin !== undefined ? { isPin: p.isPin } : {}),
      ...(p.note !== undefined ? { note: p.note } : {}),
      ...(p.confidence !== undefined ? { confidence: p.confidence } : {}),
    })),
    ...(recording.segments && recording.segments.length > 0
      ? { segments: recording.segments.map(([a, b]) => [a, b] as const) }
      : {}),
    globalDelayMs: recording.globalDelayMs,
    audio:
      recording.audio.kind === 'uploaded'
        ? { kind: 'uploaded', sha256: recording.audio.sha256.toLowerCase() }
        : { kind: 'silence' },
    syncState: recording.syncState,
  }

  const resolvedEditorial = resolveEditorialSettings({
    bundle,
    recordingLabel: recording.label,
    editorial,
  })

  const snapshot: RenderSessionSnapshot = {
    schemaVersion: EXPORT_SCHEMA_VERSION,
    locale,
    movement: freezeMovement(bundle),
    score: frozenScore,
    recording: frozenRecording,
    settings: freezeVisualSettings(visualSettings, { scrollFraming }),
    ...(resolvedEditorial ? { editorial: resolvedEditorial } : {}),
    createdAt: new Date().toISOString(),
  }

  return {
    snapshot,
    displayXml: resolved.xml,
  }
}

export interface BuildSnapshotParams {
  bundle: MovementBundle
  ui: AppUIState
  locale: LocaleCode
  activeRecording: RecordingSlot
  scrollFraming?: ScrollFramingMode
  editorial?: ExportEditorialSettings
  signal?: AbortSignal
}

export interface BuiltRenderSession extends BuiltPreparedSession {
  audioFile?: File
  workAudioRef?: WorkAudioRef
}

/**
 * Workbench adapter: freezes live UI state and browser-uploaded or work-bundled `RecordingSlot` into a RenderSessionSnapshot.
 */
export async function buildRenderSessionSnapshot(
  params: BuildSnapshotParams
): Promise<BuiltRenderSession> {
  const { bundle, ui, locale, activeRecording, scrollFraming, editorial, signal } = params
  const { recording, audioFile, workAudioRef } = await prepareRecordingFromSlot(activeRecording)
  const built = await buildRenderSessionSnapshotFromPrepared({
    bundle,
    locale,
    mode: ui.scrollMode,
    requestedEdition: ui.scoreEditionByMode[ui.scrollMode],
    recording,
    visualSettings: ui,
    scrollFraming: scrollFraming ?? (ui.scrollMode === 'scroll' ? ui.scrollFraming : 'overview'),
    editorial,
    signal,
  })
  return {
    ...built,
    audioFile,
    workAudioRef,
  }
}
