import React, { useEffect, useMemo, useRef } from 'react'
import { BEATMAP_HEIGHT_DEFAULT, PluginProps } from '../../core/types'
import { useFermata } from '../../core/context'
import { useCaptureCoordinator } from '../../render/CaptureProvider'
import { useLocale } from '../../i18n/context'
import {
  buildPerformanceTimeline,
  projectBeatmapToPerformance,
} from '../../core/performanceTimeline'
import { projectScoreIntervalToTimeline } from '../score-verovio/continuousScoreProjection'

export const BeatMapPlugin: React.FC<PluginProps> = React.memo(({ bundle, ui }) => {
  const { controller, actions } = useFermata()
  const captureCoordinator = useCaptureCoordinator()
  const { t } = useLocale()
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const playheadRef = useRef<HTMLDivElement | null>(null)
  const sizeRef = useRef<{ width: number; height: number; dpr: number }>({
    width: 0,
    height: 0,
    dpr: 1,
  })

  const activeRec = ui.recordings.find((r) => r.id === ui.activeRecordingId)
  const timeline = useMemo(
    () => buildPerformanceTimeline(bundle.meter, activeRec?.segments),
    [bundle.meter, activeRec?.segments]
  )
  const projectedEvents = useMemo(
    () => projectBeatmapToPerformance(bundle.beatmapEvents, timeline, bundle.meter),
    [bundle.beatmapEvents, timeline, bundle.meter]
  )
  const safeTotalTicks = Math.max(1, timeline.totalPerfTicks)
  const motifColorMap = useMemo(
    () => new Map(bundle.motifs.map((m) => [m.id, m.color])),
    [bundle.motifs]
  )
  const familyColorMap = useMemo(
    () => new Map(bundle.beatmapFamilies.map((f) => [f.id, f.color])),
    [bundle.beatmapFamilies]
  )
  const familyIdxMap = useMemo(
    () => new Map(bundle.beatmapFamilies.map((f, idx) => [f.id, idx])),
    [bundle.beatmapFamilies]
  )

  // Project verified motif occurrences onto performance timeline per family so BeatMap motif coloring
  // stays 100% grounded in motifs.json even when beatmap.json events omit manual motifId tags.
  const motifSpansByFamily = useMemo(() => {
    const map = new Map<string, Array<{ tickStart: number; tickEnd: number; motifId: string; color: string }>>()
    for (const motif of bundle.motifs) {
      for (const occ of motif.occurrences) {
        const performed = projectScoreIntervalToTimeline(occ, timeline)
        for (const famId of occ.target.families) {
          let list = map.get(famId)
          if (!list) {
            list = []
            map.set(famId, list)
          }
          for (const span of performed) {
            list.push({
              tickStart: span.tickStart,
              tickEnd: span.tickEnd,
              motifId: motif.id,
              color: motif.color,
            })
          }
        }
      }
    }
    return map
  }, [bundle.motifs, timeline])

  const hasUsableMotifEvents = useMemo(
    () =>
      bundle.motifs.length > 0 &&
      (motifSpansByFamily.size > 0 ||
        bundle.beatmapEvents.some((ev) => Boolean(ev.motifId && motifColorMap.has(ev.motifId)))),
    [bundle.motifs.length, bundle.beatmapEvents, motifColorMap, motifSpansByFamily]
  )
  const effectiveColorBy =
    ui.beatmapColorBy === 'motif' && hasUsableMotifEvents ? 'motif' : 'family'

  // Static beatmap canvas layer: redraws ONLY on data/filter changes or resize (zero 60-120fps canvas cost)
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const updatePlayhead = (tick: number) => {
      const el = playheadRef.current
      const { width } = sizeRef.current
      if (!el || width <= 0) return
      const headX = Math.max(0, Math.min(width, (tick / safeTotalTicks) * width))
      el.style.transform = `translate3d(${(headX - 0.75).toFixed(2)}px, 0, 0)`
    }

    const drawStaticLayer = () => {
      const width = canvas.clientWidth
      const height = canvas.clientHeight
      if (width <= 0 || height <= 0) return
      const dpr = window.devicePixelRatio || 1
      sizeRef.current = { width, height, dpr }

      const backingW = Math.round(width * dpr)
      const backingH = Math.round(height * dpr)
      if (canvas.width !== backingW || canvas.height !== backingH) {
        canvas.width = backingW
        canvas.height = backingH
      }

      ctx.save()
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.clearRect(0, 0, width, height)

      const families = bundle.beatmapFamilies
      const laneH = height / Math.max(1, families.length)

      if (laneH >= 5) {
        ctx.strokeStyle = 'rgba(207, 203, 185, 0.45)'
        ctx.lineWidth = 0.5
        for (let i = 1; i < families.length; i++) {
          const y = Math.round(i * laneH) + 0.5
          ctx.beginPath()
          ctx.moveTo(0, y)
          ctx.lineTo(width, y)
          ctx.stroke()
        }
      }

      const lanePad = Math.min(2, laneH * 0.18)
      const maxBarH = Math.max(1.5, laneH - lanePad * 2)
      const minBarH = Math.max(1, maxBarH * 0.45)

      const drawSegment = (
        segStartTick: number,
        segEndTick: number,
        cy: number,
        barH: number,
        articulation: string,
        fill: string,
        alpha: number
      ) => {
        const x0 = Math.max(0, Math.min(width, (segStartTick / safeTotalTicks) * width))
        const x1 = Math.max(0, Math.min(width, (segEndTick / safeTotalTicks) * width))
        const w = Math.max(2, x1 - x0)
        ctx.fillStyle = fill
        ctx.globalAlpha = alpha
        if (articulation === 'pizz' || articulation === 'spiccato') {
          const step = articulation === 'pizz' ? 6 : 4.5
          const dotR = Math.max(0.8, Math.min(barH * 0.42, laneH * 0.38))
          for (let px = x0 + 2; px < x1; px += step) {
            ctx.beginPath()
            ctx.arc(px, cy, dotR, 0, Math.PI * 2)
            ctx.fill()
          }
        } else {
          ctx.beginPath()
          ctx.roundRect(x0, cy - barH / 2, w, barH, Math.min(1.5, barH * 0.45))
          ctx.fill()
        }
      }

      for (const ev of projectedEvents) {
        const famIdx = familyIdxMap.get(ev.familyId)
        if (famIdx === undefined) continue

        const cy = famIdx * laneH + laneH / 2
        const barH = minBarH + ev.intensity * (maxBarH - minBarH)
        const baseFill = familyColorMap.get(ev.familyId) ?? '#2b7a9b'
        const baseAlpha = 0.35 + ev.intensity * 0.5

        if (effectiveColorBy === 'motif') {
          const famMotifSpans = motifSpansByFamily.get(ev.familyId) ?? []
          // First draw neutral background activity across the event span
          const bgAlpha = ui.activeMotifId ? 0.1 : 0.22
          drawSegment(ev.tickStart, ev.tickEnd, cy, barH, ev.articulation, '#9a978d', bgAlpha)

          // Overlay every verified motif occurrence intersecting this family event
          let drewAny = false
          for (const ms of famMotifSpans) {
            if (ms.tickEnd <= ev.tickStart || ms.tickStart >= ev.tickEnd) continue
            const lo = Math.max(ev.tickStart, ms.tickStart)
            const hi = Math.min(ev.tickEnd, ms.tickEnd)
            if (hi <= lo) continue
            drewAny = true
            const alpha = ui.activeMotifId && ms.motifId !== ui.activeMotifId ? 0.22 : 0.88
            drawSegment(lo, hi, cy, barH, ev.articulation, ms.color, alpha)
          }
          if (!drewAny && ev.motifId && motifColorMap.has(ev.motifId)) {
            const alpha = ui.activeMotifId && ev.motifId !== ui.activeMotifId ? 0.22 : 0.85
            drawSegment(ev.tickStart, ev.tickEnd, cy, barH, ev.articulation, motifColorMap.get(ev.motifId)!, alpha)
          }
        } else {
          let alpha = baseAlpha
          if (ui.activeMotifId) {
            const famMotifSpans = motifSpansByFamily.get(ev.familyId) ?? []
            const hasActive = famMotifSpans.some(
              (ms) =>
                ms.motifId === ui.activeMotifId &&
                ms.tickEnd > ev.tickStart &&
                ms.tickStart < ev.tickEnd
            )
            if (!hasActive) alpha *= 0.28
          }
          drawSegment(ev.tickStart, ev.tickEnd, cy, barH, ev.articulation, baseFill, alpha)
        }
      }

      ctx.restore()
      updatePlayhead(controller.getFrame().perfTick)
      captureCoordinator?.reportViewReady('beatmap')
    }

    drawStaticLayer()
    const ro = new ResizeObserver(() => {
      captureCoordinator?.notifyLayoutInvalidated()
      drawStaticLayer()
    })
    ro.observe(canvas)
    const unsub = controller.subscribe((frame) => updatePlayhead(frame.perfTick))

    return () => {
      unsub()
      ro.disconnect()
    }
  }, [
    bundle,
    projectedEvents,
    captureCoordinator,
    controller,
    effectiveColorBy,
    ui.activeMotifId,
    safeTotalTicks,
    motifColorMap,
    motifSpansByFamily,
    familyColorMap,
    familyIdxMap,
  ])

  const isBroadcast = ui.mode === 'broadcast'

  const handleCanvasClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (isBroadcast) return
    const rect = e.currentTarget.getBoundingClientRect()
    if (rect.width <= 0) return
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))
    actions.seekPerfTick(Math.round(ratio * safeTotalTicks))
  }

  return (
    <div className="relative border-t border-[var(--fm-hairline)] bg-[var(--fm-paper-subtle)] px-5 py-2">
      <div className="mb-1.5 flex items-center justify-between text-[11px] text-[var(--fm-ink-muted)]">
        <span>{t('beatmap.title')}</span>

        <div className="hidden items-center gap-2.5 md:flex">
          {effectiveColorBy === 'motif'
            ? bundle.motifs.map((m) => (
                <span key={m.id} className="inline-flex items-center gap-1">
                  <span
                    className="inline-block h-[6px] w-[6px] rounded-full"
                    style={{ backgroundColor: m.color }}
                  />
                  {m.code}
                </span>
              ))
            : bundle.beatmapFamilies.map((f) => (
                <span key={f.id} className="inline-flex items-center gap-1">
                  <span
                    className="inline-block h-[6px] w-[6px] rounded-full"
                    style={{ backgroundColor: f.color }}
                  />
                  {f.label}
                </span>
              ))}
        </div>
      </div>

      <div className="relative overflow-hidden">
        <canvas
          ref={canvasRef}
          onClick={handleCanvasClick}
          style={{ height: `${ui.beatmapHeight || BEATMAP_HEIGHT_DEFAULT}px` }}
          className={`block w-full ${isBroadcast ? 'cursor-default' : 'cursor-pointer'}`}
        />
        <div
          ref={playheadRef}
          aria-hidden="true"
          className="pointer-events-none absolute top-0 bottom-0 left-0 w-[1.5px] bg-[var(--fm-accent)]"
          style={{ willChange: 'transform' }}
        />
      </div>
    </div>
  )
})
