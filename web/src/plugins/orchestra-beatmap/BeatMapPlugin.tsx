import React, { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  BEATMAP_HEIGHT_DEFAULT, type BeatMapViewMode, type OrchestralFamilyId,
  type MovementBundle, type PluginProps,
} from '../../core/types'
import { useFermata } from '../../core/context'
import { buildFullScoreCacheKey, getCachedFullScoreXml } from '../../core/scoreResources'
import { useCaptureCoordinator } from '../../render/CaptureProvider'
import { useLocale } from '../../i18n/context'
import { buildPerformanceTimeline, projectBeatmapToPerformance } from '../../core/performanceTimeline'
import { drawFollow, drawOverview, prepareStrip, projectMotifs, type PulseCanvas } from './pulseStripCanvas'
import {
  buildXmlOverviewScene, computeCanonicalRosterHash, recoverAuthoritativeRoster, type XmlOverviewScene,
} from './pulseStripModel'

const inactive = () => false
const noScene = () => null
const noSubscription = () => () => {}
const CAPTURE_FONT_TIMEOUT_MS = 10_000
// Match the full-score cache's retention budget. Each key holds an entire score.
const MAX_ROSTER_HASHES = 4
type FullRoster = { rosterHash?: string, staffRefs?: readonly string[] }

// Scope the cache to this mounted view. An unavailable digest is also a settled
// result, so reapplying a frame never waits on the same XML twice.
function useSourceRoster(bundle: MovementBundle, xml: string | null) {
  const coordinator = useCaptureCoordinator()
  const expected = bundle.isExternalImport ? undefined : bundle.motifStaffRosterHash
  const motifs = expected ? bundle.motifs : undefined
  const [rosters, setRosters] = useState(() => new Map<string, {
    expected?: string, motifs?: MovementBundle['motifs'], roster: FullRoster,
  }>())
  const entry = xml === null ? undefined : rosters.get(xml)
  const roster = entry && entry.expected === expected && entry.motifs === motifs ? entry.roster : undefined
  const pending = xml !== null && !roster
  useLayoutEffect(() => {
    if (!pending || xml === null) return
    const controller = new AbortController()
    const settle = (roster: FullRoster) => {
      if (controller.signal.aborted) return
      setRosters(previous => {
        const next = new Map(previous).set(xml, { expected, motifs, roster })
        if (next.size > MAX_ROSTER_HASHES) next.delete(next.keys().next().value!)
        return next
      })
    }
    const verification = expected && motifs
      ? recoverAuthoritativeRoster(xml, motifs, expected, controller.signal)
      : computeCanonicalRosterHash(xml).then(rosterHash => ({ rosterHash }))
    void verification.then(settle, error => {
      if (controller.signal.aborted) return
      if (coordinator) coordinator.reportScoreError(error instanceof Error ? error.message : String(error))
      else settle({})
    })
    return () => controller.abort()
  }, [coordinator, expected, motifs, pending, xml])
  return { pending, roster }
}

