import type {
  AlignmentPoint,
  AppUIState,
  MovementBundle,
  RecordingSlot,
  RenderFrame,
  ScoreEdition,
  ScoreScrollMode,
} from '../core/types'
import type { LocaleCode } from '../i18n/types'

export const EXPORT_PREVIEW_DURATION_SEC = 15
export const EXPORT_AUDIO_SAMPLE_RATE = 48_000
export const EXPORT_MAX_DURATION_SEC = 4 * 3600
export const EXPORT_MIN_DURATION_SEC = 0.25

export type ExportVisualSettings = Pick<
  AppUIState,
  | 'scrollMode'
  | 'scoreEditionByMode'
  | 'adaptiveCondense'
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
>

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

export interface FrozenRecording {
  id: string
  label: string
  durationSec: number
  alignment: AlignmentPoint[]
  globalDelayMs: number
  audioKind: 'uploaded' | 'silence'
  syncState?: RecordingSlot['syncState']
  audioSha256?: string
}

export interface FrozenScore {
  edition: ScoreEdition
  mode: ScoreScrollMode
  source: 'catalog' | 'catalog-replacement' | 'external'
  xmlSha256: string
  xmlBytes: number
  normalizedForDisplay: true
}

export interface RenderSessionSnapshotV1 {
  schemaVersion: 1
  locale: LocaleCode
  movement: FrozenMovement
  score: FrozenScore
  recording: FrozenRecording
  settings: ExportVisualSettings
  createdAt: string
}

export type ExportResolution = '1080p' | '4k'
export type ExportFps = 30 | 60
export type ExportEncoder = 'libx264' | 'h264_videotoolbox'

export type ExportScope =
  | { kind: 'full' }
  | { kind: 'measures'; firstMeasure: number; lastMeasure: number }
  | { kind: 'preview'; startSec: number }

export interface ExportRequestV1 {
  schemaVersion: 1
  sessionId: string
  resolution: ExportResolution
  fps: ExportFps
  encoder: ExportEncoder
  scope: ExportScope
  filenameLabel?: string
  idempotencyKey: string
}

export interface FramePlan {
  startSec: number
  endSec: number
  fps: ExportFps
  frameCount: number
  viewportWidth: 1920
  viewportHeight: 1080
  deviceScaleFactor: 1 | 2
  outputWidth: 1920 | 3840
  outputHeight: 1080 | 2160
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
  renderedFps?: number
  etaSec?: number
  percentage: number
  stageLabel?: string
}

export type ExportFailureCode =
  | 'NODE_UNSUPPORTED'
  | 'BROWSER_NOT_FOUND'
  | 'BROWSER_LAUNCH_FAILED'
  | 'FFMPEG_NOT_FOUND'
  | 'ENCODER_UNAVAILABLE'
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

export interface ExportArtifact {
  filename: string
  bytes: number
  durationSec: number
  downloadUrl: string
}

export interface ExportJob {
  id: string
  status: ExportJobStatus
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
  timeSec: number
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

declare global {
  interface Window {
    __renderAt?: (timeSec: number) => RenderFrame
    __fermataScoreReady?: boolean
    __fermataCapture?: FermataCaptureBridge
  }
}
