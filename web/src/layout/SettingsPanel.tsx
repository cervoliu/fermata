import React, { useEffect, useId, useMemo, useRef } from 'react'
import { X } from 'lucide-react'
import { useFermata } from '../core/context'
import { useLocale } from '../i18n/context'
import type { LocaleCode } from '../i18n/types'

interface SettingsPanelProps {
  open: boolean
  onClose: () => void
  triggerRef: React.RefObject<HTMLButtonElement | null>
  hasCommentaryPlugin: boolean
  hasBeatmapPlugin: boolean
  hasLyricsPlugin: boolean
}

function SegmentedRadio<T extends string>({
  name,
  value,
  options,
  onChange,
  disabled = false,
}: {
  name: string
  value: T
  options: ReadonlyArray<{ value: T; label: string; disabled?: boolean }>
  onChange: (next: T) => void
  disabled?: boolean
}) {
  const btnRefs = useRef<Array<HTMLButtonElement | null>>([])

  const handleKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, currentIdx: number) => {
    const enabledIndices = options
      .map((opt, i) => (!disabled && !opt.disabled ? i : -1))
      .filter((i) => i >= 0)
    if (enabledIndices.length === 0) return

    const pos = enabledIndices.indexOf(currentIdx)
    let nextIdx: number | null = null
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      nextIdx = enabledIndices[(pos + 1) % enabledIndices.length]
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      nextIdx = enabledIndices[(pos - 1 + enabledIndices.length) % enabledIndices.length]
    } else if (e.key === 'Home') {
      nextIdx = enabledIndices[0]
    } else if (e.key === 'End') {
      nextIdx = enabledIndices[enabledIndices.length - 1]
    }
    if (nextIdx === null) return
    e.preventDefault()
    onChange(options[nextIdx].value)
    btnRefs.current[nextIdx]?.focus()
  }

  return (
    <div
      role="radiogroup"
      aria-label={name}
      className="inline-flex overflow-hidden rounded border border-[var(--fm-hairline-strong)] bg-[var(--fm-paper)] text-[11px]"
    >
      {options.map((opt, idx) => {
        const checked = opt.value === value
        const optDisabled = disabled || opt.disabled
        return (
          <button
            key={opt.value}
            ref={(el) => {
              btnRefs.current[idx] = el
            }}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={checked ? 0 : -1}
            disabled={optDisabled}
            onClick={() => onChange(opt.value)}
            onKeyDown={(e) => handleKeyDown(e, idx)}
            className={`cursor-pointer px-2.5 py-1 transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
              idx > 0 ? 'border-l border-[var(--fm-hairline-strong)]' : ''
            } ${
              checked
                ? 'bg-[var(--fm-accent-soft)] font-medium text-[var(--fm-accent)]'
                : 'text-[var(--fm-ink-secondary)] hover:text-[var(--fm-ink)]'
            }`}
          >
            {opt.label}
          </button>
        )
      })}
    </div>
  )
}

export const SettingsPanel: React.FC<SettingsPanelProps> = ({
  open,
  onClose,
  triggerRef,
  hasCommentaryPlugin,
  hasBeatmapPlugin,
  hasLyricsPlugin,
}) => {
  const { bundle, catalog, ui, scoreBridge, actions } = useFermata()
  const { locale, locales, setLocale, t } = useLocale()
  const panelRef = useRef<HTMLDivElement | null>(null)
  const closeBtnRef = useRef<HTMLButtonElement | null>(null)
  const titleId = useId()
  const langSelectId = useId()
  const workSelectId = useId()
  const motifSelectId = useId()

  const totalCatalogMovements = useMemo(
    () => catalog.reduce((sum, w) => sum + w.movements.length, 0),
    [catalog]
  )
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
      className="fixed right-4 bottom-12 z-50 flex max-h-[calc(100vh-4.5rem)] w-[min(344px,calc(100vw-2rem))] flex-col overflow-hidden rounded border border-[var(--fm-hairline-strong)] bg-[var(--fm-paper-elevated)] text-[var(--fm-ink)]"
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

          {(totalCatalogMovements > 1 || (bundle.isExternalImport && totalCatalogMovements > 0)) && (() => {
            const currentKey = `${bundle.work.workId}::${bundle.movementId}`
            const inCatalog = catalog.some(
              (w) => w.workId === bundle.work.workId && w.movements.some((m) => m.id === bundle.movementId)
            )
            return (
              <div className="mt-2 flex min-h-[30px] items-center justify-between gap-3">
                <label htmlFor={workSelectId} className="shrink-0 text-[var(--fm-ink-secondary)]">
                  {t('settings.work')}
                </label>
                <select
                  id={workSelectId}
                  value={inCatalog ? currentKey : '__external__'}
                  onChange={(e) => {
                    if (e.target.value === '__external__') return
                    const [wId, mId] = e.target.value.split('::')
                    const found = catalog.find((w) => w.workId === wId)
                    if (found && mId) actions.selectWorkMovement(found.baseUrl, mId)
                  }}
                  className="max-w-[190px] cursor-pointer truncate rounded border border-[var(--fm-hairline-strong)] bg-[var(--fm-paper)] px-2 py-1 text-[11.5px] text-[var(--fm-ink)] focus:border-[var(--fm-accent)] focus:outline-none"
                >
                  {!inCatalog && (
                    <option value="__external__" disabled>
                      {bundle.work.title}
                    </option>
                  )}
                  {catalog.map((w) =>
                    w.movements.map((m) => (
                      <option key={`${w.workId}::${m.id}`} value={`${w.workId}::${m.id}`}>
                        {w.composer.split(' / ')[0].trim()} · {w.title} · {m.title}
                      </option>
                    ))
                  )}
                </select>
              </div>
            )
          })()}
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
                    { value: 'study', label: t('settings.editionStudy') },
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
                      onClick={() => actions.setScoreEdition('study')}
                      className="cursor-pointer text-[var(--fm-ink-secondary)] underline hover:text-[var(--fm-ink)]"
                    >
                      {t('settings.useStudy')}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {ui.scrollMode === 'scroll' && (
            <label className="mt-2 flex min-h-[30px] cursor-pointer items-center justify-between gap-3">
              <span className="text-[var(--fm-ink-secondary)]">{t('score.adaptiveCondense')}</span>
              <input
                type="checkbox"
                checked={ui.adaptiveCondense}
                onChange={actions.toggleAdaptiveCondense}
                className="h-3.5 w-3.5 cursor-pointer accent-[var(--fm-accent)]"
              />
            </label>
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
                      min={48}
                      max={180}
                      step={4}
                      value={ui.beatmapHeight}
                      onChange={(e) => actions.setBeatmapHeight(Number(e.target.value))}
                      className="w-24 cursor-pointer accent-[var(--fm-accent)]"
                    />
                    <span className="font-mono-tabular w-[42px] text-right text-[11px] text-[var(--fm-ink-muted)]">
                      {ui.beatmapHeight}px
                    </span>
                    {ui.beatmapHeight !== 68 && (
                      <button
                        type="button"
                        onClick={() => actions.setBeatmapHeight(68)}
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
