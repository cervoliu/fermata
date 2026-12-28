import React from 'react'
import { usePlaybackSelector } from '../../core/context'
import type { PluginProps } from '../../core/types'

/** Where we are in the movement, at the top of the analysis column: bar, section, sub-section, key, tempo. */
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
      <div className="text-[11px] tracking-[0.08em] text-[var(--fm-ink-muted)] tabular-nums">m. {pos.m}</div>
      {pos.sec && <div className="mt-2.5 text-[18px] leading-[1.35] text-[var(--fm-ink)]">{pos.sec.label}</div>}
      {pos.sub && <div className="mt-1.5 text-[13.5px] leading-normal text-[var(--fm-ink-secondary)]">{pos.sub.label}</div>}
      {(key || pos.sec?.tempo) && (
        <div className="mt-2 text-[12.5px] text-[var(--fm-ink-muted)]">
          {key}
          {key && pos.sec?.tempo && <span className="mx-[0.6em] text-[var(--fm-ink-faint)]">/</span>}
          {pos.sec?.tempo && <i>{pos.sec.tempo}</i>}
        </div>
      )}
    </section>
  )
})
