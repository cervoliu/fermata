import React from 'react'
import type {
  AttributionSpec,
  CapturePhase,
  CoverCardSpec,
  OutroCardSpec,
  TitleCardSpec,
} from '../export/contracts'
import { FermataMark } from '../layout/FermataMark'

interface EditorialOverlaysProps {
  phase: CapturePhase
  overlayOpacity: number
  titleCard?: TitleCardSpec
  outroCard?: OutroCardSpec
  attribution?: AttributionSpec
}

function normalizeTitleToken(s: string): string {
  return s.trim().replace(/\s+/g, ' ').toLowerCase()
}

function shouldShowTempoMarking(movementTitle?: string, tempoMarking?: string): boolean {
  const tempo = normalizeTitleToken(tempoMarking ?? '')
  if (!tempo) return false
  const mvt = normalizeTitleToken(movementTitle ?? '')
  if (!mvt) return true
  return mvt !== tempo && !mvt.endsWith(tempo)
}

function splitRecordingCredit(credit?: string): string[] {
  if (!credit) return []
  return credit
    .split(/\s*[/／]\s*/)
    .map((part) => part.trim())
    .filter(Boolean)
}

function visualLen(text: string): number {
  let length = 0
  for (const char of text) length += /[\u3000-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(char) ? 1.7 : 1
  return length
}

export function TitleCard(props:
  | { variant: 'title'; card: TitleCardSpec; opacity: number }
  | { variant: 'cover'; card: CoverCardSpec }
) {
  const creditParts = splitRecordingCredit(props.card.recordingCredit)
  if (props.variant === 'cover') {
    const { card } = props
    const movement = Boolean(card.movementTitle)
    const isLongTitle = visualLen(card.workTitle) > 26
    const size = movement
      ? isLongTitle ? 'text-[98px]' : 'text-[118px]'
      : isLongTitle ? 'text-[110px]' : 'text-[132px]'
    return (
      <div
        data-fermata-cover-card
        className="pointer-events-none absolute inset-0 z-50 flex flex-col items-center justify-center bg-[var(--fm-paper)] px-[96px] text-center text-[var(--fm-ink)]"
      >
        <div className={movement
          ? 'mb-[44px] flex flex-col items-center gap-[18px]'
          : 'mb-[56px] flex flex-col items-center gap-[20px]'}>
          <FermataMark className={`${movement ? 'h-[112px]' : 'h-[124px]'} w-auto text-[var(--fm-ink)]`} />
          <span className={`font-serif-editorial indent-[0.26em] ${movement ? 'text-[52px]' : 'text-[56px]'} leading-none font-medium tracking-[0.26em] text-[var(--fm-ink)]`}>
            fermata
          </span>
        </div>
        {card.composer && (
          <div className={`${movement ? 'mb-[18px]' : 'mb-[22px]'} font-serif-editorial indent-[0.20em] ${movement ? 'text-[48px]' : 'text-[54px]'} font-medium tracking-[0.20em] uppercase text-[var(--fm-ink-secondary)]`}>
            {card.composer}
          </div>
        )}
        <h1 className={`max-w-[1720px] text-balance font-serif-editorial leading-[1.12] font-medium tracking-[0.012em] text-[var(--fm-ink)] ${size}`}>
          {card.workTitle}
        </h1>
        {card.movementTitle && (
          <div className="mt-[24px] max-w-[1680px] text-balance font-serif-editorial text-[76px] leading-[1.18] font-normal tracking-[0.02em] text-[var(--fm-ink-secondary)]">
            {card.movementTitle}
          </div>
        )}
        {creditParts.length > 0 && (
          <>
            <div className={movement
              ? 'mt-[44px] mb-[38px] h-[2.5px] w-[240px] bg-[var(--fm-hairline-strong)]'
              : 'mt-[52px] mb-[44px] h-[2.5px] w-[260px] bg-[var(--fm-hairline-strong)]'} />
            <div className={`flex flex-col items-center ${movement ? 'gap-[12px]' : 'gap-[14px]'} font-serif-editorial`}>
              <span className={`${movement ? 'text-[56px]' : 'text-[62px]'} leading-[1.2] font-medium tracking-[0.05em] text-[var(--fm-ink)]`}>
                {creditParts[0]}
              </span>
              {creditParts.length > 1 && (
                <span className={`${movement ? 'text-[44px]' : 'text-[48px]'} leading-[1.25] font-normal tracking-[0.08em] text-[var(--fm-ink-secondary)]`}>
                  {creditParts.slice(1).join(' · ')}
                </span>
              )}
            </div>
          </>
        )}
      </div>
    )
  }

  const { card: titleCard, opacity: clampedOpacity } = props
  const showTempo = shouldShowTempoMarking(titleCard.movementTitle, titleCard.tempoMarking)
  return (
    <div
      data-fermata-title-card
      style={{ opacity: clampedOpacity }}
      className="pointer-events-none absolute inset-0 z-50 flex flex-col items-center justify-center bg-[var(--fm-paper)] px-[120px] text-center text-[var(--fm-ink)]"
    >
      <div className="mb-[66px] flex flex-col items-center gap-[14px]">
        <FermataMark className="h-[62px] w-auto text-[var(--fm-ink)]" />
        <span className="font-serif-editorial indent-[0.3em] text-[30px] leading-none font-medium tracking-[0.3em] text-[var(--fm-ink)]">
          fermata
        </span>
      </div>

      {titleCard.composer && (
        <div className="mb-[18px] font-serif-editorial indent-[0.24em] text-[27px] font-medium tracking-[0.24em] uppercase text-[var(--fm-ink-secondary)]">
          {titleCard.composer}
        </div>
      )}

      <h1 className="max-w-[1440px] font-serif-editorial text-[78px] leading-[1.14] font-medium tracking-[0.015em] text-[var(--fm-ink)]">
        {titleCard.workTitle}
      </h1>

      {titleCard.movementTitle && (
        <div className="mt-[22px] max-w-[1280px] font-serif-editorial text-[38px] font-normal tracking-[0.02em] text-[var(--fm-ink-secondary)]">
          {titleCard.movementTitle}
        </div>
      )}

      {showTempo && (
        <div className="mt-[10px] font-serif-editorial text-[26px] italic tracking-[0.02em] text-[var(--fm-ink-muted)]">
          {titleCard.tempoMarking}
        </div>
      )}

      {creditParts.length > 0 && (
        <>
          <div className="mt-[52px] mb-[44px] h-px w-[150px] bg-[var(--fm-hairline-strong)]" />

          <div className="flex flex-col items-center gap-[8px] font-serif-editorial">
            <span className="text-[30px] leading-[1.2] font-medium tracking-[0.06em] text-[var(--fm-ink)]">
              {creditParts[0]}
            </span>
            {creditParts.length > 1 && (
              <span className="text-[24px] leading-[1.25] font-normal tracking-[0.09em] text-[var(--fm-ink-secondary)]">
                {creditParts.slice(1).join(' · ')}
              </span>
            )}
          </div>
        </>
      )}
    </div>
  )
}

/**
 * Deterministic Urtext-styled editorial overlays rendered strictly in sync with
 * CaptureCoordinator's React commit barrier (zero CSS transitions, pure opacity prop).
 */
export const EditorialOverlays: React.FC<EditorialOverlaysProps> = ({
  phase,
  overlayOpacity,
  titleCard,
  outroCard,
  attribution,
}) => {
  const clampedOpacity = Math.max(0, Math.min(1, overlayOpacity))
  const outroCreditParts = outroCard ? splitRecordingCredit(outroCard.recordingCredit) : []
  const hasOutroDetails = Boolean(
    outroCard &&
      (outroCard.workTitle || outroCard.movementTitle || outroCreditParts.length > 0)
  )

  return (
    <>
      {attribution && phase === 'score' && (
        <div
          data-fermata-attribution
          className={
            attribution.position === 'masthead'
              ? 'pointer-events-none absolute top-[15px] right-[180px] z-20 font-mono-tabular text-[11px] tracking-[0.04em] text-[var(--fm-ink-muted)]'
              : 'pointer-events-none absolute right-6 bottom-[78px] z-20 rounded border border-[var(--fm-hairline)] bg-[rgba(247,245,240,0.92)] px-2.5 py-0.5 font-mono-tabular text-[11px] tracking-[0.03em] text-[var(--fm-ink-secondary)]'
          }
        >
          {attribution.text}
        </div>
      )}

      {phase === 'title' && titleCard && clampedOpacity > 0 && (
        <TitleCard variant="title" card={titleCard} opacity={clampedOpacity} />
      )}

      {phase === 'outro' && outroCard && clampedOpacity > 0 && (
        <div
          data-fermata-outro-card
          style={{ opacity: clampedOpacity }}
          className="pointer-events-none absolute inset-0 z-50 flex flex-col items-center justify-center bg-[var(--fm-paper)] px-[120px] text-center text-[var(--fm-ink)]"
        >
          <div className="flex flex-col items-center gap-[14px]">
            <FermataMark className="h-[62px] w-auto text-[var(--fm-ink)]" />
            <span className="font-serif-editorial indent-[0.3em] text-[30px] leading-none font-medium tracking-[0.3em] text-[var(--fm-ink)]">
              fermata
            </span>
          </div>

          {hasOutroDetails && (
            <div className="mt-[48px] mb-[42px] h-px w-[120px] bg-[var(--fm-hairline-strong)]" />
          )}

          {outroCard.workTitle && (
            <div className="max-w-[1320px] font-serif-editorial text-[38px] leading-[1.25] font-medium tracking-[0.02em] text-[var(--fm-ink)]">
              {outroCard.workTitle}
            </div>
          )}

          {outroCard.movementTitle && (
            <div className="mt-[10px] max-w-[1280px] font-serif-editorial text-[26px] font-normal tracking-[0.03em] text-[var(--fm-ink-secondary)]">
              {outroCard.movementTitle}
            </div>
          )}

          {outroCreditParts.length > 0 && (
            <div className="mt-[28px] flex flex-wrap items-center justify-center gap-x-[14px] gap-y-1 font-serif-editorial text-[22px] font-normal tracking-[0.06em] text-[var(--fm-ink-muted)]">
              {outroCreditParts.map((part, idx) => (
                <React.Fragment key={`${part}-${idx}`}>
                  {idx > 0 && <span aria-hidden="true">·</span>}
                  <span>{part}</span>
                </React.Fragment>
              ))}
            </div>
          )}
        </div>
      )}
    </>
  )
}
