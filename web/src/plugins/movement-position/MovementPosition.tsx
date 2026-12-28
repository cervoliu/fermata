import React from 'react'
import { usePlaybackSelector } from '../../core/context'
import type { PluginProps } from '../../core/types'

/**
 * Where we are in the movement, on the masthead's single line: section, sub-section, key, tempo.
 * The bar number is already on the playhead badge (scroll) or the header badge (paged).
 */
export const MovementPosition: React.FC<PluginProps> = React.memo(({ bundle }) => {
  const pos = usePlaybackSelector(
    (f) => {
      const sec = bundle.form.find((s) => f.m >= s.mStart && f.m <= s.mEnd) ?? null
      const sub = sec?.subs.find((s) => f.m >= s.mStart && f.m <= s.mEnd) ?? null
      return { sec, sub }
    },
    (a, b) => a.sec === b.sec && a.sub === b.sub
  )
  const key = pos.sec?.key || bundle.keySignature

  return (
    <div className="font-serif-editorial flex min-w-0 items-baseline gap-x-3 overflow-hidden whitespace-nowrap">
      {pos.sec && <span className="shrink-0 text-[15px] text-[var(--fm-ink)]">{pos.sec.label}</span>}
      {pos.sub && <span className="min-w-0 truncate text-[13px] text-[var(--fm-ink-secondary)]">{pos.sub.label}</span>}
      {key && <span className="shrink-0 text-[13px] text-[var(--fm-ink-secondary)]">{key}</span>}
      {pos.sec?.tempo && (
        <span className="min-w-0 truncate text-[13px] text-[var(--fm-ink-muted)] italic">{pos.sec.tempo}</span>
      )}
    </div>
  )
})
