import React, { useEffect, useMemo, useRef, useState } from 'react'
import { FermataActions, FermataContext } from '../core/context'
import { PlaybackController } from '../core/playbackController'
import type {
  AppUIState,
  MovementBundle,
  RecordingSlot,
  ScoreShellBridge,
} from '../core/types'
import {
  resolveCaptureSettingsFromSnapshot,
  type CaptureSettings,
  type RenderSessionSnapshot,
} from '../export/contracts'
import { LocaleProvider } from '../i18n/context'
import { FermataShell } from '../layout/FermataShell'
import { CaptureCoordinator } from './CaptureCoordinator'
import { CaptureProvider, useCapturePresentation } from './CaptureProvider'
import { EditorialOverlays } from './EditorialOverlays'

const CaptureStageWithEditorial: React.FC<{
  snapshot: RenderSessionSnapshot
}> = ({ snapshot }) => {
  const presentation = useCapturePresentation()
  return (
    <div className="fm-capture-surface relative h-screen w-screen overflow-hidden">
      <FermataShell />
      <EditorialOverlays
        phase={presentation.phase}
        overlayOpacity={presentation.overlayOpacity}
        titleCard={snapshot.editorial?.titleCard}
        outroCard={snapshot.editorial?.outroCard}
        attribution={snapshot.editorial?.attribution}
      />
    </div>
  )
}

interface HydratedSession {
  snapshot: RenderSessionSnapshot
  captureSettings: CaptureSettings
  bundle: MovementBundle
  ui: AppUIState
  controller: PlaybackController
}

const NOOP = () => {}
const NOOP_ASYNC = async () => {}

function reconstructBundle(
  snapshot: RenderSessionSnapshot,
  musicXml: string
): MovementBundle {
  const { movement, recording } = snapshot
  return {
    ...movement,
    work: {
      workId: movement.work.workId,
      title: movement.work.title,
      composer: movement.work.composer,
      locales: [snapshot.locale],
      movements: [],
    },
    musicXml,
    // Display XML is already resolved and normalized; never re-fetch or double-normalize.
    fullScoreUrl: undefined,
    fullScorePreNormalized: undefined,
    reductionMap: undefined,
    defaultAlignment: {
      recordingId: recording.id,
      label: recording.label,
      durationSec: recording.durationSec,
      globalDelayMs: recording.globalDelayMs,
      points: recording.alignment,
    },
  }
}

function buildCaptureUiState(
  snapshot: RenderSessionSnapshot,
  virtualSlot: RecordingSlot
): AppUIState {
  const { mode, edition } = snapshot.score
  return {
    mode: 'broadcast',
    scrollMode: mode,
    scrollFraming: snapshot.settings.scrollFraming,
    overviewStaffPx: snapshot.settings.overviewStaffPx ?? null,
    scoreEditionByMode: {
      scroll: edition,
      paged: edition,
    },
    commentaryLevel: snapshot.settings.commentaryLevel,
    commentaryAutoHide: snapshot.settings.commentaryAutoHide ?? true,
    commentaryAutoHideSec: snapshot.settings.commentaryAutoHideSec ?? null,
    activeMotifId: snapshot.settings.activeMotifId,
    showMotifOverlay: snapshot.settings.showMotifOverlay,
    sidebarOpen: snapshot.settings.sidebarOpen,
    sidebarWidth: snapshot.settings.sidebarWidth,
    beatmapOpen: snapshot.settings.beatmapOpen,
    beatmapHeight: snapshot.settings.beatmapHeight,
    beatmapColorBy: snapshot.settings.beatmapColorBy,
    commentaryFontScale: snapshot.settings.commentaryFontScale,
    calibratorOpen: false,
    lyricsOpen: snapshot.settings.lyricsOpen,
    activeRecordingId: virtualSlot.id,
    recordings: [virtualSlot],
    globalDelayMs: virtualSlot.globalDelayMs,
  }
}

