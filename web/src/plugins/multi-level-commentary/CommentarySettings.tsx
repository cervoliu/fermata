import React from 'react'
import { useFermata } from '../../core/context'
import { COMMENTARY_AUTOHIDE_SEC_MAX, COMMENTARY_AUTOHIDE_SEC_MIN, type PluginProps } from '../../core/types'
import { useLocale } from '../../i18n/context'
import { SegmentedRadio } from '../../layout/SegmentedRadio'

/** Settings panel section of the commentary plugin. */
export const CommentarySettings: React.FC<PluginProps> = ({ ui }) => {
  const { actions } = useFermata()
  const { t } = useLocale()
  const fontScalePct = Math.round((ui.commentaryFontScale || 1.0) * 100)

  return (
    <section className="border-t border-[var(--fm-hairline)] py-3">
      <label className="flex min-h-[26px] cursor-pointer items-center justify-between gap-3">
        <span className="text-[10.5px] font-medium tracking-wider text-[var(--fm-ink-muted)] uppercase">
          {t('settings.sectionCommentary')}
        </span>
        <input
          type="checkbox"
          checked={ui.sidebarOpen}
          onChange={actions.toggleSidebar}
          className="h-3.5 w-3.5 cursor-pointer accent-[var(--fm-accent)]"
        />
      </label>

      {ui.sidebarOpen && (
        <div className="mt-2 space-y-2">
          <div className="flex min-h-[30px] items-center justify-between gap-3">
            <span className="text-[var(--fm-ink-secondary)]">
              {t('settings.commentaryLevel')}
            </span>
            <SegmentedRadio
              name={t('settings.commentaryLevel')}
              value={ui.commentaryLevel}
              options={[
                { value: 'beginner', label: t('settings.levelBeginner') },
                { value: 'advanced', label: t('settings.levelAdvanced') },
              ]}
              onChange={(next) => actions.setCommentaryLevel(next)}
            />
          </div>

          <div className="flex min-h-[30px] items-center justify-between gap-3">
            <span className="text-[var(--fm-ink-secondary)]">
              {t('settings.commentaryTextSize')}
            </span>
            <div className="inline-flex items-center rounded border border-[var(--fm-hairline-strong)] bg-[var(--fm-paper)] text-[11px] text-[var(--fm-ink-secondary)]">
              <button
                type="button"
                onClick={() => actions.setCommentaryFontScale(ui.commentaryFontScale - 0.1)}
                disabled={ui.commentaryFontScale <= 0.86}
                aria-label={t('commentary.fontSmaller')}
                className="cursor-pointer px-2 py-0.5 hover:text-[var(--fm-accent)] disabled:cursor-not-allowed disabled:opacity-35"
              >
                A−
              </button>
              <span className="font-mono-tabular border-x border-[var(--fm-hairline-strong)] px-2 py-0.5 text-[10.5px] text-[var(--fm-ink)]">
                {fontScalePct}%
              </span>
              <button
                type="button"
                onClick={() => actions.setCommentaryFontScale(ui.commentaryFontScale + 0.1)}
                disabled={ui.commentaryFontScale >= 1.49}
                aria-label={t('commentary.fontLarger')}
                className="cursor-pointer px-2 py-0.5 hover:text-[var(--fm-accent)] disabled:cursor-not-allowed disabled:opacity-35"
              >
                A+
              </button>
            </div>
          </div>

          <div className="flex min-h-[30px] items-center justify-between gap-3">
            <span className="shrink-0 text-[var(--fm-ink-secondary)]">
              {t('settings.commentaryWidth')}
            </span>
            <div className="flex items-center gap-2">
              <input
                type="range"
                aria-label={t('settings.commentaryWidth')}
                min={240}
                max={580}
                step={10}
                value={ui.sidebarWidth}
                onChange={(e) => actions.setSidebarWidth(Number(e.target.value))}
                className="w-24 cursor-pointer accent-[var(--fm-accent)]"
              />
              <span className="font-mono-tabular w-[42px] text-right text-[11px] text-[var(--fm-ink-muted)]">
                {ui.sidebarWidth}px
              </span>
              {ui.sidebarWidth !== 360 && (
                <button
                  type="button"
                  onClick={() => actions.setSidebarWidth(360)}
                  className="cursor-pointer text-[10.5px] text-[var(--fm-ink-muted)] underline hover:text-[var(--fm-accent)]"
                >
                  {t('settings.reset')}
                </button>
              )}
            </div>
          </div>

          <label className="flex min-h-[30px] cursor-pointer items-center justify-between gap-3">
            <span className="text-[var(--fm-ink-secondary)]">
              {t('settings.commentaryAutoHide')}
            </span>
            <input
              type="checkbox"
              checked={ui.commentaryAutoHide}
              onChange={actions.toggleCommentaryAutoHide}
              className="h-3.5 w-3.5 cursor-pointer accent-[var(--fm-accent)]"
            />
          </label>

          {ui.commentaryAutoHide && (
            <div className="flex min-h-[30px] items-center justify-between gap-2">
              <span className="shrink-0 text-[var(--fm-ink-secondary)]">
                {t('settings.commentaryAutoHideTime')}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => actions.setCommentaryAutoHideSec(null)}
                  aria-pressed={ui.commentaryAutoHideSec === null}
                  className={`cursor-pointer rounded border px-1.5 py-0.5 text-[10.5px] transition-colors ${
                    ui.commentaryAutoHideSec === null
                      ? 'border-[var(--fm-accent)] bg-[var(--fm-accent-soft)] text-[var(--fm-accent)] font-medium'
                      : 'border-[var(--fm-hairline-strong)] text-[var(--fm-ink-secondary)] hover:text-[var(--fm-ink)]'
                  }`}
                >
                  {t('settings.commentaryAutoHideAuto')}
                </button>
                <input
                  type="range"
                  aria-label={t('settings.commentaryAutoHideTime')}
                  min={COMMENTARY_AUTOHIDE_SEC_MIN}
                  max={COMMENTARY_AUTOHIDE_SEC_MAX}
                  step={2}
                  value={ui.commentaryAutoHideSec ?? 14}
                  onChange={(e) => actions.setCommentaryAutoHideSec(Number(e.target.value))}
                  className="w-[88px] cursor-pointer accent-[var(--fm-accent)]"
                />
                <span className="font-mono-tabular w-[34px] text-right text-[10.5px] text-[var(--fm-ink-muted)]">
                  {ui.commentaryAutoHideSec === null
                    ? t('settings.commentaryAutoHideAuto')
                    : `${ui.commentaryAutoHideSec}s`}
                </span>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
