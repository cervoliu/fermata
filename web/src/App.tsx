import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlignmentInputBinding,
  AlignmentPoint,
  AlignmentProgressUpdate,
  AlignmentSyncState,
  AlignmentTarget,
  AppUIState,
  BEATMAP_HEIGHT_DEFAULT,
  BEATMAP_HEIGHT_MAX,
  BEATMAP_HEIGHT_MIN,
  BeatMapColorBy,
  COMMENTARY_AUTOHIDE_DEFAULT,
  COMMENTARY_AUTOHIDE_SEC_MAX,
  COMMENTARY_AUTOHIDE_SEC_MIN,
  DiscoveredWorkRecording,
  MeasureSegment,
  MeterSpec,
  MovementBundle,
  RecordingSlot,
  ScoreShellBridge,
  ScrollFramingMode,
  WorkAudioRef,
  WorkCatalogEntry,
} from './core/types'
import {
  perfTickToScorePosition,
  scoreTickToPerfTick,
} from './core/performanceTimeline'
import { extractMusicXmlFromMxlBuffer } from './core/fullScoreNormalizer'
import {
  cancelAlignment as cancelAlignmentJob,
  cancelAlignmentRequest,
  detachAlignment,
  detachAlignmentRequest,
  fetchAlignmentJobStatus,
  resetAlignmentOverride,
  resolveAlignment,
  resolveWorkAudioAlignment,
  saveAlignmentOverride,
  type ResolveAlignmentResult,
} from './core/alignClient'
import {
  applyLocaleOverlay,
  fetchDiscoveredWorkRecordings,
  loadLocaleOverlays,
  loadMovementBundle,
  normalizeAlignmentPoints,
} from './core/workLoader'
import { PlaybackController } from './core/playbackController'
import { FermataActions, FermataContext } from './core/context'
import {
  barBeatToTick,
  hasPickupMeasure,
  measureTicks,
  meterAtMeasure,
  meterSpecKey,
  minMeasureOf,
  pickupTicks,
  rescaleAlignmentToDuration,
  tickToTime,
  totalMovementTicks,
  upsertAlignmentPin,
} from './core/tickMapper'
import { formatKeySignature, parseMusicXmlMetadata } from './core/musicXmlParser'
import { useLocale } from './i18n/context'
import type { MovementLocaleOverlay, WorkLocaleOverlay } from './i18n/types'
import { FermataMark } from './layout/FermataMark'
import { FermataShell } from './layout/FermataShell'

function readInitialWorkTarget(): { baseUrl: string; movementId: string } | null {
  try {
    const params = new URLSearchParams(window.location.search)
    const w = params.get('work')
    const m = params.get('mvt')
    if (w && /^[a-z0-9_-]{1,64}$/i.test(w) && m && /^[a-z0-9_-]{1,64}$/i.test(m)) {
      return { baseUrl: `/works/${w}`, movementId: m }
    }
  } catch {
    // ignore
  }
  return null
}

function readStoredNum(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = window.localStorage.getItem(key)
    if (raw === null) return fallback
    const val = Number(raw)
    if (Number.isFinite(val)) return Math.max(min, Math.min(max, val))
  } catch {
    // Restricted storage
  }
  return fallback
}

function writeStoredNum(key: string, val: number): void {
  try {
    window.localStorage.setItem(key, String(val))
  } catch {
    // Restricted storage
  }
}

function readStoredScrollMode(): 'scroll' | 'paged' {
  try {
    const raw = window.localStorage.getItem('fermata.scrollMode')
    if (raw === 'paged' || raw === 'scroll') return raw
  } catch {
    // Restricted storage
  }
  return 'scroll'
}

function writeStoredScrollMode(mode: 'scroll' | 'paged'): void {
  try {
    window.localStorage.setItem('fermata.scrollMode', mode)
  } catch {
    // Restricted storage
  }
}

function readStoredScrollFraming(): ScrollFramingMode {
  try {
    const raw = window.localStorage.getItem('fermata.scrollFraming')
    if (raw === 'overview' || raw === 'directed') {
      return raw
    }
  } catch {
    // Restricted storage
  }
  return 'directed'
}

function writeStoredScrollFraming(framing: ScrollFramingMode): void {
  try {
    window.localStorage.setItem('fermata.scrollFraming', framing)
  } catch {
    // Restricted storage
  }
}

function readStoredOverviewStaffPx(): number | null {
  try {
    const raw = window.localStorage.getItem('fermata.overviewStaffPx')
    if (!raw || raw === 'fit') return null
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed >= 12 && parsed <= 48) {
      return Math.round(parsed)
    }
  } catch {
    // Restricted storage
  }
  return null
}

function writeStoredOverviewStaffPx(px: number | null): void {
  try {
    window.localStorage.setItem('fermata.overviewStaffPx', px === null ? 'fit' : String(Math.round(px)))
  } catch {
    // Restricted storage
  }
}

function readStoredBeatmapColorBy(): BeatMapColorBy {
  try {
    const raw = window.localStorage.getItem('fermata.beatmapColorBy')
    if (raw === 'family' || raw === 'motif') return raw
  } catch {
    // Restricted storage
  }
  return 'family'
}

function writeStoredBeatmapColorBy(mode: BeatMapColorBy): void {
  try {
    window.localStorage.setItem('fermata.beatmapColorBy', mode)
  } catch {
    // Restricted storage
  }
}

function readStoredCommentaryAutoHide(): boolean {
  try {
    const raw = window.localStorage.getItem('fermata.commentaryAutoHide')
    if (raw === 'true') return true
    if (raw === 'false') return false
  } catch {
    // Restricted storage
  }
  return COMMENTARY_AUTOHIDE_DEFAULT
}

function writeStoredCommentaryAutoHide(enabled: boolean): void {
  try {
    window.localStorage.setItem('fermata.commentaryAutoHide', enabled ? 'true' : 'false')
  } catch {
    // Restricted storage
  }
}

function readStoredCommentaryAutoHideSec(): number | null {
  try {
    const raw = window.localStorage.getItem('fermata.commentaryAutoHideSec')
    if (!raw || raw === 'auto') return null
    const parsed = Number(raw)
    if (
      Number.isFinite(parsed) &&
      parsed >= COMMENTARY_AUTOHIDE_SEC_MIN &&
      parsed <= COMMENTARY_AUTOHIDE_SEC_MAX
    ) {
      return Math.round(parsed)
    }
  } catch {
    // Restricted storage
  }
  return null
}

function writeStoredCommentaryAutoHideSec(sec: number | null): void {
  try {
    window.localStorage.setItem(
      'fermata.commentaryAutoHideSec',
      sec === null ? 'auto' : String(Math.round(sec))
    )
  } catch {
    // Restricted storage
  }
}

async function extractMusicXmlText(file: File, missingMsg: string): Promise<string> {
  const lower = file.name.toLowerCase()
  if (!lower.endsWith('.mxl')) {
    return await file.text()
  }
  const buf = new Uint8Array(await file.arrayBuffer())
  return extractMusicXmlFromMxlBuffer(buf, missingMsg)
}

function probeAudioDuration(
  objectUrl: string,
  durationErr: string,
  decodeErr: string
): Promise<number> {
  return new Promise((resolve, reject) => {
    const a = new Audio()
    a.preload = 'metadata'
    const cleanup = () => {
      a.onloadedmetadata = null
      a.onerror = null
      a.removeAttribute('src')
      a.load()
    }
    a.onloadedmetadata = () => {
      const dur = a.duration
      cleanup()
      if (Number.isFinite(dur) && dur > 0) {
        resolve(dur)
      } else {
        reject(new Error(durationErr))
      }
    }
    a.onerror = () => {
      cleanup()
      reject(new Error(decodeErr))
    }
    a.src = objectUrl
  })
}

