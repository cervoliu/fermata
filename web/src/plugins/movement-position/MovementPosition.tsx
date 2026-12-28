import React from 'react'
import { usePlaybackSelector } from '../../core/context'
import type { PluginProps } from '../../core/types'

/** Where we are in the movement: bar, key, section, sub-section and tempo marking. */
export const MovementPosition: React.FC<PluginProps> = React.memo(({ bundle }) => {
  const pos = usePlaybackSelector(
    (f) => {
      const sec = bundle.form.find((s) => f.m >= s.mStart && f.m <= s.mEnd) ?? null
      const sub = sec?.subs.find((s) => f.m >= s.mStart && f.m <= s.mEnd) ?? null
      return { m: f.m, sec, sub }
    },
    (a, b) => a.m === b.m && a.sec === b.sec && a.sub === b.sub
  )
  const key = pos.sec?.key || bundle.keySignature

  return (
    <section className="font-serif-editorial shrink-0">
      <div className="text-[11.5px] tracking-[0.02em] text-[var(--fm-ink-muted)]">
        m. {pos.m}
        {key ? ` · ${key}` : ''}
      </div>
      {pos.sec && <div className="mt-1.5 text-[17px] leading-snug text-[var(--fm-ink)]">{pos.sec.label}</div>}
      {pos.sub && <div className="mt-1 text-[13px] leading-snug text-[var(--fm-ink-secondary)]">{pos.sub.label}</div>}
      {pos.sec?.tempo && <div className="mt-1 text-[12.5px] text-[var(--fm-ink-muted)] italic">{pos.sec.tempo}</div>}
    </section>
  )
})
