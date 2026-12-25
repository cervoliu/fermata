import React, { useEffect, useId, useMemo, useRef } from 'react'
import { X } from 'lucide-react'
import { useFermata } from '../core/context'
import {
  BEATMAP_HEIGHT_DEFAULT,
  BEATMAP_HEIGHT_MAX,
  BEATMAP_HEIGHT_MIN,
  COMMENTARY_AUTOHIDE_SEC_MAX,
  COMMENTARY_AUTOHIDE_SEC_MIN,
} from '../core/types'
import { useLocale } from '../i18n/context'
import type { LocaleCode } from '../i18n/types'
import { SegmentedRadio } from './SegmentedRadio'

interface SettingsPanelProps {
  open: boolean
  onClose: () => void
  triggerRef: React.RefObject<HTMLButtonElement | null>
  hasCommentaryPlugin: boolean
  hasBeatmapPlugin: boolean
  hasLyricsPlugin: boolean
}

export const SettingsPanel: React.FC<SettingsPanelProps> = ({
  open,
  onClose,
  triggerRef,
  hasCommentaryPlugin,
  hasBeatmapPlugin,
  hasLyricsPlugin,
}) => {
  const { bundle, ui, scoreBridge, actions } = useFermata()
  const { locale, locales, setLocale, t } = useLocale()
  const panelRef = useRef<HTMLDivElement | null>(null)
  const closeBtnRef = useRef<HTMLButtonElement | null>(null)
  const titleId = useId()
  const langSelectId = useId()
  const motifSelectId = useId()

  const hasCommentaryContent = hasCommentaryPlugin && bundle.commentary.length > 0
  const hasLyricsContent = hasLyricsPlugin && bundle.lyrics.length > 0
  const hasMotifs = bundle.motifs.length > 0
  const hasUsableMotifEvents = useMemo(
    () =>
      hasMotifs &&
      bundle.beatmapEvents.some(
        (ev) => Boolean(ev.motifId && bundle.motifs.some((m) => m.id === ev.motifId))
      ),
    [hasMotifs, bundle.beatmapEvents, bundle.motifs]
  )

  // Initial focus strictly on panel open (never steals focus on setting updates)
  useEffect(() => {
    if (!open) return
    closeBtnRef.current?.focus()
  }, [open])

  // Dismiss on outside click / Escape
  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null
      if (!target) return
      if (panelRef.current?.contains(target)) return
      if (triggerRef.current?.contains(target)) return
      onClose()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onClose()
        triggerRef.current?.focus()
      }
    }

    document.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [open, onClose, triggerRef])

  if (!open) return null

  const activeRequestedEdition = ui.scoreEditionByMode[ui.scrollMode]
  const fontScalePct = Math.round((ui.commentaryFontScale || 1.0) * 100)

  return (
    <div
      ref={panelRef}
      id="fermata-settings-panel"
      role="dialog"
      aria-labelledby={titleId}
      className="fixed right-4 bottom-12 z-50 flex max-h-[calc(100vh-4.5rem)] w-[min(376px,calc(100vw-2rem))] flex-col overflow-hidden rounded border border-[var(--fm-hairline-strong)] bg-[var(--fm-paper-elevated)] text-[var(--fm-ink)]"
    >
      {/* Header */}
      <div className="flex shrink-0 items-center justify-between border-b border-[var(--fm-hairline)] px-4 py-2.5">
        <h2
          id={titleId}
          className="font-serif-editorial text-[19px] font-medium leading-none text-[var(--fm-ink)]"
        >
          {t('settings.title')}
        </h2>
        <button
          ref={closeBtnRef}
          type="button"
          onClick={() => {
            onClose()
            triggerRef.current?.focus()
          }}
          aria-label={t('settings.close')}
          className="cursor-pointer rounded p-1 text-[var(--fm-ink-muted)] transition-colors hover:text-[var(--fm-ink)]"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Scrollable body */}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3 text-[12px]">
        {/* GENERAL */}
        <section className="pb-3">
          <div className="mb-2 text-[10.5px] font-medium tracking-wider text-[var(--fm-ink-muted)] uppercase">
            {t('settings.sectionGeneral')}
          </div>

          <div className="flex min-h-[30px] items-center justify-between gap-3">
            <label htmlFor={langSelectId} className="text-[var(--fm-ink-secondary)]">
              {t('settings.language')}
            </label>
            <select
              id={langSelectId}
              value={locale}
              onChange={(e) => setLocale(e.target.value as LocaleCode)}
              className="max-w-[190px] cursor-pointer rounded border border-[var(--fm-hairline-strong)] bg-[var(--fm-paper)] px-2 py-1 text-[11.5px] text-[var(--fm-ink)] focus:border-[var(--fm-accent)] focus:outline-none"
            >
              {locales.map((entry) => (
                <option key={entry.code} value={entry.code} lang={entry.code}>
                  {entry.nativeName}
                </option>
              ))}
            </select>
          </div>
        </section>

        {/* SCORE */}
        <section className="border-t border-[var(--fm-hairline)] py-3">
          <div className="mb-2 text-[10.5px] font-medium tracking-wider text-[var(--fm-ink-muted)] uppercase">
            {t('settings.sectionScore')}
          </div>

          <div className="flex min-h-[30px] items-center justify-between gap-3">
            <span className="text-[var(--fm-ink-secondary)]">{t('settings.scoreMode')}</span>
            <SegmentedRadio
              name={t('settings.scoreMode')}
              value={ui.scrollMode}
              options={[
                { value: 'scroll', label: t('settings.modeScroll') },
                { value: 'paged', label: t('settings.modePage') },
              ]}
              onChange={(next) => actions.setScrollMode(next)}
            />
          </div>

          {scoreBridge?.hasFullScore && (
            <div className="mt-2">
              <div className="flex min-h-[30px] items-center justify-between gap-3">
                <span className="text-[var(--fm-ink-secondary)]">{t('settings.scoreEdition')}</span>
                <SegmentedRadio
                  name={t('settings.scoreEdition')}
                  value={activeRequestedEdition}
                  disabled={scoreBridge.fullLoadPending}
                  options={[
                    { value: 'condensed', label: t('settings.editionCondensed') },
                    { value: 'full', label: t('settings.editionFull') },
                  ]}
                  onChange={(next) => actions.setScoreEdition(next)}
                />
              </div>

              {scoreBridge.fullLoadFailed && (
                <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded border border-[#c77b68]/60 bg-[var(--fm-paper)] px-2.5 py-1.5 text-[11px] text-[#9e432e]">
                  <span>{t('score.fullUnavailable')}</span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={scoreBridge.onRetryFullScore}
                      className="cursor-pointer underline hover:opacity-80"
                    >
                      {t('score.retryFull')}
                    </button>
                    <button
                      type="button"
                      onClick={() => actions.setScoreEdition('condensed')}
                      className="cursor-pointer text-[var(--fm-ink-secondary)] underline hover:text-[var(--fm-ink)]"
                    >
                      {t('settings.useCondensed')}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {ui.scrollMode === 'scroll' && (
            <>
              <div className="mt-2 flex min-h-[30px] items-center justify-between gap-2">
                <span className="shrink-0 text-[var(--fm-ink-secondary)]">
                  {t('export.scrollFraming')}
                </span>
                <SegmentedRadio
                  name={t('export.scrollFraming')}
                  value={ui.scrollFraming}
                  options={[
                    { value: 'overview', label: t('export.framingOverview') },
                    { value: 'directed', label: t('export.framingDirected') },
                  ]}
                  onChange={(next) => actions.setScrollFraming(next)}
                />
              </div>

              {ui.scrollFraming === 'overview' && (
                <div className="mt-2 flex min-h-[30px] items-center justify-between gap-2">
                  <span className="shrink-0 text-[var(--fm-ink-secondary)]">
                    {t('score.overviewZoom')}
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => actions.setOverviewStaffPx(null)}
                      aria-pressed={ui.overviewStaffPx === null}
                      className={`cursor-pointer rounded border px-1.5 py-0.5 text-[10.5px] transition-colors ${
                        ui.overviewStaffPx === null
                          ? 'border-[var(--fm-accent)] bg-[var(--fm-accent-soft)] text-[var(--fm-accent)] font-medium'
                          : 'border-[var(--fm-hairline-strong)] text-[var(--fm-ink-secondary)] hover:text-[var(--fm-ink)]'
                      }`}
                    >
                      {t('score.overviewZoomFit')}
                    </button>
                    <input
                      type="range"
                      min={14}
                      max={44}
                      step={2}
                      value={ui.overviewStaffPx ?? 24}
                      onChange={(e) => actions.setOverviewStaffPx(Number(e.target.value))}
                      aria-label={t('score.overviewZoom')}
                      className="w-[88px] cursor-pointer accent-[var(--fm-accent)]"
                    />
                    <span className="w-[34px] text-right font-mono text-[10.5px] text-[var(--fm-ink-muted)] tabular-nums">
                      {ui.overviewStaffPx === null ? t('score.overviewZoomAuto') : `${ui.overviewStaffPx}px`}
                    </span>
                  </div>
                </div>
              )}
            </>
          )}

          {hasMotifs && (
            <>
              <label className="mt-2 flex min-h-[30px] cursor-pointer items-center justify-between gap-3">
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
                    {bundle.motifs.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.code} · {m.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </>
          )}
        </section>

        {/* COMMENTARY */}
        {hasCommentaryContent && (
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
        )}

        {/* ORCHESTRA BEATMAP */}
        {hasBeatmapPlugin && (
          <section className="border-t border-[var(--fm-hairline)] py-3">
            <label className="flex min-h-[26px] cursor-pointer items-center justify-between gap-3">
              <span className="text-[10.5px] font-medium tracking-wider text-[var(--fm-ink-muted)] uppercase">
                {t('settings.sectionBeatmap')}
              </span>
              <input
                type="checkbox"
                checked={ui.beatmapOpen}
                onChange={actions.toggleBeatmap}
                className="h-3.5 w-3.5 cursor-pointer accent-[var(--fm-accent)]"
              />
            </label>

            {ui.beatmapOpen && (
              <div className="mt-2 space-y-2">
                {hasUsableMotifEvents && (
                  <div className="flex min-h-[30px] items-center justify-between gap-3">
                    <span className="text-[var(--fm-ink-secondary)]">
                      {t('settings.beatmapColorBy')}
                    </span>
                    <SegmentedRadio
                      name={t('settings.beatmapColorBy')}
                      value={ui.beatmapColorBy}
                      options={[
                        { value: 'family', label: t('settings.colorFamily') },
                        { value: 'motif', label: t('settings.colorMotif') },
                      ]}
                      onChange={(next) => actions.setBeatmapColorBy(next)}
                    />
                  </div>
                )}

                <div className="flex min-h-[30px] items-center justify-between gap-3">
                  <span className="shrink-0 text-[var(--fm-ink-secondary)]">
                    {t('settings.beatmapHeight')}
                  </span>
                  <div className="flex items-center gap-2">
                    <input
                      type="range"
                      aria-label={t('settings.beatmapHeight')}
                      min={BEATMAP_HEIGHT_MIN}
                      max={BEATMAP_HEIGHT_MAX}
                      step={5}
                      value={ui.beatmapHeight}
                      onChange={(e) => actions.setBeatmapHeight(Number(e.target.value))}
                      className="w-24 cursor-pointer accent-[var(--fm-accent)]"
                    />
                    <span className="font-mono-tabular w-[42px] text-right text-[11px] text-[var(--fm-ink-muted)]">
                      {ui.beatmapHeight}px
                    </span>
                    {ui.beatmapHeight !== BEATMAP_HEIGHT_DEFAULT && (
                      <button
                        type="button"
                        onClick={() => actions.setBeatmapHeight(BEATMAP_HEIGHT_DEFAULT)}
                        className="cursor-pointer text-[10.5px] text-[var(--fm-ink-muted)] underline hover:text-[var(--fm-accent)]"
                      >
                        {t('settings.reset')}
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}
          </section>
        )}

        {/* LYRICS */}
        {hasLyricsContent && (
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
        )}
      </div>
    </div>
  )
}
