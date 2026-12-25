import type { ComponentType } from 'react'

export const TICKS_PER_QUARTER = 480

export type AppMode = 'workbench' | 'broadcast'
export type PresentationSurface = 'interactive' | 'capture'
export type CommentaryLevel = 'beginner' | 'advanced'
export type ScoreScrollMode = 'scroll' | 'paged'
export type ScrollFramingMode = 'overview' | 'directed'
export type ScoreEdition = 'study' | 'full'
export type BeatMapColorBy = 'family' | 'motif'

export type BeatMapViewMode = 'follow' | 'overview'

export interface PulseStripBlockMeta {
  blockIdx: number
  startStaff: number
  endStaff: number
  partId: string
  canonicalRef: StaffRef
  label: string
  /** Name used by score_roster.py for authored family matching, excluding abbreviations. */
  authoredLabel?: string
  shortTag: string
  familyId: OrchestralFamilyId
  instrumentId: InstrumentId | null
  isUnpitched: boolean
}

/** One row per attack, ordered by performance onset. All arrays are read-only to subscribers. */
export interface PulseStripEventTable {
  count: number
  blockIdx: Uint16Array
  staffIdx: Uint16Array
  voices: readonly string[]
  familyIdx: Uint8Array
  onsetTick: Int32Array
  offTick: Int32Array
  onsetSec: Float64Array
  offSec: Float64Array
  worldXStart: Float64Array
  worldXEnd: Float64Array
  /** Row with the furthest release in each start-ordered range of length 2^level. */
  maxEndIndex: readonly Uint32Array[]
  concertMidi: Int16Array
  dynamicLevel: Float32Array
  flags: Uint8Array
}

export interface PulseStripSceneSnapshot {
  sceneKey: string
  /** Original score before repeat projection, used for physical staff verification. */
  sourceMusicXml: string
  edition: ScoreEdition
  rosterHash?: string
  staffRefs: readonly StaffRef[]
  /** Source staff index to rendered staffOpacity index, omitted for an identity mapping. */
  opacityStaffIdx?: Uint16Array
  staffCount: number
  blockCount: number
  totalPerfTicks: number
  durationSec: number
  blocks: readonly PulseStripBlockMeta[]
  events: PulseStripEventTable
  tickAtWorldX: (worldX: number) => number
  worldXAtTick: (perfTick: number) => number
}

export interface PulseStripFrameSnapshot {
  revision: number
  perfTick: number
  timeSec: number
  isTerminal: boolean
  scrollFraming: ScrollFramingMode
  hostW: number
  gutterWidth: number
  playheadX: number
  /** CSS pixels, measured from the stage origin. screenX = tx + worldX * scale. */
  tx: number
  scale: number
  visWorldLeft: number
  visWorldRight: number
  staffOpacity: Float32Array
}

export interface ScorePulseStripBridge {
  isActive: () => boolean
  getScene: () => PulseStripSceneSnapshot | null
  getFrame: () => PulseStripFrameSnapshot | null
  subscribe: (listener: () => void) => () => void
}

export interface ScoreShellBridge {
  pulseStrip?: ScorePulseStripBridge
  currentPage: number
  pageCount: number
  paginationReady: boolean
  onPageTurn: (delta: -1 | 1) => void
  hasFullScore: boolean
  fullLoadPending: boolean
  fullLoadFailed: boolean
  displayedEdition: ScoreEdition
  onRetryFullScore: () => void
}

export interface ScoreEditionByMode {
  scroll: ScoreEdition
  paged: ScoreEdition
}

export interface ReductionMapMeta {
  schemaVersion?: number
  trimmedLeadInBars: number
  hasPickup: boolean
  pickupTrimQl: number
  pickupPadLeftQl: number
  totalMeasures?: number
}

export type OrchestralFamilyId =
  | 'vocal'
  | 'woodwinds'
  | 'brass'
  | 'strings_high'
  | 'strings_low'
  | 'harp_keys'
  | 'percussion'
  | 'ensemble'

export type InstrumentId =
  | 'piccolo'
  | 'flute'
  | 'oboe'
  | 'english_horn'
  | 'clarinet'
  | 'bass_clarinet'
  | 'bassoon'
  | 'contrabassoon'
  | 'horn'
  | 'trumpet'
  | 'trombone'
  | 'tuba'
  | 'timpani'
  | 'percussion'
  | 'harp'
  | 'piano'
  | 'celesta'
  | 'organ'
  | 'violin_1'
  | 'violin_2'
  | 'viola'
  | 'cello'
  | 'contrabass'
  | 'soprano'
  | 'alto'
  | 'tenor'
  | 'bass_voice'
  | 'choir'

