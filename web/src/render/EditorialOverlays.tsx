import React from 'react'
import type {
  AttributionSpec,
  CapturePhase,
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
        <div
          data-fermata-title-card
          style={{ opacity: clampedOpacity }}
          className="pointer-events-none absolute inset-0 z-50 flex flex-col items-center justify-center bg-[var(--fm-paper)] px-24 text-center text-[var(--fm-ink)]"
        >
          <div className="mb-8 flex items-center gap-2.5 text-[var(--fm-ink-muted)]">
            <FermataMark className="h-[22px] w-auto text-[var(--fm-ink-secondary)]" />
            <span className="font-serif-editorial text-[22px] font-medium tracking-[0.12em]">
              fermata
            </span>
          </div>

          {titleCard.composer && (
            <div className="mb-3 font-serif-editorial text-[24px] font-medium tracking-[0.18em] uppercase text-[var(--fm-ink-secondary)]">
              {titleCard.composer}
            </div>
          )}

          <h1 className="max-w-[1280px] font-serif-editorial text-[64px] font-medium leading-[1.12] tracking-[0.01em] text-[var(--fm-ink)]">
            {titleCard.workTitle}
          </h1>

          {titleCard.movementTitle && (
            <div className="mt-4 max-w-[1160px] font-serif-editorial text-[34px] font-normal text-[var(--fm-ink-secondary)]">
              {titleCard.movementTitle}
            </div>
          )}

          {titleCard.tempoMarking && (
            <div className="mt-2 font-serif-editorial text-[24px] italic text-[var(--fm-ink-muted)]">
              {titleCard.tempoMarking}
            </div>
          )}

          <div className="my-10 h-px w-[220px] bg-[var(--fm-hairline-strong)]" />

          <div className="flex flex-wrap items-center justify-center gap-x-5 gap-y-2 font-mono-tabular text-[16px] tracking-[0.04em] text-[var(--fm-ink-secondary)]">
            {titleCard.recordingCredit && <span>{titleCard.recordingCredit}</span>}
            {titleCard.recordingCredit && titleCard.editionLabel && (
              <span className="text-[var(--fm-hairline-strong)]">·</span>
            )}
            {titleCard.editionLabel && (
              <span className="text-[var(--fm-ink-muted)]">{titleCard.editionLabel}</span>
            )}
          </div>
        </div>
      )}

      {phase === 'outro' && outroCard && clampedOpacity > 0 && (
        <div
          data-fermata-outro-card
          style={{ opacity: clampedOpacity }}
          className="pointer-events-none absolute inset-0 z-50 flex flex-col items-center justify-center bg-[var(--fm-paper)] px-24 text-center text-[var(--fm-ink)]"
        >
          <FermataMark className="mb-7 h-[34px] w-auto text-[var(--fm-ink-secondary)]" />

          {outroCard.heading && (
            <div className="max-w-[1200px] font-serif-editorial text-[40px] font-medium leading-[1.2] text-[var(--fm-ink)]">
              {outroCard.heading}
            </div>
          )}

          <div className="my-8 h-px w-[180px] bg-[var(--fm-hairline-strong)]" />

          {outroCard.creditLine && (
            <div className="max-w-[1100px] font-mono-tabular text-[15px] tracking-[0.04em] text-[var(--fm-ink-muted)]">
              {outroCard.creditLine}
            </div>
          )}
        </div>
      )}
    </>
  )
}
