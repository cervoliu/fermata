import React, { useEffect, useMemo, useRef } from 'react'
import { PluginProps } from '../../core/types'
import { useFermata } from '../../core/context'
import { useCaptureCoordinator } from '../../render/CaptureProvider'
import { useLocale } from '../../i18n/context'
import {
  buildPerformanceTimeline,
  projectBeatmapToPerformance,
} from '../../core/performanceTimeline'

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

  // Fall back gracefully to family coloring when no motif-tagged beatmap events exist
  const hasUsableMotifEvents = useMemo(
    () =>
      bundle.motifs.length > 0 &&
      bundle.beatmapEvents.some((ev) => Boolean(ev.motifId && motifColorMap.has(ev.motifId))),
    [bundle.motifs.length, bundle.beatmapEvents, motifColorMap]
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

      ctx.strokeStyle = 'rgba(207, 203, 185, 0.45)'
      ctx.lineWidth = 0.5
      for (let i = 1; i < families.length; i++) {
        const y = Math.round(i * laneH) + 0.5
        ctx.beginPath()
        ctx.moveTo(0, y)
        ctx.lineTo(width, y)
        ctx.stroke()
      }

      for (const ev of projectedEvents) {
        const famIdx = familyIdxMap.get(ev.familyId)
        if (famIdx === undefined) continue

        const x0 = Math.max(0, Math.min(width, (ev.tickStart / safeTotalTicks) * width))
        const x1 = Math.max(0, Math.min(width, (ev.tickEnd / safeTotalTicks) * width))
        const w = Math.max(2, x1 - x0)
        const cy = famIdx * laneH + laneH / 2
        const barH = Math.max(2.5, Math.min(laneH - 4, 2 + ev.intensity * (laneH - 5)))

        let fill = familyColorMap.get(ev.familyId) ?? '#2b7a9b'
        let alpha = 0.35 + ev.intensity * 0.5
        if (effectiveColorBy === 'motif') {
          if (ev.motifId && motifColorMap.has(ev.motifId)) {
            fill = motifColorMap.get(ev.motifId)!
            alpha = 0.85
          } else {
            fill = '#9a978d'
            alpha = 0.25
          }
        }
        if (ui.activeMotifId && ev.motifId !== ui.activeMotifId) {
          alpha *= 0.25
        }

        ctx.fillStyle = fill
        ctx.globalAlpha = alpha

        if (ev.articulation === 'pizz' || ev.articulation === 'spiccato') {
          const step = ev.articulation === 'pizz' ? 6 : 4.5
          for (let px = x0 + 2; px < x1; px += step) {
            ctx.beginPath()
            ctx.arc(px, cy, Math.max(1.3, barH * 0.32), 0, Math.PI * 2)
            ctx.fill()
          }
        } else {
          ctx.beginPath()
          ctx.roundRect(x0, cy - barH / 2, w, barH, 1.5)
          ctx.fill()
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
          style={{ height: `${ui.beatmapHeight || 68}px` }}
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