export const RenderSessionApp: React.FC<{ sessionId: string }> = ({ sessionId }) => {
  const coordinatorRef = useRef<CaptureCoordinator | null>(null)
  if (!coordinatorRef.current) {
    coordinatorRef.current = new CaptureCoordinator()
  }
  const coordinator = coordinatorRef.current

  const [session, setSession] = useState<HydratedSession | null>(null)
  const [scoreBridge, setScoreBridge] = useState<ScoreShellBridge | null>(null)
  const [fatalError, setFatalError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    let ownedController: PlaybackController | null = null

    void (async () => {
      try {
        const [snapRes, xmlRes] = await Promise.all([
          fetch(`/api/export/render/${encodeURIComponent(sessionId)}`, {
            cache: 'no-store',
            redirect: 'error',
          }),
          fetch(`/api/export/render/${encodeURIComponent(sessionId)}/score`, {
            cache: 'no-store',
            redirect: 'error',
          }),
        ])
        if (!snapRes.ok) {
          throw new Error(`Failed to fetch render session snapshot (${snapRes.status})`)
        }
        if (!xmlRes.ok) {
          throw new Error(`Failed to fetch render session score (${xmlRes.status})`)
        }
        const snapshot = (await snapRes.json()) as RenderSessionSnapshot
        const musicXml = await xmlRes.text()
        if (cancelled) return

        const captureSettings = resolveCaptureSettingsFromSnapshot(snapshot)
        const bundle = reconstructBundle(snapshot, musicXml)
        // Always use virtual demo clock inside Chromium: FFmpeg owns real audio muxing.
        const virtualSlot: RecordingSlot = {
          id: snapshot.recording.id,
          label: snapshot.recording.label,
          durationSec: snapshot.recording.durationSec,
          alignment: snapshot.recording.alignment,
          ...(snapshot.recording.segments ? { segments: snapshot.recording.segments } : {}),
          globalDelayMs: snapshot.recording.globalDelayMs,
          isDemoClock: true,
          syncState: snapshot.recording.syncState ?? 'bundled',
        }

        const controller = new PlaybackController(bundle.meter, virtualSlot)
        ownedController = controller
        const ui = buildCaptureUiState(snapshot, virtualSlot)

        const requiredViews: string[] = []
        if (
          bundle.enabledPlugins.includes('orchestra-beatmap') &&
          ui.beatmapOpen
        ) {
          requiredViews.push('beatmap')
        }
        if (
          bundle.enabledPlugins.includes('form-timeline') &&
          bundle.form.length > 0
        ) {
          requiredViews.push('form-timeline')
        }

        coordinator.configure({
          edition: snapshot.score.edition,
          mode: snapshot.score.mode,
          requiredViews,
        })

        const bridge = coordinator.buildBridge(controller)
        window.__fermataCapture = bridge

        setSession({ snapshot, captureSettings, bundle, ui, controller })
        coordinator.setSessionHydrated(true)
      } catch (err) {
        if (!cancelled) {
          const msg = err instanceof Error ? err.message : String(err)
          setFatalError(msg)
          coordinator.reportScoreError(msg)
        }
      }
    })()

    return () => {
      cancelled = true
      if (window.__fermataCapture) {
        delete window.__fermataCapture
      }
      coordinator.dispose()
      ownedController?.dispose()
    }
  }, [sessionId, coordinator])

  const actions = useMemo<FermataActions>(() => {
    const rec = session?.ui.recordings[0]
    return {
      setMode: NOOP,
      setScrollMode: NOOP,
      toggleScrollMode: NOOP,
      setScrollFraming: NOOP,
      setOverviewStaffPx: NOOP,
      setScoreEdition: NOOP,
      toggleScoreEdition: NOOP,
      toggleCommentaryLevel: NOOP,
      setCommentaryLevel: NOOP,
      toggleCommentaryAutoHide: NOOP,
      setCommentaryAutoHideSec: NOOP,
      setActiveMotifId: NOOP,
      toggleMotifOverlay: NOOP,
      toggleSidebar: NOOP,
      setSidebarWidth: NOOP,
      toggleBeatmap: NOOP,
      setBeatmapHeight: NOOP,
      setBeatmapColorBy: NOOP,
      setCommentaryFontScale: NOOP,
      toggleCalibrator: NOOP,
      toggleLyrics: NOOP,
      reportScoreShellBridge: (bridge) => setScoreBridge(bridge),
      seekPerfTick: NOOP,
      seekScoreTick: NOOP,
      seekMeasure: NOOP,
      seekTime: NOOP,
      togglePlay: NOOP,
      selectRecording: NOOP,
      addLocalRecording: NOOP_ASYNC,
      importMusicXml: NOOP_ASYNC,
      tapSyncCurrentMeasure: NOOP,
      nudgeMeasurePin: NOOP,
      setGlobalDelayMs: NOOP,
      importPinsJson: NOOP_ASYNC,
      exportPinsJson: NOOP,
      retryAlignment: NOOP,
      cancelAlignment: NOOP_ASYNC,
      resetAlignmentToAuto: NOOP_ASYNC,
      selectWorkMovement: NOOP,
      getActiveAlignment: () => rec?.alignment ?? [],
      getActiveRecording: () => rec,
    }
  }, [session])

  if (fatalError) {
    return (
      <div
        data-fermata-fatal={fatalError}
        className="fm-capture-surface flex h-screen w-screen items-center justify-center bg-[var(--fm-paper)] text-sm text-[#9e432e]"
      >
        {fatalError}
      </div>
    )
  }

  if (!session) {
    return (
      <div className="fm-capture-surface flex h-screen w-screen items-center justify-center bg-[var(--fm-paper)] text-sm text-[var(--fm-ink-muted)]">
        Preparing render session…
      </div>
    )
  }

  return (
    <LocaleProvider
      fixedLocale={session.snapshot.locale}
      onLocaleReady={(ready) => coordinator.setLocaleReady(ready)}
    >
      <CaptureProvider coordinator={coordinator} settings={session.captureSettings}>
        <FermataContext.Provider
          value={{
            bundle: session.bundle,
            catalog: [],
            controller: session.controller,
            ui: session.ui,
            surface: 'capture',
            scoreBridge,
            actions,
          }}
        >
          <CaptureStageWithEditorial snapshot={session.snapshot} />
        </FermataContext.Provider>
      </CaptureProvider>
    </LocaleProvider>
  )
}
