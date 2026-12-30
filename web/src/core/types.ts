import type { ComponentType } from 'react'
import type { UIKey } from '../i18n/en'

export const TICKS_PER_QUARTER = 480

export type AppMode = 'workbench' | 'broadcast'
export type PresentationSurface = 'interactive' | 'capture'
export type CommentaryLevel = 'beginner' | 'advanced'
export type ScoreScrollMode = 'scroll' | 'paged'
export type ScrollFramingMode = 'overview' | 'directed'
/**
 * Display editions, named as in publishing: the condensed score (one staff per instrument family), the
 * full score (one staff per instrument, Flute 1+2 sharing a staff) and the expanded full score (one staff
 * per player: the canonical score itself).
 */
export type ScoreEdition = 'condensed' | 'full' | 'expanded'
export const SCORE_EDITIONS: readonly ScoreEdition[] = ['condensed', 'full', 'expanded']
export const isScoreEdition = (value: unknown): value is ScoreEdition =>
  SCORE_EDITIONS.includes(value as ScoreEdition)

export interface ScoreShellBridge {
  currentPage: number
  pageCount: number
  paginationReady: boolean
  onPageTurn: (delta: -1 | 1) => void
  /** Editions this movement can show, in `SCORE_EDITIONS` order. */
  editions: readonly ScoreEdition[]
  expandedLoadPending: boolean
  expandedLoadFailed: boolean
  displayedEdition: ScoreEdition
  onRetryExpanded: () => void
}

export interface ScoreEditionByMode {
  scroll: ScoreEdition
  paged: ScoreEdition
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
  | 'masthead'
  | 'stage-main'
  | 'stage-aux'
  | 'side-right'
  | 'bottom-timeline'
  | 'settings'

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
  audioSha256?: string
  sourceScore?: string
  sourceAudio?: string
  tuningOffsetCents?: number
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
  /** Authoritative canonical-score MusicXML StaffRefs (`P11`, `P14#1`). */
  staves?: StaffRef[]
  /** Optional MusicXML `<voice>` filter per StaffRef (`{ "P14#1": ["1"] }`). */
  voices?: Record<StaffRef, string[]>
  /** Canonical semantic target derived from `staves` (used for the condensed score and semantic fallbacks). */
  target: SemanticTarget
  role?: MotifRole
  note?: string
  tickStart: number
  tickEnd: number
}

export interface MotifDef {
  id: string
  code: string
  /** `secondary`: a local melodic line — notehead ink only, never a director cue. Absent = primary. */
  tier?: 'primary' | 'secondary'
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
      /** Canonical score from prepare_score.py (one staff per player): the bar grid alignments pin, and the Expanded view. */
      score: string
      /** Display-only condensed score from `condense_score.py --by family` (Condensed view). */
      condensedScore: string
      /** Optional display-only full score from `condense_score.py --by instrument` (Full view). */
      fullScore?: string
      form: string
      alignment: string
      /** Plugin data files, keyed by each plugin's `PluginDataSpec.key` (`motifs`, `commentary`, `lyrics`). */
      [pluginDataKey: string]: string | undefined
    }
  }>
}

/** bundled = work alignment file · reviewed = with manual calibration override · estimated = no alignment yet · failed = stale/invalid alignment */
export type AlignmentSyncState = 'bundled' | 'estimated' | 'reviewed' | 'failed'

export interface WorkAudioRef {
  workId: string
  movementId: string
  fileName: string
}

/** Work-directory alignment a calibration override is saved against (`If-Match: baseSha256`). */
export interface AlignmentTarget {
  ref: WorkAudioRef
  baseSha256: string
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
}

