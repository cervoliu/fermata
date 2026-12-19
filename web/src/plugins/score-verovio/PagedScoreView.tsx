import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { PluginProps, RenderFrame } from '../../core/types'
import { useFermata } from '../../core/context'
import { useCaptureCoordinator } from '../../render/CaptureProvider'
import { useLocale } from '../../i18n/context'
import { barBeatToTick, hasPickupMeasure, measureEndTick } from '../../core/tickMapper'
import { sha256Text } from '../../core/alignClient'
import {
  buildPartStaffMap,
  findLastIndexAtOrBefore,
  TimemapTables,
} from './timemapIndex'
import {
  applyActiveHighlights,
  clearActiveHighlights,
  createVerovioSessionKey,
  engravePagedScore,
  extractFallbackStaffLabels,
  isValidCoord,
  renderPagedScorePage,
  resolveDirCollisions,
} from './verovioToolkit'
import { extractScoreRosterFromXml } from './occurrencePassageModel'
import {
  applyPersistentMotifPaint,
  buildNoteMotifColorMap,
  clearPersistentMotifPaint,
  createEmptyMotifPaintedState,
  type MeasureMotifSlice,
  type MotifPaintedState,
  type MotifPaintIndex,
  type StaffRosterLookup,
} from './motifNoteBindings'

interface CachedMeasureGeom {
  mNum: number
  systemId: string
  contentLeftPx: number
  rightPx: number
  topPx: number
  heightPx: number
}

interface CachedPlayheadAnchor {
  tick: number
  mNum: number
  systemId: string
  xPx: number
  topPx: number
  heightPx: number
}

export interface PagedScoreViewProps extends PluginProps {
  musicXml: string
  active: boolean
  currentPage: number
  onPageCountChange: (count: number) => void
  onCurrentPageChange: (page: number) => void
  onEngraveError?: (failedMusicXml: string, message: string) => void
}

function getElementHostX(el: Element, hostRect: DOMRect, scrollLeft: number): number | null {
  const r = el.getBoundingClientRect()
  if (r.width === 0 && r.height === 0) return null
  const x = r.left - hostRect.left + scrollLeft
  return isValidCoord(x) ? x : null
}

