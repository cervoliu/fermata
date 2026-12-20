import React, { useLayoutEffect, useMemo, useRef } from 'react'
import { PluginProps } from '../../core/types'
import { usePlaybackSelector } from '../../core/context'
import { useLocale } from '../../i18n/context'
import type { UIKey } from '../../i18n/en'

export const CommentaryPlugin: React.FC<PluginProps> = React.memo(({ bundle, ui }) => {
  const { t } = useLocale()
  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const { entryIdx, showHistorical } = usePlaybackSelector(
    (f) => {
      if (bundle.commentary.length === 0) return { entryIdx: -1, showHistorical: false }
      const idx = bundle.commentary.findIndex((e) => f.m >= e.mStart && f.m <= e.mEnd)
      return { entryIdx: idx >= 0 ? idx : 0, showHistorical: f.m <= 16 }
    },
    (a, b) => a.entryIdx === b.entryIdx && a.showHistorical === b.showHistorical
  )

  const activeEntry = entryIdx >= 0 ? bundle.commentary[entryIdx] : undefined

  useLayoutEffect(() => {
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0
    }
  }, [entryIdx])

  const activeMotifs = useMemo(() => {
    if (!activeEntry) return []
    return bundle.motifs.filter((m) => activeEntry.motifIds.includes(m.id))
  }, [bundle.motifs, activeEntry])

  if (!activeEntry) return null

  const content =
    ui.commentaryLevel === 'beginner' ? activeEntry.beginner : activeEntry.advanced
  // Unified typography across Workbench & Broadcast so line wrapping matches 1:1
  const scale = ui.commentaryFontScale || 1.0
  const headingPx = Number((21 * scale).toFixed(1))
  const bodyPx = Number((15 * scale).toFixed(1))
  const subPx = Number((12.5 * scale).toFixed(1))

  const focusLabels = (() => {
    const { instruments, families } = activeEntry.focus
    if (instruments && instruments.length > 0) {
      return instruments.map((inst) => {
        const key = `instrument.${inst}` as UIKey
        const translated = t(key)
        return { id: inst, label: translated !== key ? translated : inst }
      })
    }
    return families.map((fam) => {
      const bm = bundle.beatmapFamilies.find((f) => f.id === fam)
      if (bm) return { id: fam, label: bm.label }
      const key = `family.${fam}` as UIKey
      const translated = t(key)
      return { id: fam, label: translated !== key ? translated : fam }
    })
  })()

  return (
    <aside className="font-serif-editorial flex h-full min-h-0 flex-col justify-between bg-[var(--fm-paper)] py-5 pr-7 pl-8">
      <div ref={scrollContainerRef} className="min-h-0 overflow-y-auto pr-1">
        {/* Quiet passage eyebrow */}
        <div className="mb-3">
          <span className="text-[12.5px] tracking-[0.04em] text-[var(--fm-ink-muted)]">
            {activeEntry.sectionId} · m.{activeEntry.mStart}–{activeEntry.mEnd}
          </span>
        </div>

        {/* Editorial serif heading & book-grade serif body */}
        <h2
          className="mb-4 font-semibold leading-[1.42] tracking-[0.015em] text-pretty text-[var(--fm-ink)]"
          style={{ fontSize: `${headingPx}px` }}
        >
          {content.title}
        </h2>

        <p
          className="font-normal leading-[1.92] tracking-[0.02em] text-pretty text-[var(--fm-ink-secondary)]"
          style={{ fontSize: `${bodyPx}px` }}
        >
          {content.body}
        </p>

        {ui.commentaryLevel === 'advanced' &&
          activeEntry.advanced.refs &&
          activeEntry.advanced.refs.length > 0 && (
            <div className="mt-4 text-[12px] tracking-[0.02em] text-[var(--fm-ink-muted)]">
              {t('commentary.refs')}
              {activeEntry.advanced.refs.join(' · ')}
            </div>
          )}

        {/* Active motifs in this passage (pure editorial annotation) */}
        {activeMotifs.length > 0 && (
          <div className="mt-7">
            <div className="mb-2.5 text-[11.5px] tracking-[0.08em] text-[var(--fm-ink-muted)]">
              {t('commentary.activeMotifs')}
            </div>
            <div className="flex flex-col gap-3">
              {activeMotifs.map((motif) => (
                <div key={motif.id} className="flex items-start gap-2.5 text-left">
                  <span
                    className="mt-[7px] inline-block h-[7px] w-[7px] shrink-0 rounded-full"
                    style={{ backgroundColor: motif.color }}
                  />
                  <div>
                    <div
                      className="flex flex-wrap items-baseline gap-x-1.5 font-medium text-[var(--fm-ink)]"
                      style={{ fontSize: `${Number((subPx + 1).toFixed(1))}px` }}
                    >
                      <span className="text-[var(--fm-ink-secondary)]">
                        {motif.code}
                      </span>
                      <span className="text-[var(--fm-ink-muted)]" aria-hidden="true">
                        ·
                      </span>
                      <span>{motif.name}</span>
                    </div>
                    <div
                      className="mt-0.5 font-normal leading-[1.72] tracking-[0.015em] text-[var(--fm-ink-muted)]"
                      style={{ fontSize: `${subPx}px` }}
                    >
                      {motif.description}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Bottom focus parts & historical note */}
      <div className="mt-6">
        <div className="mb-2 text-[11.5px] tracking-[0.08em] text-[var(--fm-ink-muted)]">
          {t('commentary.focusParts')}
        </div>
        <div className="flex flex-wrap gap-x-3.5 gap-y-1.5 text-[12.5px] tracking-[0.015em]">
          {focusLabels.map((item, idx) => (
            <span
              key={item.id}
              className="inline-flex items-center gap-1.5"
              style={{ color: idx === 0 ? 'var(--fm-accent)' : 'var(--fm-motif-2)' }}
            >
              <span
                className="inline-block h-[6px] w-[6px] shrink-0 rounded-full"
                style={{ backgroundColor: 'currentColor' }}
                aria-hidden="true"
              />
              {item.label}
            </span>
          ))}
        </div>

        {bundle.historicalNote && showHistorical && (
          <div className="mt-3.5 text-[11.5px] leading-[1.72] tracking-[0.015em] text-[var(--fm-ink-muted)]">
            {bundle.historicalNote}
          </div>
        )}
      </div>
    </aside>
  )
})
