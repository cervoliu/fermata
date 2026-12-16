import React from 'react'

export interface FermataMarkProps {
  className?: string
  title?: string
}

/**
 * Fermata brand mark — Urtext copperplate arch over an engraved -18° notehead jewel.
 * The arch inherits `currentColor`; the notehead uses Fermata's Prussian blue accent.
 */
export const FermataMark: React.FC<FermataMarkProps> = ({
  className = 'h-[0.82em] w-auto',
  title,
}) => (
  <svg
    viewBox="0 0 64 40"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden={title ? undefined : true}
    role={title ? 'img' : undefined}
  >
    {title ? <title>{title}</title> : null}
    <path
      d="M 8 34 C 10 11.5 20.5 4.5 32 4.5 C 43.5 4.5 54 11.5 56 34 C 52.2 17 43 10.8 32 10.8 C 21 10.8 11.8 17 8 34 Z"
      fill="currentColor"
    />
    <ellipse
      cx="32"
      cy="31"
      rx="6.4"
      ry="4.5"
      transform="rotate(-18 32 31)"
      fill="var(--fm-accent, #2b7a9b)"
    />
  </svg>
)