export const App: React.FC = () => {
  const { locale, t } = useLocale()
  const [catalog, setCatalog] = useState<WorkCatalogEntry[]>([])
  const [catalogLoaded, setCatalogLoaded] = useState(false)
  const [workTarget, setWorkTarget] = useState<{ baseUrl: string; movementId: string } | null>(() =>
    readInitialWorkTarget()
  )
  const [workReloadNonce, setWorkReloadNonce] = useState(0)
  const [baseBundle, setBaseBundle] = useState<MovementBundle | null>(null)
  const [scoreBridge, setScoreBridge] = useState<ScoreShellBridge | null>(null)
  const [overlays, setOverlays] = useState<{
    key: string
    work: WorkLocaleOverlay | null
    movement: MovementLocaleOverlay | null
  }>({ key: '', work: null, movement: null })
  const [loadError, setLoadError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [emptyDragOver, setEmptyDragOver] = useState(false)
  const emptyFileInputRef = useRef<HTMLInputElement | null>(null)

  const controllerRef = useRef<PlaybackController | null>(null)
  const mountedRef = useRef(true)
  const objectUrlsRef = useRef<string[]>([])
  const alignAbortRef = useRef<Map<string, AbortController>>(new Map())
  const alignRunMetaRef = useRef<
    Map<
      string,
      {
        clientId: string
        requestId: string
        jobId?: string
        meter: MeterSpec
        expectedScoreGen: number
        startEditRev: number
        workAudioRef?: WorkAudioRef
        isCanonicalWorkAlign: boolean
        prevSnapshot: {
          scoreGen: number
          syncState?: AlignmentSyncState
          syncError?: string
          warning?: string
          canRealign?: boolean
        } | null
      }
    >
  >(new Map())
  const overrideTimerRef = useRef<Map<string, number>>(new Map())
  const pendingOverrideFlushRef = useRef<Map<string, () => void>>(new Map())
  const overrideChainRef = useRef<Map<string, Promise<void>>>(new Map())
  const editRevRef = useRef<Map<string, number>>(new Map())
  const isCanonicalScoreRef = useRef<boolean>(true)
  const scoreGenRef = useRef<number>(0)
  const baseBundleRef = useRef<MovementBundle | null>(null)
  const uiRef = useRef<AppUIState | null>(null)
  const tRef = useRef(t)
  const [ui, setUi] = useState<AppUIState | null>(null)

  baseBundleRef.current = baseBundle
  uiRef.current = ui
  tRef.current = t

  useEffect(() => {
    if (ui) {
      writeStoredScrollMode(ui.scrollMode)
    }
  }, [ui?.scrollMode])

  useEffect(() => {
    if (ui) {
      writeStoredScrollFraming(ui.scrollFraming)
    }
  }, [ui?.scrollFraming])

  useEffect(() => {
    if (ui) {
      writeStoredOverviewStaffPx(ui.overviewStaffPx)
    }
  }, [ui?.overviewStaffPx])

  // Fetch work catalog from local external/bundled works service (falls back silently on static builds)
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const res = await fetch('/api/works', { cache: 'no-store' })
        if (!res.ok || cancelled) return
        const data = (await res.json()) as { works?: WorkCatalogEntry[] }
        if (!cancelled && Array.isArray(data.works)) {
          setCatalog(data.works)
          setWorkTarget((prev) => {
            if (prev) return prev
            const first = data.works?.[0]
            const firstMvt = first?.movements?.[0]
            return first && firstMvt
              ? { baseUrl: first.baseUrl, movementId: firstMvt.id }
              : null
          })
        }
      } catch {
        // Static build without /api/works
      } finally {
        if (!cancelled) setCatalogLoaded(true)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  type AlignAudioSource =
    | { kind: 'file'; file: File }
    | { kind: 'work-audio'; workAudioRef: WorkAudioRef; audioSha256?: string }

  const alignmentTargetKey = (target: AlignmentTarget): string =>
    target.kind === 'work'
      ? `work:${target.ref.workId}:${target.ref.movementId}:${target.ref.fileName}`
      : `cache:${target.cacheKey}`

  const resolveAlignSource = (rec: RecordingSlot): AlignAudioSource | null => {
    if (rec.isDemoClock) return null
    if (rec.sourceFile) return { kind: 'file', file: rec.sourceFile }
    if (rec.workAudioRef) {
      return {
        kind: 'work-audio',
        workAudioRef: rec.workAudioRef,
        audioSha256: rec.audioSha256,
      }
    }
    return null
  }

  const enqueueOverrideOp = (opKey: string, op: () => Promise<void>) => {
    const prev = overrideChainRef.current.get(opKey) ?? Promise.resolve()
    const next = prev
      .catch(() => undefined)
      .then(op)
      .finally(() => {
        if (overrideChainRef.current.get(opKey) === next) {
          overrideChainRef.current.delete(opKey)
        }
      })
    overrideChainRef.current.set(opKey, next)
    return next
  }

  const flushPendingOverrideSaves = () => {
    const flushers = Array.from(pendingOverrideFlushRef.current.values())
    pendingOverrideFlushRef.current.clear()
    for (const timer of overrideTimerRef.current.values()) {
      window.clearTimeout(timer)
    }
    overrideTimerRef.current.clear()
    for (const flush of flushers) {
      flush()
    }
  }

  const patchRecording = (recordingId: string, patch: Partial<RecordingSlot>) => {
    setUi((prev) => {
      if (!prev) return prev
      return {
        ...prev,
        recordings: prev.recordings.map((rec) =>
          rec.id === recordingId ? { ...rec, ...patch } : rec
        ),
      }
    })
  }

  const scheduleOverrideSave = (
    recordingId: string,
    target: AlignmentTarget,
    expectedScoreGen: number,
    points: AlignmentPoint[],
    globalDelayMs: number,
    segments?: readonly MeasureSegment[] | null
  ) => {
    const opKey = alignmentTargetKey(target)
    const prevTimer = overrideTimerRef.current.get(opKey)
    if (prevTimer !== undefined) {
      window.clearTimeout(prevTimer)
    }
    const flush = () => {
      overrideTimerRef.current.delete(opKey)
      pendingOverrideFlushRef.current.delete(opKey)
      void enqueueOverrideOp(opKey, async () => {
        const ok = await saveAlignmentOverride(target, points, globalDelayMs, segments)
        if (!ok) {
          if (mountedRef.current) {
            setNotice(
              'Could not persist calibration override locally (still active in this session).'
            )
          }
          if (mountedRef.current && scoreGenRef.current === expectedScoreGen) {
            patchRecording(recordingId, { syncError: 'Override save failed' })
          }
        }
      })
    }
    pendingOverrideFlushRef.current.set(opKey, flush)
    const timer = window.setTimeout(flush, 500)
    overrideTimerRef.current.set(opKey, timer)
  }

  const CLEAR_SYNC_PROGRESS: Partial<RecordingSlot> = {
    syncStage: undefined,
    syncStageId: undefined,
    syncProgress: undefined,
    syncDetail: undefined,
    syncStartedAt: undefined,
    syncElapsedMs: undefined,
    syncAudioDurationSec: undefined,
    syncQueuePosition: undefined,
  }

  const makeAlignToken = (prefix: string): string => {
    const rand =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID().replace(/-/g, '')
        : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
    return `${prefix}_${rand}`
  }

  const restoreCancelledRecording = (
    recordingId: string,
    prevSnapshot: {
      scoreGen: number
      syncState?: AlignmentSyncState
      syncError?: string
      warning?: string
      canRealign?: boolean
    } | null
  ) => {
    const snapshotMatchesScore =
      prevSnapshot !== null && prevSnapshot.scoreGen === scoreGenRef.current
    setUi((prev) => {
      if (!prev) return prev
      return {
        ...prev,
        recordings: prev.recordings.map((rec) => {
          if (rec.id !== recordingId) return rec
          const hadValidAlignment =
            snapshotMatchesScore &&
            Boolean(rec.alignmentTarget) &&
            (prevSnapshot?.syncState === 'bundled' ||
              prevSnapshot?.syncState === 'synced' ||
              prevSnapshot?.syncState === 'reviewed')
          if (hadValidAlignment && prevSnapshot?.syncState) {
            return {
              ...rec,
              ...CLEAR_SYNC_PROGRESS,
              syncState: prevSnapshot.syncState,
              syncCancelled: undefined,
              syncError: undefined,
            }
          }
          if (snapshotMatchesScore && prevSnapshot?.canRealign && prevSnapshot.syncState === 'failed') {
            return {
              ...rec,
              ...CLEAR_SYNC_PROGRESS,
              syncState: 'failed',
              syncCancelled: undefined,
              syncError: prevSnapshot.syncError,
              warning: prevSnapshot.warning,
              canRealign: true,
            }
          }
          if (rec.alignmentTarget) {
            return {
              ...rec,
              ...CLEAR_SYNC_PROGRESS,
              syncState: rec.hasOverride
                ? 'reviewed'
                : rec.alignmentTarget.kind === 'work'
                  ? 'bundled'
                  : 'synced',
              syncCancelled: undefined,
              syncError: undefined,
            }
          }
          return {
            ...rec,
            ...CLEAR_SYNC_PROGRESS,
            syncState: 'estimated',
            syncCancelled: true,
            syncError: undefined,
          }
        }),
      }
    })
  }

  const applyCompletedAlignment = (
    recordingId: string,
    result: ResolveAlignmentResult,
    meter: MeterSpec,
    expectedScoreGen: number,
    startEditRev: number
  ) => {
    if (!result.alignment) return
    const currentRec = uiRef.current?.recordings.find((r) => r.id === recordingId)
    if (!currentRec) return

    // Preserve manual calibration or JSON import made while cache auto-alignment was running
    const currentEditRev = editRevRef.current.get(recordingId) ?? 0
    if (currentEditRev !== startEditRev) {
      patchRecording(recordingId, {
        ...CLEAR_SYNC_PROGRESS,
        alignmentTarget: result.alignmentTarget,
        hasOverride: true,
        scoreSha256: result.scoreSha256,
        audioSha256: result.audioSha256 ?? currentRec.audioSha256,
        syncState: 'reviewed',
        syncCancelled: undefined,
        syncError: undefined,
      })
      if (result.alignmentTarget) {
        scheduleOverrideSave(
          recordingId,
          result.alignmentTarget,
          expectedScoreGen,
          currentRec.alignment,
          currentRec.globalDelayMs,
          currentRec.segments ?? null
        )
      }
      return
    }

    const resolvedDurationSec =
      Number.isFinite(result.alignment.durationSec) && result.alignment.durationSec > 0
        ? result.alignment.durationSec
        : currentRec.durationSec

    const normalized = normalizeAlignmentPoints(
      result.alignment.points,
      meter,
      resolvedDurationSec,
      undefined,
      result.alignment.segments
    )
    if (normalized.length < 2) {
      patchRecording(recordingId, {
        ...CLEAR_SYNC_PROGRESS,
        syncState: 'failed',
        syncCancelled: undefined,
        syncError: 'Alignment produced fewer than 2 valid anchor points',
      })
      return
    }

    const nextDelay = result.alignment.globalDelayMs ?? 0
    const nextSegments = result.alignment.segments
    const hasOverride = Boolean(result.hasOverride)
    const nextState: AlignmentSyncState = hasOverride
      ? 'reviewed'
      : result.alignmentTarget?.kind === 'work'
        ? 'bundled'
        : 'synced'

    editRevRef.current.set(recordingId, (editRevRef.current.get(recordingId) ?? 0) + 1)
    const activeCtrl = controllerRef.current
    if (activeCtrl && uiRef.current?.activeRecordingId === recordingId) {
      activeCtrl.updateAlignment(normalized, nextDelay, nextSegments ?? null)
    }

    setUi((prev) => {
      if (!prev) return prev
      const isActive = prev.activeRecordingId === recordingId
      return {
        ...prev,
        globalDelayMs: isActive ? nextDelay : prev.globalDelayMs,
        recordings: prev.recordings.map((rec) =>
          rec.id === recordingId
            ? {
                ...rec,
                ...CLEAR_SYNC_PROGRESS,
                durationSec: resolvedDurationSec,
                alignment: normalized,
                segments: nextSegments,
                globalDelayMs: nextDelay,
                inputBinding: result.alignment?.inputBinding,
                alignmentTarget: result.alignmentTarget,
                hasOverride,
                warning: undefined,
                canRealign: undefined,
                scoreSha256: result.scoreSha256,
                audioSha256: result.audioSha256 ?? rec.audioSha256,
                syncState: nextState,
                syncCancelled: undefined,
                syncError: undefined,
              }
            : rec
        ),
      }
    })
  }

  const runAutoAlign = async (
    recordingId: string,
    source: AlignAudioSource,
    musicXml: string,
    meter: MeterSpec,
    label: string,
    expectedScoreGen: number,
    bundleIds?: { workId: string; movementId: string },
    opts?: {
      replaceExisting?: boolean
      prevStateOverride?: {
        syncState?: AlignmentSyncState
        syncError?: string
        warning?: string
        canRealign?: boolean
      }
    }
  ) => {
    const prevAc = alignAbortRef.current.get(recordingId)
    if (prevAc) prevAc.abort()
    const prevMeta = alignRunMetaRef.current.get(recordingId)
    if (prevMeta) {
      alignRunMetaRef.current.delete(recordingId)
      if (prevMeta.jobId) {
        void cancelAlignmentJob(prevMeta.jobId, { clientId: prevMeta.clientId })
      } else {
        void cancelAlignmentRequest(prevMeta.requestId, { clientId: prevMeta.clientId })
      }
    }
    const ac = new AbortController()
    alignAbortRef.current.set(recordingId, ac)

    const existingRec = uiRef.current?.recordings.find((r) => r.id === recordingId)
    const prevSnapshot = opts?.prevStateOverride
      ? { scoreGen: expectedScoreGen, ...opts.prevStateOverride }
      : existingRec && existingRec.syncState !== 'aligning'
        ? {
            scoreGen: expectedScoreGen,
            syncState: existingRec.syncState,
            syncError: existingRec.syncError,
            warning: existingRec.warning,
            canRealign: existingRec.canRealign,
          }
        : prevMeta?.prevSnapshot?.scoreGen === expectedScoreGen
          ? prevMeta.prevSnapshot
          : null

    const startEditRev = editRevRef.current.get(recordingId) ?? 0
    const isCanonicalWorkAlign =
      source.kind === 'work-audio' &&
      isCanonicalScoreRef.current &&
      Boolean(bundleIds) &&
      source.workAudioRef.workId === bundleIds?.workId &&
      source.workAudioRef.movementId === bundleIds?.movementId

    const clientId = makeAlignToken('cli')
    const requestId = makeAlignToken('req')
    const runMeta = {
      clientId,
      requestId,
      jobId: undefined as string | undefined,
      meter,
      expectedScoreGen,
      startEditRev,
      workAudioRef: source.kind === 'work-audio' ? source.workAudioRef : undefined,
      isCanonicalWorkAlign,
      prevSnapshot,
    }
    alignRunMetaRef.current.set(recordingId, runMeta)

    const localStartAt = Date.now()
    let maxProgress = 0

    patchRecording(recordingId, {
      ...CLEAR_SYNC_PROGRESS,
      syncState: 'aligning',
      syncStageId: 'checking',
      syncStage: 'Checking alignment…',
      syncProgress: 0,
      syncStartedAt: localStartAt,
      syncElapsedMs: 0,
      syncCancelled: undefined,
      syncError: undefined,
    })

    try {
      const onJobId = (jobId: string) => {
        if (!mountedRef.current || ac.signal.aborted) {
          if (ac.signal.reason === 'detach' || !mountedRef.current) {
            void detachAlignment(jobId, clientId)
          } else {
            void cancelAlignmentJob(jobId, { clientId })
          }
          return
        }
        if (alignAbortRef.current.get(recordingId) === ac) {
          runMeta.jobId = jobId
        }
      }
      const onProgress = (update: AlignmentProgressUpdate) => {
        if (!mountedRef.current || ac.signal.aborted) return
        if (scoreGenRef.current !== expectedScoreGen) return
        if (typeof update.progress === 'number' && Number.isFinite(update.progress)) {
          maxProgress = Math.max(maxProgress, Math.min(0.99, Math.max(0, update.progress)))
        }
        const now = Date.now()
        const anchoredStart =
          update.startedAt !== undefined
            ? update.startedAt
            : update.elapsedMs !== undefined
              ? now - update.elapsedMs
              : undefined
        patchRecording(recordingId, {
          ...(update.stageId ? { syncStageId: update.stageId } : {}),
          ...(update.stage ? { syncStage: update.stage } : {}),
          syncProgress: maxProgress,
          ...(update.detail !== undefined ? { syncDetail: update.detail } : {}),
          ...(anchoredStart !== undefined ? { syncStartedAt: anchoredStart } : {}),
          ...(update.elapsedMs !== undefined ? { syncElapsedMs: update.elapsedMs } : {}),
          ...(update.audioDurationSec !== undefined
            ? { syncAudioDurationSec: update.audioDurationSec }
            : {}),
          syncQueuePosition:
            update.stageId === 'queued' ? update.queuePosition : undefined,
        })
      }

      const result =
        source.kind === 'file'
          ? await resolveAlignment({
              musicXml,
              audioFile: source.file,
              label,
              workId: isCanonicalScoreRef.current ? bundleIds?.workId : undefined,
              movementId: isCanonicalScoreRef.current ? bundleIds?.movementId : undefined,
              clientId,
              requestId,
              signal: ac.signal,
              onJobId,
              onProgress,
            })
          : await resolveWorkAudioAlignment({
              workAudioRef: source.workAudioRef,
              scoreSource: isCanonicalWorkAlign ? 'canonical' : 'imported',
              musicXml: isCanonicalWorkAlign ? undefined : musicXml,
              audioSha256: source.audioSha256,
              label,
              replaceExisting: isCanonicalWorkAlign ? Boolean(opts?.replaceExisting) : false,
              clientId,
              requestId,
              signal: ac.signal,
              onJobId,
              onProgress,
            })

      if (!mountedRef.current || ac.signal.aborted) return
      if (scoreGenRef.current !== expectedScoreGen) return

      if (result.status === 'cancelled') {
        restoreCancelledRecording(recordingId, runMeta.prevSnapshot)
        return
      }

      if (result.status === 'unavailable') {
        patchRecording(recordingId, {
          ...CLEAR_SYNC_PROGRESS,
          syncState: 'estimated',
          syncCancelled: undefined,
        })
        return
      }

      if (result.status === 'done' && result.alignment) {
        applyCompletedAlignment(recordingId, result, meter, expectedScoreGen, startEditRev)
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return
      if (!mountedRef.current || ac.signal.aborted) return
      if (scoreGenRef.current !== expectedScoreGen) return
      patchRecording(recordingId, {
        ...CLEAR_SYNC_PROGRESS,
        syncState: 'failed',
        syncCancelled: undefined,
        syncError: err instanceof Error ? err.message : String(err),
      })
    } finally {
      if (alignAbortRef.current.get(recordingId) === ac) {
        alignAbortRef.current.delete(recordingId)
        alignRunMetaRef.current.delete(recordingId)
      }
    }
  }

  const createWorkRecordingSlot = (
    rec: DiscoveredWorkRecording,
    loaded: MovementBundle
  ): RecordingSlot => {
    const ref: WorkAudioRef = {
      workId: loaded.work.workId,
      movementId: loaded.movementId,
      fileName: rec.fileName,
    }
    const id = `work:${ref.workId}:${ref.movementId}:${encodeURIComponent(ref.fileName)}`

    if (rec.alignment && rec.baseSha256) {
      try {
        const normalized = normalizeAlignmentPoints(
          rec.alignment.points,
          loaded.meter,
          rec.alignment.durationSec,
          undefined,
          rec.alignment.segments
        )
        if (normalized.length >= 2) {
          const hasOverride = Boolean(rec.hasOverride)
          return {
            id,
            label: rec.alignment.label || rec.label,
            fileName: rec.fileName,
            objectUrl: rec.audioUrl,
            workAudioRef: ref,
            alignmentTarget: { kind: 'work', ref, baseSha256: rec.baseSha256 },
            hasOverride,
            ...(rec.warning ? { warning: rec.warning } : {}),
            audioSha256: rec.audioSha256,
            durationSec: rec.alignment.durationSec,
            alignment: normalized,
            ...(rec.alignment.segments ? { segments: rec.alignment.segments } : {}),
            globalDelayMs: rec.alignment.globalDelayMs ?? 0,
            isDemoClock: false,
            inputBinding: rec.alignment.inputBinding,
            syncState: hasOverride ? 'reviewed' : 'bundled',
          }
        }
      } catch {
        // Fall through to estimated slot if meter invariants fail
      }
    }

    if (rec.warning && rec.canRealign) {
      return {
        id,
        label: rec.label,
        fileName: rec.fileName,
        objectUrl: rec.audioUrl,
        workAudioRef: ref,
        warning: rec.warning,
        canRealign: true,
        audioSha256: rec.audioSha256,
        durationSec: loaded.defaultAlignment.durationSec,
        alignment: loaded.defaultAlignment.points,
        ...(loaded.defaultAlignment.segments ? { segments: loaded.defaultAlignment.segments } : {}),
        globalDelayMs: 0,
        isDemoClock: false,
        syncState: 'failed',
        syncError: rec.warning,
      }
    }

    return {
      id,
      label: rec.label,
      fileName: rec.fileName,
      objectUrl: rec.audioUrl,
      workAudioRef: ref,
      ...(rec.warning ? { warning: rec.warning } : {}),
      audioSha256: rec.audioSha256,
      durationSec: loaded.defaultAlignment.durationSec,
      alignment: loaded.defaultAlignment.points,
      ...(loaded.defaultAlignment.segments ? { segments: loaded.defaultAlignment.segments } : {}),
      globalDelayMs: 0,
      isDemoClock: false,
      syncState: 'estimated',
    }
  }

  // Load canonical English work bundle whenever target work/movement changes
  useEffect(() => {
    mountedRef.current = true
    let cancelled = false
    if (workTarget) {
      scoreGenRef.current += 1
      const expectedScoreGen = scoreGenRef.current
      isCanonicalScoreRef.current = true
      setLoadError(null)
      setNotice(null)

      void (async () => {
      try {
        const loaded = await loadMovementBundle(workTarget.baseUrl, workTarget.movementId)
        if (cancelled) return

        // Wait for any flushed calibration saves/resets from prior navigation before discovering
        if (overrideChainRef.current.size > 0) {
          await Promise.allSettled(Array.from(overrideChainRef.current.values()))
        }
        if (cancelled) return

        const { recordings: discovered, warnings } = await fetchDiscoveredWorkRecordings(
          loaded.work.workId,
          loaded.movementId
        )
        if (cancelled) return

        const demoSlot: RecordingSlot = {
          id: `demo:${loaded.defaultAlignment.recordingId}`,
          label: loaded.defaultAlignment.label,
          durationSec: loaded.defaultAlignment.durationSec,
          alignment: loaded.defaultAlignment.points,
          ...(loaded.defaultAlignment.segments ? { segments: loaded.defaultAlignment.segments } : {}),
          globalDelayMs: loaded.defaultAlignment.globalDelayMs ?? 0,
          isDemoClock: true,
          inputBinding: loaded.defaultAlignment.inputBinding,
          syncState: 'bundled',
        }

        const workSlots = discovered.map((rec) => createWorkRecordingSlot(rec, loaded))
        const allRecordings = [...workSlots, demoSlot]
        const initialSlot =
          workSlots.find((s) => s.alignmentTarget?.kind === 'work') ??
          workSlots.find((s) => !s.warning) ??
          workSlots.find((s) => s.canRealign) ??
          demoSlot

        controllerRef.current?.dispose()
        const ctrl = new PlaybackController(loaded.meter, initialSlot)
        controllerRef.current = ctrl

        setBaseBundle(loaded)
        if (warnings.length > 0) {
          setNotice(warnings[0])
        } else if (initialSlot.warning) {
          setNotice(initialSlot.warning)
        }
        setUi({
          mode: 'workbench',
          scrollMode: readStoredScrollMode(),
          scrollFraming: readStoredScrollFraming(),
          overviewStaffPx: readStoredOverviewStaffPx(),
          scoreEditionByMode: { scroll: 'full', paged: 'full' },
          commentaryLevel: 'beginner',
          commentaryAutoHide: readStoredCommentaryAutoHide(),
          commentaryAutoHideSec: readStoredCommentaryAutoHideSec(),
          activeMotifId: null,
          showMotifOverlay: true,
          sidebarOpen: true,
          sidebarWidth: readStoredNum('fermata.sidebarWidth', 360, 240, 580),
          beatmapOpen: false,
          beatmapHeight: readStoredNum(
            'fermata.beatmapHeight',
            BEATMAP_HEIGHT_DEFAULT,
            BEATMAP_HEIGHT_MIN,
            BEATMAP_HEIGHT_MAX
          ),
          beatmapColorBy: readStoredBeatmapColorBy(),
          commentaryFontScale: readStoredNum('fermata.commentaryFontScale', 1.0, 0.85, 1.5),
          calibratorOpen: false,
          lyricsOpen: loaded.lyrics.length > 0,
          activeRecordingId: initialSlot.id,
          recordings: allRecordings,
          globalDelayMs: initialSlot.globalDelayMs,
        })

        // Probe real audio duration and trigger on-disk alignment when the selected work recording has no base yet
        if (initialSlot.workAudioRef && !initialSlot.alignmentTarget && !initialSlot.warning) {
          if (initialSlot.objectUrl) {
            const slotId = initialSlot.id
            const startRev = editRevRef.current.get(slotId) ?? 0
            void probeAudioDuration(
              initialSlot.objectUrl,
              tRef.current('import.audioDurationErr'),
              tRef.current('import.audioDecodeErr')
            )
              .then((probedDur) => {
                if (
                  cancelled ||
                  !mountedRef.current ||
                  scoreGenRef.current !== expectedScoreGen ||
                  (editRevRef.current.get(slotId) ?? 0) !== startRev
                ) {
                  return
                }
                const rescaled = rescaleAlignmentToDuration(
                  loaded.defaultAlignment.points,
                  probedDur
                )
                setUi((prev) => {
                  if (!prev) return prev
                  return {
                    ...prev,
                    recordings: prev.recordings.map((r) =>
                      r.id === slotId && !r.alignmentTarget
                        ? { ...r, durationSec: probedDur, alignment: rescaled }
                        : r
                    ),
                  }
                })
                if (
                  controllerRef.current === ctrl &&
                  uiRef.current?.activeRecordingId === slotId &&
                  !uiRef.current.recordings.find((r) => r.id === slotId)?.alignmentTarget
                ) {
                  ctrl.updateAlignment(rescaled)
                }
              })
              .catch(() => {
                // Non-fatal: alignment will resolve exact duration
              })
          }
          void runAutoAlign(
            initialSlot.id,
            {
              kind: 'work-audio',
              workAudioRef: initialSlot.workAudioRef,
              audioSha256: initialSlot.audioSha256,
            },
            loaded.musicXml,
            loaded.meter,
            initialSlot.label,
            expectedScoreGen,
            { workId: loaded.work.workId, movementId: loaded.movementId }
          )
        }
      } catch (err) {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : tRef.current('app.loadError'))
        }
      }
      })()
    }

    return () => {
      cancelled = true
      mountedRef.current = false
      flushPendingOverrideSaves()
      for (const ac of alignAbortRef.current.values()) {
        ac.abort('detach')
      }
      alignAbortRef.current.clear()
      for (const meta of alignRunMetaRef.current.values()) {
        if (meta.jobId) {
          void detachAlignment(meta.jobId, meta.clientId)
        } else {
          void detachAlignmentRequest(meta.requestId, meta.clientId)
        }
      }
      alignRunMetaRef.current.clear()
      editRevRef.current.clear()
      controllerRef.current?.dispose()
      controllerRef.current = null
      for (const url of objectUrlsRef.current) {
        URL.revokeObjectURL(url)
      }
      objectUrlsRef.current = []
    }
  }, [workTarget?.baseUrl, workTarget?.movementId, workReloadNonce])

  // Fetch optional sparse text-only locale sidecar when movement or locale changes (keyed by full identity so stale movement overlays never bleed)
  const overlayIdentityKey =
    baseBundle && !baseBundle.isExternalImport && workTarget
      ? `${workTarget.baseUrl}::${baseBundle.work.workId}::${baseBundle.movementId}::${locale}`
      : ''

  useEffect(() => {
    if (!baseBundle || baseBundle.isExternalImport || !workTarget || !overlayIdentityKey) {
      setOverlays({ key: '', work: null, movement: null })
      return
    }
    let cancelled = false
    void (async () => {
      const next = await loadLocaleOverlays(
        workTarget.baseUrl,
        baseBundle.movementId,
        locale,
        baseBundle.work.locales
      )
      if (!cancelled) setOverlays({ key: overlayIdentityKey, ...next })
    })()
    return () => {
      cancelled = true
    }
  }, [baseBundle, locale, workTarget?.baseUrl, overlayIdentityKey])

  // Pure derived localized bundle: preserves musicXml reference identity -> zero Verovio re-engraving!
  const bundle = useMemo<MovementBundle | null>(() => {
    if (!baseBundle) return null
    if (!baseBundle.isExternalImport) {
      const activeWorkOverlay = overlays.key === overlayIdentityKey ? overlays.work : null
      const activeMvtOverlay = overlays.key === overlayIdentityKey ? overlays.movement : null
      return applyLocaleOverlay(baseBundle, activeWorkOverlay, activeMvtOverlay)
    }
    // Re-localize dynamic external .mxl fallback metadata cleanly from structured facts
    const keyStr =
      baseBundle.keyFifths !== undefined
        ? formatKeySignature(baseBundle.keyFifths, baseBundle.keyMode ?? 'major', locale)
        : baseBundle.keySignature
    const firstM = minMeasureOf(baseBundle.meter)
    const lastM = baseBundle.meter.totalMeasures
    const endTick = totalMovementTicks(baseBundle.meter)
    const barTicks = measureTicks(1, baseBundle.meter)
    const pTicks = pickupTicks(baseBundle.meter)

    return {
      ...baseBundle,
      title: t('import.measuresSummary', {
        timeSig: baseBundle.timeSignature,
        bars: baseBundle.meter.totalMeasures,
      }),
      keySignature: keyStr,
      beatmapFamilies: baseBundle.beatmapFamilies.map((f) => {
        const famKey = `family.${f.id}` as Parameters<typeof t>[0]
        const translated = t(famKey)
        return translated !== famKey ? { ...f, label: translated } : f
      }),
      form: baseBundle.form.map((sec) => ({
        ...sec,
        label: t('import.fullWorkLabel', { title: baseBundle.work.title }),
        shortLabel: t('import.fullWorkShort', { first: firstM, last: lastM }),
        key: keyStr,
      })),
      commentary: [
        {
          id: 'imported-overview',
          mStart: firstM,
          mEnd: lastM,
          tickStart: 0,
          tickEnd: endTick,
          sectionId: 'ALL',
          focus: {
            families: baseBundle.beatmapFamilies
              .slice(0, 3)
              .map((f) => f.id as import('./core/types').OrchestralFamilyId),
          },
          motifIds: [],
          beginner: {
            title: t('import.overviewBeginnerTitle', { title: baseBundle.work.title }),
            body: t('import.overviewBeginnerBody', {
              timeSig: baseBundle.timeSignature,
              pickup: hasPickupMeasure(baseBundle.meter) ? t('import.pickupClause') : '',
              bars: lastM,
              lanes: baseBundle.beatmapFamilies.length,
            }),
          },
          advanced: {
            title: t('import.overviewAdvancedTitle'),
            body: t('import.overviewAdvancedBody', {
              timeSig: baseBundle.timeSignature,
              barTicks,
              pickupTicks: pTicks,
              totalTicks: endTick,
              events: baseBundle.beatmapEvents.length,
            }),
          },
        },
      ],
    }
  }, [baseBundle, overlays, locale, t])

  const actions = useMemo<FermataActions | null>(() => {
    if (!baseBundle || !controllerRef.current) return null
    const ctrl = controllerRef.current

    const applyAlignmentUpdate = (
      updater: (pts: AlignmentPoint[], rec: RecordingSlot) => AlignmentPoint[],
      overrideDelayMs?: number,
      nextBinding?: AlignmentInputBinding,
      persistAsOverride = false,
      nextSegments?: MeasureSegment[] | null
    ) => {
      const currentUi = uiRef.current
      if (!currentUi) return
      const activeRec = currentUi.recordings.find(
        (r) => r.id === currentUi.activeRecordingId
      )
      if (!activeRec) return
      // Work recordings require an established base alignment before calibration can be saved
      if (
        persistAsOverride &&
        !activeRec.isDemoClock &&
        activeRec.workAudioRef &&
        !activeRec.alignmentTarget
      ) {
        return
      }

      const nextPts = updater(activeRec.alignment, activeRec)
      const nextDelay = overrideDelayMs ?? activeRec.globalDelayMs
      const resolvedSegments =
        nextSegments === null
          ? undefined
          : nextSegments !== undefined
            ? nextSegments
            : activeRec.segments
      ctrl.updateAlignment(nextPts, nextDelay, resolvedSegments ?? null)

      const nextRev = (editRevRef.current.get(activeRec.id) ?? 0) + 1
      editRevRef.current.set(activeRec.id, nextRev)

      if (persistAsOverride && activeRec.alignmentTarget && !activeRec.isDemoClock) {
        scheduleOverrideSave(
          activeRec.id,
          activeRec.alignmentTarget,
          scoreGenRef.current,
          nextPts,
          nextDelay,
          resolvedSegments ?? null
        )
      }

      setUi((prev) => {
        if (!prev) return prev
        return {
          ...prev,
          globalDelayMs: nextDelay,
          recordings: prev.recordings.map((rec) =>
            rec.id === activeRec.id
              ? {
                  ...rec,
                  alignment: nextPts,
                  segments: resolvedSegments,
                  globalDelayMs: nextDelay,
                  inputBinding: nextBinding ?? rec.inputBinding,
                  hasOverride:
                    persistAsOverride && !rec.isDemoClock && Boolean(rec.alignmentTarget)
                      ? true
                      : rec.hasOverride,
                  syncState:
                    persistAsOverride && !rec.isDemoClock
                      ? 'reviewed'
                      : rec.syncState,
                }
              : rec
          ),
        }
      })
    }

    const resolveTargetPinTick = (
      targetMeasure: number,
      preferredSegmentIndex?: number
    ): { tick: number; pass?: number } | null => {
      const timeline = ctrl.getTimeline()
      if (!timeline.segments.some((s) => s.startM <= targetMeasure && targetMeasure <= s.endM)) {
        return null
      }
      const tick = scoreTickToPerfTick(
        barBeatToTick(targetMeasure, 1, baseBundle.meter),
        baseBundle.meter,
        timeline,
        { preferredSegmentIndex: preferredSegmentIndex ?? ctrl.getFrame().segmentIndex }
      )
      const pass = timeline.isIdentity
        ? undefined
        : perfTickToScorePosition(tick, baseBundle.meter, timeline).passIndex
      return { tick, pass }
    }

    return {
      setMode: (mode) => setUi((p) => (p ? { ...p, mode } : p)),
      setScrollMode: (scrollMode) =>
        setUi((p) => (p ? { ...p, scrollMode } : p)),
      toggleScrollMode: () =>
        setUi((p) =>
          p
            ? {
                ...p,
                scrollMode: p.scrollMode === 'scroll' ? 'paged' : 'scroll',
              }
            : p
        ),
      setScrollFraming: (scrollFraming) =>
        setUi((p) => (p ? { ...p, scrollFraming } : p)),
      setOverviewStaffPx: (overviewStaffPx) =>
        setUi((p) =>
          p
            ? {
                ...p,
                overviewStaffPx:
                  overviewStaffPx === null
                    ? null
                    : Math.max(12, Math.min(48, Math.round(overviewStaffPx))),
              }
            : p
        ),
      setScoreEdition: (edition) =>
        setUi((p) =>
          p
            ? {
                ...p,
                scoreEditionByMode: {
                  ...p.scoreEditionByMode,
                  [p.scrollMode]: edition,
                },
              }
            : p
        ),
      toggleScoreEdition: () =>
        setUi((p) =>
          p
            ? {
                ...p,
                scoreEditionByMode: {
                  ...p.scoreEditionByMode,
                  [p.scrollMode]:
                    p.scoreEditionByMode[p.scrollMode] === 'study' ? 'full' : 'study',
                },
              }
            : p
        ),
      toggleCommentaryLevel: () =>
        setUi((p) =>
          p
            ? {
                ...p,
                commentaryLevel:
                  p.commentaryLevel === 'beginner' ? 'advanced' : 'beginner',
              }
            : p
        ),
      setCommentaryLevel: (commentaryLevel) =>
        setUi((p) => (p ? { ...p, commentaryLevel } : p)),
      toggleCommentaryAutoHide: () =>
        setUi((p) => {
          if (!p) return p
          const next = !p.commentaryAutoHide
          writeStoredCommentaryAutoHide(next)
          return { ...p, commentaryAutoHide: next }
        }),
      setCommentaryAutoHideSec: (sec) => {
        const next =
          sec === null
            ? null
            : Math.round(
                Math.max(COMMENTARY_AUTOHIDE_SEC_MIN, Math.min(COMMENTARY_AUTOHIDE_SEC_MAX, sec))
              )
        writeStoredCommentaryAutoHideSec(next)
        setUi((p) => (p ? { ...p, commentaryAutoHideSec: next } : p))
      },
      setActiveMotifId: (activeMotifId) =>
        setUi((p) =>
          p
            ? {
                ...p,
                activeMotifId,
                ...(activeMotifId ? { showMotifOverlay: true } : {}),
              }
            : p
        ),
      toggleMotifOverlay: () =>
        setUi((p) =>
          p
            ? {
                ...p,
                showMotifOverlay: !p.showMotifOverlay,
                ...(p.showMotifOverlay ? { activeMotifId: null } : {}),
              }
            : p
        ),
      toggleSidebar: () =>
        setUi((p) => (p ? { ...p, sidebarOpen: !p.sidebarOpen } : p)),
      setSidebarWidth: (widthPx) => {
        const clamped = Math.round(Math.max(240, Math.min(580, widthPx)))
        writeStoredNum('fermata.sidebarWidth', clamped)
        setUi((p) => (p ? { ...p, sidebarWidth: clamped } : p))
      },
      toggleBeatmap: () =>
        setUi((p) => (p ? { ...p, beatmapOpen: !p.beatmapOpen } : p)),
      setBeatmapHeight: (heightPx) => {
        const clamped = Math.round(
          Math.max(BEATMAP_HEIGHT_MIN, Math.min(BEATMAP_HEIGHT_MAX, heightPx))
        )
        writeStoredNum('fermata.beatmapHeight', clamped)
        setUi((p) => (p ? { ...p, beatmapHeight: clamped } : p))
      },
      setBeatmapColorBy: (mode) => {
        writeStoredBeatmapColorBy(mode)
        setUi((p) => (p ? { ...p, beatmapColorBy: mode } : p))
      },
      setCommentaryFontScale: (scale) => {
        const clamped = Number(Math.max(0.85, Math.min(1.5, scale)).toFixed(2))
        writeStoredNum('fermata.commentaryFontScale', clamped)
        setUi((p) => (p ? { ...p, commentaryFontScale: clamped } : p))
      },
      toggleCalibrator: () =>
        setUi((p) => (p ? { ...p, calibratorOpen: !p.calibratorOpen } : p)),
      toggleLyrics: () =>
        setUi((p) => (p ? { ...p, lyricsOpen: !p.lyricsOpen } : p)),
      reportScoreShellBridge: (bridge) => setScoreBridge(bridge),
      seekPerfTick: (perfTick) => ctrl.seekPerfTick(perfTick),
      seekScoreTick: (scoreTick, preferredSegmentIndex) =>
        ctrl.seekScoreTick(scoreTick, preferredSegmentIndex),
      seekMeasure: (m) => ctrl.seekMeasure(m),
      seekTime: (sec) => ctrl.seekTime(sec),
      togglePlay: () => ctrl.togglePlay(),

      selectRecording: (recordingId) => {
        const currentUi = uiRef.current
        const target = currentUi?.recordings.find((r) => r.id === recordingId)
        if (!target) return
        ctrl.setRecording(target, true)
        if (target.warning) {
          setNotice(target.warning)
        }
        setUi((p) =>
          p
            ? {
                ...p,
                activeRecordingId: target.id,
                globalDelayMs: target.globalDelayMs,
              }
            : p
        )
        if (
          !target.isDemoClock &&
          target.workAudioRef &&
          !target.alignmentTarget &&
          !target.warning &&
          target.syncState === 'estimated' &&
          !target.syncCancelled &&
          !alignAbortRef.current.has(target.id)
        ) {
          const currentBundle = baseBundleRef.current ?? baseBundle
          void runAutoAlign(
            target.id,
            {
              kind: 'work-audio',
              workAudioRef: target.workAudioRef,
              audioSha256: target.audioSha256,
            },
            currentBundle.musicXml,
            currentBundle.meter,
            target.label,
            scoreGenRef.current,
            isCanonicalScoreRef.current && !currentBundle.isExternalImport
              ? { workId: currentBundle.work.workId, movementId: currentBundle.movementId }
              : undefined
          )
        }
      },

      addLocalRecording: async (file) => {
        const objectUrl = URL.createObjectURL(file)
        let durationSec: number
        try {
          durationSec = await probeAudioDuration(
            objectUrl,
            tRef.current('import.audioDurationErr'),
            tRef.current('import.audioDecodeErr')
          )
        } catch (err) {
          URL.revokeObjectURL(objectUrl)
          if (mountedRef.current) {
            setNotice(
              err instanceof Error ? err.message : tRef.current('import.audioFallbackErr')
            )
          }
          return
        }
        if (!mountedRef.current || controllerRef.current !== ctrl) {
          URL.revokeObjectURL(objectUrl)
          return
        }
        setNotice(null)
        objectUrlsRef.current.push(objectUrl)

        const currentBundle = baseBundleRef.current ?? baseBundle
        const currentScoreGen = scoreGenRef.current
        const scaled = rescaleAlignmentToDuration(
          currentBundle.defaultAlignment.points,
          durationSec
        )
        const id = `local:${Date.now()}`
        const slot: RecordingSlot = {
          id,
          label: file.name,
          fileName: file.name,
          objectUrl,
          sourceFile: file,
          durationSec,
          alignment: scaled,
          ...(currentBundle.defaultAlignment.segments
            ? { segments: currentBundle.defaultAlignment.segments }
            : {}),
          globalDelayMs: 0,
          isDemoClock: false,
          syncState: 'estimated',
        }
        ctrl.setRecording(slot, true)
        setUi((p) =>
          p
            ? {
                ...p,
                recordings: [...p.recordings, slot],
                activeRecordingId: id,
                globalDelayMs: 0,
              }
            : p
        )
        const bundleIds =
          isCanonicalScoreRef.current && !currentBundle.isExternalImport
            ? { workId: currentBundle.work.workId, movementId: currentBundle.movementId }
            : undefined
        void runAutoAlign(
          id,
          { kind: 'file', file },
          currentBundle.musicXml,
          currentBundle.meter,
          file.name,
          currentScoreGen,
          bundleIds
        )
      },

      importMusicXml: async (file) => {
        try {
          const xmlText = await extractMusicXmlText(
            file,
            tRef.current('import.mxlMissing')
          )
          if (!mountedRef.current) return
          const latestBundle = baseBundleRef.current ?? baseBundle
          const parsed = parseMusicXmlMetadata(xmlText, file.name)
          // Require matching time signature timeline, pickup beats, and canonical measure count to retain work guide
          const isSameWorkStructure =
            !latestBundle.isExternalImport &&
            meterSpecKey(parsed.meter) === meterSpecKey(latestBundle.meter)

          // Flush pending calibrations for the previous score before switching ownership to cache
          flushPendingOverrideSaves()
          isCanonicalScoreRef.current = false
          scoreGenRef.current += 1
          const nextScoreGen = scoreGenRef.current

          setNotice(null)
          ctrl.setMeter(parsed.meter, !isSameWorkStructure)

          if (isSameWorkStructure) {
            const updatedBundle: MovementBundle = {
              ...latestBundle,
              musicXml: xmlText,
              fullScoreUrl: undefined,
              fullScorePreNormalized: undefined,
              reductionMap: undefined,
              meter: parsed.meter,
              partLabels: { ...latestBundle.partLabels, ...parsed.partLabels },
              beatmapFamilies:
                parsed.beatmapFamilies.length > 0
                  ? parsed.beatmapFamilies
                  : latestBundle.beatmapFamilies,
              beatmapEvents:
                parsed.beatmapEvents.length > 0
                  ? parsed.beatmapEvents
                  : latestBundle.beatmapEvents,
            }
            baseBundleRef.current = updatedBundle
            setBaseBundle(updatedBundle)
            // Clear stale alignment ownership before re-aligning against the imported score (cache-owned only)
            setUi((prev) =>
              prev
                ? {
                    ...prev,
                    recordings: prev.recordings.map((rec) =>
                      rec.isDemoClock
                        ? rec
                        : {
                            ...rec,
                            ...CLEAR_SYNC_PROGRESS,
                            alignmentTarget: undefined,
                            hasOverride: false,
                            scoreSha256: undefined,
                            inputBinding: undefined,
                            syncState: 'estimated',
                            syncError: undefined,
                          }
                    ),
                  }
                : prev
            )
            for (const rec of uiRef.current?.recordings ?? []) {
              const source = resolveAlignSource(rec)
              if (source) {
                void runAutoAlign(
                  rec.id,
                  source,
                  xmlText,
                  parsed.meter,
                  rec.label,
                  nextScoreGen,
                  undefined,
                  { prevStateOverride: { syncState: 'estimated' } }
                )
              }
            }
            return
          }

          // Arbitrary external piece (zero-AI mode): isolate from previous work overlays
          const firstM = minMeasureOf(parsed.meter)
          const lastM = parsed.meter.totalMeasures
          const endTick = totalMovementTicks(parsed.meter)

          const makeLinearAlignment = (durationSec: number): AlignmentPoint[] => [
            {
              tick: 0,
              m: firstM,
              beat: 1,
              timeSec: 0,
              isPin: true,
              note: tRef.current('import.startPin'),
            },
            {
              tick: endTick,
              m: lastM,
              beat: meterAtMeasure(lastM, parsed.meter).numerator,
              timeSec: Number(Math.max(1, durationSec).toFixed(3)),
              isPin: true,
              note: tRef.current('import.endPin'),
            },
          ]

          const currentUi = uiRef.current
          const nextRecs = (currentUi?.recordings ?? []).map((rec) => ({
            ...rec,
            ...CLEAR_SYNC_PROGRESS,
            alignment: makeLinearAlignment(rec.durationSec),
            segments: undefined,
            inputBinding: undefined,
            alignmentTarget: undefined,
            hasOverride: false,
            scoreSha256: undefined,
            syncState: rec.isDemoClock ? ('bundled' as const) : ('estimated' as const),
            syncError: undefined,
          }))
          const activeNext = nextRecs.find(
            (r) => r.id === currentUi?.activeRecordingId
          )
          if (activeNext) {
            ctrl.updateAlignment(activeNext.alignment, activeNext.globalDelayMs, null)
            ctrl.seekTime(0)
          }

          setUi((prev) =>
            prev
              ? {
                  ...prev,
                  activeMotifId: null,
                  recordings: nextRecs,
                }
              : prev
          )

          const nextExternalBundle: MovementBundle = {
            ...latestBundle,
            isExternalImport: true,
            work: {
              ...latestBundle.work,
              workId: `imported-${Date.now()}`,
              title: parsed.title,
              composer: parsed.composer ?? tRef.current('import.customComposer'),
              locales: ['en'],
            },
            title: `${parsed.timeSignature} · ${parsed.meter.totalMeasures} bars`,
            tempoMarking: '',
            keySignature: parsed.keySignature,
            keyFifths: parsed.keyFifths,
            keyMode: parsed.keyMode,
            timeSignature: parsed.timeSignature,
            historicalNote: undefined,
            meter: parsed.meter,
            musicXml: xmlText,
            fullScoreUrl: undefined,
            fullScorePreNormalized: undefined,
            reductionMap: undefined,
            partLabels: parsed.partLabels,
            beatmapFamilies: parsed.beatmapFamilies,
            beatmapEvents: parsed.beatmapEvents,
            motifs: [],
            lyrics: [],
            form: [
              {
                id: 'ALL',
                label: `${parsed.title} (Full Score)`,
                shortLabel: `Full m.${firstM}–${lastM}`,
                key: parsed.keySignature,
                tempo: parsed.timeSignature,
                mStart: firstM,
                mEnd: lastM,
                tickStart: 0,
                tickEnd: endTick,
                color: '#2b7a9b',
                subs: [
                  {
                    id: 'ALL-1',
                    label: `m.${firstM}–${lastM}`,
                    mStart: firstM,
                    mEnd: lastM,
                    tickStart: 0,
                    tickEnd: endTick,
                  },
                ],
              },
            ],
            commentary: [],
            defaultAlignment: {
              ...latestBundle.defaultAlignment,
              segments: undefined,
              points: makeLinearAlignment(latestBundle.defaultAlignment.durationSec),
            },
          }
          baseBundleRef.current = nextExternalBundle
          setBaseBundle(nextExternalBundle)
          for (const rec of nextRecs) {
            const source = resolveAlignSource(rec)
            if (source) {
              void runAutoAlign(
                rec.id,
                source,
                xmlText,
                parsed.meter,
                rec.label,
                nextScoreGen,
                undefined,
                { prevStateOverride: { syncState: 'estimated' } }
              )
            }
          }
        } catch (err) {
          if (mountedRef.current) {
            setNotice(err instanceof Error ? err.message : tRef.current('import.scoreFailed'))
          }
        }
      },

      tapSyncCurrentMeasure: (targetMeasure, preferredSegmentIndex) => {
        const curTime = Number(ctrl.getRawMediaTimeSec().toFixed(3))
        const resolved = resolveTargetPinTick(targetMeasure, preferredSegmentIndex)
        if (!resolved) return
        const { tick, pass } = resolved
        applyAlignmentUpdate(
          (pts, rec) =>
            upsertAlignmentPin(
              pts,
              {
                tick,
                m: targetMeasure,
                beat: 1,
                timeSec: curTime,
                ...(pass !== undefined ? { pass } : {}),
                isPin: true,
                note: 'Tap-to-Sync',
              },
              rec.durationSec
            ),
          undefined,
          undefined,
          true
        )
      },

      nudgeMeasurePin: (m, deltaMs, preferredSegmentIndex) => {
        const resolved = resolveTargetPinTick(m, preferredSegmentIndex)
        if (!resolved) return
        const { tick, pass } = resolved
        applyAlignmentUpdate(
          (pts, rec) => {
            const existing = pts.find((p) => Math.abs(p.tick - tick) <= 10)
            const baseTime = existing ? existing.timeSec : tickToTime(tick, pts)
            return upsertAlignmentPin(
              pts,
              {
                tick,
                m,
                beat: 1,
                timeSec: Math.max(0, Number((baseTime + deltaMs / 1000).toFixed(3))),
                ...(pass !== undefined ? { pass } : {}),
                isPin: true,
              },
              rec.durationSec
            )
          },
          undefined,
          undefined,
          true
        )
      },

      setGlobalDelayMs: (delayMs) => {
        applyAlignmentUpdate((pts) => pts, delayMs, undefined, true)
      },

      importPinsJson: async (file) => {
        let parsed: {
          schemaVersion?: number
          points?: AlignmentPoint[]
          pins?: AlignmentPoint[]
          segments?: MeasureSegment[]
          globalDelayMs?: number
          inputBinding?: AlignmentInputBinding
        }
        try {
          const rawJson: unknown = JSON.parse(await file.text())
          if (!rawJson || typeof rawJson !== 'object' || Array.isArray(rawJson)) {
            setNotice(tRef.current('import.pinsParseErr'))
            return
          }
          parsed = rawJson as typeof parsed
        } catch {
          setNotice(tRef.current('import.pinsParseErr'))
          return
        }
        const raw = parsed.points ?? parsed.pins ?? []
        if (!Array.isArray(raw) || raw.length < 2) {
          setNotice(tRef.current('import.pinsMinErr'))
          return
        }

        const currentUi = uiRef.current
        const activeRec = currentUi?.recordings.find(
          (r) => r.id === currentUi.activeRecordingId
        )
        const maxDur = activeRec?.durationSec
        const currentBundle = baseBundleRef.current ?? baseBundle
        // Preserve estimated vs manual pin distinction when loading v2 pipeline alignments
        const isPipelineAlignment = Boolean(parsed.inputBinding || parsed.schemaVersion)
        let acc: AlignmentPoint[]
        try {
          acc = normalizeAlignmentPoints(
            raw,
            currentBundle.meter,
            maxDur,
            isPipelineAlignment ? undefined : true,
            parsed.segments
          )
        } catch (err) {
          setNotice(
            err instanceof Error ? err.message : tRef.current('import.pinsParseErr')
          )
          return
        }

        if (acc.length < 2) {
          setNotice(tRef.current('import.pinsMinErr'))
          return
        }

        setNotice(null)
        applyAlignmentUpdate(
          () => acc,
          typeof parsed.globalDelayMs === 'number' ? parsed.globalDelayMs : undefined,
          parsed.inputBinding,
          true,
          parsed.segments ?? null
        )
      },

      exportPinsJson: () => {
        const currentBundle = baseBundleRef.current ?? baseBundle
        const currentUi = uiRef.current
        const active = currentUi?.recordings.find(
          (r) => r.id === currentUi.activeRecordingId
        )
        if (!active) return
        const payload = {
          schemaVersion: 2,
          workId: currentBundle.work.workId,
          movementId: currentBundle.movementId,
          recordingId: active.id,
          label: active.label,
          durationSec: active.durationSec,
          globalDelayMs: active.globalDelayMs,
          ...(active.segments ? { segments: active.segments } : {}),
          ...(active.inputBinding ? { inputBinding: active.inputBinding } : {}),
          points: active.alignment,
        }
        const blob = new Blob([JSON.stringify(payload, null, 2)], {
          type: 'application/json',
        })
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = `${baseBundle.work.workId}-${baseBundle.movementId}.pins.json`
        a.click()
        URL.revokeObjectURL(url)
      },

      retryAlignment: (recordingId) => {
        const rec = uiRef.current?.recordings.find((r) => r.id === recordingId)
        const source = rec ? resolveAlignSource(rec) : null
        if (!rec || !source) return
        const currentBundle = baseBundleRef.current ?? baseBundle
        const bundleIds =
          isCanonicalScoreRef.current && !currentBundle.isExternalImport
            ? { workId: currentBundle.work.workId, movementId: currentBundle.movementId }
            : undefined
        void runAutoAlign(
          rec.id,
          source,
          currentBundle.musicXml,
          currentBundle.meter,
          rec.label,
          scoreGenRef.current,
          bundleIds,
          rec.canRealign ? { replaceExisting: true } : undefined
        )
      },

      cancelAlignment: async (recordingId) => {
        const ac = alignAbortRef.current.get(recordingId)
        if (ac) {
          alignAbortRef.current.delete(recordingId)
          ac.abort('cancel')
        }
        const meta = alignRunMetaRef.current.get(recordingId)
        alignRunMetaRef.current.delete(recordingId)
        if (!meta) {
          restoreCancelledRecording(recordingId, null)
          return
        }

        let outcome = meta.jobId
          ? await cancelAlignmentJob(meta.jobId, { clientId: meta.clientId })
          : await cancelAlignmentRequest(meta.requestId, { clientId: meta.clientId })

        // If the job was already in its atomic disk-commit phase, keep polling until terminal
        if (outcome.ok && outcome.status === 'running' && (outcome.jobId || meta.jobId)) {
          const pollId = outcome.jobId ?? meta.jobId!
          const deadline = Date.now() + 60_000
          while (Date.now() < deadline) {
            await new Promise((r) => window.setTimeout(r, 250))
            if (
              !mountedRef.current ||
              scoreGenRef.current !== meta.expectedScoreGen ||
              alignAbortRef.current.has(recordingId)
            ) {
              return
            }
            const latest = await fetchAlignmentJobStatus(pollId)
            if (!latest.ok || latest.status !== 'running') {
              outcome = latest
              break
            }
          }
        }

        if (!mountedRef.current || scoreGenRef.current !== meta.expectedScoreGen) return

        if (outcome.ok && outcome.status === 'done' && outcome.alignment) {
          const alignmentTarget: AlignmentTarget | undefined =
            meta.isCanonicalWorkAlign && meta.workAudioRef && outcome.baseSha256
              ? { kind: 'work', ref: meta.workAudioRef, baseSha256: outcome.baseSha256 }
              : outcome.cacheKey
                ? { kind: 'cache', cacheKey: outcome.cacheKey }
                : undefined
          applyCompletedAlignment(
            recordingId,
            {
              status: 'done',
              alignmentTarget,
              alignment: outcome.alignment,
              hasOverride: Boolean(outcome.hasOverride),
            },
            meta.meter,
            meta.expectedScoreGen,
            meta.startEditRev
          )
          return
        }

        if (outcome.ok && (outcome.status === 'cancelled' || outcome.detached)) {
          restoreCancelledRecording(recordingId, meta.prevSnapshot)
          return
        }

        if (outcome.notFound) {
          restoreCancelledRecording(recordingId, meta.prevSnapshot)
          return
        }

        if (outcome.ok && outcome.status === 'failed') {
          patchRecording(recordingId, {
            ...CLEAR_SYNC_PROGRESS,
            syncState: 'failed',
            syncCancelled: undefined,
            syncError: outcome.error || 'Automatic alignment failed',
          })
          return
        }

        const errMsg = outcome.error || 'Failed to cancel alignment job'
        setNotice(`Could not cancel alignment: ${errMsg}`)
        patchRecording(recordingId, {
          ...CLEAR_SYNC_PROGRESS,
          syncState: 'failed',
          syncCancelled: undefined,
          syncError: errMsg,
        })
      },

      resetAlignmentToAuto: async (recordingId) => {
        const rec = uiRef.current?.recordings.find((r) => r.id === recordingId)
        const target = rec?.alignmentTarget
        if (!rec || !target) return
        const opKey = alignmentTargetKey(target)
        const expectedScoreGen = scoreGenRef.current
        const prevTimer = overrideTimerRef.current.get(opKey)
        if (prevTimer !== undefined) {
          window.clearTimeout(prevTimer)
          overrideTimerRef.current.delete(opKey)
        }
        pendingOverrideFlushRef.current.delete(opKey)
        const resetRev = (editRevRef.current.get(recordingId) ?? 0) + 1
        editRevRef.current.set(recordingId, resetRev)

        await enqueueOverrideOp(opKey, async () => {
          const autoAlign = await resetAlignmentOverride(target)
          if (!mountedRef.current) return
          if (!autoAlign) {
            setNotice('Could not reset calibration to automatic alignment.')
            return
          }
          if (scoreGenRef.current !== expectedScoreGen) return
          if ((editRevRef.current.get(recordingId) ?? 0) !== resetRev) return
          const latestRec = uiRef.current?.recordings.find((r) => r.id === recordingId)
          if (
            !latestRec ||
            !latestRec.alignmentTarget ||
            alignmentTargetKey(latestRec.alignmentTarget) !== opKey
          ) {
            return
          }

          const currentBundle = baseBundleRef.current ?? baseBundle
          const normalized = normalizeAlignmentPoints(
            autoAlign.points,
            currentBundle.meter,
            latestRec.durationSec,
            undefined,
            autoAlign.segments
          )
          if (normalized.length < 2) return
          const nextDelay = autoAlign.globalDelayMs ?? 0
          if (uiRef.current?.activeRecordingId === recordingId) {
            ctrl.updateAlignment(normalized, nextDelay, autoAlign.segments ?? null)
          }
          setUi((prev) => {
            if (!prev) return prev
            const isActive = prev.activeRecordingId === recordingId
            return {
              ...prev,
              globalDelayMs: isActive ? nextDelay : prev.globalDelayMs,
              recordings: prev.recordings.map((r) =>
                r.id === recordingId
                  ? {
                      ...r,
                      alignment: normalized,
                      segments: autoAlign.segments,
                      globalDelayMs: nextDelay,
                      inputBinding: autoAlign.inputBinding,
                      hasOverride: false,
                      syncState: target.kind === 'work' ? 'bundled' : 'synced',
                      syncError: undefined,
                    }
                  : r
              ),
            }
          })
        })
      },

      selectWorkMovement: (baseUrl, movementId) => {
        const workSlug = baseUrl.replace(/^\/works\//, '')
        try {
          const u = new URL(window.location.href)
          u.searchParams.set('work', workSlug)
          u.searchParams.set('mvt', movementId)
          window.history.replaceState(null, '', u.toString())
        } catch {
          // ignore
        }
        setWorkTarget({ baseUrl, movementId })
        setWorkReloadNonce((n) => n + 1)
      },

      getActiveAlignment: () => {
        const currentUi = uiRef.current
        const active = currentUi?.recordings.find(
          (r) => r.id === currentUi.activeRecordingId
        )
        return active?.alignment ?? baseBundle.defaultAlignment.points
      },

      getActiveRecording: () => {
        const currentUi = uiRef.current
        return currentUi?.recordings.find((r) => r.id === currentUi.activeRecordingId)
      },
    }
  }, [baseBundle])

  const openStandaloneScoreFile = async (file: File) => {
    try {
      const xmlText = await extractMusicXmlText(file, tRef.current('import.mxlMissing'))
      const parsed = parseMusicXmlMetadata(xmlText, file.name)
      const firstM = minMeasureOf(parsed.meter)
      const lastM = parsed.meter.totalMeasures
      const endTick = totalMovementTicks(parsed.meter)
      const estDurationSec = Math.max(10, Math.round(endTick / 480))
      const points: AlignmentPoint[] = [
        {
          tick: 0,
          m: firstM,
          beat: 1,
          timeSec: 0,
          isPin: true,
          note: tRef.current('import.startPin'),
        },
        {
          tick: endTick,
          m: lastM,
          beat: meterAtMeasure(lastM, parsed.meter).numerator,
          timeSec: estDurationSec,
          isPin: true,
          note: tRef.current('import.endPin'),
        },
      ]
      const demoSlot: RecordingSlot = {
        id: 'demo-clock',
        label: 'Score Clock (No Audio)',
        durationSec: estDurationSec,
        alignment: points,
        globalDelayMs: 0,
        isDemoClock: true,
        syncState: 'bundled',
      }
      for (const ac of alignAbortRef.current.values()) ac.abort('detach')
      alignAbortRef.current.clear()
      for (const url of objectUrlsRef.current) URL.revokeObjectURL(url)
      objectUrlsRef.current = []
      controllerRef.current?.dispose()
      const ctrl = new PlaybackController(parsed.meter, demoSlot)
      controllerRef.current = ctrl
      mountedRef.current = true
      scoreGenRef.current += 1

      const workId = `imported-${Date.now()}`
      const standaloneBundle: MovementBundle = {
        isExternalImport: true,
        work: {
          workId,
          title: parsed.title,
          composer: parsed.composer ?? tRef.current('import.customComposer'),
          locales: ['en'],
          movements: [],
        },
        movementId: 'm1',
        title: `${parsed.timeSignature} · ${parsed.meter.totalMeasures} bars`,
        tempoMarking: '',
        keySignature: parsed.keySignature,
        keyFifths: parsed.keyFifths,
        keyMode: parsed.keyMode,
        timeSignature: parsed.timeSignature,
        meter: parsed.meter,
        scoreMeasureOffset: 0,
        enabledPlugins: ['score-verovio', 'orchestra-beatmap', 'multi-level-commentary', 'form-timeline'],
        musicXml: xmlText,
        partLabels: parsed.partLabels,
        beatmapFamilies: parsed.beatmapFamilies,
        beatmapEvents: parsed.beatmapEvents,
        motifs: [],
        lyrics: [],
        form: [
          {
            id: 'ALL',
            label: `${parsed.title} (Full Score)`,
            shortLabel: `Full m.${firstM}–${lastM}`,
            key: parsed.keySignature,
            tempo: parsed.timeSignature,
            mStart: firstM,
            mEnd: lastM,
            tickStart: 0,
            tickEnd: endTick,
            color: '#2b7a9b',
            subs: [
              {
                id: 'ALL-1',
                label: `m.${firstM}–${lastM}`,
                mStart: firstM,
                mEnd: lastM,
                tickStart: 0,
                tickEnd: endTick,
              },
            ],
          },
        ],
        commentary: [],
        defaultAlignment: {
          recordingId: demoSlot.id,
          label: demoSlot.label,
          durationSec: estDurationSec,
          globalDelayMs: 0,
          points,
        },
      }
      setLoadError(null)
      setNotice(null)
      baseBundleRef.current = standaloneBundle
      setBaseBundle(standaloneBundle)
      setUi({
        mode: 'workbench',
        scrollMode: readStoredScrollMode(),
        scrollFraming: readStoredScrollFraming(),
        overviewStaffPx: readStoredOverviewStaffPx(),
        scoreEditionByMode: { scroll: 'full', paged: 'full' },
        commentaryLevel: 'beginner',
        commentaryAutoHide: readStoredCommentaryAutoHide(),
        commentaryAutoHideSec: readStoredCommentaryAutoHideSec(),
        activeMotifId: null,
        showMotifOverlay: true,
        sidebarOpen: true,
        sidebarWidth: readStoredNum('fermata.sidebarWidth', 360, 240, 580),
        beatmapOpen: false,
        beatmapHeight: readStoredNum(
          'fermata.beatmapHeight',
          BEATMAP_HEIGHT_DEFAULT,
          BEATMAP_HEIGHT_MIN,
          BEATMAP_HEIGHT_MAX
        ),
        beatmapColorBy: readStoredBeatmapColorBy(),
        commentaryFontScale: readStoredNum('fermata.commentaryFontScale', 1.0, 0.85, 1.5),
        calibratorOpen: false,
        lyricsOpen: false,
        activeRecordingId: demoSlot.id,
        recordings: [demoSlot],
        globalDelayMs: 0,
      })
    } catch (err) {
      setNotice(err instanceof Error ? err.message : tRef.current('import.scoreFailed'))
    }
  }

  if (loadError) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 bg-[var(--fm-paper)] px-6 text-center text-sm text-[#9e432e]">
        <div>{loadError}</div>
        <button
          type="button"
          onClick={() => {
            setLoadError(null)
            setWorkTarget(null)
          }}
          className="cursor-pointer rounded border border-[var(--fm-rule)] bg-[var(--fm-paper-elevated)] px-3 py-1.5 text-xs text-[var(--fm-ink)] hover:border-[var(--fm-accent)]"
        >
          {t('app.emptyImportCta')}
        </button>
      </div>
    )
  }

  if (!bundle && catalogLoaded && !workTarget) {
    return (
      <div
        className={`flex h-full flex-col items-center justify-center bg-[var(--fm-paper)] px-6 text-center transition-colors ${
          emptyDragOver ? 'ring-2 ring-inset ring-[var(--fm-accent)]' : ''
        }`}
        onDragOver={(e) => {
          e.preventDefault()
          setEmptyDragOver(true)
        }}
        onDragLeave={() => setEmptyDragOver(false)}
        onDrop={(e) => {
          e.preventDefault()
          setEmptyDragOver(false)
          const file = Array.from(e.dataTransfer.files).find((f) =>
            /\.(musicxml|xml|mxl)$/i.test(f.name)
          )
          if (file) void openStandaloneScoreFile(file)
        }}
      >
        <div className="flex max-w-md flex-col items-center gap-4">
          <div className="flex items-center gap-2 font-serif-editorial text-2xl tracking-tight text-[var(--fm-ink)]">
            <FermataMark className="h-[0.72em] w-auto" />
            <span>fermata</span>
          </div>
          <h1 className="font-serif-editorial text-lg text-[var(--fm-ink)]">
            {t('app.emptyTitle')}
          </h1>
          <p className="text-sm leading-relaxed text-[var(--fm-ink-muted)]">
            {t('app.emptyBody')}
          </p>
          <input
            ref={emptyFileInputRef}
            type="file"
            accept=".musicxml,.xml,.mxl"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0]
              if (file) void openStandaloneScoreFile(file)
              e.target.value = ''
            }}
          />
          <button
            type="button"
            onClick={() => emptyFileInputRef.current?.click()}
            className="cursor-pointer rounded border border-[var(--fm-accent)] bg-[var(--fm-accent)]/10 px-4 py-2 text-sm font-medium text-[var(--fm-accent)] transition-colors hover:bg-[var(--fm-accent)]/18"
          >
            {t('app.emptyImportCta')}
          </button>
          <p className="mt-1 font-mono text-[11px] text-[var(--fm-ink-muted)]">
            {t('app.emptyEnvHint')}
          </p>
          {notice && (
            <div role="alert" className="text-xs text-[#9e432e]">
              {notice}
            </div>
          )}
        </div>
      </div>
    )
  }

  if (!bundle || !ui || !actions || !controllerRef.current) {
    return (
      <div className="flex h-full items-center justify-center gap-1.5 bg-[var(--fm-paper)] font-serif-editorial text-base text-[var(--fm-ink-muted)]">
        <FermataMark className="h-[0.8em] w-auto" />
        <span>fermata · {t('app.loading')}</span>
      </div>
    )
  }

  return (
    <FermataContext.Provider
      value={{
        bundle,
        catalog,
        controller: controllerRef.current,
        ui,
        surface: 'interactive',
        scoreBridge,
        actions,
      }}
    >
      <FermataShell />
      {ui.mode !== 'broadcast' && notice && (
        <div
          role="alert"
          className="fixed right-5 bottom-14 z-50 flex items-center gap-3 rounded border border-[#b6543d]/40 bg-[var(--fm-paper-elevated)] px-3.5 py-2 text-[12px] text-[#9e432e]"
        >
          <span>{notice}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="cursor-pointer text-[11px] text-[var(--fm-ink-muted)] hover:text-[var(--fm-ink)]"
          >
            {t('app.close')}
          </button>
        </div>
      )}
    </FermataContext.Provider>
  )
}
