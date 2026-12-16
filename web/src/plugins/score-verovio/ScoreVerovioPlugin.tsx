import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { PluginProps, ScoreEdition } from '../../core/types'
import { useFermata } from '../../core/context'
import { loadFullScoreMusicXml } from '../../core/workLoader'
import { useLocale } from '../../i18n/context'
import { ContinuousScoreView } from './ContinuousScoreView'
import { PagedScoreView } from './PagedScoreView'

interface FullScoreResource {
  status: 'idle' | 'loading' | 'ready' | 'error'
  cacheKey: string | null
  xml: string | null
  error: string | null
}

const MAX_FULL_SCORE_CACHE = 4

export const ScoreVerovioPlugin: React.FC<PluginProps> = React.memo(({ bundle, ui }) => {
  const { controller, actions } = useFermata()
  const { t } = useLocale()
  const [pageCountByEdition, setPageCountByEdition] = useState<Record<ScoreEdition, number>>({
    study: 1,
    full: 1,
  })
  const [currentPageByEdition, setCurrentPageByEdition] = useState<Record<ScoreEdition, number>>({
    study: 1,
    full: 1,
  })
  const [retryNonce, setRetryNonce] = useState(0)

  const isScrollMode = ui.scrollMode === 'scroll'
  const hasFullScore = Boolean(bundle.fullScoreUrl)

  const requestedScrollEdition: ScoreEdition = hasFullScore ? ui.scoreEditionByMode.scroll : 'study'
  const requestedPagedEdition: ScoreEdition = hasFullScore ? ui.scoreEditionByMode.paged : 'study'
  const activeRequestedEdition: ScoreEdition = isScrollMode
    ? requestedScrollEdition
    : requestedPagedEdition

  const movementSlotKey = `${bundle.work.workId}|${bundle.movementId}|${bundle.isExternalImport ? 'ext' : 'std'}`

  const fullScoreCacheKey = useMemo(() => {
    if (!bundle.fullScoreUrl) return null
    const rm = bundle.reductionMap
    // M-02: Include every normalization-relevant meter & reductionMap input in cache identity
    return [
      bundle.work.workId,
      bundle.movementId,
      bundle.fullScoreUrl,
      bundle.meter.numerator,
      bundle.meter.denominator,
      bundle.meter.pickupBeats,
      bundle.meter.totalMeasures,
      bundle.fullScorePreNormalized ? 'pre' : 'norm',
      rm?.trimmedLeadInBars ?? 0,
      rm?.hasPickup ? 1 : 0,
      rm?.pickupTrimQl ?? 0,
      rm?.pickupPadLeftQl ?? 0,
    ].join('|')
  }, [
    bundle.work.workId,
    bundle.movementId,
    bundle.fullScoreUrl,
    bundle.meter.numerator,
    bundle.meter.denominator,
    bundle.meter.pickupBeats,
    bundle.meter.totalMeasures,
    bundle.fullScorePreNormalized,
    bundle.reductionMap,
  ])

  const fullScoreCacheRef = useRef<Map<string, string>>(new Map())
  // M-05: Single shared in-flight load registry per cacheKey so background prefetch promotes
  // seamlessly to foreground without aborting/repeating fetches, and cleanup is identity-guarded.
  const inflightFullLoadsRef = useRef<Map<string, { promise: Promise<string>; ac: AbortController }>>(
    new Map()
  )
  const [fullResource, setFullResource] = useState<FullScoreResource>({
    status: 'idle',
    cacheKey: null,
    xml: null,
    error: null,
  })

  // Abort any in-flight full-score loads on unmount only
  useEffect(() => {
    const loads = inflightFullLoadsRef.current
    return () => {
      for (const entry of loads.values()) {
        entry.ac.abort()
      }
      loads.clear()
    }
  }, [])

  const acquireFullScore = useCallback(
    (cacheKey: string, url: string): Promise<string> => {
      const cached = fullScoreCacheRef.current.get(cacheKey)
      if (cached) return Promise.resolve(cached)

      const existing = inflightFullLoadsRef.current.get(cacheKey)
      if (existing) return existing.promise

      const ac = new AbortController()
      const entry = {
        ac,
        promise: loadFullScoreMusicXml(
          url,
          bundle.meter,
          bundle.reductionMap,
          Boolean(bundle.fullScorePreNormalized),
          ac.signal
        )
          .then((xml) => {
            const cache = fullScoreCacheRef.current
            cache.delete(cacheKey)
            cache.set(cacheKey, xml)
            while (cache.size > MAX_FULL_SCORE_CACHE) {
              const oldest = cache.keys().next().value
              if (oldest) cache.delete(oldest)
              else break
            }
            return xml
          })
          .finally(() => {
            if (inflightFullLoadsRef.current.get(cacheKey) === entry) {
              inflightFullLoadsRef.current.delete(cacheKey)
            }
          }),
      }
      inflightFullLoadsRef.current.set(cacheKey, entry)
      return entry.promise
    },
    [bundle.meter, bundle.reductionMap, bundle.fullScorePreNormalized]
  )

  // Track which (mode, edition) slots have been visited for the current movement (zero-ms repeat toggle!)
  const [mountedSlots, setMountedSlots] = useState<{
    movementKey: string
    scrollStudy: boolean
    scrollFull: boolean
    pagedStudy: boolean
    pagedFull: boolean
  }>(() => ({
    movementKey: movementSlotKey,
    scrollStudy: isScrollMode && requestedScrollEdition === 'study',
    scrollFull: false,
    pagedStudy: !isScrollMode && requestedPagedEdition === 'study',
    pagedFull: false,
  }))

  const [paginationReadyByEdition, setPaginationReadyByEdition] = useState<{
    study: boolean
    full: boolean
  }>({ study: false, full: false })

  // Reset per-movement keep-alive slots when switching works/movements or importing a local score
  useEffect(() => {
    setMountedSlots((prev) =>
      prev.movementKey === movementSlotKey
        ? prev
        : {
            movementKey: movementSlotKey,
            scrollStudy: false,
            scrollFull: false,
            pagedStudy: false,
            pagedFull: false,
          }
    )
    setPageCountByEdition({ study: 1, full: 1 })
    setCurrentPageByEdition({ study: 1, full: 1 })
    setPaginationReadyByEdition({ study: false, full: false })
  }, [movementSlotKey])

  // Invalidate Study pagination immediately whenever study MusicXML changes (e.g. same-structure .mxl replacement)
  useEffect(() => {
    setPaginationReadyByEdition((prev) => (prev.study ? { ...prev, study: false } : prev))
    setPageCountByEdition((prev) => (prev.study === 1 ? prev : { ...prev, study: 1 }))
    setCurrentPageByEdition((prev) => (prev.study === 1 ? prev : { ...prev, study: 1 }))
  }, [bundle.musicXml])

  // Reset full-score resource state when movement / URL changes (or hit cache immediately)
  useEffect(() => {
    // Abort stale in-flight fetches belonging to previous movements
    for (const [k, entry] of Array.from(inflightFullLoadsRef.current.entries())) {
      if (k !== fullScoreCacheKey) {
        entry.ac.abort()
        inflightFullLoadsRef.current.delete(k)
      }
    }
    if (!fullScoreCacheKey) {
      setFullResource({ status: 'idle', cacheKey: null, xml: null, error: null })
      return
    }
    const cached = fullScoreCacheRef.current.get(fullScoreCacheKey)
    if (cached) {
      setFullResource({ status: 'ready', cacheKey: fullScoreCacheKey, xml: cached, error: null })
    } else {
      setFullResource({ status: 'idle', cacheKey: fullScoreCacheKey, xml: null, error: null })
    }
  }, [fullScoreCacheKey])

  // Fetch + normalize full orchestral score when actively requested (promotes in-flight prefetch seamlessly — M-05)
  useEffect(() => {
    if (activeRequestedEdition !== 'full' || !bundle.fullScoreUrl || !fullScoreCacheKey) return

    const cached = fullScoreCacheRef.current.get(fullScoreCacheKey)
    if (cached) {
      setFullResource((prev) =>
        prev.status === 'ready' && prev.cacheKey === fullScoreCacheKey
          ? prev
          : { status: 'ready', cacheKey: fullScoreCacheKey, xml: cached, error: null }
      )
      return
    }

    let cancelled = false
    setFullResource({ status: 'loading', cacheKey: fullScoreCacheKey, xml: null, error: null })

    void acquireFullScore(fullScoreCacheKey, bundle.fullScoreUrl)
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
    }
  }, [activeRequestedEdition, bundle.fullScoreUrl, fullScoreCacheKey, retryNonce, acquireFullScore])

  // Quiet idle background prefetch of full.mxl while user starts on Study Score (promotes cleanly on switch — M-05)
  useEffect(() => {
    if (
      activeRequestedEdition === 'full' ||
      !bundle.fullScoreUrl ||
      !fullScoreCacheKey ||
      fullScoreCacheRef.current.has(fullScoreCacheKey) ||
      inflightFullLoadsRef.current.has(fullScoreCacheKey)
    ) {
      return
    }

    let cancelled = false
    const url = bundle.fullScoreUrl
    const runPrefetch = () => {
      if (cancelled || fullScoreCacheRef.current.has(fullScoreCacheKey)) return
      void acquireFullScore(fullScoreCacheKey, url)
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
        cic?.(idleId)
      }
    }

    const timer = window.setTimeout(runPrefetch, 1200)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [activeRequestedEdition, bundle.fullScoreUrl, fullScoreCacheKey, acquireFullScore])

  const readyFullXml =
    fullResource.status === 'ready' && fullResource.cacheKey === fullScoreCacheKey
      ? fullResource.xml
      : null
  const fullLoadFailed =
    fullResource.status === 'error' && fullResource.cacheKey === fullScoreCacheKey
  const fullLoadPending =
    activeRequestedEdition === 'full' && hasFullScore && !readyFullXml && !fullLoadFailed

  const activeDisplayedEdition: ScoreEdition =
    activeRequestedEdition === 'full' && readyFullXml ? 'full' : 'study'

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
              scrollStudy: false,
              scrollFull: false,
              pagedStudy: false,
              pagedFull: false,
            }
      if (isScrollMode && activeDisplayedEdition === 'study' && !base.scrollStudy) {
        return { ...base, scrollStudy: true }
      }
      if (isScrollMode && activeDisplayedEdition === 'full' && readyFullXml && !base.scrollFull) {
        return { ...base, scrollFull: true }
      }
      if (!isScrollMode && activeDisplayedEdition === 'study' && !base.pagedStudy) {
        return { ...base, pagedStudy: true }
      }
      if (!isScrollMode && activeDisplayedEdition === 'full' && readyFullXml && !base.pagedFull) {
        return { ...base, pagedFull: true }
      }
      return prev
    })
  }, [isScrollMode, activeDisplayedEdition, fullLoadPending, readyFullXml, movementSlotKey])

  const handleMotifSeek = (motifId: string) => {
    const motif = bundle.motifs.find((item) => item.id === motifId)
    if (!motif || motif.occurrences.length === 0) return
    const curTick = controller.getFrame().tick
    const nextOcc =
      motif.occurrences.find((o) => o.tickStart > curTick + 10) ?? motif.occurrences[0]
    actions.seekTick(nextOcc.tickStart)
  }

  // H-02: Only evict the shared Full resource when the CURRENTLY ACTIVE slot reports an initial
  // engraving failure — a hidden keep-alive slot must never evict an active healthy Full slot!
  const handleScrollEngraveError = useCallback(
    (failedMusicXml: string, message: string) => {
      if (!isScrollMode || !fullScoreCacheKey || !readyFullXml || failedMusicXml !== readyFullXml) {
        return
      }
      fullScoreCacheRef.current.delete(fullScoreCacheKey)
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
      fullScoreCacheRef.current.delete(fullScoreCacheKey)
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

  const setStudyPageCount = useCallback((count: number) => {
    setPageCountByEdition((p) => (p.study === count ? p : { ...p, study: count }))
    setPaginationReadyByEdition((p) => (p.study ? p : { ...p, study: true }))
  }, [])
  const setFullPageCount = useCallback((count: number) => {
    setPageCountByEdition((p) => (p.full === count ? p : { ...p, full: count }))
    setPaginationReadyByEdition((p) => (p.full ? p : { ...p, full: true }))
  }, [])
  const setStudyCurrentPage = useCallback(
    (page: number) =>
      setCurrentPageByEdition((p) => (p.study === page ? p : { ...p, study: page })),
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

  const showScrollStudy = isScrollMode && !fullLoadPending && activeDisplayedEdition === 'study'
  const showScrollFull =
    isScrollMode && !fullLoadPending && activeDisplayedEdition === 'full' && Boolean(readyFullXml)
  const showPagedStudy = !isScrollMode && !fullLoadPending && activeDisplayedEdition === 'study'
  const showPagedFull =
    !isScrollMode && !fullLoadPending && activeDisplayedEdition === 'full' && Boolean(readyFullXml)
  const isBroadcast = ui.mode === 'broadcast'

  return (
    <div className="flex h-full min-h-0 flex-col">
      {fullLoadPending && (
        <div className="flex min-h-0 flex-1 items-center justify-center text-sm text-[var(--fm-ink-muted)]">
          <span className="font-serif-editorial tracking-wide">{t('score.loadingFull')}</span>
        </div>
      )}

      {mountedSlots.movementKey === movementSlotKey && mountedSlots.scrollStudy && (
        <div
          key={`${movementSlotKey}:scroll:study`}
          className={showScrollStudy ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
        >
          <ContinuousScoreView
            bundle={bundle}
            ui={ui}
            musicXml={bundle.musicXml}
            adaptiveCondense={ui.adaptiveCondense}
            active={showScrollStudy}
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
            musicXml={readyFullXml}
            adaptiveCondense={ui.adaptiveCondense}
            active={showScrollFull}
            onEngraveError={handleScrollEngraveError}
          />
        </div>
      )}

      {mountedSlots.movementKey === movementSlotKey && mountedSlots.pagedStudy && (
        <div
          key={`${movementSlotKey}:paged:study`}
          className={showPagedStudy ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
        >
          <PagedScoreView
            bundle={bundle}
            ui={ui}
            musicXml={bundle.musicXml}
            active={showPagedStudy}
            currentPage={currentPageByEdition.study}
            onPageCountChange={setStudyPageCount}
            onCurrentPageChange={setStudyCurrentPage}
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
            musicXml={readyFullXml}
            active={showPagedFull}
            currentPage={currentPageByEdition.full}
            onPageCountChange={setFullPageCount}
            onCurrentPageChange={setFullCurrentPage}
            onEngraveError={handlePagedEngraveError}
          />
        </div>
      )}

      {/* Pure motif legend (hidden completely when movement has no motifs; passive spans in Broadcast) */}
      {bundle.motifs.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-[var(--fm-hairline)] px-5 py-2 text-[11px]">
          {bundle.motifs.map((motif) => {
            const isSelected = ui.activeMotifId === motif.id
            const dimmed = Boolean(ui.activeMotifId && !isSelected)
            const swatch = (
              <>
                <span
                  className="inline-block h-[7px] w-[7px] shrink-0 rounded-full"
                  style={{ backgroundColor: motif.color, opacity: isSelected ? 0.95 : 0.72 }}
                />
                <span
                  className={
                    isSelected
                      ? 'font-medium text-[var(--fm-ink)]'
                      : 'text-[var(--fm-ink-secondary)]'
                  }
                >
                  {motif.code} {motif.name}
                </span>
              </>
            )

            if (isBroadcast) {
              return (
                <span
                  key={motif.id}
                  className={`inline-flex items-center gap-1.5 ${dimmed ? 'opacity-45' : 'opacity-100'}`}
                >
                  {swatch}
                </span>
              )
            }

            return (
              <button
                key={motif.id}
                type="button"
                onClick={() => handleMotifSeek(motif.id)}
                title={`${motif.description}${t('score.motifTitleSuffix')}`}
                className={`inline-flex cursor-pointer items-center gap-1.5 transition-opacity ${
                  dimmed ? 'opacity-45 hover:opacity-80' : 'opacity-100 hover:opacity-80'
                }`}
              >
                {swatch}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
})
