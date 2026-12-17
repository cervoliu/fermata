import React, { useRef } from 'react'

export interface SegmentedRadioOption<T extends string> {
  value: T
  label: string
  disabled?: boolean
}

export interface SegmentedRadioProps<T extends string> {
  name: string
  value: T
  options: ReadonlyArray<SegmentedRadioOption<T>>
  onChange: (next: T) => void
  disabled?: boolean
}

export function SegmentedRadio<T extends string>({
  name,
  value,
  options,
  onChange,
  disabled = false,
}: SegmentedRadioProps<T>) {
  const btnRefs = useRef<Array<HTMLButtonElement | null>>([])

  const enabledIndices = options
    .map((opt, i) => (!disabled && !opt.disabled ? i : -1))
    .filter((i) => i >= 0)

  const selectedIndex = options.findIndex((opt) => opt.value === value)
  const focusableIndex =
    selectedIndex >= 0 && enabledIndices.includes(selectedIndex)
      ? selectedIndex
      : (enabledIndices[0] ?? -1)

  const handleKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, currentIdx: number) => {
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
            tabIndex={!optDisabled && idx === focusableIndex ? 0 : -1}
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
