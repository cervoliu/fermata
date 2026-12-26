import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlignmentInputBinding,
  AlignmentPoint,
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
import { resetAlignmentOverride, saveAlignmentOverride } from './core/calibrationClient'
import {
  applyLocaleOverlay,
  fetchDiscoveredWorkRecordings,
  loadLocaleOverlays,
  loadMovementBundle,
  normalizeAlignmentPoints,
} from './core/workLoader'
import { PlaybackController } from './core/playbackController'
import { FermataActions, FermataContext } from './core/context'
import { barBeatToTick, tickToTime, upsertAlignmentPin } from './core/tickMapper'
import { useLocale } from './i18n/context'
import type { MovementLocaleOverlay, WorkLocaleOverlay } from './i18n/types'
import { FermataMark } from './layout/FermataMark'
import { FermataShell } from './layout/FermataShell'
import { recordingStem } from './layout/workbenchSnapshot'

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

/** One-shot `rec` (recording stem) and `t` (seconds) from a workbench snapshot link; removed from the URL once read. */
function takeLinkedPosition(): { rec: string | null; t: number | null } {
  const u = new URL(window.location.href)
  const rec = u.searchParams.get('rec')
  const rawT = u.searchParams.get('t')
  if (rec === null && rawT === null) return { rec: null, t: null }
  u.searchParams.delete('rec')
  u.searchParams.delete('t')
  window.history.replaceState(null, '', u.toString())
  const t = rawT === null ? NaN : Number(rawT)
  return { rec, t: Number.isFinite(t) ? t : null }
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

export const App: React.FC = () => {
  const { locale, t } = useLocale()
  const [catalog, setCatalog] = useState<WorkCatalogEntry[]>([])
  const [catalogLoaded, setCatalogLoaded] = useState(false)
  const [workTarget, setWorkTarget] = useState<{ baseUrl: string; movementId: string } | null>(() =>
    readInitialWorkTarget()
  )
  const [workReloadNonce, setWorkReloadNonce] = useState(0)
  const [linkedPosition] = useState(takeLinkedPosition)
  const linkedPositionRef = useRef<{ rec: string | null; t: number | null } | null>(linkedPosition)
  const [baseBundle, setBaseBundle] = useState<MovementBundle | null>(null)
  const [scoreBridge, setScoreBridge] = useState<ScoreShellBridge | null>(null)
  const [overlays, setOverlays] = useState<{
    key: string
    work: WorkLocaleOverlay | null
    movement: MovementLocaleOverlay | null
  }>({ key: '', work: null, movement: null })
  const [loadError, setLoadError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const controllerRef = useRef<PlaybackController | null>(null)
  const mountedRef = useRef(true)
  const overrideTimerRef = useRef<Map<string, number>>(new Map())
  const pendingOverrideFlushRef = useRef<Map<string, () => void>>(new Map())
  const overrideChainRef = useRef<Map<string, Promise<void>>>(new Map())
  const editRevRef = useRef<Map<string, number>>(new Map())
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

  const alignmentTargetKey = ({ ref }: AlignmentTarget): string =>
    `${ref.workId}:${ref.movementId}:${ref.fileName}`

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
            alignmentTarget: { ref, baseSha256: rec.baseSha256 },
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

    // No usable alignment: play on the score's default clock until `pipeline/align_audio.py` writes one
    return {
      id,
      label: rec.label,
      fileName: rec.fileName,
      objectUrl: rec.audioUrl,
      workAudioRef: ref,
      warning: rec.warning ?? tRef.current('sync.unalignedHint', { file: rec.fileName }),
      audioSha256: rec.audioSha256,
      durationSec: loaded.defaultAlignment.durationSec,
      alignment: loaded.defaultAlignment.points,
      ...(loaded.defaultAlignment.segments ? { segments: loaded.defaultAlignment.segments } : {}),
      globalDelayMs: 0,
      isDemoClock: false,
      syncState: rec.warning ? 'failed' : 'estimated',
      ...(rec.warning ? { syncError: rec.warning } : {}),
    }
  }

  // Load canonical English work bundle whenever target work/movement changes
  useEffect(() => {
    mountedRef.current = true
    let cancelled = false
    if (workTarget) {
      scoreGenRef.current += 1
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
        // A snapshot link applies once, to the first movement that loads
        const linked = linkedPositionRef.current
        linkedPositionRef.current = null
        const initialSlot =
          (linked?.rec ? workSlots.find((s) => recordingStem(s) === linked.rec) : undefined) ??
          workSlots.find((s) => s.alignmentTarget) ??
          demoSlot

        controllerRef.current?.dispose()
        const ctrl = new PlaybackController(loaded.meter, initialSlot)
        controllerRef.current = ctrl
        if (linked?.t != null) ctrl.seekTime(linked.t)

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
      editRevRef.current.clear()
      controllerRef.current?.dispose()
      controllerRef.current = null
    }
  }, [workTarget?.baseUrl, workTarget?.movementId, workReloadNonce])

  // Fetch optional sparse text-only locale sidecar when movement or locale changes (keyed by full identity so stale movement overlays never bleed)
  const overlayIdentityKey =
    baseBundle && workTarget
      ? `${workTarget.baseUrl}::${baseBundle.work.workId}::${baseBundle.movementId}::${locale}`
      : ''

  useEffect(() => {
    if (!baseBundle || !workTarget || !overlayIdentityKey) {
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
    const active = overlays.key === overlayIdentityKey
    return applyLocaleOverlay(baseBundle, active ? overlays.work : null, active ? overlays.movement : null)
  }, [baseBundle, overlays, overlayIdentityKey])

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
                    p.scoreEditionByMode[p.scrollMode] === 'condensed' ? 'full' : 'condensed',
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
                      syncState: 'bundled',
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

  if (loadError) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 bg-[var(--fm-paper)] px-6 text-center text-sm text-[#9e432e]">
        <div>{loadError}</div>
      </div>
    )
  }

  if (!bundle && catalogLoaded && !workTarget) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4 bg-[var(--fm-paper)] px-6 text-center">
        <div className="flex items-center gap-2 font-serif-editorial text-2xl tracking-tight text-[var(--fm-ink)]">
          <FermataMark className="h-[0.72em] w-auto" />
          <span>fermata</span>
        </div>
        <h1 className="font-serif-editorial text-lg text-[var(--fm-ink)]">{t('app.emptyTitle')}</h1>
        <p className="font-mono text-[11px] text-[var(--fm-ink-muted)]">{t('app.emptyEnvHint')}</p>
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
