import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Download, Upload, X } from 'lucide-react'
import { useFermata, usePlaybackSelector } from '../core/context'
import { useLocale } from '../i18n/context'
import { formatTime, measureTicks } from '../core/tickMapper'
import {
  buildPerformanceTimeline,
  formatPassBadge,
  projectFormToPerformance,
} from '../core/performanceTimeline'
import { AlignProgress } from './AlignProgress'

const CalibratorPinButton: React.FC<{
  targetMeasure: number
  onPin: () => void
}> = React.memo(({ targetMeasure, onPin }) => {
  const { t } = useLocale()
  const secInt = usePlaybackSelector((f) => Math.floor(f.timeSec))

  return (
    <button
      type="button"
      onClick={onPin}
      className="cursor-pointer rounded border border-[var(--fm-accent)] bg-[var(--fm-accent)] px-2.5 py-0.5 text-[11px] text-white hover:opacity-90"
    >
      {t('calibrator.pinNow', { time: formatTime(secInt), m: targetMeasure })}
    </button>
  )
})

export const CalibratorDrawer: React.FC<{ shortcutsSuspended?: boolean }> = ({
  shortcutsSuspended = false,
}) => {
  const { bundle, ui, actions } = useFermata()
  const { t } = useLocale()
  const livePos = usePlaybackSelector(
    (f) => ({ m: f.m, segmentIndex: f.segmentIndex }),
    (a, b) => a.m === b.m && a.segmentIndex === b.segmentIndex
  )
  const pinInputRef = useRef<HTMLInputElement | null>(null)
  const [manualMeasure, setManualMeasure] = useState<number>(livePos.m)
  const [manualSegmentIndex, setManualSegmentIndex] = useState<number>(livePos.segmentIndex)
  const [manualLock, setManualLock] = useState(false)
  const [showAdvanced, setShowAdvanced] = useState(false)
  const activeRecording = actions.getActiveRecording()

  const maxMeasure = bundle.meter.totalMeasures
  const targetMeasure = manualLock ? manualMeasure : livePos.m
  const targetSegmentIndex = manualLock ? manualSegmentIndex : livePos.segmentIndex
  const targetRef = useRef({ m: targetMeasure, segmentIndex: targetSegmentIndex })
  targetRef.current = { m: targetMeasure, segmentIndex: targetSegmentIndex }

  const timeline = useMemo(
    () => buildPerformanceTimeline(bundle.meter, activeRecording?.segments),
    [bundle.meter, activeRecording?.segments]
  )

  const landmarks = useMemo(() => {
    const projected = projectFormToPerformance(bundle.form, timeline, bundle.meter)
    const list: Array<{
      key: string
      m: number
      segmentIndex: number
      perfTick: number
      label: string
    }> = []
    const seen = new Set<number>()
    for (const sec of projected) {
      if (!seen.has(sec.tickStart)) {
        seen.add(sec.tickStart)
        list.push({
          key: `${sec.id}-${sec.tickStart}`,
          m: sec.mStart,
          segmentIndex: sec.segmentIndex,
          perfTick: sec.tickStart,
          label: `${sec.shortLabel} m.${sec.mStart}`,
        })
      }
      const passSuffix = formatPassBadge(sec.passIndex)
      for (const sub of sec.subs) {
        if (!seen.has(sub.tickStart)) {
          seen.add(sub.tickStart)
          list.push({
            key: `${sub.id}-${sub.tickStart}`,
            m: sub.mStart,
            segmentIndex: sub.segmentIndex,
            perfTick: sub.tickStart,
            label: `${sub.label}${passSuffix ? ` ${passSuffix}` : ''} m.${sub.mStart}`,
          })
        }
      }
    }
    const lastSeg = timeline.segments[timeline.segments.length - 1]
    const lastM = lastSeg?.endM ?? maxMeasure
    const lastBarStart = Math.max(
      0,
      (lastSeg?.perfTickEnd ?? timeline.totalPerfTicks) - measureTicks(lastM, bundle.meter)
    )
    if (!seen.has(lastBarStart)) {
      list.push({
        key: `end-${lastM}-${lastBarStart}`,
        m: lastM,
        segmentIndex: lastSeg?.index ?? 0,
        perfTick: lastBarStart,
        label: t('calibrator.coda', { m: lastM }),
      })
    }
    return list
  }, [bundle.form, bundle.meter, timeline, maxMeasure, t])

  const calibrationBlocked = Boolean(
    activeRecording &&
      !activeRecording.isDemoClock &&
      activeRecording.workAudioRef &&
      !activeRecording.alignmentTarget
  )

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        shortcutsSuspended ||
        calibrationBlocked ||
        e.metaKey ||
        e.ctrlKey ||
        e.altKey
      ) {
        return
      }
      const target = e.target instanceof HTMLElement ? e.target : null
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable ||
          target.closest('[role="dialog"]'))
      ) {
        return
      }
      if (e.key === 't' || e.key === 'T') {
        e.preventDefault()
        actions.tapSyncCurrentMeasure(targetRef.current.m, targetRef.current.segmentIndex)
        setManualLock(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [actions, shortcutsSuspended, calibrationBlocked])

  const pins = useMemo(
    () => actions.getActiveAlignment().filter((p) => p.isPin),
    [actions, ui.recordings, ui.activeRecordingId]
  )

  return (
    <div className="border-t border-[var(--fm-hairline)] bg-[var(--fm-paper-subtle)] px-6 py-3 text-[12px]">
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-3">
          <span className="font-serif-editorial text-[14px] font-medium text-[var(--fm-ink)]">
            {t('calibrator.title')}
          </span>
          <span className="text-[11px] text-[var(--fm-ink-muted)]">
            {t('calibrator.hintBefore')}{' '}
            <kbd className="font-mono-tabular rounded border border-[var(--fm-hairline-strong)] px-1">
              T
            </kbd>{' '}
            {t('calibrator.hintAfter')}
          </span>
        </div>

        <div className="flex items-center gap-2">
          <label className="flex items-center gap-1.5 text-[11px] text-[var(--fm-ink-secondary)]">
            {t('calibrator.visualOffset')}
            <input
              type="range"
              min={-250}
              max={250}
              step={10}
              disabled={calibrationBlocked}
              value={ui.globalDelayMs}
              onChange={(e) => actions.setGlobalDelayMs(Number(e.target.value))}
              className="w-20 accent-[var(--fm-accent)] disabled:opacity-40"
            />
            <span className="font-mono-tabular w-12 text-right">
              {ui.globalDelayMs >= 0 ? `+${ui.globalDelayMs}` : ui.globalDelayMs}ms
            </span>
          </label>

          {activeRecording?.hasOverride && activeRecording.alignmentTarget && (
            <button
              type="button"
              onClick={() => void actions.resetAlignmentToAuto(activeRecording.id)}
              className="cursor-pointer rounded border border-[var(--fm-hairline-strong)] bg-[var(--fm-paper)] px-2 py-1 text-[11px] text-[var(--fm-ink-secondary)] hover:border-[var(--fm-accent)] hover:text-[var(--fm-accent)]"
            >
              {t('calibrator.resetAuto')}
            </button>
          )}

          <button
            type="button"
            onClick={() => setShowAdvanced((v) => !v)}
            className="cursor-pointer rounded border border-transparent px-1.5 py-1 text-[11px] text-[var(--fm-ink-muted)] hover:border-[var(--fm-hairline-strong)] hover:text-[var(--fm-ink-secondary)]"
          >
            {t('calibrator.advanced')}
          </button>

          {showAdvanced && (
            <>
              <button
                type="button"
                onClick={() => pinInputRef.current?.click()}
                className="inline-flex cursor-pointer items-center gap-1 rounded border border-[var(--fm-hairline-strong)] bg-[var(--fm-paper)] px-2 py-1 text-[11px] text-[var(--fm-ink-secondary)] hover:border-[var(--fm-accent)] hover:text-[var(--fm-accent)]"
              >
                <Upload className="h-3 w-3" /> {t('calibrator.importPins')}
              </button>
              <button
                type="button"
                onClick={actions.exportPinsJson}
                className="inline-flex cursor-pointer items-center gap-1 rounded border border-[var(--fm-hairline-strong)] bg-[var(--fm-paper)] px-2 py-1 text-[11px] text-[var(--fm-ink-secondary)] hover:border-[var(--fm-accent)] hover:text-[var(--fm-accent)]"
              >
                <Download className="h-3 w-3" /> {t('calibrator.exportPins')}
              </button>
            </>
          )}
          <input
            ref={pinInputRef}
            type="file"
            accept=".json"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0]
              if (f) void actions.importPinsJson(f)
              e.target.value = ''
            }}
          />

          <button
            type="button"
            onClick={actions.toggleCalibrator}
            aria-label={t('calibrator.close')}
            className="cursor-pointer p-1 text-[var(--fm-ink-muted)] hover:text-[var(--fm-ink)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {activeRecording?.syncState === 'aligning' && (
        <div className="mb-2.5">
          <AlignProgress
            recording={activeRecording}
            variant="banner"
            message={t('calibrator.aligningHint')}
            onCancel={() => void actions.cancelAlignment(activeRecording.id)}
          />
        </div>
      )}

      <div className="mb-2.5 flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1.5 text-[11px] text-[var(--fm-ink-secondary)]">
          {t('calibrator.targetMeasure')}
          <input
            type="number"
            min={0}
            max={maxMeasure}
            value={targetMeasure}
            onChange={(e) => {
              const parsed = Number.parseInt(e.target.value, 10)
              if (!Number.isFinite(parsed)) return
              setManualLock(true)
              setManualMeasure(Math.max(0, Math.min(maxMeasure, parsed)))
              setManualSegmentIndex(livePos.segmentIndex)
            }}
            className="font-mono-tabular w-16 rounded border border-[var(--fm-hairline-strong)] bg-[var(--fm-paper)] px-2 py-0.5 text-[12px] text-[var(--fm-ink)]"
          />
        </label>

        <CalibratorPinButton
          targetMeasure={targetMeasure}
          onPin={() => {
            actions.tapSyncCurrentMeasure(targetMeasure, targetSegmentIndex)
            setManualLock(false)
          }}
        />

        <div className="ml-2 flex items-center gap-1 text-[11px]">
          <span className="text-[var(--fm-ink-muted)]">
            {t('calibrator.nudge', { m: targetMeasure })}
          </span>
          {[-50, -20, 20, 50].map((delta) => (
            <button
              key={delta}
              type="button"
              onClick={() => actions.nudgeMeasurePin(targetMeasure, delta, targetSegmentIndex)}
              className="font-mono-tabular cursor-pointer rounded border border-[var(--fm-hairline-strong)] bg-[var(--fm-paper)] px-1.5 py-0.5 text-[11px] text-[var(--fm-ink-secondary)] hover:border-[var(--fm-accent)]"
            >
              {delta > 0 ? `+${delta}ms` : `${delta}ms`}
            </button>
          ))}
        </div>
      </div>

      <div className="flex flex-wrap gap-1.5">
        {landmarks.map((lm) => {
          const existing = pins.find((p) => Math.abs(p.tick - lm.perfTick) <= 10)
          const selected = targetMeasure === lm.m && targetSegmentIndex === lm.segmentIndex
          return (
            <button
              key={lm.key}
              type="button"
              onClick={() => {
                setManualLock(true)
                setManualMeasure(lm.m)
                setManualSegmentIndex(lm.segmentIndex)
                actions.seekPerfTick(lm.perfTick)
              }}
              className={`max-w-[200px] cursor-pointer truncate rounded border px-2 py-0.5 text-[11px] transition-colors ${
                selected
                  ? 'border-[var(--fm-accent)] bg-[var(--fm-accent-soft)] text-[var(--fm-accent)]'
                  : 'border-[var(--fm-hairline-strong)] bg-[var(--fm-paper)] text-[var(--fm-ink-secondary)] hover:border-[var(--fm-accent)]'
              }`}
              title={lm.label}
            >
              {lm.label}
              {existing ? ` · ${formatTime(existing.timeSec)}` : ''}
            </button>
          )
        })}
      </div>
    </div>
  )
}
