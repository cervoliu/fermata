import React, { useEffect, useState } from 'react'
import type { AlignmentStageId, RecordingSlot } from '../core/types'
import { formatTime } from '../core/tickMapper'
import { useLocale } from '../i18n/context'
import type { UIKey } from '../i18n/en'

export function formatAlignElapsed(elapsedMs: number): string {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000))
  const hours = Math.floor(totalSec / 3600)
  const mins = Math.floor((totalSec % 3600) / 60)
  const secs = totalSec % 60
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
  }
  return `${mins}:${String(secs).padStart(2, '0')}`
}

const STAGE_LABEL_KEYS: Record<Exclude<AlignmentStageId, 'queued'>, UIKey> = {
  checking: 'sync.stage.checking',
  uploading: 'sync.stage.uploading',
  starting: 'sync.stage.starting',
  parse_score: 'sync.stage.parse_score',
  load_audio: 'sync.stage.load_audio',
  audio_features: 'sync.stage.audio_features',
  align_dtw: 'sync.stage.align_dtw',
  finalize: 'sync.stage.finalize',
  done: 'sync.stage.done',
}

export function resolveAlignStageLabel(
  t: (key: UIKey, vars?: Record<string, string | number>) => string,
  stageId?: AlignmentStageId,
  queuePosition?: number,
  fallbackStage?: string
): string {
  if (stageId === 'queued') {
    return queuePosition && queuePosition > 0
      ? t('sync.stage.queuedPos', { pos: queuePosition })
      : t('sync.stage.queued')
  }
  if (stageId && stageId in STAGE_LABEL_KEYS) {
    return t(STAGE_LABEL_KEYS[stageId])
  }
  return fallbackStage || t('sync.aligning')
}

interface AlignProgressProps {
  recording: RecordingSlot
  variant?: 'inline' | 'banner'
  message?: string
  onCancel?: () => void
}

export const AlignProgress: React.FC<AlignProgressProps> = ({
  recording,
  variant = 'inline',
  message,
  onCancel,
}) => {
  const { t } = useLocale()
  const [nowMs, setNowMs] = useState<number>(() => Date.now())

  useEffect(() => {
    setNowMs(Date.now())
    const timer = window.setInterval(() => {
      setNowMs(Date.now())
    }, 1000)
    return () => window.clearInterval(timer)
  }, [recording.id])

  const rawProgress =
    typeof recording.syncProgress === 'number' && Number.isFinite(recording.syncProgress)
      ? Math.max(0, Math.min(1, recording.syncProgress))
      : 0
  const pct = Math.round(rawProgress * 100)
  const barWidthPct = pct > 0 ? Math.max(2, pct) : 0

  const stageLabel = resolveAlignStageLabel(
    t,
    recording.syncStageId,
    recording.syncQueuePosition,
    recording.syncStage
  )

  const elapsedMs =
    recording.syncStartedAt !== undefined
      ? Math.max(0, nowMs - recording.syncStartedAt)
      : recording.syncElapsedMs !== undefined
        ? Math.max(0, recording.syncElapsedMs)
        : undefined
  const elapsedText = elapsedMs !== undefined ? formatAlignElapsed(elapsedMs) : ''

  const tooltipParts: string[] = [stageLabel, `${pct}%`]
  if (recording.syncDetail) {
    tooltipParts.push(recording.syncDetail)
  }
  if (recording.syncAudioDurationSec !== undefined && recording.syncAudioDurationSec > 0) {
    tooltipParts.push(
      t('sync.audioDuration', { duration: formatTime(recording.syncAudioDurationSec) })
    )
  }
  if (elapsedText) {
    tooltipParts.push(elapsedText)
  }
  const tooltip = tooltipParts.join(' · ')

  if (variant === 'banner') {
    return (
      <div
        title={tooltip}
        className="rounded border border-[var(--fm-hairline-strong)] bg-[var(--fm-paper)] px-2.5 py-2 text-[11px]"
      >
        {message && <div className="mb-1.5 text-[var(--fm-ink-secondary)]">{message}</div>}
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex min-w-0 items-center gap-1.5 text-[var(--fm-accent)]">
            <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-[var(--fm-accent)]" />
            <span className="truncate font-medium">{stageLabel}</span>
          </span>
          <div className="flex shrink-0 items-center gap-2">
            <span className="font-mono-tabular text-[10.5px] text-[var(--fm-ink-muted)]">
              <span className="font-medium text-[var(--fm-accent)]">{pct}%</span>
              {elapsedText ? ` · ${elapsedText}` : ''}
            </span>
            {onCancel && (
              <button
                type="button"
                onClick={onCancel}
                aria-label={t('sync.cancelTitle')}
                title={t('sync.cancelTitle')}
                className="cursor-pointer rounded border border-[var(--fm-hairline-strong)] bg-[var(--fm-paper-elevated)] px-2 py-0.5 text-[10.5px] text-[var(--fm-ink-secondary)] transition-colors hover:border-[#9e432e] hover:text-[#9e432e]"
              >
                {t('sync.cancel')}
              </button>
            )}
          </div>
        </div>
        <div
          role="progressbar"
          aria-label={stageLabel}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={pct}
          className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-[var(--fm-hairline)]"
        >
          <div
            className="h-full bg-[var(--fm-accent)] transition-[width] duration-300 ease-out"
            style={{ width: `${barWidthPct}%` }}
          />
        </div>
      </div>
    )
  }

  return (
    <div
      title={tooltip}
      className="inline-flex max-w-full items-center gap-2 rounded border border-[var(--fm-hairline-strong)] bg-[var(--fm-paper)] px-2.5 py-0.5 text-[11px] text-[var(--fm-accent)]"
    >
      <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-[var(--fm-accent)]" />
      <span className="max-w-[168px] truncate">{stageLabel}</span>
      <div
        role="progressbar"
        aria-label={stageLabel}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
        className="h-1.5 w-16 shrink-0 overflow-hidden rounded-full bg-[var(--fm-hairline)] sm:w-20"
      >
        <div
          className="h-full bg-[var(--fm-accent)] transition-[width] duration-300 ease-out"
          style={{ width: `${barWidthPct}%` }}
        />
      </div>
      <span className="font-mono-tabular shrink-0 text-[10.5px] font-medium text-[var(--fm-accent)]">
        {pct}%
      </span>
      {elapsedText && (
        <span className="font-mono-tabular hidden shrink-0 text-[10.5px] text-[var(--fm-ink-muted)] sm:inline">
          {elapsedText}
        </span>
      )}
      {onCancel && (
        <button
          type="button"
          onClick={onCancel}
          aria-label={t('sync.cancelTitle')}
          title={t('sync.cancelTitle')}
          className="ml-0.5 shrink-0 cursor-pointer border-l border-[var(--fm-hairline)] pl-2 text-[10.5px] text-[var(--fm-ink-secondary)] transition-colors hover:text-[#9e432e]"
        >
          {t('sync.cancel')}
        </button>
      )}
    </div>
  )
}
