import { createContext, useContext, useEffect, useRef, useState } from 'react'
import {
  AlignmentPoint,
  AppMode,
  AppUIState,
  BeatMapColorBy,
  CommentaryLevel,
  MovementBundle,
  PresentationSurface,
  RecordingSlot,
  RenderFrame,
  ScoreEdition,
  ScoreScrollMode,
  ScoreShellBridge,
  ScrollFramingMode,
  WorkCatalogEntry,
} from './types'
import { PlaybackController } from './playbackController'

export interface FermataActions {
  setMode: (mode: AppMode) => void
  setScrollMode: (scrollMode: ScoreScrollMode) => void
  toggleScrollMode: () => void
  setScrollFraming: (framing: ScrollFramingMode) => void
  setOverviewStaffPx: (staffPx: number | null) => void
  setScoreEdition: (edition: ScoreEdition) => void
  toggleScoreEdition: () => void
  toggleCommentaryLevel: () => void
  setCommentaryLevel: (level: CommentaryLevel) => void
  toggleCommentaryAutoHide: () => void
  setCommentaryAutoHideSec: (sec: number | null) => void
  setActiveMotifId: (motifId: string | null) => void
  toggleMotifOverlay: () => void
  toggleSidebar: () => void
  setSidebarWidth: (widthPx: number) => void
  toggleBeatmap: () => void
  setBeatmapHeight: (heightPx: number) => void
  setBeatmapColorBy: (mode: BeatMapColorBy) => void
  setCommentaryFontScale: (scale: number) => void
  toggleCalibrator: () => void
  toggleLyrics: () => void
  reportScoreShellBridge: (bridge: ScoreShellBridge | null) => void
  seekPerfTick: (perfTick: number) => void
  seekScoreTick: (scoreTick: number, preferredSegmentIndex?: number) => void
  seekMeasure: (m: number) => void
  seekTime: (timeSec: number) => void
  togglePlay: () => void
  selectRecording: (recordingId: string) => void
  addLocalRecording: (file: File) => Promise<void>
  importMusicXml: (file: File) => Promise<void>
  tapSyncCurrentMeasure: (targetMeasure: number, preferredSegmentIndex?: number) => void
  nudgeMeasurePin: (m: number, deltaMs: number, preferredSegmentIndex?: number) => void
  setGlobalDelayMs: (delayMs: number) => void
  importPinsJson: (file: File) => Promise<void>
  exportPinsJson: () => void
  retryAlignment: (recordingId: string) => void
  cancelAlignment: (recordingId: string) => Promise<void>
  resetAlignmentToAuto: (recordingId: string) => Promise<void>
  selectWorkMovement: (baseUrl: string, movementId: string) => void
  getActiveAlignment: () => AlignmentPoint[]
  getActiveRecording: () => RecordingSlot | undefined
}

export interface FermataContextValue {
  bundle: MovementBundle
  catalog: WorkCatalogEntry[]
  controller: PlaybackController
  ui: AppUIState
  surface?: PresentationSurface
  scoreBridge: ScoreShellBridge | null
  actions: FermataActions
}

export const FermataContext = createContext<FermataContextValue | null>(null)

export function useFermata(): FermataContextValue {
  const ctx = useContext(FermataContext)
  if (!ctx) throw new Error('useFermata must be used inside FermataProvider')
  return ctx
}

/**
 * Subscribe to a narrow derived slice of RenderFrame with zero unnecessary React re-renders.
 * Uses ref-backed selector & comparator so inline closures never re-subscribe.
 */
export function usePlaybackSelector<T>(
  selector: (frame: RenderFrame) => T,
  isEqual: (a: T, b: T) => boolean = Object.is
): T {
  const { controller } = useFermata()
  const selectorRef = useRef(selector)
  const isEqualRef = useRef(isEqual)
  selectorRef.current = selector
  isEqualRef.current = isEqual

  const currentSelected = selector(controller.getFrame())
  const [, bumpRevision] = useState(0)
  const valueRef = useRef<T>(currentSelected)

  useEffect(() => {
    valueRef.current = currentSelected
  }, [currentSelected])

  useEffect(() => {
    return controller.subscribe((next) => {
      const selected = selectorRef.current(next)
      if (!isEqualRef.current(valueRef.current, selected)) {
        valueRef.current = selected
        bumpRevision((rev) => rev + 1)
      }
    })
  }, [controller])

  return currentSelected
}

/**
 * Subscribe to bar/play-state/second changes only (avoids 60fps React re-renders for text panels).
 */
export function useMeasureFrame(): RenderFrame {
  const { controller } = useFermata()
  const [frame, setFrame] = useState<RenderFrame>(() => controller.getFrame())

  useEffect(() => {
    let lastM = -1
    let lastPass = -1
    let lastPlaying = frame.isPlaying
    let lastRec = frame.recordingId
    let lastSec = -1
    return controller.subscribe((next) => {
      const secInt = Math.floor(next.timeSec)
      if (
        next.m !== lastM ||
        next.passIndex !== lastPass ||
        next.isPlaying !== lastPlaying ||
        next.recordingId !== lastRec ||
        secInt !== lastSec
      ) {
        lastM = next.m
        lastPass = next.passIndex
        lastPlaying = next.isPlaying
        lastRec = next.recordingId
        lastSec = secInt
        setFrame(next)
      }
    })
  }, [controller])

  return frame
}
