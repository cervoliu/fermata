import type {
  AlignmentPoint,
  AppUIState,
  MeasureSegment,
  MovementBundle,
  RecordingSlot,
  RenderFrame,
  ScoreEdition,
  ScoreScrollMode,
  ScrollFramingMode,
} from '../core/types'
import type { LocaleCode } from '../i18n/types'

export type { ScrollFramingMode } from '../core/types'

export const EXPORT_SCHEMA_VERSION = 4 as const
export const EXPORT_PREVIEW_DURATION_SEC = 15
export const EXPORT_AUDIO_SAMPLE_RATE = 48_000
export const EXPORT_MAX_DURATION_SEC = 4 * 3600
export const EXPORT_MIN_DURATION_SEC = 0.25

export type ExportPresetId =
  | 'workbench-current'
  | 'concert-score'
  | 'study-commentary'
  | 'clean-paged'

export type EditorialCardScope = 'work' | 'movement'

export interface TitleCardSpec {
  scope?: EditorialCardScope
  durationSec: number
  fadeOutSec?: number
  composer?: string
  workTitle?: string
  movementTitle?: string
  tempoMarking?: string
  recordingCredit?: string
}

export interface OutroCardSpec {
  scope?: EditorialCardScope
  durationSec: number
  fadeInSec?: number
  workTitle?: string
  movementTitle?: string
  recordingCredit?: string
}

export interface AttributionSpec {
  text: string
  position?: 'masthead' | 'bottom-right'
}

export interface ExportEditorialSettings {
  presetId?: ExportPresetId
  titleCard?: TitleCardSpec
  outroCard?: OutroCardSpec
  attribution?: AttributionSpec
}

/**
 * Visual settings frozen into a render session snapshot.
 * Active `mode` and `edition` live authoritatively on `snapshot.score` (no duplicated preferences).
 */
export type ExportVisualSettings = Pick<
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
> & {
  scrollFraming: ScrollFramingMode
  commentaryAutoHide?: boolean
  commentaryAutoHideSec?: number | null
}

export type FrozenMovement = Omit<
  MovementBundle,
  | 'musicXml'
  | 'fullScoreUrl'
  | 'fullScorePreNormalized'
  | 'reductionMap'
  | 'defaultAlignment'
  | 'work'
> & {
  work: Pick<MovementBundle['work'], 'workId' | 'title' | 'composer'>
}

export type FrozenAudio =
  | { kind: 'silence' }
  | { kind: 'uploaded'; sha256: string }

export interface FrozenRecording {
  id: string
  label: string
  durationSec: number
  alignment: AlignmentPoint[]
  segments?: MeasureSegment[]
  globalDelayMs: number
  audio: FrozenAudio
  syncState?: RecordingSlot['syncState']
}

export interface FrozenScore {
  edition: ScoreEdition
  mode: ScoreScrollMode
  source: 'catalog' | 'catalog-replacement' | 'external'
  xmlSha256: string
  xmlBytes: number
  normalizedForDisplay: true
}

export interface RenderSessionSnapshot {
  schemaVersion: 4
  locale: LocaleCode
  movement: FrozenMovement
  score: FrozenScore
  recording: FrozenRecording
  settings: ExportVisualSettings
  editorial?: ExportEditorialSettings
  createdAt: string
}

export interface CaptureSettings {
  edition: ScoreEdition
  mode: ScoreScrollMode
  scrollFraming: ScrollFramingMode
  overviewStaffPx: number | null
}

export function resolveCaptureSettingsFromSnapshot(
  snapshot: RenderSessionSnapshot
): CaptureSettings {
  return {
    edition: snapshot.score.edition,
    mode: snapshot.score.mode,
    scrollFraming: snapshot.settings.scrollFraming,
    overviewStaffPx: snapshot.settings.overviewStaffPx,
  }
}

export type ExportResolution = '1080p' | '4k'
export type ExportFps = 30 | 60
export type ExportVideoCodec = 'h264' | 'hevc'
export type ExportEncoder =
  | 'libx264'
  | 'h264_videotoolbox'
  | 'h264_nvenc'
  | 'h264_qsv'
  | 'h264_vaapi'
  | 'libx265'
  | 'hevc_videotoolbox'
  | 'hevc_nvenc'
export type ExportEncoderChoice = 'auto' | ExportEncoder