export const BeatMapPlugin: React.FC<PluginProps> = React.memo(({ bundle, ui }) => {
  const { controller, actions, scoreBridge, surface } = useFermata()
  const captureCoordinator = useCaptureCoordinator()
  const { t } = useLocale()
  const canvasRef = useRef<PulseCanvas>(null)
  const lastSeenFrameHostWRef = useRef(0)
  const playheadRef = useRef<HTMLDivElement>(null)
  const [preferredMode, setPreferredMode] = useState<BeatMapViewMode>('follow')
  const isBroadcast = ui.mode === 'broadcast' || surface === 'capture'
  const scroll = ui.scrollMode === 'scroll'
  // Capture freezes the selected edition in the base XML slot, even for a full score.
  const edition = surface === 'capture' ? ui.scoreEditionByMode[ui.scrollMode]
    : scoreBridge?.displayedEdition ?? ui.scoreEditionByMode[ui.scrollMode]
  const bridge = scroll ? scoreBridge?.pulseStrip : undefined
  // Scene changes can switch the source XML. Frame revisions go directly to the canvas.
  const active = useSyncExternalStore(bridge?.subscribe ?? noSubscription, bridge?.isActive ?? inactive)
  const published = useSyncExternalStore(bridge?.subscribe ?? noSubscription, bridge?.getScene ?? noScene)
  const height = ui.beatmapHeight || BEATMAP_HEIGHT_DEFAULT
  const recording = ui.recordings.find(r => r.id === ui.activeRecordingId)
  const segments = recording ? recording.segments : bundle.defaultAlignment.segments
  const timeline = useMemo(() => buildPerformanceTimeline(bundle.meter, segments), [bundle.meter, segments])
  const overview = useMemo(() => projectBeatmapToPerformance(bundle.beatmapEvents, timeline, bundle.meter),
    [bundle.beatmapEvents, timeline, bundle.meter])
  const motifs = useMemo(() => projectMotifs(bundle.motifs, timeline), [bundle.motifs, timeline])
  const palette = useMemo(() => {
    const motifColors = new Map(bundle.motifs.map(m => [m.id, m.color]))
    return {
      families: bundle.beatmapFamilies, motifs, motifColors, activeMotifId: ui.activeMotifId,
      motifStaffRosterHash: bundle.motifStaffRosterHash,
      laneCode: (id: OrchestralFamilyId | 'keys') => t(`beatmap.lane.${id}`),
      laneLabel: (id: OrchestralFamilyId) => t(`family.${id}`),
      colorByMotif: ui.beatmapColorBy === 'motif' &&
        (motifs.all.length > 0 || overview.some(ev => ev.motifId && motifColors.has(ev.motifId))),
    }
  }, [bundle.beatmapFamilies, bundle.motifs, bundle.motifStaffRosterHash, motifs, overview, t,
    ui.activeMotifId, ui.beatmapColorBy])

  const activeFullMusicXml = edition === 'full'
    ? published?.sourceMusicXml ?? (surface === 'capture' ? bundle.musicXml
      : getCachedFullScoreXml(buildFullScoreCacheKey(bundle)) ?? bundle.musicXml)
    : null
  const { roster, pending: rosterPending } = useSourceRoster(bundle, activeFullMusicXml)
  const needsPagedScene = !scroll && (!overview.length || (edition === 'full' && bundle.motifStaffRosterHash))
  const pagedXml = needsPagedScene ? activeFullMusicXml ?? bundle.musicXml : null
  const pagedScene = useMemo(() => pagedXml === null ? null :
    buildXmlOverviewScene(pagedXml, bundle.meter, segments, edition), [pagedXml, bundle.meter, segments, edition])
  const seekRef = useRef<(x: number) => void>(() => {})
  const drawingRef = useRef<{ paint: () => void, repaint: () => void, syncLayout: () => void } | null>(null)

  useLayoutEffect(() => {
    const canvas = canvasRef.current
    const head = playheadRef.current
    if (!canvas || !head) return
    const ctx = canvas.getContext('2d')
    if (!ctx) {
      captureCoordinator?.reportScoreError('BeatMap 2D canvas context unavailable')
      return
    }
    const fonts = typeof document !== 'undefined' ? document.fonts : undefined
    let fontsReady = !captureCoordinator || !fonts
    let reportedReady = false
    let cancelled = false
    let width = 0
    let h = 0
    let lastDpr = 0
    let staticLayerReady = false
    let overviewLeft = 0
    let totalTicks = 1
    let strip: ReturnType<typeof prepareStrip> | undefined
    let preparedScene: XmlOverviewScene | null = null
    let preparedFollow = false
    let lastPublished: typeof published = null
    let cachedScrollScene: typeof published = null
    const overviewScene = pagedScene && { ...pagedScene, ...roster }

    const syncCanvasDimensions = () => {
      const nextW = canvas.clientWidth
      const nextH = canvas.clientHeight
      const dpr = window.devicePixelRatio || 1
      if (nextW === width && nextH === h && dpr === lastDpr) return false
      width = nextW
      h = nextH
      lastDpr = dpr
      staticLayerReady = false
      if (width > 0 && h > 0) {
        canvas.width = Math.round(width * dpr)
        canvas.height = Math.round(h * dpr)
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      }
      return true
    }

    const paint = (reason: 'frame' | 'resize' | 'layout' = 'frame') => {
      // The score can publish in an earlier layout effect, before our own resize or observer.
      const frame = bridge?.isActive() ? bridge.getFrame() : null
      // A persistent score scrollbar can make the host narrower than the canvas.
      const hostWidthChanged = !captureCoordinator && frame && frame.hostW > 0 &&
        frame.hostW !== lastSeenFrameHostWRef.current
      if (hostWidthChanged) lastSeenFrameHostWRef.current = frame.hostW
      if (reason !== 'frame' || captureCoordinator || hostWidthChanged || width <= 0 || h <= 0) {
        const changed = syncCanvasDimensions()
        if (!changed && reason === 'layout' && width > 0 && h > 0) return
      }
      if (width <= 0 || h <= 0) {
        // Keep the score ack so the coordinator can settle layout and retry the paint.
        captureCoordinator?.notifyLayoutInvalidated()
        return
      }
      // The first frame can arrive before React commits a scene change. Paint
      // directly from the bridge, without carrying a hash across sources.
      const live = bridge?.getScene() ?? null
      if (live !== lastPublished) {
        lastPublished = live
        cachedScrollScene = live && { ...live, rosterHash: undefined,
          ...(live.sourceMusicXml === activeFullMusicXml ? roster : undefined) }
      }
      const scrollScene = cachedScrollScene
      const scene = scrollScene ?? overviewScene
      const follow = preferredMode === 'follow' && !!scrollScene && !!frame
      if (!strip || preparedScene !== scene || preparedFollow !== follow) {
        preparedScene = scene
        preparedFollow = follow
        strip = prepareStrip(scene, palette, follow ? [] : overview)
        canvas.setAttribute('aria-label', [t('beatmap.title'), ...strip.lanes.map(l => l.label)].join(' · '))
        staticLayerReady = false
      }
      if (follow) {
        canvas.__fermataPulseStats = drawFollow(ctx, strip, scrollScene, frame, width, h)
        staticLayerReady = false
      } else {
        totalTicks = Math.max(1, scene?.totalPerfTicks ?? timeline.totalPerfTicks)
        // Only an active scroll frame supplies a gutter. Keep paint and click-seek on the same axis.
        const gutter = frame?.gutterWidth ?? 0
        const left = gutter > 0 && gutter < width * 0.5 ? gutter : Math.min(92, width * 0.25)
        if (left !== overviewLeft) {
          overviewLeft = left
          staticLayerReady = false
        }
        if (!staticLayerReady) {
          drawOverview(ctx, strip, scene, width, h, overviewLeft, totalTicks)
          staticLayerReady = true
        }
        const { perfTick, timeSec } = frame ?? controller.getFrame()
        const ratio = Math.min(1, Math.max(0, perfTick / totalTicks))
        canvas.__fermataPulseStats = {
          mode: 'overview', revision: frame?.revision ?? 0, perfTick, timeSec,
          playheadX: overviewLeft + ratio * (width - overviewLeft), gutterWidth: overviewLeft,
          visibleExpandedCount: 0, visibleFoldedCount: 0, activeFoldedTags: [], renderedFoldedBlockIds: [],
        }
      }
      const { playheadX, mode } = canvas.__fermataPulseStats
      head.style.transform = `translate3d(${(playheadX - 1).toFixed(2)}px, 0, 0)`
      if (canvas.dataset.beatmapMode !== mode) canvas.dataset.beatmapMode = mode
      // The first camera frame can arrive after the last resize and font load.
      if (captureCoordinator && !reportedReady && fontsReady && !rosterPending && live === published &&
          (!scroll || preferredMode !== 'follow' || follow)) {
        reportedReady = true
        captureCoordinator.reportViewReady('beatmap')
      }
    }

    seekRef.current = x => {
      const frame = bridge?.getFrame()
      const scene = bridge?.getScene()
      if (canvas.__fermataPulseStats?.mode === 'follow' && scene && frame) {
        if (x >= frame.gutterWidth) actions.seekPerfTick(Math.round(scene.tickAtWorldX((x - frame.tx) / frame.scale)))
      } else if (width > overviewLeft) {
        const ratio = Math.max(0, Math.min(1, (x - overviewLeft) / (width - overviewLeft)))
        actions.seekPerfTick(Math.round(ratio * totalTicks))
      }
    }
    const onFontsLoaded = () => {
      staticLayerReady = false
      paint('resize')
    }
    drawingRef.current = { paint, repaint: onFontsLoaded, syncLayout: () => paint('layout') }
    onFontsLoaded()
    // The coordinator's own font timeout starts only after this view reports ready.
    let fontTimer: number | undefined
    if (captureCoordinator && fonts) {
      const paintWithFonts = async () => {
        try {
          await Promise.race([
            Promise.all([fonts.load?.('400 14px "JetBrains Mono"'), fonts.ready]),
            new Promise<never>((_, reject) => {
              fontTimer = window.setTimeout(reject, CAPTURE_FONT_TIMEOUT_MS)
            }),
          ])
        } catch {
          if (!cancelled) captureCoordinator.reportScoreError(
            `Required local capture fonts failed to settle within ${CAPTURE_FONT_TIMEOUT_MS}ms`)
          return
        } finally {
          window.clearTimeout(fontTimer)
        }
        if (cancelled) return
        // Canvas text keeps its original pixels when a web font replaces the fallback.
        fontsReady = true
        onFontsLoaded()
      }
      void paintWithFonts().catch(error => {
        if (!cancelled) captureCoordinator.reportScoreError(error instanceof Error ? error.message : String(error))
      })
    } else {
      fonts?.addEventListener?.('loadingdone', onFontsLoaded)
    }
    return () => {
      cancelled = true
      window.clearTimeout(fontTimer)
      drawingRef.current = null
      if (!captureCoordinator) fonts?.removeEventListener?.('loadingdone', onFontsLoaded)
    }
  }, [actions, bridge, captureCoordinator, controller, overview, pagedScene, palette, preferredMode,
    activeFullMusicXml, published, rosterPending, roster, scroll, t, timeline])

  // Also handle height-only changes and paused views without a fresh camera frame.
  useLayoutEffect(() => {
    drawingRef.current?.syncLayout()
  }, [ui.sidebarOpen, ui.sidebarWidth, ui.commentaryAutoHide, ui.beatmapHeight,
    ui.lyricsOpen, ui.calibratorOpen, ui.mode, bundle.enabledPlugins])

  // Keep the layout subscription ahead of PagedScoreView's passive listener when the roster resolves.
  useLayoutEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const paint = () => drawingRef.current?.paint()
    const observerResize = () => {
      captureCoordinator?.notifyLayoutInvalidated()
      // The layout effect may already have painted this size and device pixel ratio.
      drawingRef.current?.syncLayout()
    }
    const observer = new ResizeObserver(observerResize)
    observer.observe(canvas)
    const unsubscribe = bridge?.subscribe(paint)
    const stop = controller.subscribe(() => {
      // An active camera publishes its own frame, even during a pointer-locked seek.
      if (!scroll || !bridge?.isActive() || !bridge.getFrame()) paint()
    })
    const unregister = captureCoordinator?.registerReapply(() => {
      // Only a settled layout can distinguish a transient resize from a lost canvas.
      if (canvas.clientWidth <= 0 || canvas.clientHeight <= 0) {
        captureCoordinator.reportScoreError('BeatMap canvas collapsed to zero dimensions during capture')
        return
      }
      drawingRef.current?.repaint()
    })
    return () => {
      unregister?.()
      stop()
      unsubscribe?.()
      observer.disconnect()
    }
  }, [bridge, captureCoordinator, controller, scroll])

  return (
    <div
      className="relative w-full shrink-0 overflow-hidden first:border-b last:border-t border-[var(--fm-hairline)] bg-[var(--fm-paper-subtle)]"
      style={{ height }}
    >
      <canvas
        ref={canvasRef}
        className={`block h-full w-full ${isBroadcast ? 'cursor-default' : 'cursor-pointer'}`}
        onClick={isBroadcast ? undefined : e => seekRef.current(e.clientX - e.currentTarget.getBoundingClientRect().left)}
      />
      <div
        ref={playheadRef}
        data-beatmap-playhead
        aria-hidden="true"
        className="pointer-events-none absolute top-0 bottom-0 left-0"
        style={{ width: 2, background: 'var(--fm-accent)', opacity: 0.88, willChange: 'transform' }}
      />
      {!isBroadcast && scroll && active && (
        <button
          type="button"
          data-beatmap-mode-toggle
          className={`absolute top-1/2 -translate-y-1/2 right-2.5 z-10 rounded bg-[var(--fm-paper-elevated)] px-1.5 py-0 text-[var(--fm-ink-secondary)] hover:text-[var(--fm-accent)] ${
            height < 20
              ? 'text-[9.5px] leading-[13px] inset-ring inset-ring-[var(--fm-hairline-strong)] hover:inset-ring-[var(--fm-accent)]'
              : 'text-[10px] leading-[16px] border border-[var(--fm-hairline-strong)] hover:border-[var(--fm-accent)]'
          }`}
          onClick={() => setPreferredMode(mode => mode === 'follow' ? 'overview' : 'follow')}
        >
          {t(preferredMode === 'follow' ? 'beatmap.modeFollow' : 'beatmap.modeOverview')}
        </button>
      )}
    </div>
  )
})
