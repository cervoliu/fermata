import React, { useMemo } from 'react'
import { useFermata, usePlaybackSelector } from '../../core/context'
import { tickToTime } from '../../core/tickMapper'
import { projectScoreIntervalToTimeline } from '../score-verovio/continuousScoreProjection'
import type { MotifDef, PluginProps } from '../../core/types'
import { useLocale } from '../../i18n/context'
import { activePerformance, spansToSeconds } from '../performanceTime'
import { getMotifData } from './motifData'

/** The movement's primary motifs on the masthead; the ones sounding now stand out. */
export const MotifLegend: React.FC<PluginProps> = React.memo(({ bundle, ui }) => {
  const { controller, actions } = useFermata()
  const { t } = useLocale()
  const primaries = useMemo(
    () => getMotifData(bundle).motifs.filter((m) => m.tier !== 'secondary'),
    [bundle]
  )
  const { alignment, timeline } = useMemo(
    () => activePerformance(bundle, ui),
    [bundle, ui.recordings, ui.activeRecordingId]
  )
  const spans = useMemo(
    () => primaries.map((m) => spansToSeconds(m.occurrences.map((o) => [o.tickStart, o.tickEnd] as const), timeline, alignment)),
    [primaries, timeline, alignment]
  )
  const sounding = usePlaybackSelector(
    (f) => {
      const now = tickToTime(f.perfTick, alignment)
      return spans.map((ss) => (ss.some(([a, b]) => a <= now && now < b) ? '1' : '0')).join('')
    },
    (a, b) => a === b
  )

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

  return (
    <div className="font-serif-editorial flex min-w-0 items-baseline gap-x-6 overflow-hidden whitespace-nowrap text-[14px]">
      {primaries.map((m, i) => {
        const on = sounding[i] === '1' || ui.activeMotifId === m.id
        const label = (
          <>
            <span
              className="relative -top-px mr-[7px] inline-block h-[7px] w-[7px] shrink-0 rounded-full"
              style={{ backgroundColor: m.color, opacity: on ? 1 : 0.45 }}
            />
            <span className={on ? 'text-[var(--fm-ink)]' : 'text-[var(--fm-ink-faint)]'}>{m.code}</span>
            <span className={`ml-[7px] truncate ${on ? 'text-[var(--fm-ink-secondary)]' : 'text-[var(--fm-ink-faint)]'}`}>
              {m.name}
            </span>
          </>
        )
        if (isBroadcast) {
          return (
            <span key={m.id} className="inline-flex min-w-0 items-baseline">
              {label}
            </span>
          )
        }
        const isSelected = ui.activeMotifId === m.id
        return (
          <button
            key={m.id}
            type="button"
            data-motif-legend-item
            aria-pressed={isSelected}
            onClick={() => actions.setActiveMotifId(isSelected ? null : m.id)}
            onDoubleClick={() => seekNext(m)}
            title={`${m.name} — ${m.description}${t('score.motifTitleSuffix')}`}
            className={`inline-flex min-w-0 cursor-pointer items-baseline hover:opacity-80 ${isSelected ? 'underline decoration-1 underline-offset-4' : ''}`}
          >
            {label}
          </button>
        )
      })}
    </div>
  )
})
