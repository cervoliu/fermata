import React, { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react'
import { useFermata, usePlaybackSelector } from '../../core/context'
import { localizeStaffLabel } from '../../core/instrumentAssets'
import { usePluginHost } from '../../core/pluginHost'
import { tickToTime } from '../../core/tickMapper'
import type { AlignmentPoint, PluginProps, StaffRef } from '../../core/types'
import { useLocale } from '../../i18n/context'
import type { UIKey } from '../../i18n/en'
import { useCaptureCoordinator } from '../../render/CaptureProvider'
import { activePerformance, LANE_FUTURE_SEC, LANE_INK, LANE_PAST_SEC, prepareCanvas } from '../analysisLane'
import { getMotifData } from '../motifs/motifData'
import { projectScoreIntervalToTimeline } from '../score-verovio/continuousScoreProjection'
import { getTextureStaves, TEXTURE_PLUGIN_ID } from './textureData'
import { buildTextureLayers, layersKey, type TextureLayer, type TimedMotifSpan, type TimedStaff } from './textureLayers'

/** Width of the role label column; strips start after it. */
const TAG_W = 38
const STRIP_H: Record<Exclude<TextureLayer['kind'], 'perc'>, number> = { motif: 54, accomp: 40, bass: 30 }
const PERC_LANE_H = 14
/** Pitch range of a strip is taken over this wider window, so it does not jitter as notes pass. */
const RANGE_PAD_SEC = 2

/** Short column name: "B♭ Clarinet 1" -> "单簧管 1", "Horn in F 1 & 3" -> "圆号 1·3". */
function shortStaffName(partName: string, t: (key: UIKey) => string): string {
  return localizeStaffLabel(partName, t)
    .replace(/^[A-G][♭♯b#]?\s+/, '')
    .replace(/\s+in\s+[A-G](?:[b#♭♯]|-?flat|-?sharp)?/gi, '')
    .replace(/\s*[&,]\s*/g, '·')
    .trim()
}

interface StripProps {
  readonly layer: TextureLayer
  readonly timed: ReadonlyMap<StaffRef, TimedStaff>
  readonly alignment: AlignmentPoint[]
  readonly width: number
}

/** One layer's notes around now, redrawn every frame on its own canvas. */
const LayerStrip: React.FC<StripProps> = ({ layer, timed, alignment, width }) => {
  const { controller } = useFermata()
  const ref = useRef<HTMLCanvasElement | null>(null)
  const perc = layer.kind === 'perc'
  const height = perc ? layer.staves.length * PERC_LANE_H : STRIP_H[layer.kind as Exclude<TextureLayer['kind'], 'perc'>]

  useLayoutEffect(() => {
    const canvas = ref.current
    if (!canvas || width <= TAG_W) return
    const span = LANE_PAST_SEC + LANE_FUTURE_SEC
    const x = (dt: number) => TAG_W + ((Math.max(-LANE_PAST_SEC, Math.min(LANE_FUTURE_SEC, dt)) + LANE_PAST_SEC) / span) * (width - TAG_W)
    const color = layer.motif ? layer.motif.color : LANE_INK.ink2
    const draw = (perfTick: number) => {
      const ctx = prepareCanvas(canvas, width, height)
      if (!ctx) return
      const now = tickToTime(perfTick, alignment)
      const lo = now - LANE_PAST_SEC
      const hi = now + LANE_FUTURE_SEC
      ctx.lineCap = 'round'
      if (perc) {
        layer.staves.forEach((r, i) => {
          const cy = i * PERC_LANE_H + PERC_LANE_H / 2
          for (const [a] of timed.get(r)?.notes ?? []) {
            if (a < lo || a > hi) continue
            const cur = Math.abs(a - now) < 0.15
            ctx.globalAlpha = a < now - 0.15 ? 0.45 : 1
            ctx.strokeStyle = cur ? LANE_INK.ink : '#8a8d94'
            ctx.lineWidth = cur ? 1.6 : 1.1
            ctx.beginPath()
            ctx.moveTo(x(a - now), cy - (cur ? 5 : 3))
            ctx.lineTo(x(a - now), cy + (cur ? 5 : 3))
            ctx.stroke()
          }
        })
      } else {
        const notes = layer.staves.flatMap((r) => timed.get(r)?.notes ?? []).filter(([a, b, midi]) => midi >= 0 && b > lo - RANGE_PAD_SEC && a < hi + RANGE_PAD_SEC)
        if (notes.length > 0) {
          const pLo = Math.min(...notes.map((n) => n[2]))
          const pHi = Math.max(...notes.map((n) => n[2]))
          const y = (m: number) => 1 + (1 - (m - pLo) / Math.max(7, pHi - pLo)) * (height - 2)
          const isMotif = layer.kind === 'motif'
          ctx.strokeStyle = color
          ctx.lineWidth = isMotif ? 1.8 : 1.3
          for (const [a, b, midi] of notes) {
            if (b <= lo || a >= hi) continue
            const past = b <= now
            const cur = a <= now && now < b
            ctx.globalAlpha = isMotif ? (past ? 0.28 : cur ? 1 : 0.6) : past ? 0.18 : cur ? 0.7 : 0.38
            const x0 = x(a - now) + 0.6
            const x1 = Math.max(x0 + 1.2, x(b - now) - 0.6)
            ctx.beginPath()
            ctx.moveTo(x0, y(midi))
            ctx.lineTo(x1, y(midi))
            ctx.stroke()
          }
        }
      }
      ctx.globalAlpha = 0.5
      ctx.fillStyle = LANE_INK.accent
      ctx.fillRect(x(0) - 0.5, 0, 1, height)
      ctx.globalAlpha = 1
    }
    draw(controller.getFrame().perfTick)
    return controller.subscribe((f) => draw(f.perfTick))
  }, [alignment, controller, height, layer, perc, timed, width])

  return <canvas ref={ref} className="pointer-events-none block" style={{ width, height }} />
}

/**
 * What the orchestra is doing now, as a few layers instead of a fixed instrument roster: the motif
 * lines with whoever doubles them, the accompaniment, the bass and the percussion. Instruments the
 * director keeps off screen are named in a lighter ink.
 */
export const TexturePanel: React.FC<PluginProps> = React.memo(({ bundle, ui }) => {
  const captureCoordinator = useCaptureCoordinator()
  const { framing } = usePluginHost()
  const { t } = useLocale()
  const staves = getTextureStaves(bundle)
  const { motifs } = getMotifData(bundle)
  const { alignment, timeline } = useMemo(
    () => activePerformance(bundle, ui),
    [bundle, ui.recordings, ui.activeRecordingId]
  )

  const timed = useMemo(() => {
    const toSec = (tick: number) => tickToTime(tick, alignment)
    return new Map<StaffRef, TimedStaff>(
      staves.map((st) => [
        st.ref,
        {
          ref: st.ref,
          part: st.ref.split('#')[0],
          unpitched: st.unpitched,
          notes: st.notes
            .flatMap(([s, e, midi, tied]) =>
              projectScoreIntervalToTimeline({ tickStart: s, tickEnd: e }, timeline).map(
                (p) => [toSec(p.tickStart), toSec(p.tickEnd), midi, tied] as const
              )
            )
            .sort((a, b) => a[0] - b[0]),
        },
      ])
    )
  }, [staves, timeline, alignment])
  const timedList = useMemo(() => [...timed.values()], [timed])
  const motifSpans = useMemo<TimedMotifSpan[]>(
    () =>
      motifs.flatMap((motif) =>
        motif.occurrences.flatMap((occ) =>
          projectScoreIntervalToTimeline(occ, timeline).map((p) => ({
            motif,
            staves: occ.staves ?? [],
            s0: tickToTime(p.tickStart, alignment),
            s1: tickToTime(p.tickEnd, alignment),
          }))
        )
      ),
    [motifs, timeline, alignment]
  )
  const names = useMemo(
    () => new Map(staves.map((st) => [st.ref, shortStaffName(st.partName, t)])),
    [staves, t]
  )

  // Re-read framing when the score publishes a new directed plan.
  const [, bump] = useReducer((n: number) => n + 1, 0)
  useEffect(() => framing.subscribe(bump), [framing])

  const view = usePlaybackSelector(
    (f) => {
      const layers = buildTextureLayers(timedList, motifSpans, tickToTime(f.perfTick, alignment))
      const framed = framing.framedAt(f.perfTick)
      const off = new Set(
        layers.flatMap((l) => [...l.staves, ...l.joined.map((j) => j.ref)]).filter((r) => framed !== null && !framed.has(r))
      )
      return { layers, off, key: `${layersKey(layers)}#${[...off].join(',')}` }
    },
    (a, b) => a.key === b.key
  )

  const boxRef = useRef<HTMLDivElement | null>(null)
  const [width, setWidth] = useState(0)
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
    if (width > 0) captureCoordinator?.reportViewReady(TEXTURE_PLUGIN_ID)
  }, [captureCoordinator, width])

  /** Names in layer order, one per part, lighter when the director keeps that staff off screen. */
  const nameList = (refs: readonly StaffRef[], skip: readonly StaffRef[] = []) => {
    const seen = new Set<string>(skip.map((r) => names.get(r) ?? r))
    const items: Array<{ name: string; off: boolean }> = []
    for (const r of refs) {
      const name = names.get(r) ?? r
      if (seen.has(name)) continue
      seen.add(name)
      items.push({ name, off: view.off.has(r) })
    }
    return items.map((it, i) => (
      <React.Fragment key={it.name}>
        {i > 0 && <span className="text-[var(--fm-ink-faint)]">、</span>}
        <span className={`whitespace-nowrap ${it.off ? 'text-[var(--fm-ink-faint)]' : ''}`}>{it.name}</span>
      </React.Fragment>
    ))
  }

  let melodic = 0
  return (
    <section ref={boxRef} className="font-serif-editorial mt-10 min-h-0 flex-1 overflow-hidden">
      <div className="mb-[18px] text-[11px] tracking-[0.14em] text-[var(--fm-ink-muted)]">{t('texture.title')}</div>
      {width > 0 &&
        view.layers.map((layer) => {
          const role =
            layer.kind === 'motif'
              ? t(melodic++ === 0 ? 'texture.melody' : 'texture.counter')
              : t(`texture.${layer.kind}` as UIKey)
          const key = `${layer.kind}:${layer.motif?.id ?? layer.staves.join(',')}`
          return (
            <div key={key} className="mb-7">
              <div className="flex items-baseline">
                <div className="shrink-0 text-[11.5px] tracking-[0.06em] text-[var(--fm-ink-muted)]" style={{ width: TAG_W }}>
                  {role}
                </div>
                <div className="min-w-0 flex-1 text-[12.5px] leading-[1.6] text-[var(--fm-ink-secondary)]">
                  {layer.motif && (
                    <div className="flex items-baseline gap-[7px] overflow-hidden whitespace-nowrap text-[14px]">
                      <span
                        className="relative -top-[1.5px] inline-block h-[6px] w-[6px] shrink-0"
                        style={{
                          backgroundColor: layer.motif.color,
                          borderRadius: layer.motif.tier === 'secondary' ? 0 : '50%',
                          transform: layer.motif.tier === 'secondary' ? 'rotate(45deg) scale(0.9)' : undefined,
                        }}
                      />
                      <span style={{ color: layer.motif.color }}>{layer.motif.code}</span>
                      <span className="truncate text-[var(--fm-ink)]">{layer.motif.name}</span>
                    </div>
                  )}
                  {layer.kind !== 'perc' && (
                    <div className={layer.motif ? 'mt-[3px]' : ''}>
                      {nameList(layer.staves)}
                      {layer.joined.some((j) => !layer.staves.some((r) => names.get(r) === names.get(j.ref))) && (
                        <span className="text-[var(--fm-ink-muted)]">
                          <span className="text-[var(--fm-ink-faint)]">　＋ </span>
                          {nameList(layer.joined.map((j) => j.ref), layer.staves)}
                        </span>
                      )}
                      {layer.unison && <span className="text-[var(--fm-ink-muted)]">　{t('texture.inOctaves')}</span>}
                    </div>
                  )}
                  {layer.kind === 'perc' && <div>{nameList(layer.staves)}</div>}
                </div>
              </div>
              <div className="mt-2">
                <LayerStrip layer={layer} timed={timed} alignment={alignment} width={width} />
              </div>
            </div>
          )
        })}
    </section>
  )
})