export interface ScoreAnchor {
  m: number
  beat?: number
}

export interface SemanticTarget {
  families: OrchestralFamilyId[]
  instruments?: InstrumentId[]
}

export type MotifRole =
  | 'exposition'
  | 'response'
  | 'variation'
  | 'counterpoint'
  | 'fragmentation'
  | 'climax'
  | 'reminiscence'
  | 'coda'

export type PluginSlot =
  | 'stage-main'
  | 'stage-aux'
  | 'side-right'
  | 'bottom-timeline'

export interface MeterChange {
  /** Canonical Urtext measure where the new meter takes effect (1 <= m <= totalMeasures; m = 1 only with pickup m = 0). */
  m: number
  numerator: number
  denominator: number
}

export interface IrregularBar {
  /** Canonical Urtext measure (m = 0 for uncounted pickup; 1 <= m <= totalMeasures for non-nominal bars). */
  m: number
  /** Exact positive integer 480-TPQ duration of this measure. */
  ticks: number
}

export interface MeterSpec {
  numerator: number
  denominator: number
  totalMeasures: number
  /** Optional strictly increasing meter changes (omitted for single-meter movements). */
  changes?: readonly MeterChange[]
  /** Optional strictly increasing non-nominal bar durations (pickup m = 0, short closing bars, split bars, cadenzas). */
  irregularBars?: readonly IrregularBar[]
}

export type MeasureSegment = readonly [startM: number, endM: number]

export type RepeatMode = 'auto' | 'take' | 'skip' | 'custom'

export interface AlignmentPoint {
  tick: number
  m: number
  beat: number
  timeSec: number
  pass?: number
  isPin?: boolean
  note?: string
  confidence?: number
}

export interface AlignmentInputBinding {
  scoreSha256?: string
  featureScoreSha256?: string
  audioSha256?: string
  sourceScore?: string
  sourceFeatureScore?: string
  sourceAudio?: string
  tuningOffsetCents?: number
  thresholdRec?: number
  alignWindowSec?: [number, number]
  leadTrimMethod?: string
  repeatMode?: RepeatMode
  status?: 'estimated' | 'reviewed' | 'manual'
  pipelineVersion?: string
}

export interface AlignmentFile {
  schemaVersion?: number
  recordingId: string
  label: string
  conductor?: string
  durationSec: number
  globalDelayMs?: number
  segments?: MeasureSegment[]
  inputBinding?: AlignmentInputBinding
  qa?: Record<string, unknown>
  points: AlignmentPoint[]
}

export interface FormSubSection {
  id: string
  label: string
  rehearsalMark?: string
  mStart: number
  mEnd: number
  tickStart: number
  tickEnd: number
  basis?: string
}

export interface FormSection {
  id: string
  label: string
  shortLabel: string
  key: string
  tempo?: string
  mStart: number
  mEnd: number
  tickStart: number
  tickEnd: number
  color: string
  subs: FormSubSection[]
}

export interface MotifOccurrence {
  id: string
  start: ScoreAnchor
  end: ScoreAnchor
  /** Authoritative physical full-score MusicXML StaffRefs (`P11`, `P14#1`). */
  staves?: StaffRef[]
  /** Optional MusicXML `<voice>` filter per StaffRef (`{ "P14#1": ["1"] }`). */
  voices?: Record<StaffRef, string[]>
  /** Canonical semantic target derived from `staves` (used for Study Score & BeatMap projection). */
  target: SemanticTarget
  role?: MotifRole
  note?: string
  tickStart: number
  tickEnd: number
}

export interface MotifDef {
  id: string
  code: string
  name: string
  color: string
  description: string
  /** Occurrence ID serving as this motif's canonical musical prototype. */
  prototypeId?: string
  occurrences: MotifOccurrence[]
}

export interface CommentaryEntry {
  id: string
  mStart: number
  mEnd: number
  tickStart: number
  tickEnd: number
  sectionId: string
  focus: SemanticTarget
  motifIds: string[]
  beginner: {
    title: string
    body: string
  }
  advanced: {
    title: string
    body: string
    refs?: string[]
  }
}