export const PagedScoreView: React.FC<PagedScoreViewProps> = React.memo(({
  bundle,
  ui,
  musicXml,
  active,
  currentPage,
  onPageCountChange,
  onCurrentPageChange,
  onEngraveError,
}) => {
  const { controller, actions, surface } = useFermata()
  const captureCoordinator = useCaptureCoordinator()
  const isCaptureSurface = surface === 'capture'
  const { t } = useLocale()
  const hostRef = useRef<HTMLDivElement | null>(null)
  const playheadRef = useRef<HTMLDivElement | null>(null)
  const geometryRevisionRef = useRef(0)

  const activeRef = useRef(active)
  activeRef.current = active
  const onEngraveErrorRef = useRef(onEngraveError)
  onEngraveErrorRef.current = onEngraveError
  const uiModeRef = useRef(ui.mode)
  uiModeRef.current = ui.mode

  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const errorRef = useRef<string | null>(null)
  errorRef.current = error
  // Pair page number, SVG, engraving generation, and source identity together so stale renders
  // can never be indexed or publish readiness under a newly switched edition (H-03).
  const [renderedPage, setRenderedPage] = useState<{
    page: number
    svg: string
    gen: number
    musicXml: string
  }>({
    page: 1,
    svg: '',
    gen: 0,
    musicXml: '',
  })
  const renderedPageRef = useRef(renderedPage)
  renderedPageRef.current = renderedPage
  const [measurePageMap, setMeasurePageMap] = useState<Map<number, number>>(new Map())

  const engravedScoreRef = useRef<{
    musicXml: string
    meter: PluginProps['bundle']['meter']
  } | null>(null)
  const engraveGenRef = useRef(0)
  const sessionKeyRef = useRef<string | null>(null)
  const optimizedMeiRef = useRef<string | null>(null)
  const totalPagesRef = useRef(1)
  const pageSvgCacheRef = useRef<Map<number, string>>(new Map())
  const pageMeasureStartIndexRef = useRef<Map<number, number>>(new Map())
  const measureIdToMRef = useRef<Map<string, number>>(new Map())
  const validGeomIdentityRef = useRef<{ gen: number; musicXml: string; page: number } | null>(null)
  const requestedPageRef = useRef<number>(currentPage)
  const lastAutoMeasureRef = useRef<number>(-1)
  const lastScrolledSystemRef = useRef<string | null>(null)
  const prevActiveRef = useRef(false)
  const needsActivationSyncRef = useRef(false)

  const timemapTablesRef = useRef<TimemapTables>({ soundingStates: [], onsetAnchors: [] })
  const noteIndexRef = useRef<MotifPaintIndex>({
    noteMap: new Map(),
    noteToChord: new Map(),
    chordToNoteIds: new Map(),
    noteToBeam: new Map(),
    beamToNoteIds: new Map(),
    noteToVoice: new Map(),
  })
  const motifPaintedRef = useRef<MotifPaintedState>(createEmptyMotifPaintedState())
  const activeNoteIdsRef = useRef<Set<string>>(new Set())
  const lastStateIdxRef = useRef<number>(-1)
  const pageAnchorsRef = useRef<CachedPlayheadAnchor[]>([])
  const pageMeasureGeomRef = useRef<Map<number, CachedMeasureGeom>>(new Map())
  const pageReadyRef = useRef<boolean>(false)

  const partStaffMap = useMemo(() => buildPartStaffMap(musicXml), [musicXml])
  const expectedStaffCount = useMemo(() => extractFallbackStaffLabels(musicXml).length, [musicXml])
  const extractedRoster = useMemo(() => extractScoreRosterFromXml(musicXml), [musicXml])
  const [staffRosterLookup, setStaffRosterLookup] = useState<StaffRosterLookup | null>(null)

  useEffect(() => {
    let cancelled = false
    const staffIndexByRef = new Map<string, number>()
    for (const st of extractedRoster.staves) {
      staffIndexByRef.set(st.ref, st.flatIndex)
    }
    sha256Text(extractedRoster.canonicalText)
      .then((hex) => {
        if (cancelled) return
        setStaffRosterLookup({ rosterHash: hex.slice(0, 16), staffIndexByRef })
      })
      .catch(() => {
        if (cancelled) return
        setStaffRosterLookup(null)
      })
    return () => {
      cancelled = true
    }
  }, [extractedRoster])

  const applyFrameToDom = useCallback(
    (frame: RenderFrame, forceHighlightRefresh = false) => {
      const playhead = playheadRef.current
      if (!pageReadyRef.current) {
        if (playhead) playhead.style.opacity = '0'
        return
      }

      const { soundingStates } = timemapTablesRef.current
      const stateIdx = frame.isTerminal
        ? -2
        : findLastIndexAtOrBefore(soundingStates, frame.scoreTick)
      if (forceHighlightRefresh || stateIdx !== lastStateIdxRef.current) {
        lastStateIdxRef.current = stateIdx
        const nextIds = stateIdx >= 0 ? soundingStates[stateIdx].notesOn : []
        activeNoteIdsRef.current = applyActiveHighlights(
          nextIds,
          activeNoteIdsRef.current,
          noteIndexRef.current,
          forceHighlightRefresh
        )
      }

      if (!playhead) return
      const mGeom = pageMeasureGeomRef.current.get(frame.m)
      if (!mGeom) {
        playhead.style.opacity = '0'
        return
      }

      const sysAnchors = pageAnchorsRef.current.filter((a) => a.systemId === mGeom.systemId)
      let xPx: number | null = null
      let topPx = mGeom.topPx
      let heightPx = mGeom.heightPx

      if (sysAnchors.length > 0) {
        const aIdx = findLastIndexAtOrBefore(sysAnchors, frame.scoreTick)
        if (aIdx >= 0) {
          const a0 = sysAnchors[aIdx]
          const a1 = sysAnchors[aIdx + 1]
          topPx = a0.topPx
          heightPx = a0.heightPx
          if (a1 && a1.tick > a0.tick) {
            const ratio = Math.max(0, Math.min(1, (frame.scoreTick - a0.tick) / (a1.tick - a0.tick)))
            xPx = a0.xPx + (a1.xPx - a0.xPx) * ratio
          } else {
            xPx = a0.xPx
          }
        }
      }

      if (xPx === null) {
        const startTick = barBeatToTick(frame.m, 1, bundle.meter)
        const endTick = measureEndTick(frame.m, bundle.meter)
        const span = Math.max(1, endTick - startTick)
        const barProgress = Math.max(0, Math.min(1, (frame.scoreTick - startTick) / span))
        xPx = mGeom.contentLeftPx + Math.max(4, mGeom.rightPx - mGeom.contentLeftPx) * barProgress
      }

      playhead.style.opacity = '1'
      playhead.style.transform = `translate3d(${xPx.toFixed(1)}px, ${topPx.toFixed(1)}px, 0)`
      playhead.style.height = `${heightPx.toFixed(1)}px`

      // Follow active system vertically on tall pages without fighting manual scroll inside the same system.
      // In capture mode, always compute vertical scroll deterministically from current system geometry (history-independent).
      const host = hostRef.current
      if (host) {
        if (isCaptureSurface) {
          const maxScroll = Math.max(0, host.scrollHeight - host.clientHeight)
          const systemCenterY = topPx + heightPx * 0.5
          const targetTop = Math.max(0, Math.min(maxScroll, Math.round(systemCenterY - host.clientHeight * 0.5)))
          host.scrollTop = targetTop
        } else if (mGeom.systemId !== lastScrolledSystemRef.current) {
          lastScrolledSystemRef.current = mGeom.systemId
          const viewTop = host.scrollTop
          const viewBottom = viewTop + host.clientHeight
          const sysBottom = topPx + heightPx
          if (topPx < viewTop + 12 || sysBottom > viewBottom - 12) {
            host.scrollTo({
              top: Math.max(0, Math.round(topPx - 24)),
              behavior: controller.isDeterministic() ? 'auto' : 'smooth',
            })
          }
        }
      }
    },
    [bundle.meter, controller, isCaptureSurface]
  )

  const reportPagedAck = useCallback(
    (frame: RenderFrame) => {
      if (!activeRef.current || !captureCoordinator || !pageReadyRef.current) return
      const mounted = renderedPageRef.current
      if (
        errorRef.current ||
        mounted.gen !== engraveGenRef.current ||
        mounted.musicXml !== musicXml ||
        mounted.page !== requestedPageRef.current
      ) {
        return
      }
      captureCoordinator.reportScoreAck({
        sequence: captureCoordinator.getCurrentSequence(),
        generation: engraveGenRef.current,
        mode: 'paged',
        tick: frame.perfTick,
        measure: frame.m,
        page: mounted.page,
        geometryRevision: geometryRevisionRef.current,
      })
    },
    [captureCoordinator, musicXml]
  )

  const invalidateGeometry = useCallback(() => {
    pageMeasureGeomRef.current = new Map()
    pageAnchorsRef.current = []
    pageReadyRef.current = false
    validGeomIdentityRef.current = null
    if (activeRef.current) {
      window.__fermataScoreReady = false
    }
  }, [])

  const rebuildPageGeometryCache = useCallback(
    (mountedPage: number, gen: number, srcXml: string): boolean => {
      const host = hostRef.current
      if (!host || host.clientWidth <= 0) {
        invalidateGeometry()
        return false
      }
      const svgEl = host.querySelector('svg')
      if (!svgEl) {
        invalidateGeometry()
        return false
      }

      const hostRect = host.getBoundingClientRect()
      const scrollLeft = host.scrollLeft
      const scrollTop = host.scrollTop

      const measureGeoms = new Map<number, CachedMeasureGeom>()
      const systemOrder: string[] = []
      const systemLastMeasure = new Map<string, CachedMeasureGeom>()

      const hasPickup = hasPickupMeasure(bundle.meter)
      const startSeq = pageMeasureStartIndexRef.current.get(mountedPage) ?? 0
      const idToM = measureIdToMRef.current

      const measureEls = Array.from(svgEl.querySelectorAll<SVGGElement>('g.measure'))
      measureEls.forEach((mEl, idxOnPage) => {
        const mid = mEl.getAttribute('id') ?? ''
        const seqIdx = startSeq + idxOnPage
        const mNum = (mid ? idToM.get(mid) : undefined) ?? (hasPickup ? seqIdx : seqIdx + 1)

        const sysEl = mEl.closest('g.system')
        const systemId = sysEl?.getAttribute('id') || `sys-${idxOnPage}`
        const vertRect = (sysEl ?? mEl).getBoundingClientRect()
        const mRect = mEl.getBoundingClientRect()

        let contentLeftPx = mRect.left - hostRect.left + scrollLeft
        mEl.querySelectorAll(':scope > g.staff').forEach((sEl) => {
          for (const child of Array.from(sEl.children)) {
            if (child.classList.contains('layer')) break
            if (
              child.classList.contains('clef') ||
              child.classList.contains('keySig') ||
              child.classList.contains('meterSig')
            ) {
              const hr = child.getBoundingClientRect()
              if (hr.width > 0) {
                const rightEdge = hr.right - hostRect.left + scrollLeft + 4
                if (rightEdge < mRect.right - hostRect.left + scrollLeft - 8) {
                  contentLeftPx = Math.max(contentLeftPx, rightEdge)
                }
              }
            }
          }
        })

        const geom: CachedMeasureGeom = {
          mNum,
          systemId,
          contentLeftPx,
          rightPx: mRect.right - hostRect.left + scrollLeft,
          topPx: Math.max(4, vertRect.top - hostRect.top + scrollTop - 8),
          heightPx: Math.max(28, vertRect.height + 16),
        }
        measureGeoms.set(mNum, geom)
        if (!systemLastMeasure.has(systemId)) systemOrder.push(systemId)
        systemLastMeasure.set(systemId, geom)
      })

      const anchors: CachedPlayheadAnchor[] = []
      const { onsetAnchors } = timemapTablesRef.current
      const noteMap = noteIndexRef.current.noteMap

      for (const entry of onsetAnchors) {
        const mGeom = measureGeoms.get(entry.mNum)
        if (!mGeom) continue

        let bestX: number | null = null
        for (const noteId of entry.attackIds) {
          const noteEl =
            noteMap.get(noteId) ?? svgEl.querySelector<SVGGElement>(`#${CSS.escape(noteId)}`)
          if (!noteEl) continue
          const head = noteEl.querySelector('g.notehead') ?? noteEl
          const x = getElementHostX(head, hostRect, scrollLeft)
          if (x !== null && (bestX === null || x < bestX)) bestX = x
        }
        if (bestX === null) {
          for (const restId of entry.restIds) {
            const restEl = svgEl.querySelector(`#${CSS.escape(restId)}`)
            if (!restEl) continue
            const x = getElementHostX(restEl, hostRect, scrollLeft)
            if (x !== null && (bestX === null || x < bestX)) bestX = x
          }
        }
        if (bestX === null) bestX = mGeom.contentLeftPx

        const clampedX = Math.max(mGeom.contentLeftPx, Math.min(mGeom.rightPx, bestX))
        const prev = anchors[anchors.length - 1]
        const xPx =
          prev && prev.systemId === mGeom.systemId && clampedX < prev.xPx ? prev.xPx : clampedX
        anchors.push({
          tick: entry.tick,
          mNum: entry.mNum,
          systemId: mGeom.systemId,
          xPx,
          topPx: mGeom.topPx,
          heightPx: mGeom.heightPx,
        })
      }

      for (const sysId of systemOrder) {
        const lastGeom = systemLastMeasure.get(sysId)
        if (!lastGeom) continue
        anchors.push({
          tick: measureEndTick(lastGeom.mNum, bundle.meter),
          mNum: lastGeom.mNum,
          systemId: sysId,
          xPx: lastGeom.rightPx,
          topPx: lastGeom.topPx,
          heightPx: lastGeom.heightPx,
        })
      }

      if (measureGeoms.size === 0) {
        invalidateGeometry()
        return false
      }
      anchors.sort((a, b) => a.tick - b.tick)
      pageMeasureGeomRef.current = measureGeoms
      pageAnchorsRef.current = anchors
      pageReadyRef.current = true
      geometryRevisionRef.current += 1
      validGeomIdentityRef.current = { gen, musicXml: srcXml, page: mountedPage }
      return true
    },
    [bundle.meter, invalidateGeometry]
  )

  const ensurePageRendered = useCallback(async (page: number, gen: number): Promise<string | null> => {
    const existing = pageSvgCacheRef.current.get(page)
    if (existing) return existing
    const mei = optimizedMeiRef.current
    const sessionKey = sessionKeyRef.current
    if (!mei || !sessionKey || engraveGenRef.current !== gen) return null

    const svg = await renderPagedScorePage(sessionKey, mei, page)
    if (svg && engraveGenRef.current === gen) {
      pageSvgCacheRef.current.set(page, svg)
      return svg
    }
    return null
  }, [])

  // Engrave MusicXML into Verovio paged layout off the main thread (deferred while hidden, never re-runs on locale switch)
  useEffect(() => {
    if (!active || !musicXml) return
    const prev = engravedScoreRef.current
    if (
      prev &&
      prev.musicXml === musicXml &&
      prev.meter === bundle.meter &&
      pageSvgCacheRef.current.size > 0
    ) {
      return
    }

    let cancelled = false
    const gen = ++engraveGenRef.current
    const sessionKey = createVerovioSessionKey('paged')
    invalidateGeometry()
    setLoading(true)
    setError(null)
    setRenderedPage({ page: 1, svg: '', gen, musicXml })
    pageSvgCacheRef.current.clear()
    pageMeasureStartIndexRef.current.clear()
    measureIdToMRef.current.clear()
    activeNoteIdsRef.current.clear()
    lastStateIdxRef.current = -1
    lastScrolledSystemRef.current = null
    optimizedMeiRef.current = null
    sessionKeyRef.current = null

    void (async () => {
      try {
        const activeM = controller.getFrame().m
        const result = await engravePagedScore(sessionKey, musicXml, bundle.meter, activeM)

        if (cancelled || engraveGenRef.current !== gen) return

        optimizedMeiRef.current = result.optimizedMei
        // L-01: Retain the owning session key actually cached in the worker (important when deduplicated)
        sessionKeyRef.current = result.sessionKey || sessionKey
        totalPagesRef.current = result.totalPages
        pageMeasureStartIndexRef.current = result.pageStartSeq
        measureIdToMRef.current = result.idToCanonicalM
        timemapTablesRef.current = result.timemap
        pageSvgCacheRef.current.set(result.targetPage, result.targetSvg)
        engravedScoreRef.current = { musicXml, meter: bundle.meter }

        onPageCountChange(result.totalPages)
        setMeasurePageMap(result.map)
        lastAutoMeasureRef.current = activeM
        requestedPageRef.current = result.targetPage
        needsActivationSyncRef.current = false
        onCurrentPageChange(result.targetPage)
        setError(null)
        setRenderedPage({ page: result.targetPage, svg: result.targetSvg, gen, musicXml })
        setLoading(false)

        // Quietly prefetch adjacent page off the main thread so the next page turn is instant
        if (result.targetPage < result.totalPages) {
          void ensurePageRendered(result.targetPage + 1, gen).catch(() => undefined)
        }
      } catch (err) {
        if (!cancelled && engraveGenRef.current === gen) {
          const msg = err instanceof Error ? err.message : 'SCORE_RENDER_FAILED'
          invalidateGeometry()
          setError(msg)
          setLoading(false)
          if (activeRef.current) {
            onEngraveErrorRef.current?.(musicXml, msg)
          }
        }
      }
    })()

    return () => {
      cancelled = true
    }
  }, [
    active,
    musicXml,
    bundle.meter,
    controller,
    onCurrentPageChange,
    onPageCountChange,
    ensurePageRendered,
    invalidateGeometry,
  ])

  useEffect(() => {
    return () => {
      engravedScoreRef.current = null
      optimizedMeiRef.current = null
      sessionKeyRef.current = null
      validGeomIdentityRef.current = null
      if (activeRef.current) window.__fermataScoreReady = false
    }
  }, [])

  // Switch rendered page SVG when currentPage updates (lazy render off main thread on cache miss).
  // H-02: Only runs while active, and cancels outstanding lazy page requests on deactivation so a
  // hidden slot can never mutate state or evict another active slot's Full score.
  useEffect(() => {
    if (!active) return
    const gen = engraveGenRef.current
    requestedPageRef.current = currentPage
    // M-01 & M-R2 & M-R3: Only take the already-mounted fast path when there is no active error,
    // geometry identity matches the current generation/source/page, and the SVG is still mounted.
    const curMounted = renderedPageRef.current
    const validGeom = validGeomIdentityRef.current
    if (
      !errorRef.current &&
      curMounted.page === currentPage &&
      curMounted.gen === gen &&
      curMounted.musicXml === musicXml &&
      curMounted.svg &&
      validGeom &&
      validGeom.gen === gen &&
      validGeom.musicXml === musicXml &&
      validGeom.page === currentPage &&
      hostRef.current?.querySelector('svg')
    ) {
      pageReadyRef.current = true
      applyFrameToDom(controller.getFrame(), false)
      if (activeRef.current) window.__fermataScoreReady = true
      return
    }

    invalidateGeometry()
    lastScrolledSystemRef.current = null
    activeNoteIdsRef.current.clear()
    lastStateIdxRef.current = -1
    if (hostRef.current) {
      hostRef.current.scrollTop = 0
    }

    const cached = pageSvgCacheRef.current.get(currentPage)
    if (cached) {
      // M-R3: Clear any sticky page-render error upon navigating to a valid cached page
      setError(null)
      setRenderedPage({ page: currentPage, svg: cached, gen, musicXml })
      if (currentPage < totalPagesRef.current) {
        void ensurePageRendered(currentPage + 1, gen).catch(() => undefined)
      }
      return
    }

    if (!optimizedMeiRef.current) return
    let cancelled = false
    void ensurePageRendered(currentPage, gen)
      .then((svg) => {
        if (
          cancelled ||
          !activeRef.current ||
          engraveGenRef.current !== gen ||
          requestedPageRef.current !== currentPage
        ) {
          return
        }
        if (svg) {
          setError(null)
          setRenderedPage({ page: currentPage, svg, gen, musicXml })
          if (currentPage < totalPagesRef.current) {
            void ensurePageRendered(currentPage + 1, gen).catch(() => undefined)
          }
        } else {
          invalidateGeometry()
          setError('SCORE_RENDER_FAILED')
        }
      })
      .catch((err) => {
        if (
          !cancelled &&
          activeRef.current &&
          engraveGenRef.current === gen &&
          requestedPageRef.current === currentPage
        ) {
          const msg = err instanceof Error ? err.message : 'SCORE_RENDER_FAILED'
          invalidateGeometry()
          setError(msg)
        }
      })
    return () => {
      cancelled = true
    }
  }, [active, currentPage, musicXml, ensurePageRendered, applyFrameToDom, controller, invalidateGeometry])

  // Index mounted SVG notes, motif bands, dir collision avoidance & cache geometry
  useEffect(() => {
    if (!active) return
    // H-03: Never index or publish readiness for an SVG belonging to a previous edition/generation
    if (renderedPage.gen !== engraveGenRef.current || renderedPage.musicXml !== musicXml) return
    const host = hostRef.current
    if (!host || !renderedPage.svg) return
    const svgEl = host.querySelector('svg')
    if (!svgEl) return

    // Clear any existing active & persistent motif classes before rebuilding indexes over the same DOM
    clearActiveHighlights(activeNoteIdsRef.current, noteIndexRef.current)
    motifPaintedRef.current = clearPersistentMotifPaint(motifPaintedRef.current, noteIndexRef.current)
    activeNoteIdsRef.current.clear()
    lastStateIdxRef.current = -1

    const nextNoteMap = new Map<string, SVGGElement>()
    const nextNoteToChord = new Map<string, SVGGElement>()
    const nextChordToNoteIds = new Map<SVGGElement, string[]>()
    const nextNoteToBeam = new Map<string, SVGGElement>()
    const nextBeamToNoteIds = new Map<SVGGElement, string[]>()
    const nextNoteToVoice = new Map<string, string>()
    const noteOnsetTick = new Map<string, number>()
    for (const anchor of timemapTablesRef.current.onsetAnchors) {
      for (const nid of anchor.attackIds) {
        if (!noteOnsetTick.has(nid)) noteOnsetTick.set(nid, anchor.tick)
      }
    }

    const hasPickup = hasPickupMeasure(bundle.meter)
    const startSeq = pageMeasureStartIndexRef.current.get(renderedPage.page) ?? 0
    const idToM = measureIdToMRef.current
    const measureSlices: MeasureMotifSlice[] = []

    const measureEls = Array.from(svgEl.querySelectorAll<SVGGElement>('g.measure'))
    measureEls.forEach((mEl, idxOnPage) => {
      const mid = mEl.getAttribute('id') ?? ''
      const seqIdx = startSeq + idxOnPage
      const mNum = (mid ? idToM.get(mid) : undefined) ?? (hasPickup ? seqIdx : seqIdx + 1)

      const staffEls = Array.from(mEl.querySelectorAll<SVGGElement>(':scope > g.staff'))
      // Key staves by validated global 0-based MEI staff@n (1..expectedStaffCount) so condensed
      // systems map motif targets accurately; only fall back to DOM order when uncondensed.
      const staffNoteIdsByGlobalIdx = new Map<number, string[]>()
      let validGlobalAttrs = true
      const seenGlobal = new Set<number>()
      for (const sEl of staffEls) {
        const rawN = sEl.getAttribute('data-n')
        const parsedN = rawN ? Number.parseInt(rawN, 10) : Number.NaN
        if (
          !Number.isInteger(parsedN) ||
          parsedN < 1 ||
          (expectedStaffCount > 0 && parsedN > expectedStaffCount) ||
          seenGlobal.has(parsedN)
        ) {
          validGlobalAttrs = false
          break
        }
        seenGlobal.add(parsedN)
      }

      staffEls.forEach((sEl, domIdx) => {
        const globalIdx =
          validGlobalAttrs && staffEls.length > 0
            ? Number.parseInt(sEl.getAttribute('data-n')!, 10) - 1
            : expectedStaffCount === 0 || staffEls.length === expectedStaffCount
              ? domIdx
              : -1

        const sNoteIds: string[] = []
        sEl.querySelectorAll<SVGGElement>('g.note').forEach((nEl) => {
          const nid = nEl.getAttribute('id')
          if (!nid) return
          nextNoteMap.set(nid, nEl)
          sNoteIds.push(nid)
          const chordEl = nEl.closest<SVGGElement>('g.chord')
          if (chordEl) {
            nextNoteToChord.set(nid, chordEl)
            let list = nextChordToNoteIds.get(chordEl)
            if (!list) {
              list = []
              nextChordToNoteIds.set(chordEl, list)
            }
            list.push(nid)
          }
          const beamEl = nEl.closest<SVGGElement>('g.beam')
          if (beamEl) {
            nextNoteToBeam.set(nid, beamEl)
            let bList = nextBeamToNoteIds.get(beamEl)
            if (!bList) {
              bList = []
              nextBeamToNoteIds.set(beamEl, bList)
            }
            bList.push(nid)
          }
          const layerEl = nEl.closest<SVGGElement>('g.layer')
          const voiceN = layerEl?.getAttribute('data-n')?.trim()
          nextNoteToVoice.set(nid, voiceN && voiceN.length > 0 ? voiceN : '1')
        })
        if (globalIdx >= 0) {
          staffNoteIdsByGlobalIdx.set(globalIdx, sNoteIds)
        }
      })

      mEl.onclick = (e) => {
        if (uiModeRef.current === 'broadcast') return
        e.stopPropagation()
        actions.seekMeasure(mNum)
      }

      const mScoreStart = barBeatToTick(mNum, 1, bundle.meter)
      const mScoreEnd = measureEndTick(mNum, bundle.meter)
      measureSlices.push({
        scoreTickStart: mScoreStart,
        scoreTickEnd: mScoreEnd,
        project: (s, e) => {
          const lo = Math.max(s, mScoreStart)
          const hi = Math.min(e, mScoreEnd)
          return hi > lo ? { tickStart: lo, tickEnd: hi } : null
        },
        getStaffNoteIds: (staffIdx) => staffNoteIdsByGlobalIdx.get(staffIdx) ?? [],
      })
    })

    noteIndexRef.current = {
      noteMap: nextNoteMap,
      noteToChord: nextNoteToChord,
      chordToNoteIds: nextChordToNoteIds,
      noteToBeam: nextNoteToBeam,
      beamToNoteIds: nextBeamToNoteIds,
      noteToVoice: nextNoteToVoice,
    }

    const nextColorMap = buildNoteMotifColorMap({
      motifs: bundle.motifs,
      motifStaffRosterHash: bundle.motifStaffRosterHash,
      showMotifOverlay: ui.showMotifOverlay,
      activeMotifId: ui.activeMotifId,
      partStaffMap,
      staffRoster: staffRosterLookup,
      noteOnsetTick,
      noteToVoice: nextNoteToVoice,
      measures: measureSlices,
    })
    motifPaintedRef.current = applyPersistentMotifPaint(
      nextColorMap,
      motifPaintedRef.current,
      noteIndexRef.current
    )

    resolveDirCollisions(svgEl)

    // Rebuild geometry and apply current frame synchronously so highlights never lag a tick
    const geomBuilt = rebuildPageGeometryCache(renderedPage.page, renderedPage.gen, renderedPage.musicXml)
    const curFrame = controller.getFrame()
    applyFrameToDom(curFrame, true)
    if (
      activeRef.current &&
      geomBuilt &&
      !errorRef.current &&
      renderedPage.gen === engraveGenRef.current &&
      renderedPage.musicXml === musicXml &&
      renderedPage.page === requestedPageRef.current
    ) {
      window.__fermataScoreReady = true
      reportPagedAck(curFrame)
    }
  }, [
    active,
    musicXml,
    renderedPage,
    error,
    bundle.motifs,
    bundle.motifStaffRosterHash,
    bundle.meter,
    partStaffMap,
    staffRosterLookup,
    expectedStaffCount,
    ui.showMotifOverlay,
    ui.activeMotifId,
    actions,
    controller,
    rebuildPageGeometryCache,
    applyFrameToDom,
    reportPagedAck,
  ])

  useEffect(() => {
    if (!active) return
    const host = hostRef.current
    if (!host) return
    const ro = new ResizeObserver(() => {
      if (renderedPage.gen !== engraveGenRef.current || renderedPage.musicXml !== musicXml) return
      const geomBuilt = rebuildPageGeometryCache(
        renderedPage.page,
        renderedPage.gen,
        renderedPage.musicXml
      )
      captureCoordinator?.notifyLayoutInvalidated()
      const curFrame = controller.getFrame()
      applyFrameToDom(curFrame, true)
      if (
        activeRef.current &&
        geomBuilt &&
        !errorRef.current &&
        renderedPage.page === requestedPageRef.current &&
        pageReadyRef.current
      ) {
        window.__fermataScoreReady = true
        reportPagedAck(curFrame)
      }
    })
    ro.observe(host)
    return () => ro.disconnect()
  }, [active, captureCoordinator, musicXml, renderedPage, controller, rebuildPageGeometryCache, applyFrameToDom, reportPagedAck])

  useEffect(() => {
    if (!active || !captureCoordinator) return
    return captureCoordinator.registerReapply(() => {
      const mounted = renderedPageRef.current
      if (mounted.gen !== engraveGenRef.current || mounted.musicXml !== musicXml) return
      rebuildPageGeometryCache(mounted.page, mounted.gen, mounted.musicXml)
      const curFrame = controller.getFrame()
      applyFrameToDom(curFrame, true)
      reportPagedAck(curFrame)
    })
  }, [active, captureCoordinator, controller, musicXml, rebuildPageGeometryCache, applyFrameToDom, reportPagedAck])

  useEffect(() => {
    if (active && error && captureCoordinator) {
      captureCoordinator.reportScoreError(error)
    }
  }, [active, error, captureCoordinator])

  // Subscribe to playback frames only while active.
  // Auto-turn to the playback cursor's page when playing (including resume after manual browse),
  // when the playback measure changes (e.g. timeline/motif/measure seek), or in deterministic mode,
  // while leaving paused manual Prev/Next browsing undisturbed.
  useEffect(() => {
    if (!active) return
    return controller.subscribe((frame) => {
      const targetPage = measurePageMap.get(frame.m)
      const measureChanged = frame.m !== lastAutoMeasureRef.current
      const shouldFollowPage =
        frame.isPlaying || measureChanged || controller.isDeterministic()
      if (measureChanged) {
        lastAutoMeasureRef.current = frame.m
      }
      if (shouldFollowPage && targetPage && targetPage !== requestedPageRef.current) {
        requestedPageRef.current = targetPage
        const curMounted = renderedPageRef.current
        const validGeom = validGeomIdentityRef.current
        // M-01 & M-R2: Only preserve readiness when geometry identity matches & SVG is mounted with no error
        if (
          !errorRef.current &&
          curMounted.page === targetPage &&
          curMounted.gen === engraveGenRef.current &&
          curMounted.musicXml === musicXml &&
          curMounted.svg &&
          validGeom &&
          validGeom.gen === engraveGenRef.current &&
          validGeom.musicXml === musicXml &&
          validGeom.page === targetPage &&
          hostRef.current?.querySelector('svg')
        ) {
          pageReadyRef.current = true
          onCurrentPageChange(targetPage)
          applyFrameToDom(frame, false)
          if (activeRef.current) {
            window.__fermataScoreReady = true
            reportPagedAck(frame)
          }
          return
        }
        // H-01: Mark navigation pending WITHOUT destroying mounted-page geometry identity, so a
        // batched synchronous A -> B -> A seek before React commits B restores readiness cleanly!
        pageReadyRef.current = false
        if (activeRef.current) {
          window.__fermataScoreReady = false
          captureCoordinator?.reportScorePending(targetPage)
        }
        onCurrentPageChange(targetPage)
        return
      }
      applyFrameToDom(frame, false)
      reportPagedAck(frame)
    })
  }, [active, captureCoordinator, musicXml, controller, measurePageMap, onCurrentPageChange, applyFrameToDom, invalidateGeometry, reportPagedAck])

  // Track hidden -> visible transitions so page re-sync runs only on re-activation, never on manual page turns
  useEffect(() => {
    if (active && !prevActiveRef.current) {
      needsActivationSyncRef.current = true
    }
    prevActiveRef.current = active
  }, [active])

  // When re-activated after being hidden, sync page to current playback measure immediately
  useEffect(() => {
    const engraved = engravedScoreRef.current
    if (
      !active ||
      !needsActivationSyncRef.current ||
      loading ||
      !engraved ||
      engraved.musicXml !== musicXml ||
      engraved.meter !== bundle.meter ||
      measurePageMap.size === 0
    ) {
      return
    }
    needsActivationSyncRef.current = false
    onPageCountChange(totalPagesRef.current)
    const curM = controller.getFrame().m
    const targetPage = measurePageMap.get(curM)
    if (targetPage && targetPage !== requestedPageRef.current) {
      requestedPageRef.current = targetPage
      lastAutoMeasureRef.current = curM
      invalidateGeometry()
      onCurrentPageChange(targetPage)
    } else if (renderedPageRef.current.svg) {
      const rp = renderedPageRef.current
      const geomBuilt = rebuildPageGeometryCache(rp.page, rp.gen, rp.musicXml)
      applyFrameToDom(controller.getFrame(), true)
      if (
        geomBuilt &&
        !errorRef.current &&
        rp.gen === engraveGenRef.current &&
        rp.musicXml === musicXml &&
        rp.page === requestedPageRef.current &&
        pageReadyRef.current
      ) {
        window.__fermataScoreReady = true
      }
    }
  }, [
    active,
    loading,
    musicXml,
    bundle.meter,
    measurePageMap,
    controller,
    onPageCountChange,
    onCurrentPageChange,
    rebuildPageGeometryCache,
    applyFrameToDom,
    invalidateGeometry,
  ])

  const displayError = error === 'SCORE_RENDER_FAILED' ? t('score.renderFailed') : error

  return (
    <div
      ref={hostRef}
      className={`fermata-verovio-host fermata-verovio-host--paged relative flex min-h-0 flex-1 flex-col items-center overflow-y-auto overflow-x-hidden px-5 ${
        ui.mode === 'broadcast' ? 'fermata-verovio-host--passive' : ''
      }`}
    >
      {loading && (
        <div className="my-auto flex items-center justify-center py-4 text-sm text-[var(--fm-ink-muted)]">
          <span className="font-serif-editorial tracking-wide">{t('score.engraving')}</span>
        </div>
      )}
      {displayError && (
        <div className="my-auto flex items-center justify-center py-4 text-sm text-[#9e432e]">
          {displayError}
        </div>
      )}
      {!loading && !displayError && (
        <>
          <div
            className="my-auto w-full max-w-[1360px] shrink-0 py-4"
            dangerouslySetInnerHTML={{ __html: renderedPage.svg }}
          />
          <div
            ref={playheadRef}
            aria-hidden="true"
            className="pointer-events-none absolute top-0 left-0 w-[1.8px] bg-[var(--fm-accent)]"
            style={{ opacity: 0, willChange: 'transform' }}
          >
            <div className="absolute -top-[3px] -left-[2.1px] h-[6px] w-[6px] rounded-full bg-[var(--fm-accent)]" />
          </div>
        </>
      )}
    </div>
  )
})
