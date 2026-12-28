import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useFermata, usePlaybackSelector } from '../../core/context'
import { tickToTime } from '../../core/tickMapper'
import { projectScoreIntervalToTimeline } from '../score-verovio/continuousScoreProjection'
import type { MotifDef, MotifOccurrence, PluginProps } from '../../core/types'
import { useLocale } from '../../i18n/context'
import type { UIKey } from '../../i18n/en'
import { useCaptureCoordinator } from '../../render/CaptureProvider'
import {
  activePerformance,
  LANE_FUTURE_SEC,
  LANE_INK,
  LANE_PAST_SEC,
  laneGeometry,
  prepareCanvas,
  roundedBar,
  spansToSeconds,
} from '../analysisLane'
import { getMotifData } from './motifData'

const ROW_H = 21

interface TimedOccurrence {
  readonly motif: MotifDef
  readonly occ: MotifOccurrence
  readonly s0: number
  readonly s1: number
}

/** Motif lanes on the shared time window, plus who carries the motif sounding now and why it matters. */
export const MotifTracker: React.FC<PluginProps> = React.memo(({ bundle, ui }) => {
  const { controller, actions } = useFermata()
  const captureCoordinator = useCaptureCoordinator()
  const { t } = useLocale()
  const { motifs } = getMotifData(bundle)
  const boxRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const [width, setWidth] = useState(0)

  const { alignment, timeline } = activePerformance(bundle, ui)
  const timed = useMemo<TimedOccurrence[][]>(
    () =>
      motifs.map((motif) =>
        motif.occurrences
          .flatMap((occ) =>
            spansToSeconds([[occ.tickStart, occ.tickEnd]], timeline, alignment).map(([s0, s1]) => ({ motif, occ, s0, s1 }))
          )
          .sort((a, b) => a.s0 - b.s0)
      ),
    [motifs, timeline, alignment]
  )

  // Text that changes only when an occurrence enters or leaves the window.
  const text = usePlaybackSelector(
    (f) => {
      const now = tickToTime(f.perfTick, alignment)
      const lo = now - LANE_PAST_SEC
      const hi = now + LANE_FUTURE_SEC
      const hints = timed.map((occs) => {
        if (occs.some((o) => o.s1 > lo && o.s0 < hi)) return ''
        const last = [...occs].reverse().find((o) => o.s1 <= lo)
        const next = occs.find((o) => o.s0 >= hi)
        return `${last ? `← m.${last.occ.start.m}` : ''}|${next ? `m.${next.occ.start.m} →` : ''}`
      })
      const active = timed.flatMap((occs) => occs.filter((o) => o.s0 <= now && now < o.s1)).slice(0, 2)
      return { hints, active }
    },
    (a, b) =>
      a.hints.join('/') === b.hints.join('/') &&
      a.active.length === b.active.length &&
      a.active.every((o, i) => o === b.active[i])
  )

  useEffect(() => {
    const box = boxRef.current
    if (!box) return
    const ro = new ResizeObserver(() => {
      setWidth(box.clientWidth)
      captureCoordinator?.notifyLayoutInvalidated()
    })
    ro.observe(box)
    setWidth(box.clientWidth)
    return () => ro.disconnect()
  }, [captureCoordinator])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || width <= 0) return
    const height = motifs.length * ROW_H
    const g = laneGeometry(width)
    const draw = (perfTick: number) => {
      const ctx = prepareCanvas(canvas, width, height)
      if (!ctx) return
      const now = tickToTime(perfTick, alignment)
      timed.forEach((occs, i) => {
        const cy = i * ROW_H + ROW_H / 2
        const live = occs.filter((o) => o.s1 > now - LANE_PAST_SEC && o.s0 < now + LANE_FUTURE_SEC)
        if (live.length > 0) {
          ctx.fillStyle = '#e2dfd5'
          ctx.fillRect(g.x0, cy - 0.5, g.x1 - g.x0, 1)
        }
        for (const o of live) {
          ctx.globalAlpha = o.s1 < now ? 0.4 : 1
          ctx.fillStyle = o.motif.color
          roundedBar(ctx, g.x(o.s0 - now), g.x(o.s1 - now), cy, 7)
          ctx.globalAlpha = 1
        }
      })
      ctx.fillStyle = LANE_INK.accent
      ctx.fillRect(g.nowX - 0.6, 0, 1.25, height)
    }
    draw(controller.getFrame().perfTick)
    captureCoordinator?.reportViewReady('motif-tracker')
    return controller.subscribe((f) => draw(f.perfTick))
  }, [alignment, captureCoordinator, controller, motifs.length, timed, width])

  const isBroadcast = ui.mode === 'broadcast'
  /** Jump to the motif's next performed occurrence, wrapping to the first. */
  const seekNext = (motif: MotifDef) => {
    if (ui.scrollMode === 'scroll') {
      const performed = motif.occurrences
        .flatMap((occ) => projectScoreIntervalToTimeline(occ, timeline))
        .sort((a, b) => a.tickStart - b.tickStart)
      const current = controller.getFrame().perfTick
      const next = performed.find((occ) => occ.tickStart > current + 10) ?? performed[0]
      if (next) actions.seekPerfTick(next.tickStart)
      return
    }
    const curTick = controller.getFrame().scoreTick
    const next = motif.occurrences.find((o) => o.tickStart > curTick + 10) ?? motif.occurrences[0]
    if (next) actions.seekScoreTick(next.tickStart)
  }

  const g = laneGeometry(width)
  const carriers = (o: MotifOccurrence) =>
    (o.target.instruments && o.target.instruments.length > 0
      ? o.target.instruments.map((i) => t(`instrument.${i}` as UIKey))
      : o.target.families.map((f) => t(`family.${f}` as UIKey))
    ).join(', ')

  return (
    <section className="font-serif-editorial shrink-0">
      <div className="mb-1.5 flex text-[11.5px] tracking-[0.02em] text-[var(--fm-ink-muted)]">
        {t('analysis.motifs')}
      </div>
      <div ref={boxRef} className="relative" style={{ height: motifs.length * ROW_H }}>
        {motifs.map((m, i) => {
          const [last, next] = (text.hints[i] ?? '|').split('|')
          const isLive = text.hints[i] === ''
          return (
            <div key={m.id} className="absolute inset-x-0 flex items-center" style={{ top: i * ROW_H, height: ROW_H }}>
              {(() => {
                const isSelected = ui.activeMotifId === m.id
                const label = (
                  <>
                    <span className="mr-1.5 inline-block h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: m.color, opacity: isLive ? 1 : 0.45 }} />
                    <span className={`text-[12.5px] ${isSelected ? 'font-medium' : ''}`} style={{ color: isLive || isSelected ? LANE_INK.ink : '#848890' }}>
                      {m.code}
                    </span>
                  </>
                )
                return isBroadcast ? (
                  label
                ) : (
                  <button
                    type="button"
                    data-motif-tracker-item
                    aria-pressed={isSelected}
                    onClick={() => actions.setActiveMotifId(isSelected ? null : m.id)}
                    onDoubleClick={() => seekNext(m)}
                    title={`${m.name} — ${m.description}${t('score.motifTitleSuffix')}`}
                    className="relative z-10 inline-flex cursor-pointer items-center hover:opacity-80"
                  >
                    {label}
                  </button>
                )
              })()}
              {!isLive && width > 0 && (
                <>
                  <span className="absolute text-[11px]" style={{ left: g.x0, color: LANE_INK.faint }}>{last}</span>
                  <span className="absolute text-right text-[11px]" style={{ right: 2, color: LANE_INK.faint }}>{next}</span>
                </>
              )}
            </div>
          )
        })}
        <canvas ref={canvasRef} className="pointer-events-none absolute top-0 left-0" style={{ width, height: motifs.length * ROW_H }} />
      </div>
      {text.active.map(({ motif, occ }) => (
        <div key={occ.id} className="mt-2.5 border-l-2 pl-2.5" style={{ borderColor: motif.color }}>
          <div className="text-[13px] leading-snug text-[var(--fm-ink)]">
            {motif.code} · {motif.name}
          </div>
          <div className="mt-0.5 text-[11.5px] text-[var(--fm-ink-muted)]">
            {[occ.role ? t(`motifRole.${occ.role}` as UIKey) : null, carriers(occ)].filter(Boolean).join(' · ')}
          </div>
          {occ.note && <div className="mt-1 text-[12.5px] leading-normal text-[var(--fm-ink-secondary)]">{occ.note}</div>}
        </div>
      ))}
    </section>
  )
})
