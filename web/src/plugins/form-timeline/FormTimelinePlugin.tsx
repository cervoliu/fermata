import React, { useEffect, useMemo, useRef } from 'react'
import { PluginProps } from '../../core/types'
import { useFermata, usePlaybackSelector } from '../../core/context'
import { useCaptureCoordinator } from '../../render/CaptureProvider'
import {
  buildPerformanceTimeline,
  projectFormToPerformance,
} from '../../core/performanceTimeline'

/**
 * Two-level razor-thin Form Timeline inspired by tofucurd/score-sync-video:
 * Level 1: Macro form unrolled onto the active recording's monotonic performance timeline
 * Level 2: Sub-phrases inside the active section
 */
export const FormTimelinePlugin: React.FC<PluginProps> = React.memo(({ bundle, ui }) => {
  const { controller, actions } = useFermata()
  const captureCoordinator = useCaptureCoordinator()
  const isBroadcast = ui.mode === 'broadcast'

  const macroTrackRef = useRef<HTMLDivElement | null>(null)
  const subTrackRef = useRef<HTMLDivElement | null>(null)
  const macroTickRef = useRef<HTMLDivElement | null>(null)
  const subTickRef = useRef<HTMLDivElement | null>(null)
  const macroWidthRef = useRef(0)
  const subWidthRef = useRef(0)

  const activeRec = ui.recordings.find((r) => r.id === ui.activeRecordingId)
  const timeline = useMemo(
    () => buildPerformanceTimeline(bundle.meter, activeRec?.segments),
    [bundle.meter, activeRec?.segments]
  )
  const projectedForm = useMemo(
    () => projectFormToPerformance(bundle.form, timeline, bundle.meter),
    [bundle.form, timeline, bundle.meter]
  )
  const safeTotalTicks = Math.max(1, timeline.totalPerfTicks)

  const { sectionId, subId } = usePlaybackSelector(
    (f) => {
      if (projectedForm.length === 0) return { sectionId: '', subId: '' }
      const lookupTick = Math.max(0, Math.min(safeTotalTicks - 1, f.perfTick))
      const sec =
        projectedForm.find((s) => lookupTick >= s.tickStart && lookupTick < s.tickEnd) ??
        projectedForm[projectedForm.length - 1]
      const sub =
        sec.subs.length > 0
          ? sec.subs.find((s) => lookupTick >= s.tickStart && lookupTick < s.tickEnd) ??
            sec.subs[sec.subs.length - 1]
          : null
      return { sectionId: sec.id, subId: sub?.id ?? '' }
    },
    (a, b) => a.sectionId === b.sectionId && a.subId === b.subId
  )

  const activeSection = useMemo(
    () => projectedForm.find((s) => s.id === sectionId) ?? projectedForm[0],
    [projectedForm, sectionId]
  )

  const activeSub = useMemo(() => {
    if (!activeSection || activeSection.subs.length === 0) return null
    return activeSection.subs.find((s) => s.id === subId) ?? activeSection.subs[0]
  }, [activeSection, subId])

  useEffect(() => {
    const sync = (f: { perfTick: number }) => {
      if (macroTickRef.current) {
        const w = macroWidthRef.current || macroTrackRef.current?.clientWidth || 0
        if (w > 0) {
          macroWidthRef.current = w
          const ratio = Math.max(0, Math.min(1, f.perfTick / safeTotalTicks))
          macroTickRef.current.style.transform = `translate3d(${(ratio * w - 0.9).toFixed(2)}px, 0, 0)`
        }
      }
      if (subTickRef.current && projectedForm.length > 0) {
        const w = subWidthRef.current || subTrackRef.current?.clientWidth || 0
        if (w > 0) {
          subWidthRef.current = w
          // Direct perfTick lookup avoids 1-frame stale React state jumps at section boundaries
          const lookupTick = Math.max(0, Math.min(safeTotalTicks - 1, f.perfTick))
          const sec =
            projectedForm.find((s) => lookupTick >= s.tickStart && lookupTick < s.tickEnd) ??
            projectedForm[projectedForm.length - 1]
          const span = Math.max(1, sec.tickEnd - sec.tickStart)
          const ratio = Math.max(0, Math.min(1, (f.perfTick - sec.tickStart) / span))
          subTickRef.current.style.transform = `translate3d(${(ratio * w - 0.9).toFixed(2)}px, 0, 0)`
        }
      }
    }

    const ro = new ResizeObserver(() => {
      if (macroTrackRef.current) macroWidthRef.current = macroTrackRef.current.clientWidth
      if (subTrackRef.current) subWidthRef.current = subTrackRef.current.clientWidth
      captureCoordinator?.notifyLayoutInvalidated()
      sync(controller.getFrame())
      if (macroWidthRef.current > 0) {
        captureCoordinator?.reportViewReady('form-timeline')
      }
    })
    if (macroTrackRef.current) {
      macroWidthRef.current = macroTrackRef.current.clientWidth
      ro.observe(macroTrackRef.current)
    }
    if (subTrackRef.current) {
      subWidthRef.current = subTrackRef.current.clientWidth
      ro.observe(subTrackRef.current)
    }

    sync(controller.getFrame())
    if (macroWidthRef.current > 0) {
      captureCoordinator?.reportViewReady('form-timeline')
    }
    const unsub = controller.subscribe(sync)
    return () => {
      unsub()
      ro.disconnect()
    }
  }, [captureCoordinator, controller, safeTotalTicks, projectedForm, sectionId])

  if (!activeSection) return null

  const secSpan = Math.max(1, activeSection.tickEnd - activeSection.tickStart)

  return (
    <div className="border-t border-[var(--fm-hairline)] bg-[var(--fm-paper)] px-6 pt-3 pb-3.5 select-none">
      {/* Level 1: Macro Form */}
      <div className="mb-1 flex items-baseline justify-between">
        <span className="font-serif-editorial text-[14px] font-medium text-[var(--fm-ink)]">
          {activeSection.label}
        </span>
        <span className="text-[11px] text-[var(--fm-ink-muted)]">
          {activeSection.key}
          {activeSection.tempo ? ` · ${activeSection.tempo}` : ''}
        </span>
      </div>

      <div className="relative flex w-full text-[11px]">
        {projectedForm.map((sec) => {
          const widthPct = ((sec.tickEnd - sec.tickStart) / safeTotalTicks) * 100
          const isActive = sec.id === activeSection.id
          if (isBroadcast) {
            return (
              <span
                key={sec.id}
                style={{ width: `${widthPct}%` }}
                className={`truncate pb-1 text-left ${
                  isActive ? 'font-medium text-[var(--fm-accent)]' : 'text-[var(--fm-ink-muted)]'
                }`}
              >
                {sec.shortLabel}
              </span>
            )
          }
          return (
            <button
              key={sec.id}
              type="button"
              onClick={() => actions.seekPerfTick(sec.tickStart)}
              style={{ width: `${widthPct}%` }}
              className={`cursor-pointer truncate pb-1 text-left transition-colors ${
                isActive
                  ? 'font-medium text-[var(--fm-accent)]'
                  : 'text-[var(--fm-ink-muted)] hover:text-[var(--fm-ink-secondary)]'
              }`}
            >
              {sec.shortLabel}
            </button>
          )
        })}
      </div>

      {/* Level 1 razor-thin track */}
      <div
        ref={macroTrackRef}
        className={`relative mb-3 h-[3px] w-full bg-[#dddad0] ${isBroadcast ? '' : 'cursor-pointer'}`}
        style={{ contain: 'layout style' }}
        onClick={(e) => {
          if (isBroadcast) return
          const rect = e.currentTarget.getBoundingClientRect()
          if (rect.width <= 0) return
          const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))
          actions.seekPerfTick(Math.round(ratio * safeTotalTicks))
        }}
      >
        <div
          className="absolute top-0 bottom-0 bg-[var(--fm-accent)]"
          style={{
            left: `${(activeSection.tickStart / safeTotalTicks) * 100}%`,
            width: `${((activeSection.tickEnd - activeSection.tickStart) / safeTotalTicks) * 100}%`,
          }}
        />
        <div
          ref={macroTickRef}
          className="pointer-events-none absolute -top-[4px] left-0 h-[11px] w-[1.8px] bg-[var(--fm-accent)]"
          style={{ willChange: 'transform' }}
        />
      </div>

      {/* Level 2: Active Section Sub-phrases */}
      <div className="relative flex w-full text-[11px]">
        {activeSection.subs.map((sub) => {
          const widthPct = ((sub.tickEnd - sub.tickStart) / secSpan) * 100
          const isActive = activeSub?.id === sub.id
          if (isBroadcast) {
            return (
              <span
                key={sub.id}
                style={{ width: `${widthPct}%` }}
                className={`truncate pb-1 text-left ${
                  isActive ? 'font-medium text-[var(--fm-ink)]' : 'text-[var(--fm-ink-muted)]'
                }`}
              >
                {sub.label}
              </span>
            )
          }
          return (
            <button
              key={sub.id}
              type="button"
              onClick={() => actions.seekPerfTick(sub.tickStart)}
              style={{ width: `${widthPct}%` }}
              className={`cursor-pointer truncate pb-1 text-left transition-colors ${
                isActive
                  ? 'font-medium text-[var(--fm-ink)]'
                  : 'text-[var(--fm-ink-muted)] hover:text-[var(--fm-ink-secondary)]'
              }`}
            >
              {sub.label}
            </button>
          )
        })}
      </div>

      {/* Level 2 razor-thin track */}
      <div
        ref={subTrackRef}
        className={`relative h-[3px] w-full bg-[#dddad0] ${isBroadcast ? '' : 'cursor-pointer'}`}
        style={{ contain: 'layout style' }}
        onClick={(e) => {
          if (isBroadcast) return
          const rect = e.currentTarget.getBoundingClientRect()
          if (rect.width <= 0) return
          const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))
          const maxInSection = Math.max(activeSection.tickStart, activeSection.tickEnd - 1)
          actions.seekPerfTick(
            Math.min(maxInSection, Math.round(activeSection.tickStart + ratio * secSpan))
          )
        }}
      >
        {activeSub && (
          <div
            className="absolute top-0 bottom-0 bg-[var(--fm-accent)]"
            style={{
              left: `${((activeSub.tickStart - activeSection.tickStart) / secSpan) * 100}%`,
              width: `${((activeSub.tickEnd - activeSub.tickStart) / secSpan) * 100}%`,
            }}
          />
        )}
        <div
          ref={subTickRef}
          className="pointer-events-none absolute -top-[4px] left-0 h-[11px] w-[1.8px] bg-[var(--fm-accent)]"
          style={{ willChange: 'transform' }}
        />
      </div>
    </div>
  )
})
