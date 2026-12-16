import React from 'react'
import { Video } from 'lucide-react'
import type { ExportJob } from '../export/contracts'
import { useLocale } from '../i18n/context'

interface ExportIndicatorProps {
  open: boolean
  onToggle: () => void
  activeJob: ExportJob | null
  recentCompleted: boolean
  triggerRef: React.RefObject<HTMLButtonElement | null>
}

export const ExportIndicator: React.FC<ExportIndicatorProps> = ({
  open,
  onToggle,
  activeJob,
  recentCompleted,
  triggerRef,
}) => {
  const { t } = useLocale()
  const isBusy = activeJob !== null
  const pct = activeJob ? Math.max(0, Math.min(100, Math.round(activeJob.progress.percentage))) : 0

  return (
    <button
      ref={triggerRef}
      type="button"
      aria-expanded={open}
      aria-controls="fermata-export-panel"
      title={t('export.buttonTitle')}
      onClick={onToggle}
      className={`inline-flex cursor-pointer items-center gap-1.5 rounded border px-2.5 py-1 text-[11px] transition-colors ${
        open || isBusy
          ? 'border-[var(--fm-accent)] bg-[var(--fm-accent-soft)] text-[var(--fm-accent)]'
          : 'border-[var(--fm-hairline-strong)] bg-[var(--fm-paper)] text-[var(--fm-ink-secondary)] hover:border-[var(--fm-accent)] hover:text-[var(--fm-accent)]'
      }`}
    >
      <Video className="h-3 w-3" />
      <span>{t('export.button')}</span>
      {isBusy ? (
        <span className="font-mono-tabular inline-flex items-center gap-1 text-[10.5px]">
          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--fm-accent)]" />
          {activeJob.status === 'queued' ? '…' : `${pct}%`}
        </span>
      ) : recentCompleted ? (
        <span className="h-1.5 w-1.5 rounded-full bg-[#3f7a5a]" />
      ) : null}
    </button>
  )
}