export const ALL_EXPORT_ENCODERS: readonly ExportEncoder[] = [
  'libx264',
  'h264_videotoolbox',
  'h264_nvenc',
  'h264_qsv',
  'h264_vaapi',
  'libx265',
  'hevc_videotoolbox',
  'hevc_nvenc',
] as const

export function isKnownExportEncoder(v: unknown): v is ExportEncoder {
  return typeof v === 'string' && (ALL_EXPORT_ENCODERS as readonly string[]).includes(v)
}

export type ExportScope =
  | { kind: 'full' }
  | { kind: 'measures'; firstMeasure: number; lastMeasure: number }
  | { kind: 'preview'; startSec: number }

export interface WorkExportMemberTarget {
  movementId: string
  sessionId: string
  chapterTitle?: string
}

export type ExportTarget =
  | {
      kind: 'movement'
      sessionId: string
      scope: ExportScope
    }
  | {
      kind: 'work'
      workId: string
      workTitle?: string
      artist?: string
      movements: WorkExportMemberTarget[]
    }

export interface ExportRequest {
  schemaVersion: 4
  target: ExportTarget
  resolution: ExportResolution
  /** Optional 2x Retina supersampling for 1080p (captures 3840x2160 and Lanczos-downscales to 1920x1080). */
  supersample?: boolean
  fps: ExportFps
  encoder: ExportEncoder
  filenameLabel?: string
  idempotencyKey: string
  workers?: number
}

export type CapturePhase = 'title' | 'score' | 'outro'

export interface FramePlan {
  startSec: number
  endSec: number
  /** Sub-frame offset (in seconds, within [-0.5/fps, +0.5/fps]) carrying cumulative 48 kHz attacca timing across movements. */
  scoreStartOffsetSec?: number
  fps: ExportFps
  introFrames: number
  scoreFrames: number
  outroFrames: number
  introFadeOutFrames: number
  outroFadeInFrames: number
  frameCount: number
  viewportWidth: 1920
  viewportHeight: 1080
  deviceScaleFactor: 1 | 2
  outputWidth: 1920 | 3840
  outputHeight: 1080 | 2160
  introAudioSamples: number
  sourceAudioSamples: number
  outputAudioSamples: number
  outputDurationSec: number
}

export type ExportJobStatus =
  | 'queued'
  | 'preparing'
  | 'rendering'
  | 'finalizing'
  | 'cancelling'
  | 'completed'
  | 'cancelled'
  | 'failed'
  | 'interrupted'

export function isExportJobRunning(status: ExportJobStatus): boolean {
  return (
    status === 'preparing' ||
    status === 'rendering' ||
    status === 'finalizing' ||
    status === 'cancelling'
  )
}

export function isExportJobActive(status: ExportJobStatus): boolean {
  return status === 'queued' || isExportJobRunning(status)
}

export interface ExportProgress {
  totalFrames: number
  capturedFrames: number
  submittedFrames: number
  encodedFrames?: number
  currentMeasure?: number
  currentMediaTimeSec?: number
  currentMovementIndex?: number
  totalMovements?: number
  currentMovementTitle?: string
  renderedFps?: number
  etaSec?: number
  percentage: number
  stageLabel?: string
  chunks?: {
    total: number
    completed: number
    activeWorkers: number
  }
}

export type ExportFailureCode =
  | 'NODE_UNSUPPORTED'
  | 'BROWSER_NOT_FOUND'
  | 'BROWSER_LAUNCH_FAILED'
  | 'FFMPEG_NOT_FOUND'
  | 'ENCODER_UNAVAILABLE'
  | 'STATE_LOCKED'
  | 'INVALID_SESSION'
  | 'INVALID_ALIGNMENT'
  | 'INVALID_RANGE'
  | 'INVALID_AUDIO'
  | 'SCORE_LOAD_FAILED'
  | 'FRAME_TIMEOUT'
  | 'FRAME_MISMATCH'
  | 'LAYOUT_OVERFLOW'
  | 'DISK_FULL'
  | 'ENCODER_FAILED'
  | 'OUTPUT_VALIDATION_FAILED'
  | 'SERVER_INTERRUPTED'
  | 'INTERNAL_ERROR'

export interface ExportFailure {
  code: ExportFailureCode
  message: string
  retryable: boolean
  frameIndex?: number
  measure?: number
  page?: number
}

export interface ExportChapterSummary {
  title: string
  startSec: number
  endSec: number
  youtubeTimestamp: string
}

