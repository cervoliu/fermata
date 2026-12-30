import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { PluginProps, SCORE_EDITIONS, ScoreEdition, ScoreScrollMode } from '../../core/types'
import { useFermata } from '../../core/context'
import {
  acquireScoreXml,
  availableEditions,
  buildScoreCacheKey,
  evictScoreCacheKey,
  getCachedScoreXml,
} from '../../core/scoreResources'
import { useLocale } from '../../i18n/context'
import { ContinuousScoreView } from './ContinuousScoreView'
import { PagedScoreView } from './PagedScoreView'

/** The canonical score behind the Expanded edition, fetched lazily (the other editions load with the movement). */
interface ExpandedScoreResource {
  status: 'idle' | 'loading' | 'ready' | 'error'
  cacheKey: string | null
  xml: string | null
  error: string | null
}

type SlotKey = `${ScoreScrollMode}:${ScoreEdition}`
const SCROLL_MODES: readonly ScoreScrollMode[] = ['scroll', 'paged']

const perEdition = <T,>(value: T): Record<ScoreEdition, T> => ({ condensed: value, full: value, expanded: value })

export const ScoreVerovioPlugin: React.FC<PluginProps> = React.memo(({ bundle, ui }) => {
  const { controller, actions, surface } = useFermata()
  const { t } = useLocale()
  const [pageCountByEdition, setPageCountByEdition] = useState(() => perEdition(1))
  const [currentPageByEdition, setCurrentPageByEdition] = useState(() => perEdition(1))
  const [paginationReadyByEdition, setPaginationReadyByEdition] = useState(() => perEdition(false))
  const [retryNonce, setRetryNonce] = useState(0)

  const isScrollMode = ui.scrollMode === 'scroll'
  const editions = useMemo(() => availableEditions(bundle), [bundle])
  const requestedEdition: ScoreEdition = editions.includes(ui.scoreEditionByMode[ui.scrollMode])
    ? ui.scoreEditionByMode[ui.scrollMode]
    : 'condensed'

  const movementSlotKey = `${bundle.work.workId}|${bundle.movementId}`

  const scoreCacheKey = useMemo(() => buildScoreCacheKey(bundle), [bundle])
  const bundleRef = useRef(bundle)
  bundleRef.current = bundle

  const [expandedResource, setExpandedResource] = useState<ExpandedScoreResource>({
    status: 'idle',
    cacheKey: null,
    xml: null,
    error: null,
  })

  // (mode, edition) slots visited for the current movement, kept alive for instant repeat toggles.
  const [mountedSlots, setMountedSlots] = useState<{ movementKey: string; keys: readonly SlotKey[] }>(() => ({
    movementKey: movementSlotKey,
    keys: requestedEdition === 'expanded' ? [] : [`${ui.scrollMode}:${requestedEdition}`],
  }))

  const resetPagination = useCallback((edition: ScoreEdition) => {
    setPaginationReadyByEdition((p) => (p[edition] ? { ...p, [edition]: false } : p))
    setPageCountByEdition((p) => (p[edition] === 1 ? p : { ...p, [edition]: 1 }))
    setCurrentPageByEdition((p) => (p[edition] === 1 ? p : { ...p, [edition]: 1 }))
  }, [])

  // Reset per-movement keep-alive slots when switching works/movements or importing a local score
  useEffect(() => {
    setMountedSlots((prev) => (prev.movementKey === movementSlotKey ? prev : { movementKey: movementSlotKey, keys: [] }))
    setPageCountByEdition(perEdition(1))
    setCurrentPageByEdition(perEdition(1))
    setPaginationReadyByEdition(perEdition(false))
  }, [movementSlotKey])

  // Invalidate an edition's pagination whenever its MusicXML changes (e.g. same-structure .mxl replacement)
  useEffect(() => resetPagination('condensed'), [bundle.musicXml, resetPagination])
  useEffect(() => resetPagination('full'), [bundle.fullScoreXml, resetPagination])

  // Reset the canonical-score resource when movement / URL changes (or hit shared cache immediately)
  useEffect(() => {
    if (!scoreCacheKey) {
      setExpandedResource({ status: 'idle', cacheKey: null, xml: null, error: null })
      return
    }
    const cached = getCachedScoreXml(scoreCacheKey)
    if (cached) {
      setExpandedResource({ status: 'ready', cacheKey: scoreCacheKey, xml: cached, error: null })
    } else {
      setExpandedResource({ status: 'idle', cacheKey: scoreCacheKey, xml: null, error: null })
    }
  }, [scoreCacheKey])

  // Fetch + normalize the canonical score via shared single-flight resource cache
  useEffect(() => {
    if (requestedEdition !== 'expanded' || !scoreCacheKey) return

    const cached = getCachedScoreXml(scoreCacheKey)
    if (cached) {
      setExpandedResource((prev) =>
        prev.status === 'ready' && prev.cacheKey === scoreCacheKey
          ? prev
          : { status: 'ready', cacheKey: scoreCacheKey, xml: cached, error: null }
      )
      return
    }

    const ac = new AbortController()
    let cancelled = false
    setExpandedResource({ status: 'loading', cacheKey: scoreCacheKey, xml: null, error: null })

    void acquireScoreXml(bundleRef.current, ac.signal)
      .then((xml) => {
        if (cancelled) return
        setExpandedResource({ status: 'ready', cacheKey: scoreCacheKey, xml, error: null })
      })
      .catch((err) => {
        if (cancelled) return
        setExpandedResource({
          status: 'error',
          cacheKey: scoreCacheKey,
          xml: null,
          error: err instanceof Error ? err.message : 'Failed to load score',
        })
      })

    return () => {
      cancelled = true
      ac.abort()
    }
  }, [requestedEdition, scoreCacheKey, retryNonce])

  const requestedEditionRef = useRef(requestedEdition)
  requestedEditionRef.current = requestedEdition

  // Quiet idle background prefetch of the canonical score while another edition is on screen
  useEffect(() => {
    if (
      requestedEditionRef.current === 'expanded' ||
      !scoreCacheKey ||
      getCachedScoreXml(scoreCacheKey) !== null
    ) {
      return
    }

    const ac = new AbortController()
    let cancelled = false
    const runPrefetch = () => {
      if (
        cancelled ||
        requestedEditionRef.current === 'expanded' ||
        getCachedScoreXml(scoreCacheKey) !== null
      ) {
        return
      }
      void acquireScoreXml(bundleRef.current, ac.signal)
        .then((xml) => {
          if (cancelled) return
          setExpandedResource((prev) =>
            prev.cacheKey === scoreCacheKey && prev.status === 'idle'
              ? { status: 'ready', cacheKey: scoreCacheKey, xml, error: null }
              : prev
          )
        })
        .catch(() => {
          // Silent on background prefetch; foreground fetch will report & offer Retry if needed
        })
    }

    const ric = (window as unknown as {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
      cancelIdleCallback?: (id: number) => void
    }).requestIdleCallback
    const cic = (window as unknown as { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback

    if (typeof ric === 'function') {
      const idleId = ric(runPrefetch, { timeout: 2000 })
      return () => {
        cancelled = true
        ac.abort()
        cic?.(idleId)
      }
    }

    const timer = window.setTimeout(runPrefetch, 1200)
    return () => {
      cancelled = true
      ac.abort()
      window.clearTimeout(timer)
    }
  }, [scoreCacheKey])

  const readyExpandedXml =
    expandedResource.status === 'ready' && expandedResource.cacheKey === scoreCacheKey
      ? expandedResource.xml
      : null
  const expandedLoadFailed =
    expandedResource.status === 'error' && expandedResource.cacheKey === scoreCacheKey
  const expandedLoadPending = requestedEdition === 'expanded' && !readyExpandedXml && !expandedLoadFailed

  // A failed Expanded load falls back to the condensed score until Retry.
  const displayedEdition: ScoreEdition =
    requestedEdition === 'expanded' && !readyExpandedXml ? 'condensed' : requestedEdition

  const xmlByEdition: Record<ScoreEdition, string | null> = {
    condensed: bundle.musicXml,
    full: bundle.fullScoreXml ?? null,
    expanded: readyExpandedXml,
  }

  useEffect(() => {
    if (expandedLoadPending) window.__fermataScoreReady = false
  }, [expandedLoadPending])

  useEffect(() => resetPagination('expanded'), [readyExpandedXml, resetPagination])

  // Lazily mark the active (mode, edition) slot as mounted (kept alive for instant repeat toggles!)
  useEffect(() => {
    if (expandedLoadPending) return
    const key: SlotKey = `${ui.scrollMode}:${displayedEdition}`
    setMountedSlots((prev) => {
      const base = prev.movementKey === movementSlotKey ? prev : { movementKey: movementSlotKey, keys: [] }
      return base.keys.includes(key) ? base : { ...base, keys: [...base.keys, key] }
    })
  }, [ui.scrollMode, displayedEdition, expandedLoadPending, movementSlotKey])

  // H-02: Only evict the shared canonical resource when the CURRENTLY ACTIVE slot reports an initial
  // engraving failure — a hidden keep-alive slot must never evict an active healthy Expanded slot!
  const engraveErrorHandlers = useMemo(() => {
    const forMode = (mode: ScoreScrollMode) => (failedMusicXml: string, message: string) => {
      if (ui.scrollMode !== mode || !scoreCacheKey || !readyExpandedXml || failedMusicXml !== readyExpandedXml) {
        return
      }
      evictScoreCacheKey(scoreCacheKey)
      setExpandedResource({ status: 'error', cacheKey: scoreCacheKey, xml: null, error: message })
    }
    return { scroll: forMode('scroll'), paged: forMode('paged') }
  }, [ui.scrollMode, scoreCacheKey, readyExpandedXml])

  const handleRetryExpanded = useCallback(() => {
    setRetryNonce((n) => n + 1)
  }, [])

  const pageCallbacks = useMemo(
    () =>
      Object.fromEntries(
        SCORE_EDITIONS.map((edition) => [
          edition,
          {
            onPageCountChange: (count: number) => {
              setPageCountByEdition((p) => (p[edition] === count ? p : { ...p, [edition]: count }))
              setPaginationReadyByEdition((p) => (p[edition] ? p : { ...p, [edition]: true }))
            },
            onCurrentPageChange: (page: number) =>
              setCurrentPageByEdition((p) => (p[edition] === page ? p : { ...p, [edition]: page })),
          },
        ])
      ) as Record<ScoreEdition, { onPageCountChange: (count: number) => void; onCurrentPageChange: (page: number) => void }>,
    []
  )

  const activePageCount = pageCountByEdition[displayedEdition]
  const activeCurrentPage = currentPageByEdition[displayedEdition]
  const activePaginationReady =
    !isScrollMode &&
    !expandedLoadPending &&
    paginationReadyByEdition[displayedEdition] &&
    activePageCount > 0
  const handleManualPageTurn = useCallback(
    (delta: -1 | 1) => {
      if (controller.getFrame().isPlaying) {
        controller.pause()
      }
      setCurrentPageByEdition((prev) => ({
        ...prev,
        [displayedEdition]: Math.max(1, Math.min(activePageCount, prev[displayedEdition] + delta)),
      }))
    },
    [displayedEdition, activePageCount, controller]
  )

  // Publish score pagination & edition controls to Shell (Studio Bar + Settings Panel)
  useEffect(() => {
    actions.reportScoreShellBridge({
      currentPage: activeCurrentPage,
      pageCount: activePageCount,
      paginationReady: activePaginationReady,
      onPageTurn: handleManualPageTurn,
      editions,
      expandedLoadPending,
      expandedLoadFailed: expandedLoadFailed && requestedEdition === 'expanded',
      displayedEdition,
      onRetryExpanded: handleRetryExpanded,
    })
  }, [
    actions,
    activeCurrentPage,
    activePageCount,
    activePaginationReady,
    handleManualPageTurn,
    editions,
    expandedLoadPending,
    expandedLoadFailed,
    requestedEdition,
    displayedEdition,
    handleRetryExpanded,
  ])

  useEffect(() => {
    return () => actions.reportScoreShellBridge(null)
  }, [actions])

  // Capture puts the frozen display XML (of any edition) in the condensed slot.
  const condensedSlotEdition = surface === 'capture' ? ui.scoreEditionByMode[ui.scrollMode] : 'condensed'

  return (
    <div className="flex h-full min-h-0 flex-col">
      {expandedLoadPending && (
        <div className="flex min-h-0 flex-1 items-center justify-center text-sm text-[var(--fm-ink-muted)]">
          <span className="font-serif-editorial tracking-wide">{t('score.loadingExpanded')}</span>
        </div>
      )}

      {mountedSlots.movementKey === movementSlotKey &&
        SCROLL_MODES.flatMap((mode) =>
          SCORE_EDITIONS.map((edition) => {
            const xml = xmlByEdition[edition]
            if (!xml || !mountedSlots.keys.includes(`${mode}:${edition}`)) return null
            const shown = !expandedLoadPending && ui.scrollMode === mode && displayedEdition === edition
            const viewEdition = edition === 'condensed' ? condensedSlotEdition : edition
            return (
              <div
                key={`${movementSlotKey}:${mode}:${edition}`}
                className={shown ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
              >
                {mode === 'scroll' ? (
                  <ContinuousScoreView
                    bundle={bundle}
                    ui={ui}
                    edition={viewEdition}
                    musicXml={xml}
                    active={shown}
                    onEngraveError={engraveErrorHandlers.scroll}
                  />
                ) : (
                  <PagedScoreView
                    bundle={bundle}
                    ui={ui}
                    edition={viewEdition}
                    musicXml={xml}
                    active={shown}
                    currentPage={currentPageByEdition[edition]}
                    onPageCountChange={pageCallbacks[edition].onPageCountChange}
                    onCurrentPageChange={pageCallbacks[edition].onCurrentPageChange}
                    onEngraveError={engraveErrorHandlers.paged}
                  />
                )}
              </div>
            )
          })
        )}
    </div>
  )
})
