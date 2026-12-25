import React, { useEffect, useId, useMemo, useRef, useState } from 'react'
import { Check, Copy, Download, RefreshCw, RotateCcw, Trash2, X } from 'lucide-react'
import { useFermata } from '../core/context'
import { formatTime, minMeasureOf } from '../core/tickMapper'
import {
  isExportJobActive,
  type ExportEditorialSettings,
  type ExportEncoder,
  type ExportFps,
  type ExportJob,
  type ExportResolution,
  type ExportScope,
} from '../export/contracts'
import {
  computeFramePlan,
  estimateExportRenderTime,
  formatExportEtaRange,
} from '../export/framePlan'
import {
  buildEditorialSettingsForExport,
  DEFAULT_OUTRO_CARD_DURATION_SEC,
  DEFAULT_OUTRO_CARD_FADEIN_SEC,
  DEFAULT_TITLE_CARD_DURATION_SEC,
  DEFAULT_TITLE_CARD_FADEOUT_SEC,
  resolveDefaultEditorialPolicy,
} from '../export/presets'
import type { UseExportJobsState } from '../export/useExportJobs'
import {
  getAudioStemFromFileName,
  preflightWorkExport,
  type WorkExportPreflight,
} from '../export/workExportPrep'
import { useLocale } from '../i18n/context'
import { AlignProgress } from './AlignProgress'
import { SegmentedRadio } from './SegmentedRadio'

interface ExportPanelProps {
  open: boolean
  onClose: () => void
  triggerRef: React.RefObject<HTMLButtonElement | null>
  exportState: UseExportJobsState
}

