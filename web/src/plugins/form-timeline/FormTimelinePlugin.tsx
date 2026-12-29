import React, { useEffect, useMemo, useRef } from 'react'
import { PluginProps } from '../../core/types'
import { useFermata, usePlaybackSelector } from '../../core/context'
import { useCaptureCoordinator } from '../../render/CaptureProvider'
import {
  buildPerformanceTimeline,
  projectFormToPerformance,
} from '../../core/performanceTimeline'
import { projectScoreIntervalToTimeline } from '../score-verovio/continuousScoreProjection'
import { getMotifData } from '../motifs/motifData'
import { getHarmony } from '../harmony/harmonyData'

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

  // Where each primary motif is stated across the whole performance, as marks above the macro row.
  const motifMarks = useMemo(
    () =>
      getMotifData(bundle)
        .motifs.filter((m) => m.tier !== 'secondary')
        .map((m) => ({
          id: m.id,
          color: m.color,
          spans: m.occurrences.flatMap((occ) => projectScoreIntervalToTimeline(occ, timeline)),
        })),
    [bundle, timeline]
  )
  const soundingMotifs = usePlaybackSelector(
    (f) =>
      motifMarks
        .filter((mm) => mm.spans.some((sp) => f.perfTick >= sp.tickStart && f.perfTick < sp.tickEnd))
        .map((mm) => mm.id)
        .join(' '),
    (a, b) => a === b
  )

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

  // Where harmony labels show keys on the score, the timeline names only the sections.
  const showKeyAndTempo = getHarmony(bundle).keyAreas.length === 0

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
    if (!activeSection || macroWidthRef.current > 0) {
      captureCoordinator?.reportViewReady('form-timeline')
    }
    const unsub = controller.subscribe(sync)
    return () => {
      unsub()
      ro.disconnect()
    }
  }, [captureCoordinator, controller, safeTotalTicks, projectedForm, !activeSection])

  if (!activeSection) return null

  const secSpan = Math.max(1, activeSection.tickEnd - activeSection.tickStart)

  // Each row is a segmented band; every segment carries its own label inside it.
  // The active segment is tinted, and the played part of each row is shaded up to the playhead.
  const seekRow = (e: React.MouseEvent<HTMLDivElement>, startTick: number, span: number, maxTick: number) => {
    if (isBroadcast) return
    const rect = e.currentTarget.getBoundingClientRect()
    if (rect.width <= 0) return
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))
    actions.seekPerfTick(Math.min(maxTick, Math.round(startTick + ratio * span)))
  }
  const segmentClass = (isActive: boolean) =>
    `truncate rounded-[2px] px-2 ${
      isActive
        ? 'bg-[var(--fm-accent-soft)] font-medium text-[var(--fm-accent)]'
        : 'bg-[#ebe8df] text-[var(--fm-ink-muted)]'
    }`

  return (
    <div className="font-serif-editorial relative flex flex-col gap-[3px] bg-[var(--fm-paper)] px-7 pt-2 pb-2.5 select-none">
      {motifMarks.length > 0 && (
        // Sits in the top padding, so the marks never change the stage height the director plans for.
        <div className="absolute inset-x-7 top-[2px] h-1" aria-hidden="true">
          {motifMarks.flatMap((mm) => {
            const on = soundingMotifs.split(' ').includes(mm.id)
            return mm.spans.map((sp, k) => (
              <span
                key={`${mm.id}-${k}`}
                className="absolute rounded-[2px]"
                style={{
                  left: `${(sp.tickStart / safeTotalTicks) * 100}%`,
                  width: `max(3px, ${((sp.tickEnd - sp.tickStart) / safeTotalTicks) * 100}%)`,
                  top: on ? 0 : 1,
                  height: on ? 4 : 2,
                  backgroundColor: mm.color,
                  opacity: on ? 0.9 : 0.4,
                }}
              />
            ))
          })}
        </div>
      )}
      {/* Level 1: macro form across the whole performance timeline */}
      <div
        ref={macroTrackRef}
        className={`relative flex h-[19px] w-full gap-[2px] overflow-hidden text-[12px] leading-[19px] tracking-[0.01em] ${isBroadcast ? '' : 'cursor-pointer'}`}
        style={{ contain: 'layout style' }}
        onClick={(e) => seekRow(e, 0, safeTotalTicks, safeTotalTicks)}
      >
        {projectedForm.map((sec) => {
          const widthPct = ((sec.tickEnd - sec.tickStart) / safeTotalTicks) * 100
          const isActive = sec.id === activeSection.id
          return (
            <span
              key={sec.id}
              title={isBroadcast ? undefined : sec.label}
              style={{ width: `${widthPct}%` }}
              className={segmentClass(isActive)}
            >
              {isActive && widthPct >= 16 ? sec.label : sec.shortLabel}
            </span>
          )
        })}
        <div
          ref={macroTickRef}
          className="pointer-events-none absolute top-0 -left-full h-full w-full bg-[var(--fm-accent-soft)]"
          style={{ willChange: 'transform' }}
        />
      </div>

      {/* Level 2: sub-phrases inside the active section */}
      <div
        ref={subTrackRef}
        className={`relative flex h-[19px] w-full gap-[2px] overflow-hidden text-[12px] leading-[19px] tracking-[0.01em] ${isBroadcast ? '' : 'cursor-pointer'}`}
        style={{ contain: 'layout style' }}
        onClick={(e) =>
          seekRow(
            e,
            activeSection.tickStart,
            secSpan,
            Math.max(activeSection.tickStart, activeSection.tickEnd - 1)
          )
        }
      >
        {activeSection.subs.map((sub) => (
          <span
            key={sub.id}
            title={isBroadcast ? undefined : sub.label}
            style={{ width: `${((sub.tickEnd - sub.tickStart) / secSpan) * 100}%` }}
            className={segmentClass(activeSub?.id === sub.id)}
          >
            {sub.label}
            {showKeyAndTempo && activeSub?.id === sub.id && (activeSection.key || activeSection.tempo) && (
              <span className="font-normal text-[var(--fm-ink-muted)]">
                <span className="mx-[0.7em] text-[var(--fm-ink-faint)]">/</span>
                {activeSection.key}
                {activeSection.tempo && <i className="ml-[0.9em]">{activeSection.tempo}</i>}
              </span>
            )}
          </span>
        ))}
        <div
          ref={subTickRef}
          className="pointer-events-none absolute top-0 -left-full h-full w-full bg-[var(--fm-accent-soft)]"
          style={{ willChange: 'transform' }}
        />
      </div>
    </div>
  )
})
