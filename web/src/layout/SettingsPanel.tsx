import React, { useEffect, useId, useMemo, useRef } from 'react'
import { X } from 'lucide-react'
import { useFermata } from '../core/context'
import { useLocale } from '../i18n/context'
import { resolveSlotViews } from '../plugins/registry'
import type { LocaleCode } from '../i18n/types'
import { SegmentedRadio } from './SegmentedRadio'
import type { ScoreEdition } from '../core/types'
import type { UIKey } from '../i18n/en'

const EDITION_LABEL: Record<ScoreEdition, UIKey> = {
  condensed: 'settings.editionCondensed',
  full: 'settings.editionFull',
  expanded: 'settings.editionExpanded',
}

interface SettingsPanelProps {
  open: boolean
  onClose: () => void
  triggerRef: React.RefObject<HTMLButtonElement | null>
}

export const SettingsPanel: React.FC<SettingsPanelProps> = ({
  open,
  onClose,
  triggerRef,
}) => {
  const { bundle, ui, scoreBridge, actions } = useFermata()
  const { locale, locales, setLocale, t } = useLocale()
  const panelRef = useRef<HTMLDivElement | null>(null)
  const closeBtnRef = useRef<HTMLButtonElement | null>(null)
  const titleId = useId()
  const langSelectId = useId()
  const settingsViews = useMemo(() => resolveSlotViews(bundle, 'settings'), [bundle])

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

          {scoreBridge && scoreBridge.editions.length > 1 && (
            <div className="mt-2">
              <div className="flex min-h-[30px] items-center justify-between gap-3">
                <span className="text-[var(--fm-ink-secondary)]">{t('settings.scoreEdition')}</span>
                <SegmentedRadio
                  name={t('settings.scoreEdition')}
                  value={activeRequestedEdition}
                  disabled={scoreBridge.expandedLoadPending}
                  options={scoreBridge.editions.map((edition) => ({
                    value: edition,
                    label: t(EDITION_LABEL[edition]),
                  }))}
                  onChange={(next) => actions.setScoreEdition(next)}
                />
              </div>

              {scoreBridge.expandedLoadFailed && (
                <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded border border-[#c77b68]/60 bg-[var(--fm-paper)] px-2.5 py-1.5 text-[11px] text-[#9e432e]">
                  <span>{t('score.expandedUnavailable')}</span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={scoreBridge.onRetryExpanded}
                      className="cursor-pointer underline hover:opacity-80"
                    >
                      {t('score.retryExpanded')}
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
        </section>

        {settingsViews.map(({ pluginId, Component }) => (
          <Component key={pluginId} bundle={bundle} ui={ui} />
        ))}
      </div>
    </div>
  )
}
