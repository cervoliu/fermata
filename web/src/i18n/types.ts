import type { LocaleCode, UIMessages } from './registry'

export type { LocaleCode, UIMessages }

export interface WorkLocaleOverlay {
  title?: string
  subtitle?: string
  composer?: string
  edition?: string
}

/**
 * Strictly text-only movement content overlay keyed by stable canonical IDs.
 * Structural truth (mStart, mEnd, ticks, targets, color, enabledPlugins)
 * MUST NEVER appear in locale overlays.
 */
export interface MovementLocaleOverlay {
  movement?: {
    title?: string
    keySignature?: string
    historicalNote?: string
    demoRecordingLabel?: string
  }
  parts?: Record<string, string>
  form?: {
    sections?: Record<
      string,
      {
        label?: string
        shortLabel?: string
        key?: string
      }
    >
    subs?: Record<
      string,
      {
        label?: string
        basis?: string
      }
    >
  }
  /** Plugin text overlays, keyed by `PluginDataSpec.key`; each plugin reads its own slice. */
  [pluginDataKey: string]: unknown
}