export interface RecordingSlot {
  id: string
  label: string
  fileName?: string
  objectUrl?: string
  workAudioRef?: WorkAudioRef
  alignmentTarget?: AlignmentTarget
  hasOverride?: boolean
  warning?: string
  durationSec: number
  alignment: AlignmentPoint[]
  segments?: MeasureSegment[]
  globalDelayMs: number
  isDemoClock: boolean
  inputBinding?: AlignmentInputBinding
  scoreSha256?: string
  audioSha256?: string
  syncState?: AlignmentSyncState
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
  /** Priority-ordered optional MusicXML StaffRefs admitted while they still fit at 18 px. */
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
  timeSignature: string
  historicalNote?: string
  meter: MeterSpec
  enabledPlugins: string[]
  /** Condensed score XML, loaded eagerly (Condensed view and part labels). Capture: the frozen display XML. */
  musicXml: string
  /** Full score XML (`paths.fullScore`), loaded eagerly when the movement has one (Full view). */
  fullScoreXml?: string
  /** URL of the canonical score (`paths.score`), fetched lazily for the Expanded view and score-derived data. */
  scoreUrl?: string
  partLabels: Record<string, string>
  form: FormSection[]
  /** Compiled movement data of each enabled plugin that declares `data`, keyed by plugin id. */
  plugins: Readonly<Record<string, unknown>>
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

/**
 * Notes a plugin wants inked on the score: every note whose onset lies in `[tickStart, tickEnd)` (score ticks)
 * on the given staves. `staves`/`voices` are exact only when the layer's `rosterHash` matches the rendered
 * score's roster; otherwise the span falls back to its semantic `target`.
 */
export interface ScoreInkSpan {
  readonly tickStart: number
  readonly tickEnd: number
  readonly staves?: readonly StaffRef[]
  readonly voices?: Readonly<Record<StaffRef, readonly string[]>>
  readonly target: SemanticTarget
  readonly color: string
  /** Ink only the noteheads (stems, beams and chord structure keep ordinary ink). */
  readonly headOnly?: boolean
}

/** The UI string lookup (`useLocale().t`). */
export type Translate = (key: UIKey, params?: Record<string, string | number>) => string

/**
 * A small label the score draws just above its top visible staff's ink at `tick` (score ticks), moving
 * with the camera like a rehearsal letter; it takes no layout height, so the director never sees it.
 */
export interface ScoreLabel {
  readonly tick: number
  /** Span end: a hairline extender runs from the text to this tick, and the text is italic. */
  readonly tickEnd?: number
  readonly text: string
  /** `section`: a section start (strongest ink); `key`: a key change; `mark`: a small analytic tag. */
  readonly kind: 'section' | 'key' | 'mark'
}

/** One plugin's score ink. When spans overlap on a note, the earlier span (and earlier layer) wins. */
export interface ScoreAnnotationLayer {
  readonly rosterHash?: string
  readonly spans: readonly ScoreInkSpan[]
}

/**
 * A score span the director should keep on screen (ADR-2 hard clauses and mandatory knots).
 * Same staff binding rule as `ScoreInkSpan`; `weight` scales the cue's priority.
 */
export interface DirectorCue {
  readonly id: string
  readonly tickStart: number
  readonly tickEnd: number
  readonly staves?: readonly StaffRef[]
  readonly target: SemanticTarget
  readonly weight: number
}

export interface DirectorCueSet {
  readonly rosterHash?: string
  readonly cues: readonly DirectorCue[]
}

/** A plugin's own movement file: `work.json` `paths[key]`, and the movement locale overlay's `[key]` slice. */
export interface PluginDataSpec {
  readonly key: string
  /** Compile the parsed file; `raw` is `undefined` when the movement declares no path for `key`. */
  load(raw: unknown, meter: MeterSpec): unknown
  /** Apply the text-only locale overlay slice to compiled data. */
  localize?(data: unknown, overlay: unknown): unknown
}

export interface FermataPlugin {
  id: string
  name: string
  data?: PluginDataSpec
  /**
   * Data derived from the canonical score (`paths.score`), computed once when the movement loads.
   * Receives the plugin's loaded `data` (if any) and replaces it in `bundle.plugins`.
   */
  scoreData?: (scoreXml: string, meter: MeterSpec, data: unknown) => unknown
  /** False hides every view of the plugin for this movement (e.g. no content); default true. */
  active?: (bundle: MovementBundle) => boolean
  /** Views this plugin contributes, keyed by the shell slot that renders them. */
  views: Partial<Record<PluginSlot, ComponentType<PluginProps>>>
  /** Capture views that must report ready (`CaptureCoordinator.reportViewReady`) before a frame is taken. */
  captureViews?: (bundle: MovementBundle, ui: AppUIState) => string[]
  /** Ink this plugin paints on the score; return the same object for unchanged inputs. */
  scoreLayer?: (bundle: MovementBundle, ui: AppUIState) => ScoreAnnotationLayer | null
  /** Spans this plugin asks the director to show; return the same object for an unchanged bundle. */
  directorCues?: (bundle: MovementBundle) => DirectorCueSet | null
  /** Labels riding on the score at their ticks, already localized with `t`. */
  scoreLabels?: (bundle: MovementBundle, t: Translate) => readonly ScoreLabel[]
}