function formatEta(etaSec: number | undefined): string {
  if (etaSec === undefined || !Number.isFinite(etaSec)) return ''
  const s = Math.max(0, Math.round(etaSec))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  const r = s % 60
  return `${m}m ${String(r).padStart(2, '0')}s`
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

type WorkersChoice = 'auto' | '1' | '2' | '4'
type ScopeMode = 'work' | ExportScope['kind']

export const ExportPanel: React.FC<ExportPanelProps> = ({
  open,
  onClose,
  triggerRef,
  exportState,
}) => {
  const { bundle, catalog, controller, ui, scoreBridge, actions } = useFermata()
  const { locale, locales, t } = useLocale()
  const panelRef = useRef<HTMLDivElement | null>(null)
  const closeBtnRef = useRef<HTMLButtonElement | null>(null)
  const titleId = useId()

  const minMeasure = minMeasureOf(bundle.meter)
  const maxMeasure = bundle.meter.totalMeasures
  const canExportWork = !bundle.isExternalImport && bundle.work.movements.length > 1
  const workBaseUrl = useMemo(() => {
    const entry = catalog.find((c) => c.workId === bundle.work.workId)
    return entry?.baseUrl ?? `/works/${encodeURIComponent(bundle.work.workId)}`
  }, [catalog, bundle.work.workId])

  const [resolution, setResolution] = useState<ExportResolution>('1080p')
  const [supersample, setSupersample] = useState(false)
  const [fps, setFps] = useState<ExportFps>(60)
  const [encoder, setEncoder] = useState<ExportEncoder>('libx264')
  const [workersChoice, setWorkersChoice] = useState<WorkersChoice>('auto')
  const [scopeMode, setScopeMode] = useState<ScopeMode>(() => (canExportWork ? 'work' : 'full'))
  const [titleCardOverride, setTitleCardOverride] = useState<boolean | null>(null)
  const [outroCardOverride, setOutroCardOverride] = useState<boolean | null>(null)
  const [firstMeasure, setFirstMeasure] = useState<number>(minMeasure)
  const [lastMeasure, setLastMeasure] = useState<number>(Math.min(maxMeasure, minMeasure + 15))
  const [previewStartSec, setPreviewStartSec] = useState<number>(0)
  const [confirmUnverified, setConfirmUnverified] = useState(false)
  const [busyJobIds, setBusyJobIds] = useState<Record<string, boolean>>({})
  const [copiedJobId, setCopiedJobId] = useState<string | null>(null)
  const [selectedStemsByMovement, setSelectedStemsByMovement] = useState<Record<string, string>>({})
  const [workPreflight, setWorkPreflight] = useState<WorkExportPreflight | null>(null)
  const [workPreflightLoading, setWorkPreflightLoading] = useState(false)

  const activeRecording = actions.getActiveRecording()
  const {
    health,
    healthLoading,
    jobs,
    submitting,
    uploadStage,
    uploadMovementProgress,
    submitError,
  } = exportState
  const workerBudget = health?.workers && health.workers.maxWorkers > 1 ? health.workers : null

  const defaultPolicy = useMemo(
    () =>
      resolveDefaultEditorialPolicy({
        targetKind: scopeMode === 'work' ? 'work' : 'movement',
        scopeKind: scopeMode === 'work' ? 'full' : scopeMode,
      }),
    [scopeMode]
  )
  const includeTitleCard = titleCardOverride ?? defaultPolicy.titleCard
  const includeOutroCard = outroCardOverride ?? defaultPolicy.outroCard

  const workerOptions = useMemo(() => {
    if (!workerBudget) return []
    const explicitCounts = Array.from(
      new Set([1, 2, 4].filter((n) => n <= workerBudget.maxWorkers))
    )
    return [
      {
        value: 'auto' as const,
        label: t('export.workersAuto', { count: workerBudget.defaultWorkers }),
      },
      ...explicitCounts.map((n) => ({
        value: String(n) as Exclude<WorkersChoice, 'auto'>,
        label: String(n),
      })),
    ]
  }, [workerBudget, t])

  // Default to full-work chaptered scope whenever switching to a multi-movement work
  useEffect(() => {
    setScopeMode(canExportWork ? 'work' : 'full')
    setSelectedStemsByMovement({})
    setWorkPreflight(null)
  }, [bundle.work.workId, canExportWork])

  // Sync measure bounds, refresh job list & playhead snapshot whenever panel opens or movement changes
  useEffect(() => {
    if (!open) return
    setFirstMeasure((prevFirst) => {
      const nextFirst = Math.max(minMeasure, Math.min(maxMeasure, prevFirst))
      setLastMeasure((prevLast) =>
        Number.isInteger(prevLast) && prevLast >= nextFirst && prevLast <= maxMeasure
          ? prevLast
          : Math.min(maxMeasure, nextFirst + 15)
      )
      return nextFirst
    })
    setPreviewStartSec(Number(controller.getFrame().timeSec.toFixed(2)))
    exportState.clearRecentCompleted()
    void exportState.refreshJobs()
    closeBtnRef.current?.focus()
  }, [open, minMeasure, maxMeasure, controller, exportState.clearRecentCompleted, exportState.refreshJobs])

  // Preflight multi-movement recordings when Full Work scope is active
  useEffect(() => {
    if (!open || scopeMode !== 'work' || !canExportWork) return
    let cancelled = false
    setWorkPreflightLoading(true)
    void preflightWorkExport({
      workId: bundle.work.workId,
      movements: bundle.work.movements,
      activeMovementId: bundle.movementId,
      activeRecording,
      selectedStemsByMovement,
    })
      .then((res) => {
        if (!cancelled) setWorkPreflight(res)
      })
      .finally(() => {
        if (!cancelled) setWorkPreflightLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [
    open,
    scopeMode,
    canExportWork,
    bundle.work.workId,
    bundle.work.movements,
    bundle.movementId,
    activeRecording,
    selectedStemsByMovement,
  ])

  // Reset unverified-alignment consent whenever the active recording, its sync state, or the movement changes
  useEffect(() => {
    setConfirmUnverified(false)
  }, [activeRecording?.id, activeRecording?.syncState, bundle.work.workId, bundle.movementId])

  // Fall back encoder to libx264 if hardware encoder is absent
  useEffect(() => {
    if (health && !health.ffmpeg.encoders.includes(encoder)) {
      if (health.ffmpeg.encoders.includes('libx264')) {
        setEncoder('libx264')
      } else if (health.ffmpeg.encoders[0]) {
        setEncoder(health.ffmpeg.encoders[0])
      }
    }
  }, [health, encoder])

  // Reset workers choice if host maxWorkers shrinks or becomes single-worker
  useEffect(() => {
    if (!workerBudget) {
      if (workersChoice !== 'auto') setWorkersChoice('auto')
      return
    }
    if (workersChoice !== 'auto' && Number(workersChoice) > workerBudget.maxWorkers) {
      setWorkersChoice('auto')
    }
  }, [workerBudget, workersChoice])

  // Dismiss on outside click / Escape
  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null
      if (!target) return
      if (panelRef.current?.contains(target)) return
      if (triggerRef.current?.contains(target)) return
      onClose()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onClose()
        triggerRef.current?.focus()
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [open, onClose, triggerRef])

  const movementScope: ExportScope = useMemo(() => {
    if (scopeMode === 'measures') {
      return { kind: 'measures', firstMeasure, lastMeasure }
    }
    if (scopeMode === 'preview') {
      return { kind: 'preview', startSec: previewStartSec }
    }
    return { kind: 'full' }
  }, [scopeMode, firstMeasure, lastMeasure, previewStartSec])

  const editorial: ExportEditorialSettings | undefined = useMemo(
    () =>
      buildEditorialSettingsForExport({
        targetKind: scopeMode === 'work' ? 'work' : 'movement',
        scopeKind: scopeMode === 'work' ? 'full' : scopeMode,
        presetId: 'workbench-current',
        titleCard: includeTitleCard,
        outroCard: includeOutroCard,
        ...(scopeMode === 'work' && workPreflight
          ? { recordingCredit: workPreflight.sharedRecordingCredit }
          : {}),
      }),
    [scopeMode, includeTitleCard, includeOutroCard, workPreflight]
  )

  const effectiveSupersample = resolution === '1080p' && supersample

  const planEstimate = useMemo(() => {
    if (scopeMode === 'work') return null
    if (!activeRecording) return null
    return computeFramePlan({
      meter: bundle.meter,
      alignment: activeRecording.alignment,
      segments: activeRecording.segments,
      durationSec: activeRecording.durationSec,
      globalDelayMs: activeRecording.globalDelayMs,
      resolution,
      supersample: effectiveSupersample,
      fps,
      scope: movementScope,
      editorial,
    })
  }, [scopeMode, activeRecording, bundle.meter, resolution, effectiveSupersample, fps, movementScope, editorial])

  const workPlanSummary = useMemo(() => {
    if (scopeMode !== 'work' || !workPreflight || !workPreflight.ready) return null
    const introFrames = includeTitleCard ? Math.round(DEFAULT_TITLE_CARD_DURATION_SEC * fps) : 0
    const introFadeOutFrames = includeTitleCard
      ? Math.round(DEFAULT_TITLE_CARD_FADEOUT_SEC * fps)
      : 0
    const outroFrames = includeOutroCard ? Math.round(DEFAULT_OUTRO_CARD_DURATION_SEC * fps) : 0
    const outroFadeInFrames = includeOutroCard
      ? Math.round(DEFAULT_OUTRO_CARD_FADEIN_SEC * fps)
      : 0
    const scoreFrames = Math.max(1, Math.ceil(workPreflight.totalDurationSec * fps))
    const frameCount = introFrames + scoreFrames + outroFrames
    return {
      frameCount,
      scoreFrames,
      introFrames,
      outroFrames,
      introFadeOutFrames,
      outroFadeInFrames,
      fps,
      deviceScaleFactor: (resolution === '4k' || effectiveSupersample ? 2 : 1) as 1 | 2,
      outputWidth: (resolution === '4k' ? 3840 : 1920) as 1920 | 3840,
      outputDurationSec: frameCount / fps,
    }
  }, [scopeMode, workPreflight, includeTitleCard, includeOutroCard, fps, resolution, effectiveSupersample])

  if (!open) return null

  const activeEdition = scoreBridge?.hasFullScore
    ? ui.scoreEditionByMode[ui.scrollMode]
    : 'study'
  const resolvedWorkersForEta =
    workerBudget && workersChoice !== 'auto'
      ? Number.parseInt(workersChoice, 10)
      : (workerBudget?.defaultWorkers ?? 1)
  const etaPlan =
    scopeMode === 'work'
      ? workPlanSummary
      : planEstimate && planEstimate.ok
        ? planEstimate.plan
        : null
  const etaEstimate = etaPlan
    ? estimateExportRenderTime({
        plan: etaPlan,
        encoder,
        workers: resolvedWorkersForEta,
        edition: activeEdition,
        mode: ui.scrollMode,
      })
    : null
  const localeName = locales.find((l) => l.code === locale)?.nativeName ?? locale
  const isAligning = activeRecording?.syncState === 'aligning'
  const isUnverified =
    !activeRecording?.isDemoClock &&
    (activeRecording?.syncState === 'estimated' || activeRecording?.syncState === 'failed')
  const isSilent =
    scopeMode === 'work'
      ? Boolean(workPreflight?.hasSilent)
      : Boolean(
          !activeRecording ||
            activeRecording.isDemoClock ||
            (!activeRecording.sourceFile && !activeRecording.workAudioRef)
        )
  const availableEncoders = health?.ffmpeg.encoders ?? []
  const encoderLabel = (enc: ExportEncoder): string => {
    switch (enc) {
      case 'libx264':
        return t('export.encoderSoftware')
      case 'h264_videotoolbox':
        return t('export.encoderVideoToolbox')
      case 'h264_nvenc':
        return 'NVIDIA NVENC (H.264)'
      case 'h264_qsv':
        return 'Intel QuickSync (H.264)'
      case 'h264_vaapi':
        return 'VAAPI (H.264)'
      case 'libx265':
        return 'HEVC (libx265)'
      case 'hevc_videotoolbox':
        return 'HEVC (VideoToolbox)'
      case 'hevc_nvenc':
        return 'HEVC (NVENC)'
    }
  }

  const missingWorkBase = Boolean(
    activeRecording &&
      !activeRecording.isDemoClock &&
      activeRecording.workAudioRef &&
      !activeRecording.alignmentTarget
  )
  const canSubmit =
    Boolean(health?.available) &&
    Boolean(activeRecording) &&
    !submitting &&
    !isAligning &&
    !missingWorkBase &&
    (!isUnverified || confirmUnverified) &&
    (scopeMode === 'work'
      ? Boolean(workPreflight?.ready) && !workPreflightLoading
      : Boolean(planEstimate?.ok))

  const handleSubmit = async () => {
    if (!canSubmit || !activeRecording) return
    const workers =
      workerBudget && workersChoice !== 'auto' ? Number.parseInt(workersChoice, 10) : undefined
    const effectiveFraming = ui.scrollMode === 'scroll' ? ui.scrollFraming : 'overview'
    if (scopeMode === 'work' && workPreflight) {
      await exportState.startWorkExport({
        bundle,
        workBaseUrl,
        ui,
        locale,
        activeRecording,
        preflight: workPreflight,
        resolution,
        supersample: effectiveSupersample || undefined,
        fps,
        encoder,
        workers,
        scrollFraming: effectiveFraming,
        workEditorial: editorial,
      })
      return
    }
    await exportState.startExport({
      bundle,
      ui,
      locale,
      activeRecording,
      resolution,
      supersample: effectiveSupersample || undefined,
      fps,
      encoder,
      scope: movementScope,
      workers,
      scrollFraming: effectiveFraming,
      editorial,
    })
  }

  const handleCopyChapters = async (jobId: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedJobId(jobId)
      window.setTimeout(() => {
        setCopiedJobId((prev) => (prev === jobId ? null : prev))
      }, 2000)
    } catch {
      // Clipboard API unavailable
    }
  }

  const handleJobAction = async (jobId: string, action: (id: string) => Promise<void>) => {
    setBusyJobIds((prev) => ({ ...prev, [jobId]: true }))
    try {
      await action(jobId)
    } finally {
      setBusyJobIds((prev) => {
        const next = { ...prev }
        delete next[jobId]
        return next
      })
    }
  }

  const uploadStageBase =
    uploadStage === 'preparing'
      ? t('export.stagePreparing')
      : uploadStage === 'session'
        ? t('export.stageSession')
        : uploadStage === 'score'
          ? t('export.stageScore')
          : uploadStage === 'audio'
            ? t('export.stageAudio')
            : uploadStage === 'starting'
              ? t('export.stageStarting')
              : null
  const uploadStageText =
    uploadStageBase && uploadMovementProgress && uploadStage !== 'starting'
      ? `[${uploadMovementProgress.index}/${uploadMovementProgress.total}] ${uploadStageBase}`
      : uploadStageBase

  const renderStatusLabel = (job: ExportJob): string => {
    switch (job.status) {
      case 'queued':
        return job.queuePosition
          ? t('export.statusQueuedPos', { pos: job.queuePosition })
          : t('export.statusQueued')
      case 'preparing':
        return t('export.statusPreparing')
      case 'rendering':
        return `${t('export.statusRendering')} · ${job.progress.percentage}%`
      case 'finalizing':
        return t('export.statusFinalizing')
      case 'cancelling':
        return t('export.statusCancelling')
      case 'completed':
        return t('export.statusCompleted')
      case 'cancelled':
        return t('export.statusCancelled')
      case 'failed':
        return t('export.statusFailed')
      case 'interrupted':
        return t('export.statusInterrupted')
    }
  }

  return (
    <div
      ref={panelRef}
      id="fermata-export-panel"
      role="dialog"
      aria-labelledby={titleId}
      className="fixed right-4 bottom-12 z-50 flex max-h-[calc(100vh-4.5rem)] w-[min(392px,calc(100vw-2rem))] flex-col overflow-hidden rounded border border-[var(--fm-hairline-strong)] bg-[var(--fm-paper-elevated)] text-[var(--fm-ink)]"
    >
      {/* Header */}
      <div className="flex shrink-0 items-center justify-between border-b border-[var(--fm-hairline)] px-4 py-2.5">
        <h2
          id={titleId}
          className="font-serif-editorial text-[19px] font-medium leading-none text-[var(--fm-ink)]"
        >
          {t('export.title')}
        </h2>
        <button
          ref={closeBtnRef}
          type="button"
          onClick={() => {
            onClose()
            triggerRef.current?.focus()
          }}
          aria-label={t('export.close')}
          className="cursor-pointer rounded p-1 text-[var(--fm-ink-muted)] transition-colors hover:text-[var(--fm-ink)]"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Scrollable body */}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3 text-[12px]">
        {/* Service / Readiness banners */}
        {healthLoading && !health ? (
          <div className="mb-3 rounded border border-[var(--fm-hairline)] bg-[var(--fm-paper)] px-3 py-2 text-[11px] text-[var(--fm-ink-muted)]">
            {t('export.checkingService')}
          </div>
        ) : !health ? (
          <div className="mb-3 rounded border border-[#c77b68]/60 bg-[var(--fm-paper)] px-3 py-2 text-[11px] text-[#9e432e]">
            <div className="font-medium">{t('export.serviceUnavailableTitle')}</div>
            <div className="mt-0.5 text-[var(--fm-ink-secondary)]">
              {t('export.serviceUnavailableBody')}
            </div>
          </div>
        ) : !health.available ? (
          <div className="mb-3 rounded border border-[#c77b68]/60 bg-[var(--fm-paper)] px-3 py-2 text-[11px] text-[#9e432e]">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium">{t('export.readinessTitle')}</span>
              <button
                type="button"
                onClick={() => void exportState.refreshHealth()}
                className="inline-flex cursor-pointer items-center gap-1 text-[10.5px] underline hover:opacity-80"
              >
                <RefreshCw className="h-2.5 w-2.5" /> {t('export.recheck')}
              </button>
            </div>
            <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[10.5px]">
              {health.problems.map((p) => (
                <li key={p.code}>{p.message}</li>
              ))}
            </ul>
          </div>
        ) : null}

        {/* Locked Presentation Style summary */}
        <section className="pb-3">
          <div className="mb-1 text-[10.5px] font-medium tracking-wider text-[var(--fm-ink-muted)] uppercase">
            {t('export.sectionStyle')}
          </div>
          <p className="mb-2 text-[11px] text-[var(--fm-ink-muted)]">{t('export.styleHint')}</p>
          <div className="grid grid-cols-2 gap-x-3 gap-y-1 rounded border border-[var(--fm-hairline)] bg-[var(--fm-paper)] px-2.5 py-2 text-[11px]">
            <div className="flex justify-between gap-1">
              <span className="text-[var(--fm-ink-muted)]">{t('export.summaryMode')}</span>
              <span className="text-[var(--fm-ink)]">
                {ui.scrollMode === 'scroll' ? t('settings.modeScroll') : t('settings.modePage')}
              </span>
            </div>
            <div className="flex justify-between gap-1">
              <span className="text-[var(--fm-ink-muted)]">{t('export.summaryEdition')}</span>
              <span className="text-[var(--fm-ink)]">
                {activeEdition === 'full' ? t('settings.editionFull') : t('settings.editionStudy')}
              </span>
            </div>
            <div className="flex justify-between gap-1">
              <span className="text-[var(--fm-ink-muted)]">{t('export.summaryCommentary')}</span>
              <span className="text-[var(--fm-ink)]">
                {ui.sidebarOpen && bundle.commentary.length > 0
                  ? `${ui.commentaryLevel === 'beginner' ? t('settings.levelBeginner') : t('settings.levelAdvanced')} · ${ui.sidebarWidth}px${
                      ui.commentaryAutoHide && ui.scrollMode === 'scroll'
                        ? ` · ${
                            ui.commentaryAutoHideSec === null
                              ? t('settings.commentaryAutoHideAuto')
                              : `${ui.commentaryAutoHideSec}s`
                          }`
                        : ''
                    }`
                  : t('export.off')}
              </span>
            </div>
            <div className="flex justify-between gap-1">
              <span className="text-[var(--fm-ink-muted)]">{t('export.summaryBeatmap')}</span>
              <span className="text-[var(--fm-ink)]">
                {ui.beatmapOpen ? `${t('export.on')} · ${ui.beatmapHeight}px` : t('export.off')}
              </span>
            </div>
            <div className="flex justify-between gap-1">
              <span className="text-[var(--fm-ink-muted)]">{t('export.summaryLyrics')}</span>
              <span className="text-[var(--fm-ink)]">
                {ui.lyricsOpen && bundle.lyrics.length > 0 ? t('export.on') : t('export.off')}
              </span>
            </div>
            <div className="flex justify-between gap-1">
              <span className="text-[var(--fm-ink-muted)]">{t('export.summaryLanguage')}</span>
              <span className="truncate text-[var(--fm-ink)]">{localeName}</span>
            </div>
          </div>
        </section>

        {/* Export Options */}
        <section className="space-y-2 border-t border-[var(--fm-hairline)] py-3">
          <div className="text-[10.5px] font-medium tracking-wider text-[var(--fm-ink-muted)] uppercase">
            {t('export.sectionOptions')}
          </div>

          <div className="flex min-h-[30px] items-center justify-between gap-2">
            <span className="text-[var(--fm-ink-secondary)]">{t('export.resolution')}</span>
            <SegmentedRadio
              name={t('export.resolution')}
              value={resolution}
              options={[
                { value: '1080p', label: t('export.res1080p') },
                { value: '4k', label: t('export.res4k') },
              ]}
              onChange={setResolution}
              disabled={submitting}
            />
          </div>

          {resolution === '1080p' && (
            <div className="space-y-1">
              <div className="flex min-h-[30px] items-center justify-between gap-2">
                <span className="text-[var(--fm-ink-secondary)]">{t('export.supersample')}</span>
                <SegmentedRadio
                  name={t('export.supersample')}
                  value={supersample ? 'on' : 'off'}
                  options={[
                    { value: 'off', label: t('export.supersampleOff') },
                    { value: 'on', label: t('export.supersampleOn') },
                  ]}
                  onChange={(v) => setSupersample(v === 'on')}
                  disabled={submitting}
                />
              </div>
              {supersample && (
                <div className="text-right text-[10.5px] leading-snug text-[var(--fm-ink-muted)]">
                  {t('export.supersampleHint')}
                </div>
              )}
            </div>
          )}

          <div className="flex min-h-[30px] items-center justify-between gap-2">
            <span className="text-[var(--fm-ink-secondary)]">{t('export.fps')}</span>
            <SegmentedRadio
              name={t('export.fps')}
              value={String(fps) as '30' | '60'}
              options={[
                { value: '30', label: t('export.fps30') },
                { value: '60', label: t('export.fps60') },
              ]}
              onChange={(v) => setFps(v === '30' ? 30 : 60)}
              disabled={submitting}
            />
          </div>

          {availableEncoders.length > 1 && (
            <div className="flex min-h-[30px] items-center justify-between gap-2">
              <span className="text-[var(--fm-ink-secondary)]">{t('export.encoder')}</span>
              {availableEncoders.length === 2 ? (
                <SegmentedRadio
                  name={t('export.encoder')}
                  value={encoder}
                  options={availableEncoders.map((enc) => ({
                    value: enc,
                    label: encoderLabel(enc),
                  }))}
                  onChange={setEncoder}
                  disabled={submitting}
                />
              ) : (
                <select
                  aria-label={t('export.encoder')}
                  value={encoder}
                  onChange={(e) => setEncoder(e.target.value as ExportEncoder)}
                  disabled={submitting}
                  className="cursor-pointer rounded border border-[var(--fm-hairline-strong)] bg-[var(--fm-paper)] px-2 py-1 text-[11px] text-[var(--fm-ink)]"
                >
                  {availableEncoders.map((enc) => (
                    <option key={enc} value={enc}>
                      {encoderLabel(enc)}
                    </option>
                  ))}
                </select>
              )}
            </div>
          )}

          {workerBudget && (
            <div className="flex min-h-[30px] items-center justify-between gap-2">
              <span className="text-[var(--fm-ink-secondary)]">{t('export.workers')}</span>
              <SegmentedRadio
                name={t('export.workers')}
                value={workersChoice}
                options={workerOptions}
                onChange={setWorkersChoice}
                disabled={submitting}
              />
            </div>
          )}

          {ui.scrollMode === 'scroll' && (
            <div className="flex min-h-[30px] items-center justify-between gap-2">
              <span className="shrink-0 text-[var(--fm-ink-secondary)]">
                {t('export.scrollFraming')}
              </span>
              <SegmentedRadio
                name={t('export.scrollFraming')}
                value={ui.scrollFraming}
                options={[
                  { value: 'overview', label: t('export.framingOverview') },
                  { value: 'directed', label: t('export.framingDirected') },
                ]}
                onChange={actions.setScrollFraming}
                disabled={submitting}
              />
            </div>
          )}

          <div className="space-y-1">
            <div className="flex min-h-[30px] items-center justify-between gap-2">
              <span className="shrink-0 text-[var(--fm-ink-secondary)]">{t('export.cards')}</span>
              <div className="flex items-center gap-3">
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--fm-ink)]">
                  <input
                    type="checkbox"
                    checked={includeTitleCard}
                    disabled={submitting}
                    onChange={(e) => setTitleCardOverride(e.target.checked)}
                    className="h-3.5 w-3.5 cursor-pointer accent-[var(--fm-accent)]"
                  />
                  <span>{t('export.cardsTitle')}</span>
                </label>
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--fm-ink)]">
                  <input
                    type="checkbox"
                    checked={includeOutroCard}
                    disabled={submitting}
                    onChange={(e) => setOutroCardOverride(e.target.checked)}
                    className="h-3.5 w-3.5 cursor-pointer accent-[var(--fm-accent)]"
                  />
                  <span>{t('export.cardsOutro')}</span>
                </label>
              </div>
            </div>
            {scopeMode === 'work' && (includeTitleCard || includeOutroCard) && (
              <div className="text-right text-[10.5px] leading-snug text-[var(--fm-ink-muted)]">
                {t('export.cardsWorkHint')}
              </div>
            )}
          </div>

          <div className="flex min-h-[30px] items-center justify-between gap-2">
            <span className="shrink-0 text-[var(--fm-ink-secondary)]">{t('export.scope')}</span>
            <SegmentedRadio
              name={t('export.scope')}
              value={scopeMode}
              options={[
                ...(canExportWork ? [{ value: 'work' as const, label: t('export.scopeWork') }] : []),
                { value: 'full' as const, label: t('export.scopeFull') },
                { value: 'measures' as const, label: t('export.scopeMeasures') },
                { value: 'preview' as const, label: t('export.scopePreview') },
              ]}
              onChange={(next) => {
                setScopeMode(next)
                if (next === 'preview') {
                  setPreviewStartSec(Number(controller.getFrame().timeSec.toFixed(2)))
                }
              }}
              disabled={submitting}
            />
          </div>

          {scopeMode === 'work' && (
            <div className="space-y-1.5 rounded border border-[var(--fm-hairline)] bg-[var(--fm-paper)] px-2.5 py-2 text-[11px]">
              {workPreflightLoading && !workPreflight ? (
                <div className="text-[var(--fm-ink-muted)]">{t('export.workChecking')}</div>
              ) : workPreflight ? (
                <>
                  <div className="font-medium text-[var(--fm-ink)]">
                    {t('export.workSummary', { count: workPreflight.movements.length })}
                  </div>
                  <div className="space-y-1">
                    {workPreflight.movements.map((m) => (
                      <div key={m.movementId} className="flex items-center justify-between gap-2 text-[10.5px]">
                        <span className="truncate text-[var(--fm-ink-secondary)]" title={m.title}>
                          {m.title}
                        </span>
                        {m.status === 'ready' ? (
                          <span className="font-mono-tabular shrink-0 text-[var(--fm-ink-muted)]">
                            {m.selectedLabel || m.selectedStem}
                            {m.durationSec ? ` · ${formatTime(m.durationSec)}` : ''}
                          </span>
                        ) : m.status === 'ambiguous' && m.candidates ? (
                          <select
                            aria-label={m.title}
                            value={selectedStemsByMovement[m.movementId] ?? ''}
                            onChange={(e) =>
                              setSelectedStemsByMovement((prev) => ({
                                ...prev,
                                [m.movementId]: e.target.value,
                              }))
                            }
                            className="max-w-[160px] cursor-pointer rounded border border-[var(--fm-hairline-strong)] bg-[var(--fm-paper-elevated)] px-1.5 py-0.5 text-[10.5px] text-[var(--fm-ink)]"
                          >
                            <option value="">{t('export.workSelectRecording')}</option>
                            {m.candidates.map((c) => {
                              const stem = getAudioStemFromFileName(c.fileName)
                              return (
                                <option key={stem} value={stem}>
                                  {c.label || stem}
                                </option>
                              )
                            })}
                          </select>
                        ) : (
                          <span className="shrink-0 text-[#9e432e]" title={m.reason}>
                            {m.reason}
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                  {workPreflight.hasFallback && (
                    <div className="text-[10.5px] text-[#7a5818]">
                      {t('export.workFallbackNotice')}
                    </div>
                  )}
                  {!workPreflight.ready && (
                    <div className="text-[10.5px] text-[#9e432e]">
                      {t('export.workBlockedHint')}
                    </div>
                  )}
                </>
              ) : null}
            </div>
          )}

          {scopeMode === 'measures' && (
            <div className="flex items-center justify-between gap-2 rounded border border-[var(--fm-hairline)] bg-[var(--fm-paper)] px-2.5 py-1.5 text-[11px]">
              <div className="flex items-center gap-1.5">
                <label className="text-[var(--fm-ink-muted)]" htmlFor="fm-exp-m1">
                  {t('export.measureFrom')}
                </label>
                <input
                  id="fm-exp-m1"
                  type="number"
                  min={minMeasure}
                  max={maxMeasure}
                  value={firstMeasure}
                  onChange={(e) => {
                    const n = Number.parseInt(e.target.value, 10)
                    if (!Number.isNaN(n)) setFirstMeasure(n)
                  }}
                  className="font-mono-tabular w-14 rounded border border-[var(--fm-hairline-strong)] bg-[var(--fm-paper-elevated)] px-1.5 py-0.5 text-center text-[11px]"
                />
                <label className="ml-1 text-[var(--fm-ink-muted)]" htmlFor="fm-exp-m2">
                  {t('export.measureTo')}
                </label>
                <input
                  id="fm-exp-m2"
                  type="number"
                  min={minMeasure}
                  max={maxMeasure}
                  value={lastMeasure}
                  onChange={(e) => {
                    const n = Number.parseInt(e.target.value, 10)
                    if (!Number.isNaN(n)) setLastMeasure(n)
                  }}
                  className="font-mono-tabular w-14 rounded border border-[var(--fm-hairline-strong)] bg-[var(--fm-paper-elevated)] px-1.5 py-0.5 text-center text-[11px]"
                />
              </div>
              <span className="font-mono-tabular text-[10.5px] text-[var(--fm-ink-muted)]">
                {t('export.measureBounds', { min: minMeasure, max: maxMeasure })}
              </span>
            </div>
          )}

          {scopeMode === 'preview' && (
            <div className="text-[11px] text-[var(--fm-ink-muted)]">
              {t('export.previewFrom', { time: formatTime(previewStartSec) })}
            </div>
          )}

          {/* Estimate / range error */}
          {scopeMode === 'work' && workPlanSummary ? (
            <div className="font-mono-tabular space-y-0.5 text-[11px] text-[var(--fm-ink-muted)]">
              <div>
                {t('export.estimateSummary', {
                  duration: formatTime(workPlanSummary.outputDurationSec),
                  frames: workPlanSummary.frameCount.toLocaleString(),
                })}
              </div>
              {etaEstimate && (
                <div className="text-[var(--fm-ink-secondary)]">
                  {t('export.estimateEta', {
                    eta: formatExportEtaRange(etaEstimate.minSec, etaEstimate.maxSec, locale),
                    workers: etaEstimate.effectiveWorkers,
                  })}
                </div>
              )}
            </div>
          ) : planEstimate ? (
            <div
              className={`font-mono-tabular space-y-0.5 text-[11px] ${
                planEstimate.ok ? 'text-[var(--fm-ink-muted)]' : 'text-[#9e432e]'
              }`}
            >
              <div>
                {planEstimate.ok
                  ? t('export.estimateSummary', {
                      duration: `${planEstimate.plan.outputDurationSec.toFixed(1)}s`,
                      frames: planEstimate.plan.frameCount.toLocaleString(),
                    })
                  : planEstimate.message}
              </div>
              {etaEstimate && (
                <div className="text-[var(--fm-ink-secondary)]">
                  {t('export.estimateEta', {
                    eta: formatExportEtaRange(etaEstimate.minSec, etaEstimate.maxSec, locale),
                    workers: etaEstimate.effectiveWorkers,
                  })}
                </div>
              )}
            </div>
          ) : null}

          {/* Contextual warnings */}
          {isAligning && activeRecording && (
            <AlignProgress
              recording={activeRecording}
              variant="banner"
              message={t('export.warnAligning')}
              onCancel={() => void actions.cancelAlignment(activeRecording.id)}
            />
          )}

          {isUnverified && (
            <div className="rounded border border-[#a87b2d]/50 bg-[var(--fm-paper)] px-2.5 py-2 text-[11px] text-[#7a5818]">
              <div>
                {t('export.warnUnverified', {
                  state: activeRecording?.syncState ?? 'estimated',
                })}
              </div>
              <label className="mt-1.5 flex cursor-pointer items-center gap-2 text-[var(--fm-ink)]">
                <input
                  type="checkbox"
                  checked={confirmUnverified}
                  onChange={(e) => setConfirmUnverified(e.target.checked)}
                  className="h-3.5 w-3.5 cursor-pointer accent-[var(--fm-accent)]"
                />
                <span>{t('export.confirmUnverified')}</span>
              </label>
            </div>
          )}

          {isSilent && (
            <div className="rounded border border-[var(--fm-hairline)] bg-[var(--fm-paper)] px-2.5 py-1.5 text-[11px] text-[var(--fm-ink-muted)]">
              {t('export.warnSilent')}
            </div>
          )}

          {submitError && (
            <div
              role="alert"
              className="rounded border border-[#c77b68]/60 bg-[var(--fm-paper)] px-2.5 py-1.5 text-[11px] text-[#9e432e]"
            >
              {submitError}
            </div>
          )}

          <button
            type="button"
            disabled={!canSubmit}
            onClick={() => void handleSubmit()}
            className="mt-1 w-full cursor-pointer rounded border border-[var(--fm-accent)] bg-[var(--fm-accent)] px-3 py-1.5 text-[12px] font-medium text-[var(--fm-paper-elevated)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {uploadStageText ?? t('export.startCta')}
          </button>
        </section>

        {/* Background Tasks */}
        <section className="border-t border-[var(--fm-hairline)] pt-3">
          <div className="mb-1 flex items-center justify-between">
            <span className="text-[10.5px] font-medium tracking-wider text-[var(--fm-ink-muted)] uppercase">
              {t('export.sectionTasks')}
            </span>
            {health?.output.displayDirectory && (
              <span
                className="font-mono-tabular max-w-[210px] truncate text-[10px] text-[var(--fm-ink-muted)]"
                title={health.output.displayDirectory}
              >
                {t('export.outputFolder', { dir: health.output.displayDirectory })}
              </span>
            )}
          </div>

          {jobs.length === 0 ? (
            <div className="py-2 text-[11px] text-[var(--fm-ink-muted)]">{t('export.noJobs')}</div>
          ) : (
            <div className="mt-2 space-y-2">
              {(() => {
                const activeJobs = jobs.filter((j) => isExportJobActive(j.status))
                const resumableJobs = jobs.filter(
                  (j) => !isExportJobActive(j.status) && Boolean(j.resumable)
                )
                const historyJobs = jobs
                  .filter((j) => !isExportJobActive(j.status) && !j.resumable)
                  .slice(0, 8)
                return [...activeJobs, ...resumableJobs, ...historyJobs]
              })().map((job) => {
                const isActive = isExportJobActive(job.status)
                const isJobBusy = Boolean(busyJobIds[job.id])

                return (
                  <div
                    key={job.id}
                    className="rounded border border-[var(--fm-hairline)] bg-[var(--fm-paper)] px-2.5 py-2 text-[11px]"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="truncate font-medium text-[var(--fm-ink)]">
                          {job.workTitle}
                        </div>
                        <div className="font-mono-tabular text-[10px] text-[var(--fm-ink-muted)]">
                          {job.resolution.toUpperCase()} · {job.fps}fps · {renderStatusLabel(job)}
                        </div>
                      </div>

                      {isActive && (
                        <button
                          type="button"
                          disabled={job.status === 'cancelling'}
                          onClick={() => void exportState.cancelJob(job.id)}
                          className="shrink-0 cursor-pointer rounded border border-[var(--fm-hairline-strong)] px-2 py-0.5 text-[10.5px] text-[var(--fm-ink-secondary)] hover:border-[#9e432e] hover:text-[#9e432e] disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          {job.status === 'cancelling' ? t('export.cancelling') : t('export.cancel')}
                        </button>
                      )}

                      {!isActive && job.resumable && (
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            disabled={isJobBusy}
                            onClick={() => void handleJobAction(job.id, exportState.resumeJob)}
                            className="inline-flex cursor-pointer items-center gap-1 rounded border border-[var(--fm-accent)] bg-[var(--fm-accent-soft)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--fm-accent)] hover:opacity-85 disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            <RotateCcw className="h-2.5 w-2.5" />
                            {t('export.resume')}
                          </button>
                          <button
                            type="button"
                            disabled={isJobBusy}
                            onClick={() => void handleJobAction(job.id, exportState.discardJob)}
                            className="inline-flex cursor-pointer items-center gap-1 rounded border border-[var(--fm-hairline-strong)] px-2 py-0.5 text-[10.5px] text-[var(--fm-ink-secondary)] hover:border-[#9e432e] hover:text-[#9e432e] disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            <Trash2 className="h-2.5 w-2.5" />
                            {t('export.discard')}
                          </button>
                        </div>
                      )}

                      {job.status === 'completed' && job.artifact && (
                        <div className="flex shrink-0 items-center gap-1">
                          {job.artifact.chaptersText && (
                            <button
                              type="button"
                              onClick={() => void handleCopyChapters(job.id, job.artifact!.chaptersText!)}
                              className="inline-flex cursor-pointer items-center gap-1 rounded border border-[var(--fm-hairline-strong)] bg-[var(--fm-paper-elevated)] px-2 py-0.5 text-[10.5px] text-[var(--fm-ink-secondary)] hover:border-[var(--fm-accent)] hover:text-[var(--fm-accent)]"
                            >
                              {copiedJobId === job.id ? (
                                <Check className="h-2.5 w-2.5" />
                              ) : (
                                <Copy className="h-2.5 w-2.5" />
                              )}
                              {copiedJobId === job.id
                                ? t('export.chaptersCopied')
                                : t('export.copyChapters')}
                            </button>
                          )}
                          {job.artifact.chaptersDownloadUrl && job.artifact.chaptersFilename && (
                            <a
                              href={job.artifact.chaptersDownloadUrl}
                              download={job.artifact.chaptersFilename}
                              className="inline-flex items-center rounded border border-[var(--fm-hairline-strong)] bg-[var(--fm-paper-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--fm-ink-secondary)] hover:border-[var(--fm-accent)] hover:text-[var(--fm-accent)]"
                              title={job.artifact.chaptersFilename}
                            >
                              {t('export.chaptersFile')}
                            </a>
                          )}
                          <a
                            href={job.artifact.downloadUrl}
                            download={job.artifact.filename}
                            className="inline-flex items-center gap-1 rounded border border-[var(--fm-accent)] bg-[var(--fm-accent-soft)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--fm-accent)] hover:opacity-85"
                          >
                            <Download className="h-2.5 w-2.5" />
                            {t('export.downloadMp4')}
                          </a>
                        </div>
                      )}
                    </div>

                    {isActive && (
                      <div className="mt-1.5">
                        {job.progress.totalMovements && job.progress.totalMovements > 1 && (
                          <div className="mb-1 truncate text-[10px] text-[var(--fm-ink-secondary)]">
                            {t('export.movementProgress', {
                              current: job.progress.currentMovementIndex ?? 1,
                              total: job.progress.totalMovements,
                            })}
                            {job.progress.currentMovementTitle
                              ? ` · ${job.progress.currentMovementTitle}`
                              : ''}
                          </div>
                        )}
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--fm-hairline)]">
                          <div
                            className="h-full bg-[var(--fm-accent)] transition-all duration-300"
                            style={{
                              width: `${Math.max(2, Math.min(100, job.progress.percentage))}%`,
                            }}
                          />
                        </div>
                        <div className="font-mono-tabular mt-1 flex flex-wrap items-center justify-between gap-2 text-[10px] text-[var(--fm-ink-muted)]">
                          <span>
                            {t('export.framesProgress', {
                              captured: job.progress.capturedFrames.toLocaleString(),
                              total: job.progress.totalFrames.toLocaleString(),
                            })}
                            {job.progress.currentMeasure !== undefined
                              ? ` · m.${job.progress.currentMeasure}`
                              : ''}
                          </span>
                          <span>
                            {job.progress.renderedFps ? `${job.progress.renderedFps} fps` : ''}
                            {job.progress.etaSec !== undefined && job.progress.renderedFps
                              ? ` · ${t('export.eta', { eta: formatEta(job.progress.etaSec) })}`
                              : ''}
                          </span>
                        </div>
                        {job.progress.chunks && job.progress.chunks.total > 1 && (
                          <div className="font-mono-tabular mt-0.5 text-[10px] text-[var(--fm-ink-muted)]">
                            {t('export.chunksProgress', {
                              completed: job.progress.chunks.completed,
                              total: job.progress.chunks.total,
                              workers: job.progress.chunks.activeWorkers,
                            })}
                          </div>
                        )}
                      </div>
                    )}

                    {!isActive &&
                      job.resumable &&
                      job.checkpointBytes !== undefined &&
                      job.checkpointBytes > 0 && (
                        <div className="font-mono-tabular mt-1 text-[10px] text-[var(--fm-ink-muted)]">
                          {t('export.checkpointCached', {
                            size: formatBytes(job.checkpointBytes),
                          })}
                        </div>
                      )}

                    {job.status === 'completed' && job.artifact && (
                      <div className="mt-1 space-y-1">
                        <div className="font-mono-tabular truncate text-[10px] text-[var(--fm-ink-muted)]">
                          {job.artifact.filename} ·{' '}
                          {t('export.sizeMb', {
                            mb: (job.artifact.bytes / (1024 * 1024)).toFixed(1),
                          })}
                        </div>
                        {job.artifact.chaptersText && (
                          <pre className="font-mono-tabular max-h-[84px] overflow-y-auto whitespace-pre-wrap rounded border border-[var(--fm-hairline)] bg-[var(--fm-paper-elevated)] px-2 py-1 text-[10px] leading-snug text-[var(--fm-ink-secondary)]">
                            {job.artifact.chaptersText}
                          </pre>
                        )}
                        {job.artifact.chapterWarnings && job.artifact.chapterWarnings.length > 0 && (
                          <div className="text-[10px] leading-snug text-[#7a5818]">
                            {job.artifact.chapterWarnings.join(' ')}
                          </div>
                        )}
                      </div>
                    )}

                    {job.error && (
                      <div className="mt-1 text-[10.5px] text-[#9e432e]">{job.error.message}</div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  )
}
