import React from 'react'
import { useFermata } from '../../core/context'
import { useLocale } from '../../i18n/context'
import { buildPerformanceTimeline } from '../../core/performanceTimeline'
import type { PluginProps } from '../../core/types'
import { projectScoreIntervalToTimeline } from '../score-verovio/continuousScoreProjection'
import { getMotifData } from './motifData'

/**
 * Quiet Urtext motif legend anchored in the top-right masthead so the musical score
 * reclaims the full vertical stage height. Single-click isolates a motif; double-click
 * cycles through its performed occurrences.
 */
export const MotifLegend: React.FC<PluginProps> = React.memo(({ bundle, ui }) => {
  const { controller, actions } = useFermata()
  const { t } = useLocale()
  const { motifs } = getMotifData(bundle)

  const isBroadcast = ui.mode === 'broadcast'
  const isScrollMode = ui.scrollMode === 'scroll'

  const handleMotifSeek = (motifId: string) => {
    const motif = motifs.find((item) => item.id === motifId)
    if (!motif || motif.occurrences.length === 0) return
    if (isScrollMode) {
      const recording =
        actions.getActiveRecording() ?? ui.recordings.find((r) => r.id === ui.activeRecordingId)
      const timeline = buildPerformanceTimeline(
        bundle.meter,
        recording ? recording.segments : bundle.defaultAlignment.segments
      )
      const performed = motif.occurrences
        .flatMap((occ) => projectScoreIntervalToTimeline(occ, timeline))
        .sort((a, b) => a.tickStart - b.tickStart)
      const current = controller.getFrame().perfTick
      const next = performed.find((occ) => occ.tickStart > current + 10) ?? performed[0]
      if (next) actions.seekPerfTick(next.tickStart)
      return
    }
    const curTick = controller.getFrame().scoreTick
    const nextOcc =
      motif.occurrences.find((o) => o.tickStart > curTick + 10) ?? motif.occurrences[0]
    actions.seekScoreTick(nextOcc.tickStart)
  }

  return (
    <div className="font-serif-editorial flex min-w-0 items-center justify-end gap-x-4 overflow-hidden text-[12px] tracking-[0.015em]">
      {motifs.map((motif) => {
        const isSelected = ui.activeMotifId === motif.id
        const dimmed = Boolean(ui.activeMotifId && !isSelected)
        const swatch = (
          <>
            <span
              className="inline-block h-[6.5px] w-[6.5px] shrink-0 rounded-full"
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
              className={`inline-flex items-center gap-1.5 whitespace-nowrap ${
                dimmed ? 'opacity-45' : 'opacity-100'
              }`}
            >
              {swatch}
            </span>
          )
        }

        return (
          <button
            key={motif.id}
            type="button"
            data-motif-legend-item
            aria-pressed={isSelected}
            onClick={() => actions.setActiveMotifId(isSelected ? null : motif.id)}
            onDoubleClick={() => handleMotifSeek(motif.id)}
            title={`${motif.description}${t('score.motifTitleSuffix')}`}
            className={`inline-flex cursor-pointer items-center gap-1.5 whitespace-nowrap transition-opacity ${
              dimmed ? 'opacity-45 hover:opacity-80' : 'opacity-100 hover:opacity-80'
            }`}
          >
            {swatch}
          </button>
        )
      })}
    </div>
  )
})
