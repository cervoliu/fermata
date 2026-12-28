import React, { useId } from 'react'
import { useFermata } from '../../core/context'
import type { PluginProps } from '../../core/types'
import { useLocale } from '../../i18n/context'
import { getMotifData } from './motifData'

/** Settings panel section of the motifs plugin. */
export const MotifSettings: React.FC<PluginProps> = ({ bundle, ui }) => {
  const { actions } = useFermata()
  const { t } = useLocale()
  const motifSelectId = useId()
  const { motifs } = getMotifData(bundle)

  return (
    <section className="border-t border-[var(--fm-hairline)] py-3">
      <div className="mb-1 flex min-h-[26px] items-center text-[10.5px] font-medium tracking-wider text-[var(--fm-ink-muted)] uppercase">
        {t('settings.sectionMotifs')}
      </div>
      <label className="flex min-h-[30px] cursor-pointer items-center justify-between gap-3">
        <span className="text-[var(--fm-ink-secondary)]">{t('settings.motifOverlays')}</span>
        <input
          type="checkbox"
          checked={ui.showMotifOverlay}
          onChange={actions.toggleMotifOverlay}
          className="h-3.5 w-3.5 cursor-pointer accent-[var(--fm-accent)]"
        />
      </label>

      {ui.showMotifOverlay && (
        <div className="mt-2 flex min-h-[30px] items-center justify-between gap-3">
          <label htmlFor={motifSelectId} className="shrink-0 text-[var(--fm-ink-secondary)]">
            {t('settings.motifFocus')}
          </label>
          <select
            id={motifSelectId}
            value={ui.activeMotifId ?? ''}
            onChange={(e) => actions.setActiveMotifId(e.target.value || null)}
            className="max-w-[190px] cursor-pointer truncate rounded border border-[var(--fm-hairline-strong)] bg-[var(--fm-paper)] px-2 py-1 text-[11.5px] text-[var(--fm-ink)] focus:border-[var(--fm-accent)] focus:outline-none"
          >
            <option value="">{t('score.allMotifs')}</option>
            {motifs.map((m) => (
              <option key={m.id} value={m.id}>
                {m.code} · {m.name}
              </option>
            ))}
          </select>
        </div>
      )}
    </section>
  )
}