export interface ExportArtifact {
  filename: string
  bytes: number
  durationSec: number
  downloadUrl: string
  chapters?: ExportChapterSummary[]
  chaptersText?: string
  chaptersFilename?: string
  chaptersDownloadUrl?: string
  chapterWarnings?: string[]
}

export interface ExportJob {
  id: string
  status: ExportJobStatus
  targetKind: 'work' | 'movement'
  movementCount?: number
  resolution: ExportResolution
  fps: ExportFps
  encoder: ExportEncoder
  scope: ExportScope
  workTitle: string
  recordingLabel: string
  createdAt: string
  startedAt?: string
  finishedAt?: string
  queuePosition?: number
  resumable?: boolean
  checkpointBytes?: number
  progress: ExportProgress
  artifact?: ExportArtifact
  error?: ExportFailure
}

export interface ExportHealth {
  available: boolean
  csrfToken?: string
  node: {
    version: string
    supported: boolean
  }
  browser: {
    available: boolean
    name?: 'chrome' | 'msedge' | 'chromium'
    source?: 'installed' | 'cache' | 'configured'
    version?: string
  }
  ffmpeg: {
    available: boolean
    ffprobeAvailable: boolean
    encoders: ExportEncoder[]
  }
  output: {
    writable: boolean
    displayDirectory: string
    freeBytes?: number
  }
  workers?: {
    defaultWorkers: number
    maxWorkers: number
  }
  limits: {
    maxAudioBytes: number
    maxScoreBytes: number
    maxSnapshotBytes: number
    maxQueuedJobs: number
  }
  problems: Array<{
    code: string
    message: string
  }>
}

export interface CaptureRequest {
  sequence: number
  outputFrame: number
  timeSec: number
  phase: CapturePhase
  overlayOpacity: number
}

export interface CaptureReceipt {
  sequence: number
  timeSec: number
  tick: number
  measure: number
  beat: number
  edition: ScoreEdition
  mode: ScoreScrollMode
  scoreGeneration: number
  layoutRevision: number
  geometryRevision: number
  page?: number
  reactCommitted: true
  scoreReady: true
  layoutSettled: true
}

export interface CaptureReady {
  schemaVersion: 1
  stageWidth: 1920
  stageHeight: 1080
  deviceScaleFactor: 1 | 2
  edition: ScoreEdition
  mode: ScoreScrollMode
  fontsReady: true
  subscriptionsReady: true
}

export interface CaptureDiagnostics {
  pendingSequence?: number
  committedSequence?: number
  scoreSequence?: number
  requestedPage?: number
  mountedPage?: number
  scoreGeneration: number
  layoutRevision: number
  pendingViews: string[]
  lastError?: string
}

export interface FermataCaptureBridge {
  ready(): Promise<CaptureReady>
  renderFrame(request: CaptureRequest): Promise<CaptureReceipt>
  diagnostics(): CaptureDiagnostics
  dispose(): void
}

export interface CliPrepInspectInput {
  workBaseUrl: string
  movementId: string
  locale: LocaleCode
}

export interface CliPrepInspectResult {
  workId: string
  workTitle: string
  movementId: string
  movementTitle: string
  studyXmlSha256: string
  defaultDurationSec: number
  defaultLabel: string
  hasFullScore: boolean
}

export interface CliPrepBuildInput {
  presetId: Exclude<ExportPresetId, 'workbench-current'>
  locale: LocaleCode
  editionOverride?: ScoreEdition
  modeOverride?: ScoreScrollMode
  scrollFramingOverride?: ScrollFramingMode
  editorial?: ExportEditorialSettings
  recordingOverride?: {
    id: string
    label: string
    durationSec: number
    globalDelayMs: number
    audioSha256: string
    points: AlignmentPoint[]
    segments?: MeasureSegment[]
    syncState?: 'synced' | 'reviewed' | 'estimated'
  }
}

export interface CliPrepBuildResult {
  snapshot: RenderSessionSnapshot
  displayXml: string
  resolvedEdition: ScoreEdition
  resolvedMode: ScoreScrollMode
}

export interface FermataCliPrepBridge {
  inspectMovement(input: CliPrepInspectInput): Promise<CliPrepInspectResult>
  buildSession(input: CliPrepBuildInput): Promise<CliPrepBuildResult>
}

declare global {
  interface Window {
    __renderAt?: (timeSec: number) => RenderFrame
    __fermataScoreReady?: boolean
    __fermataCapture?: FermataCaptureBridge
    __fermataPrep?: FermataCliPrepBridge
  }
}
