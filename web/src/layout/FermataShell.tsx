import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  BookOpen,
  FileMusic,
  Film,
  Pause,
  Play,
  Settings2,
  SlidersHorizontal,
  Upload,
} from 'lucide-react'
import { useFermata, usePlaybackSelector } from '../core/context'
import { useLocale } from '../i18n/context'
import { resolvePluginsForSlot } from '../plugins/registry'
import {
  CommentaryInteractiveContext,
  type CommentaryInteractiveOverride,
  type CommentaryLiveStatus,
} from '../plugins/multi-level-commentary/commentaryInteractive'
import { formatTime } from '../core/tickMapper'
import { projectFormToPerformance } from '../core/performanceTimeline'
import { AlignProgress } from './AlignProgress'
import { CalibratorDrawer } from './CalibratorDrawer'
import { ExportIndicator } from './ExportIndicator'
import { ExportPanel } from './ExportPanel'
import { FermataMark } from './FermataMark'
import { MotifLegend } from './MotifLegend'
import { SettingsPanel } from './SettingsPanel'
import { useExportJobs } from '../export/useExportJobs'

const TIMELINE_ARROW_STEP_SEC = 5
const TIMELINE_ARROW_SHIFT_STEP_SEC = 15

/**
 * Quiet editorial measure readout in the masthead (Page mode only).
 * In Scroll mode, the playhead top badge owns the live measure number and the commentary/form
 * surfaces display the active key signature, keeping the masthead calm and uncluttered.
 */
const HeaderMeasureBadge: React.FC = React.memo(() => {
  const { bundle, ui } = useFermata()
  const isScrollMode = ui.scrollMode === 'scroll'

  const m = usePlaybackSelector((f) => (isScrollMode ? -1 : f.m))

  if (isScrollMode) return null

  const measureCh = Math.max(6, String(Math.max(0, bundle.meter.totalMeasures)).length + 3)

  return (
    <span
      className="font-mono-tabular inline-block h-[1.5em] text-right text-[11.5px] leading-[1.5em] text-[var(--fm-accent)] [contain:strict]"
      style={{ width: `${measureCh}ch` }}
    >
      {`m.${m}`}
    </span>
  )
})

const TransportPlayButton: React.FC = React.memo(() => {
  const { actions } = useFermata()
  const { t } = useLocale()
  const isPlaying = usePlaybackSelector((f) => f.isPlaying)

  return (
    <button
      type="button"
      onClick={actions.togglePlay}
      aria-label={isPlaying ? t('transport.pause') : t('transport.play')}
      className="inline-flex cursor-pointer items-center gap-1.5 rounded border border-[var(--fm-hairline-strong)] bg-[var(--fm-paper)] px-3 py-1 text-[12px] text-[var(--fm-ink)] hover:border-[var(--fm-accent)] hover:text-[var(--fm-accent)]"
    >
      {isPlaying ? (
        <>
          <Pause className="h-3.5 w-3.5" /> {t('transport.pause')}
        </>
      ) : (
        <>
          <Play className="h-3.5 w-3.5" /> {t('transport.play')}
        </>
      )}
    </button>
  )
})

