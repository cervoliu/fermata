import React from 'react'
import { useFermata } from '../../core/context'
import type { PluginProps } from '../../core/types'
import { useLocale } from '../../i18n/context'

/** Settings panel section of the lyrics plugin. */
export const LyricsSettings: React.FC<PluginProps> = ({ ui }) => {
  const { actions } = useFermata()
  const { t } = useLocale()

  return (
    <section className="border-t border-[var(--fm-hairline)] pt-3">
      <label className="flex min-h-[26px] cursor-pointer items-center justify-between gap-3">
        <span className="text-[10.5px] font-medium tracking-wider text-[var(--fm-ink-muted)] uppercase">
          {t('settings.sectionLyrics')}
        </span>
        <input
          type="checkbox"
          checked={ui.lyricsOpen}
          onChange={actions.toggleLyrics}
          className="h-3.5 w-3.5 cursor-pointer accent-[var(--fm-accent)]"
        />
      </label>
    </section>
  )
}