export interface LyricLine {
  id: string
  mStart: number
  mEnd: number
  tickStart: number
  tickEnd: number
  voice: string
  original: string
  translation: string
}

export interface BeatMapFamily {
  id: string
  label: string
  color: string
}

export interface BeatMapEvent {
  mStart: number
  mEnd: number
  tickStart: number
  tickEnd: number
  familyId: string
  intensity: number // 0.1 - 1.0
  articulation: 'legato' | 'pizz' | 'spiccato' | 'triplet' | 'accent'
  motifId?: string
}

export interface WorkCatalogEntry {
  workId: string
  title: string
  composer: string
  baseUrl: string
  source: 'external' | 'bundled'
  movements: Array<{
    id: string
    index: number
    title: string
  }>
}

export interface WorkManifest {
  workId: string
  title: string
  subtitle?: string
  composer: string
  edition?: string
  locales?: string[]
  movements: Array<{
    id: string
    index: number
    title: string
    tempoMarking: string
    keySignature: string
    timeSignature: string
    meter: MeterSpec
    historicalNote?: string
    enabledPlugins: string[]
    paths: {
      score: string
      featureScore?: string
      fullDisplayScore?: string
      reductionMap?: string
      form: string
      motifs: string
      commentary: string
      alignment: string
      beatmap?: string
      lyrics?: string
    }
  }>
}

export type AlignmentSyncState =
  | 'bundled'
  | 'estimated'
  | 'aligning'
  | 'synced'
  | 'reviewed'
  | 'failed'

export type AlignmentStageId =
  | 'checking'
  | 'uploading'
  | 'queued'
  | 'starting'
  | 'parse_score'
  | 'load_audio'
  | 'audio_features'
  | 'align_dtw'
  | 'finalize'
  | 'done'

export interface AlignmentProgressUpdate {
  stageId?: AlignmentStageId
  stage?: string
  progress?: number
  detail?: string
  startedAt?: number
  elapsedMs?: number
  audioDurationSec?: number
  queuePosition?: number
}

export interface WorkAudioRef {
  workId: string
  movementId: string
  fileName: string
}

export type AlignmentTarget =
  | {
      kind: 'work'
      ref: WorkAudioRef
      baseSha256: string
    }
  | {
      kind: 'cache'
      cacheKey: string
    }

export interface DiscoveredWorkRecording {
  fileName: string
  label: string
  audioUrl: string
  audioSha256: string
  sizeBytes: number
  alignment?: AlignmentFile
  hasOverride?: boolean
  baseSha256?: string
  warning?: string
  canRealign?: boolean
}

export interface RecordingSlot {
  id: string
  label: string
  fileName?: string
  objectUrl?: string
  sourceFile?: File
  workAudioRef?: WorkAudioRef
  alignmentTarget?: AlignmentTarget
  hasOverride?: boolean
  warning?: string
  canRealign?: boolean
  durationSec: number
  alignment: AlignmentPoint[]
  segments?: MeasureSegment[]
  globalDelayMs: number
  isDemoClock: boolean
  inputBinding?: AlignmentInputBinding
  scoreSha256?: string
  audioSha256?: string
  syncState?: AlignmentSyncState
  syncStage?: string
  syncStageId?: AlignmentStageId
  syncProgress?: number
  syncDetail?: string
  syncStartedAt?: number
  syncElapsedMs?: number
  syncAudioDurationSec?: number
  syncQueuePosition?: number
  syncCancelled?: boolean
  syncError?: string
}

export type DirectionShotIntent = 'focus' | 'overview'
export type DirectionFillPolicy = 'none' | 'auto'
export type DirectionTransitionPolicy = 'auto' | 'cut'

/** Exact MusicXML part/staff reference (`P12` or `P12#2` for 1-based divisi staff). */
export type StaffRef = string

export interface DirectionShotBase {
  id: string
  start: ScoreAnchor
  end: ScoreAnchor
  /** Optional 1-based Urtext repeat pass index (`ScoreOccurrence.passIndex`). Omitted = all passes. */
  pass?: number
  /** Incoming boundary transition policy (`'auto'` default, or forced `'cut'`). */
  transition?: DirectionTransitionPolicy
  /** Internal editorial rationale (not rendered to users or localized). */
  note?: string
}

