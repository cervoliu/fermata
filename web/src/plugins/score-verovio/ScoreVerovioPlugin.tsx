import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { PluginProps, ScoreEdition } from '../../core/types'
import { useFermata } from '../../core/context'
import {
  acquireFullScoreXml,
  buildFullScoreCacheKey,
  evictFullScoreCacheKey,
  getCachedFullScoreXml,
} from '../../core/scoreResources'
import { useLocale } from '../../i18n/context'
import { ContinuousScoreView } from './ContinuousScoreView'
import { PagedScoreView } from './PagedScoreView'

interface FullScoreResource {
  status: 'idle' | 'loading' | 'ready' | 'error'
  cacheKey: string | null
  xml: string | null
  error: string | null
}

export const ScoreVerovioPlugin: React.FC<PluginProps> = React.memo(({ bundle, ui }) => {
  const { controller, actions, surface } = useFermata()
  const { t } = useLocale()
  const [pageCountByEdition, setPageCountByEdition] = useState<Record<ScoreEdition, number>>({
    condensed: 1,
    full: 1,
  })
  const [currentPageByEdition, setCurrentPageByEdition] = useState<Record<ScoreEdition, number>>({
    condensed: 1,
    full: 1,
  })
  const [retryNonce, setRetryNonce] = useState(0)

  const isScrollMode = ui.scrollMode === 'scroll'
  const hasFullScore = Boolean(bundle.fullScoreUrl)

  const requestedScrollEdition: ScoreEdition = hasFullScore ? ui.scoreEditionByMode.scroll : 'condensed'
  const requestedPagedEdition: ScoreEdition = hasFullScore ? ui.scoreEditionByMode.paged : 'condensed'
  const activeRequestedEdition: ScoreEdition = isScrollMode
    ? requestedScrollEdition
    : requestedPagedEdition

  const movementSlotKey = `${bundle.work.workId}|${bundle.movementId}`

  const fullScoreCacheKey = useMemo(() => buildFullScoreCacheKey(bundle), [bundle])
  const bundleRef = useRef(bundle)
  bundleRef.current = bundle

  const [fullResource, setFullResource] = useState<FullScoreResource>({
    status: 'idle',
    cacheKey: null,
    xml: null,
    error: null,
  })

  // Track which (mode, edition) slots have been visited for the current movement (zero-ms repeat toggle!)
  const [mountedSlots, setMountedSlots] = useState<{
    movementKey: string
    scrollCondensed: boolean
    scrollFull: boolean
    pagedCondensed: boolean
    pagedFull: boolean
  }>(() => ({
    movementKey: movementSlotKey,
    scrollCondensed: isScrollMode && requestedScrollEdition === 'condensed',
    scrollFull: false,
    pagedCondensed: !isScrollMode && requestedPagedEdition === 'condensed',
    pagedFull: false,
  }))

  const [paginationReadyByEdition, setPaginationReadyByEdition] = useState<{
    condensed: boolean
    full: boolean
  }>({ condensed: false, full: false })

  // Reset per-movement keep-alive slots when switching works/movements or importing a local score
  useEffect(() => {
    setMountedSlots((prev) =>
      prev.movementKey === movementSlotKey
        ? prev
        : {
            movementKey: movementSlotKey,
            scrollCondensed: false,
            scrollFull: false,
            pagedCondensed: false,
            pagedFull: false,
          }
    )
    setPageCountByEdition({ condensed: 1, full: 1 })
    setCurrentPageByEdition({ condensed: 1, full: 1 })
    setPaginationReadyByEdition({ condensed: false, full: false })
  }, [movementSlotKey])

  // Invalidate condensed-score pagination immediately whenever study MusicXML changes (e.g. same-structure .mxl replacement)
  useEffect(() => {
    setPaginationReadyByEdition((prev) => (prev.condensed ? { ...prev, condensed: false } : prev))
    setPageCountByEdition((prev) => (prev.condensed === 1 ? prev : { ...prev, condensed: 1 }))
    setCurrentPageByEdition((prev) => (prev.condensed === 1 ? prev : { ...prev, condensed: 1 }))
  }, [bundle.musicXml])

  // Reset full-score resource state when movement / URL changes (or hit shared cache immediately)
  useEffect(() => {
    if (!fullScoreCacheKey) {
      setFullResource({ status: 'idle', cacheKey: null, xml: null, error: null })
      return
    }
    const cached = getCachedFullScoreXml(fullScoreCacheKey)
    if (cached) {
      setFullResource({ status: 'ready', cacheKey: fullScoreCacheKey, xml: cached, error: null })
    } else {
      setFullResource({ status: 'idle', cacheKey: fullScoreCacheKey, xml: null, error: null })
    }
  }, [fullScoreCacheKey])

  // Fetch + normalize full orchestral score via shared single-flight resource cache
  useEffect(() => {
    if (activeRequestedEdition !== 'full' || !fullScoreCacheKey) return

    const cached = getCachedFullScoreXml(fullScoreCacheKey)
    if (cached) {
      setFullResource((prev) =>
        prev.status === 'ready' && prev.cacheKey === fullScoreCacheKey
          ? prev
          : { status: 'ready', cacheKey: fullScoreCacheKey, xml: cached, error: null }
      )
      return
    }

    const ac = new AbortController()
    let cancelled = false
    setFullResource({ status: 'loading', cacheKey: fullScoreCacheKey, xml: null, error: null })

    void acquireFullScoreXml(bundleRef.current, ac.signal)
      .then((xml) => {
        if (cancelled) return
        setFullResource({ status: 'ready', cacheKey: fullScoreCacheKey, xml, error: null })
      })
      .catch((err) => {
        if (cancelled) return
        setFullResource({
          status: 'error',
          cacheKey: fullScoreCacheKey,
          xml: null,
          error: err instanceof Error ? err.message : 'Failed to load full score',
        })
      })

    return () => {
      cancelled = true
      ac.abort()
    }
  }, [activeRequestedEdition, fullScoreCacheKey, retryNonce])

  const activeRequestedEditionRef = useRef(activeRequestedEdition)
  activeRequestedEditionRef.current = activeRequestedEdition

  // Quiet idle background prefetch of full.mxl while user starts on condensed score
  useEffect(() => {
    if (
      activeRequestedEditionRef.current === 'full' ||
      !fullScoreCacheKey ||
      getCachedFullScoreXml(fullScoreCacheKey) !== null
    ) {
      return
    }

    const ac = new AbortController()
    let cancelled = false
    const runPrefetch = () => {
      if (
        cancelled ||
        activeRequestedEditionRef.current === 'full' ||
        getCachedFullScoreXml(fullScoreCacheKey) !== null
      ) {
        return
      }
      void acquireFullScoreXml(bundleRef.current, ac.signal)
        .then((xml) => {
          if (cancelled) return
          setFullResource((prev) =>
            prev.cacheKey === fullScoreCacheKey && prev.status === 'idle'
              ? { status: 'ready', cacheKey: fullScoreCacheKey, xml, error: null }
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
  }, [fullScoreCacheKey])

  const readyFullXml =
    fullResource.status === 'ready' && fullResource.cacheKey === fullScoreCacheKey
      ? fullResource.xml
      : null
  const fullLoadFailed =
    fullResource.status === 'error' && fullResource.cacheKey === fullScoreCacheKey
  const fullLoadPending =
    activeRequestedEdition === 'full' && hasFullScore && !readyFullXml && !fullLoadFailed

  const activeDisplayedEdition: ScoreEdition =
    activeRequestedEdition === 'full' && readyFullXml ? 'full' : 'condensed'

  useEffect(() => {
    if (fullLoadPending) window.__fermataScoreReady = false
  }, [fullLoadPending])

  // Invalidate Full pagination whenever the resolved Full XML changes
  useEffect(() => {
    setPaginationReadyByEdition((prev) => (prev.full ? { ...prev, full: false } : prev))
    setPageCountByEdition((prev) => (prev.full === 1 ? prev : { ...prev, full: 1 }))
    setCurrentPageByEdition((prev) => (prev.full === 1 ? prev : { ...prev, full: 1 }))
  }, [readyFullXml])

  // Lazily mark the active (mode, edition) slot as mounted (kept alive for instant repeat toggles!)
  useEffect(() => {
    if (fullLoadPending) return
    setMountedSlots((prev) => {
      const base =
        prev.movementKey === movementSlotKey
          ? prev
          : {
              movementKey: movementSlotKey,
              scrollCondensed: false,
              scrollFull: false,
              pagedCondensed: false,
              pagedFull: false,
            }
      if (isScrollMode && activeDisplayedEdition === 'condensed' && !base.scrollCondensed) {
        return { ...base, scrollCondensed: true }
      }
      if (isScrollMode && activeDisplayedEdition === 'full' && readyFullXml && !base.scrollFull) {
        return { ...base, scrollFull: true }
      }
      if (!isScrollMode && activeDisplayedEdition === 'condensed' && !base.pagedCondensed) {
        return { ...base, pagedCondensed: true }
      }
      if (!isScrollMode && activeDisplayedEdition === 'full' && readyFullXml && !base.pagedFull) {
        return { ...base, pagedFull: true }
      }
      return prev
    })
  }, [isScrollMode, activeDisplayedEdition, fullLoadPending, readyFullXml, movementSlotKey])

  // H-02: Only evict the shared Full resource when the CURRENTLY ACTIVE slot reports an initial
  // engraving failure — a hidden keep-alive slot must never evict an active healthy Full slot!
  const handleScrollEngraveError = useCallback(
    (failedMusicXml: string, message: string) => {
      if (!isScrollMode || !fullScoreCacheKey || !readyFullXml || failedMusicXml !== readyFullXml) {
        return
      }
      evictFullScoreCacheKey(fullScoreCacheKey)
      setFullResource({
        status: 'error',
        cacheKey: fullScoreCacheKey,
        xml: null,
        error: message,
      })
    },
    [isScrollMode, fullScoreCacheKey, readyFullXml]
  )

  const handlePagedEngraveError = useCallback(
    (failedMusicXml: string, message: string) => {
      if (isScrollMode || !fullScoreCacheKey || !readyFullXml || failedMusicXml !== readyFullXml) {
        return
      }
      evictFullScoreCacheKey(fullScoreCacheKey)
      setFullResource({
        status: 'error',
        cacheKey: fullScoreCacheKey,
        xml: null,
        error: message,
      })
    },
    [isScrollMode, fullScoreCacheKey, readyFullXml]
  )

  const handleRetryFullScore = useCallback(() => {
    setRetryNonce((n) => n + 1)
  }, [])

  const setCondensedPageCount = useCallback((count: number) => {
    setPageCountByEdition((p) => (p.condensed === count ? p : { ...p, condensed: count }))
    setPaginationReadyByEdition((p) => (p.condensed ? p : { ...p, condensed: true }))
  }, [])
  const setFullPageCount = useCallback((count: number) => {
    setPageCountByEdition((p) => (p.full === count ? p : { ...p, full: count }))
    setPaginationReadyByEdition((p) => (p.full ? p : { ...p, full: true }))
  }, [])
  const setCondensedCurrentPage = useCallback(
    (page: number) =>
      setCurrentPageByEdition((p) => (p.condensed === page ? p : { ...p, condensed: page })),
    []
  )
  const setFullCurrentPage = useCallback(
    (page: number) => setCurrentPageByEdition((p) => (p.full === page ? p : { ...p, full: page })),
    []
  )

  const activePageCount = pageCountByEdition[activeDisplayedEdition]
  const activeCurrentPage = currentPageByEdition[activeDisplayedEdition]
  const activePaginationReady =
    !isScrollMode &&
    !fullLoadPending &&
    paginationReadyByEdition[activeDisplayedEdition] &&
    activePageCount > 0
  const handleManualPageTurn = useCallback(
    (delta: -1 | 1) => {
      if (controller.getFrame().isPlaying) {
        controller.pause()
      }
      setCurrentPageByEdition((prev) => ({
        ...prev,
        [activeDisplayedEdition]: Math.max(
          1,
          Math.min(activePageCount, prev[activeDisplayedEdition] + delta)
        ),
      }))
    },
    [activeDisplayedEdition, activePageCount, controller]
  )

  // Publish score pagination & full-score recovery controls to Shell (Studio Bar + Settings Panel)
  useEffect(() => {
    actions.reportScoreShellBridge({
      currentPage: activeCurrentPage,
      pageCount: activePageCount,
      paginationReady: activePaginationReady,
      onPageTurn: handleManualPageTurn,
      hasFullScore,
      fullLoadPending,
      fullLoadFailed: fullLoadFailed && activeRequestedEdition === 'full',
      displayedEdition: activeDisplayedEdition,
      onRetryFullScore: handleRetryFullScore,
    })
  }, [
    actions,
    activeCurrentPage,
    activePageCount,
    activePaginationReady,
    handleManualPageTurn,
    hasFullScore,
    fullLoadPending,
    fullLoadFailed,
    activeRequestedEdition,
    activeDisplayedEdition,
    handleRetryFullScore,
  ])

  useEffect(() => {
    return () => actions.reportScoreShellBridge(null)
  }, [actions])

  // Capture puts the frozen display XML (possibly full) in the base slot.
  // Interactive fallback always displays the condensed score (study XML), even after a failed full load.
  const baseEdition = surface === 'capture' ? ui.scoreEditionByMode[ui.scrollMode] : 'condensed'
  const showScrollCondensed = isScrollMode && !fullLoadPending && activeDisplayedEdition === 'condensed'
  const showScrollFull =
    isScrollMode && !fullLoadPending && activeDisplayedEdition === 'full' && Boolean(readyFullXml)
  const showPagedCondensed = !isScrollMode && !fullLoadPending && activeDisplayedEdition === 'condensed'
  const showPagedFull =
    !isScrollMode && !fullLoadPending && activeDisplayedEdition === 'full' && Boolean(readyFullXml)

  return (
    <div className="flex h-full min-h-0 flex-col">
      {fullLoadPending && (
        <div className="flex min-h-0 flex-1 items-center justify-center text-sm text-[var(--fm-ink-muted)]">
          <span className="font-serif-editorial tracking-wide">{t('score.loadingFull')}</span>
        </div>
      )}

      {mountedSlots.movementKey === movementSlotKey && mountedSlots.scrollCondensed && (
        <div
          key={`${movementSlotKey}:scroll:condensed`}
          className={showScrollCondensed ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
        >
          <ContinuousScoreView
            bundle={bundle}
            ui={ui}
            edition={baseEdition}
            musicXml={bundle.musicXml}
            active={showScrollCondensed}
            onEngraveError={handleScrollEngraveError}
          />
        </div>
      )}

      {mountedSlots.movementKey === movementSlotKey && mountedSlots.scrollFull && readyFullXml && (
        <div
          key={`${movementSlotKey}:scroll:full`}
          className={showScrollFull ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
        >
          <ContinuousScoreView
            bundle={bundle}
            ui={ui}
            edition="full"
            musicXml={readyFullXml}
            active={showScrollFull}
            onEngraveError={handleScrollEngraveError}
          />
        </div>
      )}

      {mountedSlots.movementKey === movementSlotKey && mountedSlots.pagedCondensed && (
        <div
          key={`${movementSlotKey}:paged:condensed`}
          className={showPagedCondensed ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
        >
          <PagedScoreView
            bundle={bundle}
            ui={ui}
            edition={baseEdition}
            musicXml={bundle.musicXml}
            active={showPagedCondensed}
            currentPage={currentPageByEdition.condensed}
            onPageCountChange={setCondensedPageCount}
            onCurrentPageChange={setCondensedCurrentPage}
            onEngraveError={handlePagedEngraveError}
          />
        </div>
      )}

      {mountedSlots.movementKey === movementSlotKey && mountedSlots.pagedFull && readyFullXml && (
        <div
          key={`${movementSlotKey}:paged:full`}
          className={showPagedFull ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
        >
          <PagedScoreView
            bundle={bundle}
            ui={ui}
            edition="full"
            musicXml={readyFullXml}
            active={showPagedFull}
            currentPage={currentPageByEdition.full}
            onPageCountChange={setFullPageCount}
            onCurrentPageChange={setFullCurrentPage}
            onEngraveError={handlePagedEngraveError}
          />
        </div>
      )}
    </div>
  )
})
