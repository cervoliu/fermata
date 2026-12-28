import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import { getMotifData } from '../motifs/motifData'
import { getCommentary } from './commentaryData'
import { PluginProps, RenderFrame } from '../../core/types'
import { useFermata, usePlaybackSelector } from '../../core/context'
import { buildPerformanceTimeline } from '../../core/performanceTimeline'
import { useLocale } from '../../i18n/context'
import type { UIKey } from '../../i18n/en'
import { useCommentaryInteractive } from './commentaryInteractive'
import {
  buildCommentarySchedule,
  sampleCommentaryAtFrame,
} from './commentarySchedule'

const INK_STYLE = { opacity: 'var(--fm-commentary-ink, 1)' } as const

export const CommentaryPlugin: React.FC<PluginProps> = React.memo(({ bundle, ui }) => {
  const { controller } = useFermata()
  const { t } = useLocale()
  const interactive = useCommentaryInteractive()
  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const sheetRef = useRef<HTMLDivElement | null>(null)
  const hoveredRef = useRef(false)
  const lastReportedRef = useRef<{ occKey: string; visible: boolean } | null>(null)

  const isBroadcast = ui.mode === 'broadcast'
  const allowInteractive = !isBroadcast
  const autoHideOverlayActive = ui.commentaryAutoHide && ui.scrollMode === 'scroll'

  const activeRec = ui.recordings.find((r) => r.id === ui.activeRecordingId)
  const timeline = useMemo(
    () => buildPerformanceTimeline(bundle.meter, activeRec?.segments),
    [bundle.meter, activeRec?.segments]
  )
  const entries = getCommentary(bundle)
  const { motifs } = getMotifData(bundle)
  const schedule = useMemo(
    () =>
      buildCommentarySchedule({
        entries,
        timeline,
        meter: bundle.meter,
        alignment: activeRec?.alignment ?? bundle.defaultAlignment.points,
        globalDelayMs: ui.globalDelayMs,
        motifs,
        level: ui.commentaryLevel,
        fixedHoldSec: ui.commentaryAutoHideSec,
      }),
    [
      entries,
      bundle.meter,
      bundle.defaultAlignment.points,
      motifs,
      timeline,
      activeRec?.alignment,
      ui.globalDelayMs,
      ui.commentaryLevel,
      ui.commentaryAutoHideSec,
    ]
  )

  const { occIdx, isAutoHidden, showHistorical } = usePlaybackSelector(
    (f) => {
      if (schedule.length === 0) {
        return { occIdx: -1, isAutoHidden: false, showHistorical: false }
      }
      const sample = sampleCommentaryAtFrame(schedule, f.perfTick, f.timeSec, autoHideOverlayActive)
      if (!sample) {
        return { occIdx: -1, isAutoHidden: false, showHistorical: false }
      }
      return {
        occIdx: sample.occurrenceIndex,
        isAutoHidden: autoHideOverlayActive && sample.phase === 'hidden',
        showHistorical: f.m <= 16,
      }
    },
    (a, b) =>
      a.occIdx === b.occIdx &&
      a.isAutoHidden === b.isAutoHidden &&
      a.showHistorical === b.showHistorical
  )

  const activeOcc = occIdx >= 0 ? schedule[occIdx] : undefined
  const activeEntry = activeOcc?.entry
  const activeOccKey = activeOcc?.key ?? ''

  const rawOverride = allowInteractive && autoHideOverlayActive ? interactive?.override ?? null : null
  const activeOverrideMode =
    rawOverride && (rawOverride.occKey === activeOccKey || rawOverride.occKey === '*')
      ? rawOverride.mode
      : null
  const activeOverrideModeRef = useRef(activeOverrideMode)
  activeOverrideModeRef.current = activeOverrideMode

  // Bind wildcard override (`'*'`) to the mounted occurrence and expire overrides on passage switch
  useEffect(() => {
    if (!interactive || !allowInteractive || !autoHideOverlayActive || !activeOccKey) return
    const ov = interactive.override
    if (!ov) return
    if (ov.occKey === '*') {
      interactive.setOverride({ occKey: activeOccKey, mode: ov.mode })
    } else if (ov.occKey !== activeOccKey) {
      interactive.setOverride(null)
    }
  }, [interactive, allowInteractive, autoHideOverlayActive, activeOccKey])

  useLayoutEffect(() => {
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0
    }
  }, [activeOccKey])

  const reportVisibilityIfChanged = useCallback(
    (occKey: string, visible: boolean) => {
      if (!interactive) return
      const prev = lastReportedRef.current
      if (prev && prev.occKey === occKey && prev.visible === visible) return
      lastReportedRef.current = { occKey, visible }
      interactive.reportStatus({ occKey, visible })
    },
    [interactive]
  )

  const applyFrameVisibility = useCallback(
    (frame: RenderFrame) => {
      const el = sheetRef.current
      if (!el) return
      if (!autoHideOverlayActive) {
        el.style.opacity = '1'
        el.style.setProperty('--fm-commentary-ink', '1')
        el.style.pointerEvents = 'auto'
        el.dataset.commentaryVisibility = '1.000'
        reportVisibilityIfChanged(activeOccKey, true)
        return
      }
      const sample = sampleCommentaryAtFrame(schedule, frame.perfTick, frame.timeSec, true)
      const overrideMode = activeOverrideModeRef.current
      let vis: number
      if (overrideMode === 'show') {
        vis = 1
      } else if (overrideMode === 'hide') {
        vis = 0
      } else {
        const keepVisibleOnHover =
          allowInteractive && hoveredRef.current && sample !== null && sample.visibility > 0.04
        vis = keepVisibleOnHover ? 1 : (sample?.visibility ?? 0)
      }
      const clamped = Math.max(0, Math.min(1, vis))
      // Staged dissolve: the text leaves first, then the paper veil lifts off the score,
      // so card text never ghosts over notation mid-fade. Fade-in runs the same path backwards.
      el.style.opacity = Math.min(1, clamped / 0.6).toFixed(4)
      el.style.setProperty('--fm-commentary-ink', Math.max(0, (clamped - 0.4) / 0.6).toFixed(4))
      el.style.pointerEvents = clamped > 0.04 ? 'auto' : 'none'
      el.dataset.commentaryVisibility = clamped.toFixed(3)
      reportVisibilityIfChanged(sample?.occurrence.key ?? activeOccKey, clamped > 0.04)
    },
    [activeOccKey, allowInteractive, autoHideOverlayActive, reportVisibilityIfChanged, schedule]
  )

  useLayoutEffect(() => {
    applyFrameVisibility(controller.getFrame())
  }, [applyFrameVisibility, controller, activeOccKey, activeOverrideMode])

  useEffect(() => {
    return controller.subscribe(applyFrameVisibility)
  }, [controller, applyFrameVisibility])

  const activeMotifs = useMemo(() => {
    if (!activeEntry) return []
    return motifs.filter((m) => activeEntry.motifIds.includes(m.id))
  }, [motifs, activeEntry])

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
      const key = `family.${fam}` as UIKey
      const translated = t(key)
      return { id: fam, label: translated !== key ? translated : fam }
    })
  })()

  const isVisuallyHidden =
    autoHideOverlayActive &&
    (activeOverrideMode === 'hide' || (activeOverrideMode !== 'show' && isAutoHidden))

  return (
    <div
      ref={sheetRef}
      data-commentary-sheet
      aria-hidden={isVisuallyHidden ? true : undefined}
      onMouseEnter={
        allowInteractive && autoHideOverlayActive
          ? () => {
              hoveredRef.current = true
              applyFrameVisibility(controller.getFrame())
            }
          : undefined
      }
      onMouseLeave={
        allowInteractive && autoHideOverlayActive
          ? () => {
              hoveredRef.current = false
              applyFrameVisibility(controller.getFrame())
            }
          : undefined
      }
      className="relative h-full w-full min-w-0"
    >
      {autoHideOverlayActive && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute top-0 bottom-0 -left-12 w-12"
          style={{
            background:
              'linear-gradient(to left, var(--fm-paper) 0%, rgba(247, 245, 240, 0.9) 34%, rgba(247, 245, 240, 0.34) 70%, rgba(247, 245, 240, 0) 100%)',
          }}
        />
      )}

      <aside className="font-serif-editorial flex h-full min-h-0 flex-col justify-between bg-[var(--fm-paper)] py-5 pr-7 pl-8">
        <div ref={scrollContainerRef} className="min-h-0 overflow-y-auto pr-1" style={INK_STYLE}>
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
        <div className="mt-6" style={INK_STYLE}>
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
    </div>
  )
})
