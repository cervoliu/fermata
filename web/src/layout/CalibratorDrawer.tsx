import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Download, Upload, X } from 'lucide-react'
import { useFermata, usePlaybackSelector } from '../core/context'
import { useLocale } from '../i18n/context'
import { formatTime } from '../core/tickMapper'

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
  const liveMeasure = usePlaybackSelector((f) => f.m)
  const pinInputRef = useRef<HTMLInputElement | null>(null)
  const [manualMeasure, setManualMeasure] = useState<number>(liveMeasure)
  const [manualLock, setManualLock] = useState(false)
  const [showAdvanced, setShowAdvanced] = useState(false)
  const activeRecording = actions.getActiveRecording()

  const maxMeasure = bundle.meter.totalMeasures
  const targetMeasure = manualLock ? manualMeasure : liveMeasure
  const targetMeasureRef = useRef(targetMeasure)
  targetMeasureRef.current = targetMeasure

  const landmarks = useMemo(() => {
    const list: Array<{ m: number; label: string }> = []
    const seen = new Set<number>()
    for (const sec of bundle.form) {
      if (!seen.has(sec.mStart)) {
        seen.add(sec.mStart)
        list.push({ m: sec.mStart, label: `${sec.shortLabel} m.${sec.mStart}` })
      }
      for (const sub of sec.subs) {
        if (!seen.has(sub.mStart)) {
          seen.add(sub.mStart)
          list.push({ m: sub.mStart, label: `${sub.label} m.${sub.mStart}` })
        }
      }
    }
    if (!seen.has(maxMeasure)) {
      list.push({ m: maxMeasure, label: t('calibrator.coda', { m: maxMeasure }) })
    }
    return list
  }, [bundle.form, maxMeasure, t])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || shortcutsSuspended || e.metaKey || e.ctrlKey || e.altKey) return
      const target = e.target as HTMLElement | null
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
        actions.tapSyncCurrentMeasure(targetMeasureRef.current)
        setManualLock(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [actions, shortcutsSuspended])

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
              value={ui.globalDelayMs}
              onChange={(e) => actions.setGlobalDelayMs(Number(e.target.value))}
              className="w-20 accent-[var(--fm-accent)]"
            />
            <span className="font-mono-tabular w-12 text-right">
              {ui.globalDelayMs >= 0 ? `+${ui.globalDelayMs}` : ui.globalDelayMs}ms
            </span>
          </label>

          {activeRecording?.syncState === 'reviewed' && activeRecording.cacheKey && (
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
            }}
            className="font-mono-tabular w-16 rounded border border-[var(--fm-hairline-strong)] bg-[var(--fm-paper)] px-2 py-0.5 text-[12px] text-[var(--fm-ink)]"
          />
        </label>

        <CalibratorPinButton
          targetMeasure={targetMeasure}
          onPin={() => {
            actions.tapSyncCurrentMeasure(targetMeasure)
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
              onClick={() => actions.nudgeMeasurePin(targetMeasure, delta)}
              className="font-mono-tabular cursor-pointer rounded border border-[var(--fm-hairline-strong)] bg-[var(--fm-paper)] px-1.5 py-0.5 text-[11px] text-[var(--fm-ink-secondary)] hover:border-[var(--fm-accent)]"
            >
              {delta > 0 ? `+${delta}ms` : `${delta}ms`}
            </button>
          ))}
        </div>
      </div>

      <div className="flex flex-wrap gap-1.5">
        {landmarks.map((lm) => {
          const existing = pins.find((p) => p.m === lm.m)
          const selected = targetMeasure === lm.m
          return (
            <button
              key={lm.m}
              type="button"
              onClick={() => {
                setManualLock(true)
                setManualMeasure(lm.m)
                actions.seekMeasure(lm.m)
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