const TransportTimeReadout: React.FC = React.memo(() => {
  const { controller } = useFermata()
  const spanRef = useRef<HTMLSpanElement | null>(null)
  const initial = controller.getFrame()
  const initialText = `${formatTime(initial.timeSec)} / ${formatTime(initial.durationSec)}`
  const initialWidthCh = Math.max(15, initialText.length + 1)

  useEffect(() => {
    let lastSec = -1
    let lastDur = -1
    let widthCh = initialWidthCh
    return controller.subscribe((frame) => {
      const sec = Math.floor(frame.timeSec)
      const dur = Math.floor(frame.durationSec)
      if (sec !== lastSec || dur !== lastDur) {
        lastSec = sec
        lastDur = dur
        const el = spanRef.current
        if (el) {
          const nextText = `${formatTime(frame.timeSec)} / ${formatTime(frame.durationSec)}`
          if (nextText.length + 1 > widthCh) {
            widthCh = nextText.length + 1
            el.style.width = `${widthCh}ch`
          }
          const first = el.firstChild
          if (el.childNodes.length === 1 && first && first.nodeType === Node.TEXT_NODE) {
            first.nodeValue = nextText
          } else {
            el.textContent = nextText
          }
        }
      }
    })
  }, [controller, initialWidthCh])

  return (
    <span
      ref={spanRef}
      style={{ width: `${initialWidthCh}ch` }}
      className="font-mono-tabular inline-block h-[1.5em] shrink-0 whitespace-nowrap leading-[1.5em] text-[12px] text-[var(--fm-ink-secondary)] [contain:strict]"
    >
      {initialText}
    </span>
  )
})

