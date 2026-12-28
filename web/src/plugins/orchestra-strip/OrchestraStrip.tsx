import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useFermata } from '../../core/context'
import { tickToTime } from '../../core/tickMapper'
import type { PluginProps } from '../../core/types'
import { useLocale } from '../../i18n/context'
import type { UIKey } from '../../i18n/en'
import { useCaptureCoordinator } from '../../render/CaptureProvider'
import { localizeStaffLabel } from '../../core/instrumentAssets'
import {
  activePerformance,
  LANE_FUTURE_SEC,
  LANE_INK,
  LANE_LABEL_W,
  LANE_PAST_SEC,
  laneGeometry,
  prepareCanvas,
  roundedBar,
  spansToSeconds,
} from '../analysisLane'
import { getMotifData } from '../motifs/motifData'
import { getOrchestraRows, ORCHESTRA_PLUGIN_ID } from './orchestraData'

const FAMILY_HEADER_H = 18
const NOW_HIT_SEC = 0.12

interface RowTimes {
  readonly spans: Array<[number, number]>
  readonly hits: number[]
  readonly tints: Array<[number, number, string]>
}

/** Who is playing around "now": one row per instrument (percussion per part), past faint, motif lines tinted. */
export const OrchestraStrip: React.FC<PluginProps> = React.memo(({ bundle, ui }) => {
  const { controller } = useFermata()
  const captureCoordinator = useCaptureCoordinator()
  const { t } = useLocale()
  const rows = getOrchestraRows(bundle)
  const { motifs } = getMotifData(bundle)
  const boxRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const [size, setSize] = useState({ w: 0, h: 0 })

  const { alignment, timeline } = activePerformance(bundle, ui)
  const times = useMemo<RowTimes[]>(
    () =>
      rows.map((row) => ({
        spans: spansToSeconds(row.spans, timeline, alignment),
        hits: spansToSeconds(row.hits.map((h) => [h, h] as const), timeline, alignment).map(([s]) => s),
        tints: motifs.flatMap((m) =>
          m.occurrences
            .filter((o) =>
              o.staves && o.staves.length > 0
                ? o.staves.some((s) => row.staves.includes(s))
                : row.instrument !== null && (o.target.instruments ?? []).includes(row.instrument)
            )
            .flatMap((o) => spansToSeconds([[o.tickStart, o.tickEnd]], timeline, alignment))
            .map(([a, b]) => [a, b, m.color] as [number, number, string])
        ),
      })),
    [rows, motifs, timeline, alignment]
  )

  // Vertical layout: family headers + rows squeezed to the column's remaining height.
  const layout = useMemo(() => {
    const families = rows.map((r) => (r.family === 'strings_low' ? 'strings_high' : r.family))
    const groups = families.filter((f, i) => i === 0 || families[i - 1] !== f).length
    const rowH = Math.max(11, Math.min(18, Math.floor((size.h - groups * FAMILY_HEADER_H) / Math.max(1, rows.length))))
    let y = 0
    const headers: Array<{ y: number; family: string }> = []
    const rowY: number[] = []
    rows.forEach((_, i) => {
      if (i === 0 || families[i - 1] !== families[i]) {
        headers.push({ y, family: families[i] })
        y += FAMILY_HEADER_H
      }
      rowY.push(y + rowH / 2)
      y += rowH
    })
    return { rowH, headers, rowY, height: y }
  }, [rows, size.h])

  useEffect(() => {
    const box = boxRef.current
    if (!box) return
    const ro = new ResizeObserver(() => {
      setSize({ w: box.clientWidth, h: box.clientHeight })
      captureCoordinator?.notifyLayoutInvalidated()
    })
    ro.observe(box)
    setSize({ w: box.clientWidth, h: box.clientHeight })
    return () => ro.disconnect()
  }, [captureCoordinator])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || size.w <= 0 || size.h <= 0) return
    const g = laneGeometry(size.w)
    const draw = (perfTick: number) => {
      const ctx = prepareCanvas(canvas, size.w, size.h)
      if (!ctx) return
      const now = tickToTime(perfTick, alignment)
      const lo = now - LANE_PAST_SEC
      const hi = now + LANE_FUTURE_SEC
      times.forEach((rt, i) => {
        const cy = layout.rowY[i]
        for (const [a, b] of rt.spans) {
          if (b < lo) continue
          if (a > hi) break
          ctx.fillStyle = b < now - 0.02 ? LANE_INK.faint : a <= now ? LANE_INK.ink : LANE_INK.ink2
          roundedBar(ctx, g.x(a - now) + 0.6, g.x(b - now) - 0.6, cy, 3.5)
          for (const [ta, tb, color] of rt.tints) {
            if (tb <= a || ta >= b) continue
            ctx.globalAlpha = tb < now ? 0.45 : 1
            ctx.fillStyle = color
            roundedBar(ctx, g.x(Math.max(a, ta) - now) + 0.6, g.x(Math.min(b, tb) - now) - 0.6, cy, 3.5)
            ctx.globalAlpha = 1
          }
        }
        for (const h of rt.hits) {
          if (h < lo) continue
          if (h > hi) break
          const isNow = Math.abs(h - now) < NOW_HIT_SEC
          ctx.fillStyle = isNow ? LANE_INK.accent : h < now ? LANE_INK.faint : LANE_INK.ink2
          const w = isNow ? 2.5 : 1.25
          const hh = isNow ? 14 : 10
          ctx.fillRect(g.x(h - now) - w / 2, cy - hh / 2, w, hh)
        }
      })
      ctx.fillStyle = LANE_INK.accent
      ctx.fillRect(g.nowX - 0.6, 0, 1.25, Math.min(size.h, layout.height))
    }
    draw(controller.getFrame().perfTick)
    captureCoordinator?.reportViewReady(ORCHESTRA_PLUGIN_ID)
    return controller.subscribe((f) => draw(f.perfTick))
  }, [alignment, captureCoordinator, controller, layout, size, times])

  return (
    <section className="flex min-h-0 flex-1 flex-col">
      <div className="font-serif-editorial mb-1.5 text-[11.5px] tracking-[0.02em] text-[var(--fm-ink-muted)]">
        {t('analysis.orchestra')}
      </div>
      <div ref={boxRef} className="font-serif-editorial relative min-h-0 flex-1">
        {layout.headers.map((hd) => (
          <div
            key={`${hd.family}-${hd.y}`}
            className="absolute left-0 text-[10.5px] text-[var(--fm-ink-muted)]"
            style={{ top: hd.y + 3, lineHeight: '12px' }}
          >
            {t(`family.${hd.family === 'strings_high' ? 'strings' : hd.family}` as UIKey)}
          </div>
        ))}
        {rows.map((row, i) => (
          <div
            key={row.key}
            className="absolute left-0 truncate text-right text-[12px]"
            style={{
              top: layout.rowY[i] - 7,
              width: LANE_LABEL_W,
              lineHeight: '14px',
              color: row.spans.length + row.hits.length > 0 ? LANE_INK.ink : LANE_INK.faint,
            }}
          >
            {row.instrument ? t(`instrument.${row.instrument}` as UIKey) : localizeStaffLabel(row.name, t)}
          </div>
        ))}
        <canvas ref={canvasRef} className="pointer-events-none absolute inset-0 h-full w-full" />
      </div>
    </section>
  )
})