export interface DirectionFocusShotSpec extends DirectionShotBase {
  intent?: 'focus'
  /** Hard required MusicXML StaffRefs (never silently dropped). */
  primary: StaffRef[]
  /** Priority-ordered optional MusicXML StaffRefs admitted while >= 24px readability holds. */
  context?: StaffRef[]
  /** Optional auto-completion after primary + context (`'none'` default). */
  fill?: DirectionFillPolicy
  /** Explicitly permits a completely silent primary ref over `[start, end)` (requires nonblank `note`). */
  allowSilent?: boolean
}

export interface DirectionOverviewShotSpec extends DirectionShotBase {
  intent: 'overview'
}

export type DirectionShotSpec = DirectionFocusShotSpec | DirectionOverviewShotSpec

export interface DirectionFile {
  schemaVersion: 2
  /** 16-hex structural fingerprint of the authoritative full.mxl staff roster. */
  staffRosterHash: string
  shots: DirectionShotSpec[]
}

export interface MovementBundle {
  work: WorkManifest
  movementId: string
  title: string
  tempoMarking: string
  keySignature: string
  keyFifths?: number
  keyMode?: 'major' | 'minor'
  timeSignature: string
  historicalNote?: string
  meter: MeterSpec
  enabledPlugins: string[]
  musicXml: string
  /** Optional URL to the full orchestral display score (featureScore / fullDisplayScore). */
  fullScoreUrl?: string
  /** True when fullScoreUrl points to an already-normalized display edition (no client trim needed). */
  fullScorePreNormalized?: boolean
  /** Optional validated timing-trim metadata from study.reduction-map.json (never authoritative for staff IDs). */
  reductionMap?: ReductionMapMeta
  scoreMeasureOffset: number
  partLabels: Record<string, string>
  isExternalImport?: boolean
  form: FormSection[]
  motifs: MotifDef[]
  /** 16-hex structural fingerprint of the authoritative full-score roster bound to `motifs`. */
  motifStaffRosterHash?: string
  commentary: CommentaryEntry[]
  beatmapFamilies: BeatMapFamily[]
  beatmapEvents: BeatMapEvent[]
  lyrics: LyricLine[]
  /** Optional curated or agent-authored score direction timeline (`guide/direction.json`). */
  direction?: DirectionFile
  defaultAlignment: AlignmentFile
}

export interface RenderFrame {
  timeSec: number
  durationSec: number
  /** Monotonic 480 TPQ performance tick in [0, timeline.totalPerfTicks] */
  perfTick: number
  /** Urtext score tick in [0, totalScoreTicks] for Verovio / timemap / gutter */
  scoreTick: number
  m: number
  beat: number
  beatProgress: number
  segmentIndex: number
  passIndex: number
  /** True when playback has reached or passed the terminal performance tick (clears active highlights). */
  isTerminal?: boolean
  isPlaying: boolean
  recordingId: string
}

export const BEATMAP_HEIGHT_MIN = 15
export const BEATMAP_HEIGHT_MAX = 80
export const BEATMAP_HEIGHT_DEFAULT = 40

export const COMMENTARY_AUTOHIDE_DEFAULT = true
export const COMMENTARY_AUTOHIDE_SEC_MIN = 6
export const COMMENTARY_AUTOHIDE_SEC_MAX = 30

export interface AppUIState {
  mode: AppMode
  scrollMode: ScoreScrollMode
  scrollFraming: ScrollFramingMode
  /** Overview mode focal length: null = fit full orchestra on screen, or fixed 5-line staff height in CSS px (12–48). */
  overviewStaffPx: number | null
  scoreEditionByMode: ScoreEditionByMode
  commentaryLevel: CommentaryLevel
  commentaryAutoHide: boolean
  /** Auto-hide display duration in seconds, or null for automatic reading-time estimation. */
  commentaryAutoHideSec: number | null
  activeMotifId: string | null
  showMotifOverlay: boolean
  sidebarOpen: boolean
  sidebarWidth: number
  beatmapOpen: boolean
  beatmapHeight: number
  beatmapColorBy: BeatMapColorBy
  commentaryFontScale: number
  calibratorOpen: boolean
  lyricsOpen: boolean
  activeRecordingId: string
  recordings: RecordingSlot[]
  globalDelayMs: number
}

export interface PluginProps {
  bundle: MovementBundle
  ui: AppUIState
}

export interface FermataPlugin {
  id: string
  name: string
  slot: PluginSlot
  Component: ComponentType<PluginProps>
}