export const FermataShell: React.FC = () => {
  const { bundle, catalog, controller, ui, surface = 'interactive', scoreBridge, actions } =
    useFermata()
  const { t } = useLocale()
  const isCapture = surface === 'capture'

  const audioInputRef = useRef<HTMLInputElement | null>(null)
  const scoreInputRef = useRef<HTMLInputElement | null>(null)
  const settingsBtnRef = useRef<HTMLButtonElement | null>(null)
  const exportBtnRef = useRef<HTMLButtonElement | null>(null)
  const [dragOver, setDragOver] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [exportOpen, setExportOpen] = useState(false)
  const [commentaryOverride, setCommentaryOverride] =
    useState<CommentaryInteractiveOverride | null>(null)
  const [commentaryStatus, setCommentaryStatus] = useState<CommentaryLiveStatus>({
    occKey: '',
    visible: false,
  })
  const handleCloseSettings = useCallback(() => setSettingsOpen(false), [])
  const handleCloseExport = useCallback(() => setExportOpen(false), [])
  const reportCommentaryStatus = useCallback((next: CommentaryLiveStatus) => {
    setCommentaryStatus((prev) =>
      prev.occKey === next.occKey && prev.visible === next.visible ? prev : next
    )
  }, [])
  const exportState = useExportJobs(!isCapture)

  const mainPlugins = useMemo(
    () => resolvePluginsForSlot(bundle.enabledPlugins, 'stage-main'),
    [bundle.enabledPlugins]
  )
  const auxPlugins = useMemo(
    () => resolvePluginsForSlot(bundle.enabledPlugins, 'stage-aux'),
    [bundle.enabledPlugins]
  )
  const rightPlugins = useMemo(
    () => resolvePluginsForSlot(bundle.enabledPlugins, 'side-right'),
    [bundle.enabledPlugins]
  )
  const timelinePlugins = useMemo(
    () => resolvePluginsForSlot(bundle.enabledPlugins, 'bottom-timeline'),
    [bundle.enabledPlugins]
  )

  const totalCatalogMovements = useMemo(
    () => catalog.reduce((sum, w) => sum + w.movements.length, 0),
    [catalog]
  )
  const showWorkSelector =
    totalCatalogMovements > 1 || (bundle.isExternalImport && totalCatalogMovements > 0)

  const isBroadcast = ui.mode === 'broadcast'
  const activeRecording = actions.getActiveRecording()
  const hasCommentary = rightPlugins.length > 0 && bundle.commentary.length > 0
  const showSidebar = hasCommentary && ui.sidebarOpen
  const useOverlaySidebar = showSidebar && ui.commentaryAutoHide && ui.scrollMode === 'scroll'
  const guideVisibleNow = showSidebar && (!useOverlaySidebar || commentaryStatus.visible)
  const anyPopoverOpen = settingsOpen || exportOpen

  const commentaryInteractiveValue = useMemo(
    () =>
      isBroadcast || isCapture
        ? null
        : {
            override: commentaryOverride,
            setOverride: setCommentaryOverride,
            reportStatus: reportCommentaryStatus,
          },
    [isBroadcast, isCapture, commentaryOverride, reportCommentaryStatus]
  )

  const handleToggleGuide = useCallback(() => {
    if (!ui.sidebarOpen) {
      if (ui.commentaryAutoHide && ui.scrollMode === 'scroll') {
        setCommentaryOverride({ occKey: '*', mode: 'show' })
      } else {
        setCommentaryOverride(null)
      }
      actions.toggleSidebar()
      return
    }
    if (useOverlaySidebar && commentaryStatus.occKey) {
      setCommentaryOverride(
        commentaryStatus.visible
          ? { occKey: commentaryStatus.occKey, mode: 'hide' }
          : { occKey: commentaryStatus.occKey, mode: 'show' }
      )
      return
    }
    setCommentaryOverride(null)
    actions.toggleSidebar()
  }, [
    actions,
    commentaryStatus.occKey,
    commentaryStatus.visible,
    ui.commentaryAutoHide,
    ui.scrollMode,
    ui.sidebarOpen,
    useOverlaySidebar,
  ])

  // Close transient overlays & clear drag/commentary override state on Broadcast entry or work/movement change
  useEffect(() => {
    if (isBroadcast) {
      setSettingsOpen(false)
      setExportOpen(false)
      setDragOver(false)
      setCommentaryOverride(null)
    }
  }, [isBroadcast])

  useEffect(() => {
    setSettingsOpen(false)
    setCommentaryOverride(null)
  }, [bundle.work.workId, bundle.movementId])

  useEffect(() => {
    setCommentaryOverride(null)
  }, [ui.commentaryAutoHide, ui.scrollMode])

  // Global keyboard shortcuts (strictly disabled on capture surface; ignores modifier chords, inputs & open dialogs)
  useEffect(() => {
    if (isCapture) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return
      const target = e.target instanceof HTMLElement ? e.target : null
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return
      }

      if (e.code === 'Space') {
        if (
          anyPopoverOpen ||
          (target &&
            (target.tagName === 'BUTTON' ||
              target.tagName === 'A' ||
              target.getAttribute('role') === 'button' ||
              target.getAttribute('role') === 'radio'))
        ) {
          return
        }
        e.preventDefault()
        actions.togglePlay()
      } else if (e.key === 'Escape' && isBroadcast) {
        actions.setMode('workbench')
      } else if (anyPopoverOpen) {
        return
      } else if (e.key === 'b' || e.key === 'B') {
        actions.setMode(isBroadcast ? 'workbench' : 'broadcast')
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        if (
          target &&
          (target.getAttribute('role') === 'radio' ||
            target.getAttribute('role') === 'slider' ||
            target.getAttribute('role') === 'tab' ||
            target.closest('[role="dialog"]'))
        ) {
          return
        }
        const frame = controller.getFrame()
        const stepSec = e.shiftKey ? TIMELINE_ARROW_SHIFT_STEP_SEC : TIMELINE_ARROW_STEP_SEC
        const deltaSec = e.key === 'ArrowRight' ? stepSec : -stepSec
        const nextTimeSec = Math.max(0, Math.min(frame.durationSec, frame.timeSec + deltaSec))
        e.preventDefault()
        actions.seekTime(nextTimeSec)
      } else if (e.key === '[' || e.key === ']') {
        const projected = projectFormToPerformance(
          bundle.form,
          controller.getTimeline(),
          bundle.meter
        )
        if (projected.length === 0) return
        const curTick = controller.getFrame().perfTick
        const idx = projected.findIndex((s) => curTick >= s.tickStart && curTick < s.tickEnd)
        const resolvedIdx = idx >= 0 ? idx : projected.length - 1
        const target =
          e.key === '['
            ? projected[Math.max(0, resolvedIdx - 1)]
            : projected[Math.min(projected.length - 1, resolvedIdx + 1)]
        if (target) actions.seekPerfTick(target.tickStart)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [actions, anyPopoverOpen, controller, isBroadcast, isCapture, bundle.form, bundle.meter])

  const handleDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    if (isBroadcast) return
    e.preventDefault()
    setDragOver(false)
    const files = Array.from(e.dataTransfer.files)
    // Load audio/score first so alignment .json attaches to the newly loaded recording when dropped together
    const audioAndScore = files.filter((f) => !f.name.toLowerCase().endsWith('.json'))
    const jsonFiles = files.filter((f) => f.name.toLowerCase().endsWith('.json'))
    for (const file of audioAndScore) {
      const lower = file.name.toLowerCase()
      if (lower.endsWith('.musicxml') || lower.endsWith('.mxl') || lower.endsWith('.xml')) {
        await actions.importMusicXml(file)
      } else if (
        lower.endsWith('.flac') ||
        lower.endsWith('.wav') ||
        lower.endsWith('.mp3') ||
        lower.endsWith('.m4a') ||
        lower.endsWith('.ogg')
      ) {
        await actions.addLocalRecording(file)
      }
    }
    for (const file of jsonFiles) {
      await actions.importPinsJson(file)
    }
  }

  // Persistent component tree across Workbench <-> Broadcast (never remounts ScoreVerovioPlugin)
  return (
    <CommentaryInteractiveContext.Provider value={commentaryInteractiveValue}>
    <div
      className={`flex h-full w-full flex-col ${
        isBroadcast && !isCapture ? 'bg-[#18191b]' : 'bg-[var(--fm-paper)]'
      }`}
    >
      {/* Presentation Surround: frames the pure appreciation stage (full-bleed 100vw x 100vh on capture surface) */}
      <div
        className={`relative flex min-h-0 flex-1 ${
          isCapture
            ? 'h-full w-full flex-col overflow-hidden'
            : isBroadcast
              ? 'group items-center justify-center px-5 pt-9 pb-5'
              : 'flex-col'
        }`}
      >
        {/* Exterior Broadcast exit control: lives strictly OUTSIDE [data-fermata-stage] in the dark surround */}
        {isBroadcast && !isCapture && (
          <button
            type="button"
            onClick={() => actions.setMode('workbench')}
            title={t('header.broadcastExitTitle')}
            className="absolute top-2 right-4 z-30 cursor-pointer rounded border border-white/15 bg-[#232529] px-2.5 py-0.5 text-[11px] text-[#c8c5bc] opacity-0 transition-opacity group-hover:opacity-90 hover:border-white/35 hover:text-white focus-visible:opacity-100 focus-visible:outline-none [@media(hover:none)]:opacity-80"
          >
            {t('header.broadcastExit')}
          </button>
        )}

        {/* Pure Appreciation Stage — 100% free of settings toggles & toolbar chrome */}
        <div
          data-fermata-stage
          className={`relative flex flex-col bg-[var(--fm-paper)] text-[var(--fm-ink)] ${
            isCapture
              ? 'h-full w-full overflow-hidden border-0'
              : isBroadcast
                ? 'aspect-video max-h-full max-w-full w-[min(100%,calc((100vh-3.5rem)*16/9))] border border-[var(--fm-hairline)]'
                : 'min-h-0 flex-1 w-full'
          }`}
          onDragOver={
            isBroadcast
              ? undefined
              : (e) => {
                  e.preventDefault()
                  setDragOver(true)
                }
          }
          onDragLeave={isBroadcast ? undefined : () => setDragOver(false)}
          onDrop={isBroadcast ? undefined : (e) => void handleDrop(e)}
        >
          {!isBroadcast && dragOver && (
            <div className="pointer-events-none absolute inset-0 z-40 flex items-center justify-center border-2 border-dashed border-[var(--fm-accent)] bg-[rgba(247,245,240,0.88)]">
              <div className="font-serif-editorial text-lg text-[var(--fm-accent)]">
                {t('app.dropHint')}
              </div>
            </div>
          )}

          {/* Whisper-quiet editorial masthead (pure musical metadata + top-right motif legend) */}
          <header className="flex shrink-0 items-baseline justify-between gap-x-6 gap-y-1 px-7 pt-3.5 pb-2 [contain:layout_style]">
            <div className="flex shrink-0 flex-wrap items-baseline gap-x-3.5 gap-y-1">
              <span className="font-serif-editorial inline-flex items-center gap-1.5 text-[20px] font-medium tracking-wide text-[var(--fm-ink)]">
                <FermataMark className="h-[0.78em] w-auto translate-y-[0.02em]" />
                <span>fermata</span>
              </span>
              <span className="font-serif-editorial text-[14.5px] text-[var(--fm-ink-secondary)]">
                {bundle.work.composer.split(' / ')[0].split(' · ')[0].trim()} · {bundle.work.title} · {bundle.title}
              </span>
            </div>

            <div className="flex min-w-0 items-baseline justify-end gap-4">
              <MotifLegend />
              <HeaderMeasureBadge />
            </div>
          </header>

          {/* Center workspace: Main Score Stage + Optional Commentary Sidebar */}
          <div className="flex min-h-0 flex-1 overflow-hidden">
            <main className="flex min-w-0 flex-1 flex-col">
              <div className="relative min-h-0 flex-1">
                {mainPlugins.map((plugin) => {
                  const Comp = plugin.Component
                  return <Comp key={plugin.id} bundle={bundle} ui={ui} />
                })}

                {useOverlaySidebar && (
                  <div
                    data-commentary-overlay
                    className="pointer-events-none absolute top-0 right-0 bottom-0 z-20 flex"
                    style={{ width: `${ui.sidebarWidth}px`, maxWidth: '45%' }}
                  >
                    <div className="h-full w-full min-w-0">
                      {rightPlugins.map((plugin) => {
                        const Comp = plugin.Component
                        return <Comp key={plugin.id} bundle={bundle} ui={ui} />
                      })}
                    </div>
                  </div>
                )}
              </div>

              {auxPlugins.map((plugin) => {
                if (plugin.id === 'orchestra-beatmap' && !ui.beatmapOpen) return null
                if (plugin.id === 'vocal-lyrics' && !ui.lyricsOpen) return null
                const Comp = plugin.Component
                return <Comp key={plugin.id} bundle={bundle} ui={ui} />
              })}
            </main>

            {showSidebar && !useOverlaySidebar && (
              <div
                className="relative flex shrink-0"
                style={{ width: `${ui.sidebarWidth}px`, maxWidth: '45%' }}
              >
                <div className="h-full w-full min-w-0">
                  {rightPlugins.map((plugin) => {
                    const Comp = plugin.Component
                    return <Comp key={plugin.id} bundle={bundle} ui={ui} />
                  })}
                </div>
              </div>
            )}
          </div>

          {/* Bottom Two-Level Form Timeline */}
          <div className="shrink-0">
            {timelinePlugins.map((plugin) => {
              const Comp = plugin.Component
              return <Comp key={plugin.id} bundle={bundle} ui={ui} />
            })}
          </div>
        </div>
      </div>

      {/* Workbench-only Calibrator Drawer */}
      {!isBroadcast && !isCapture && ui.calibratorOpen && (
        <CalibratorDrawer shortcutsSuspended={anyPopoverOpen} />
      )}

      {/* Workbench-only Studio Bar (transport, production actions, Settings, Export & Broadcast) */}
      {!isBroadcast && !isCapture && (
        <footer className="flex shrink-0 flex-wrap items-center justify-between gap-3 bg-[var(--fm-paper-subtle)] px-6 py-2 text-[12px] [contain:layout_style]">
          <div className="flex items-center gap-3">
            <TransportPlayButton />
            <TransportTimeReadout />

            {showWorkSelector && (() => {
              const currentKey = `${bundle.work.workId}::${bundle.movementId}`
              const inCatalog = catalog.some(
                (w) =>
                  w.workId === bundle.work.workId &&
                  w.movements.some((m) => m.id === bundle.movementId)
              )
              return (
                <select
                  aria-label={t('settings.work')}
                  value={inCatalog ? currentKey : '__external__'}
                  onChange={(e) => {
                    if (e.target.value === '__external__') return
                    const [wId, mId] = e.target.value.split('::')
                    const found = catalog.find((w) => w.workId === wId)
                    if (found && mId) actions.selectWorkMovement(found.baseUrl, mId)
                  }}
                  className="max-w-[240px] cursor-pointer truncate rounded border border-[var(--fm-hairline-strong)] bg-[var(--fm-paper)] px-2 py-1 text-[11px] text-[var(--fm-ink-secondary)]"
                >
                  {!inCatalog && (
                    <option value="__external__" disabled>
                      {bundle.work.title}
                    </option>
                  )}
                  {catalog.map((w) =>
                    w.movements.map((m) => (
                      <option key={`${w.workId}::${m.id}`} value={`${w.workId}::${m.id}`}>
                        {w.composer.split(' / ')[0].trim()} · {w.title} · {m.title}
                      </option>
                    ))
                  )}
                </select>
              )
            })()}

            <select
              aria-label={t('transport.recordingSelect')}
              value={ui.activeRecordingId}
              onChange={(e) => actions.selectRecording(e.target.value)}
              className="max-w-[240px] cursor-pointer truncate rounded border border-[var(--fm-hairline-strong)] bg-[var(--fm-paper)] px-2 py-1 text-[11px] text-[var(--fm-ink-secondary)]"
            >
              {ui.recordings.map((rec) => (
                <option key={rec.id} value={rec.id}>
                  {rec.isDemoClock ? bundle.defaultAlignment.label : rec.label}
                </option>
              ))}
            </select>

            {activeRecording?.isDemoClock ? (
              <span className="hidden text-[11px] text-[var(--fm-ink-muted)] xl:inline">
                {t('app.demoHint')}
              </span>
            ) : activeRecording?.syncState === 'aligning' ? (
              <AlignProgress
                recording={activeRecording}
                variant="inline"
                onCancel={() => void actions.cancelAlignment(activeRecording.id)}
              />
            ) : activeRecording?.syncState === 'synced' ? (
              <span className="inline-flex items-center gap-1 rounded border border-[var(--fm-hairline)] px-2 py-0.5 text-[11px] text-[var(--fm-ink-muted)]">
                <span className="h-1.5 w-1.5 rounded-full bg-[#3f7a5a]" />
                {t('sync.synced')}
              </span>
            ) : activeRecording?.syncState === 'reviewed' ? (
              <span className="inline-flex items-center gap-1 rounded border border-[var(--fm-hairline)] px-2 py-0.5 text-[11px] text-[var(--fm-accent)]">
                <span className="h-1.5 w-1.5 rounded-full bg-[var(--fm-accent)]" />
                {t('sync.reviewed')}
              </span>
            ) : activeRecording?.syncState === 'failed' ? (
              <span
                title={activeRecording.syncError}
                className="inline-flex items-center gap-1.5 rounded border border-[#c77b68] bg-[var(--fm-paper)] px-2 py-0.5 text-[11px] text-[#9e432e]"
              >
                {activeRecording.canRealign ? t('sync.stale') : t('sync.failed')}
                <button
                  type="button"
                  onClick={() => actions.retryAlignment(activeRecording.id)}
                  className="cursor-pointer underline hover:opacity-80"
                >
                  {activeRecording.canRealign ? t('sync.realign') : t('sync.retry')}
                </button>
              </span>
            ) : activeRecording?.syncState === 'estimated' ? (
              activeRecording.syncCancelled ? (
                <span className="inline-flex items-center gap-1.5 rounded border border-[var(--fm-hairline-strong)] bg-[var(--fm-paper)] px-2 py-0.5 text-[11px] text-[var(--fm-ink-secondary)]">
                  {t('sync.cancelled')}
                  <button
                    type="button"
                    onClick={() => actions.retryAlignment(activeRecording.id)}
                    className="cursor-pointer text-[var(--fm-accent)] underline hover:opacity-80"
                  >
                    {t('sync.retry')}
                  </button>
                </span>
              ) : (
                <span className="inline-flex items-center rounded border border-[var(--fm-hairline)] px-2 py-0.5 text-[11px] text-[var(--fm-ink-muted)]">
                  {t('sync.estimated')}
                </span>
              )
            ) : null}

            {scoreBridge?.fullLoadFailed && !settingsOpen && (
              <button
                type="button"
                onClick={() => setSettingsOpen(true)}
                className="cursor-pointer rounded border border-[#c77b68]/70 bg-[var(--fm-paper)] px-2 py-0.5 text-[11px] text-[#9e432e] hover:border-[#9e432e]"
              >
                {t('score.fullUnavailable')}
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            {ui.scrollMode === 'paged' && scoreBridge?.paginationReady && (
              <div className="mr-1 inline-flex items-center gap-1.5 rounded border border-[var(--fm-hairline-strong)] bg-[var(--fm-paper)] px-2 py-0.5 text-[11px] text-[var(--fm-ink-secondary)]">
                <button
                  type="button"
                  disabled={scoreBridge.currentPage <= 1}
                  onClick={() => scoreBridge.onPageTurn(-1)}
                  className="cursor-pointer px-1 hover:text-[var(--fm-ink)] disabled:cursor-not-allowed disabled:opacity-30"
                >
                  {t('score.prevPage')}
                </button>
                <span className="font-mono-tabular text-[var(--fm-ink-muted)]">
                  {scoreBridge.currentPage} / {scoreBridge.pageCount}
                </span>
                <button
                  type="button"
                  disabled={scoreBridge.currentPage >= scoreBridge.pageCount}
                  onClick={() => scoreBridge.onPageTurn(1)}
                  className="cursor-pointer px-1 hover:text-[var(--fm-ink)] disabled:cursor-not-allowed disabled:opacity-30"
                >
                  {t('score.nextPage')}
                </button>
              </div>
            )}

            {hasCommentary && (
              <button
                type="button"
                data-studio-guide-toggle
                aria-pressed={guideVisibleNow}
                onClick={handleToggleGuide}
                className={`inline-flex cursor-pointer items-center gap-1 rounded border px-2.5 py-1 text-[11px] transition-colors ${
                  guideVisibleNow
                    ? 'border-[var(--fm-accent)] bg-[var(--fm-accent-soft)] text-[var(--fm-accent)]'
                    : 'border-[var(--fm-hairline-strong)] bg-[var(--fm-paper)] text-[var(--fm-ink-secondary)] hover:border-[var(--fm-accent)] hover:text-[var(--fm-accent)]'
                }`}
              >
                <BookOpen className="h-3 w-3" /> {t('header.guide')}
              </button>
            )}

            <button
              type="button"
              onClick={() => audioInputRef.current?.click()}
              className="inline-flex cursor-pointer items-center gap-1 rounded border border-[var(--fm-hairline-strong)] bg-[var(--fm-paper)] px-2.5 py-1 text-[11px] text-[var(--fm-ink-secondary)] hover:border-[var(--fm-accent)] hover:text-[var(--fm-accent)]"
            >
              <Upload className="h-3 w-3" /> {t('transport.loadAudio')}
            </button>
            <input
              ref={audioInputRef}
              type="file"
              accept="audio/*,.flac,.wav,.mp3,.m4a"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0]
                if (f) void actions.addLocalRecording(f)
                e.target.value = ''
              }}
            />

            <button
              type="button"
              onClick={() => scoreInputRef.current?.click()}
              className="inline-flex cursor-pointer items-center gap-1 rounded border border-[var(--fm-hairline-strong)] bg-[var(--fm-paper)] px-2.5 py-1 text-[11px] text-[var(--fm-ink-secondary)] hover:border-[var(--fm-accent)] hover:text-[var(--fm-accent)]"
            >
              <FileMusic className="h-3 w-3" /> {t('transport.importMxl')}
            </button>
            <input
              ref={scoreInputRef}
              type="file"
              accept=".musicxml,.mxl,.xml"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0]
                if (f) void actions.importMusicXml(f)
                e.target.value = ''
              }}
            />

            <button
              type="button"
              onClick={actions.toggleCalibrator}
              className={`inline-flex cursor-pointer items-center gap-1 rounded border px-2.5 py-1 text-[11px] transition-colors ${
                ui.calibratorOpen
                  ? 'border-[var(--fm-accent)] bg-[var(--fm-accent-soft)] text-[var(--fm-accent)]'
                  : 'border-[var(--fm-hairline-strong)] bg-[var(--fm-paper)] text-[var(--fm-ink-secondary)] hover:border-[var(--fm-accent)]'
              }`}
            >
              <SlidersHorizontal className="h-3 w-3" /> {t('transport.calibrator')}
            </button>

            <button
              ref={settingsBtnRef}
              type="button"
              aria-expanded={settingsOpen}
              aria-controls="fermata-settings-panel"
              title={t('transport.settingsTitle')}
              onClick={() => {
                setExportOpen(false)
                setSettingsOpen((o) => !o)
              }}
              className={`inline-flex cursor-pointer items-center gap-1 rounded border px-2.5 py-1 text-[11px] transition-colors ${
                settingsOpen
                  ? 'border-[var(--fm-accent)] bg-[var(--fm-accent-soft)] text-[var(--fm-accent)]'
                  : 'border-[var(--fm-hairline-strong)] bg-[var(--fm-paper)] text-[var(--fm-ink-secondary)] hover:border-[var(--fm-accent)] hover:text-[var(--fm-accent)]'
              }`}
            >
              <Settings2 className="h-3 w-3" /> {t('transport.settings')}
            </button>

            <ExportIndicator
              open={exportOpen}
              onToggle={() => {
                setSettingsOpen(false)
                setExportOpen((o) => !o)
              }}
              activeJob={exportState.activeJob}
              recentCompleted={exportState.recentCompleted}
              triggerRef={exportBtnRef}
            />

            <button
              type="button"
              onClick={() => actions.setMode('broadcast')}
              title={t('header.broadcastEnter')}
              className="inline-flex cursor-pointer items-center gap-1 rounded border border-[var(--fm-hairline-strong)] bg-[var(--fm-paper)] px-2.5 py-1 text-[11px] text-[var(--fm-ink-secondary)] hover:border-[var(--fm-accent)] hover:text-[var(--fm-accent)]"
            >
              <Film className="h-3 w-3" /> {t('header.broadcast')}
            </button>
          </div>
        </footer>
      )}

      {/* Unified Urtext Settings & Export Popovers (mounted strictly outside footer containment & stage capture root) */}
      {!isBroadcast && !isCapture && (
        <>
          <SettingsPanel
            open={settingsOpen}
            onClose={handleCloseSettings}
            triggerRef={settingsBtnRef}
            hasCommentaryPlugin={rightPlugins.length > 0}
            hasBeatmapPlugin={auxPlugins.some((p) => p.id === 'orchestra-beatmap')}
            hasLyricsPlugin={auxPlugins.some((p) => p.id === 'vocal-lyrics')}
          />
          <ExportPanel
            open={exportOpen}
            onClose={handleCloseExport}
            triggerRef={exportBtnRef}
            exportState={exportState}
          />
        </>
      )}
    </div>
    </CommentaryInteractiveContext.Provider>
  )
}
