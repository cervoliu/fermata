import { EN_MESSAGES, type UIKey } from './en'

export type UIMessages = Partial<Record<UIKey, string>>

export interface LocaleDescriptor {
  code: LocaleCode
  /** Native endonym displayed consistently in the language selector regardless of active UI locale. */
  nativeName: string
  aliases: readonly string[]
  /** Whether unrecognized region subtags sharing the same base language (e.g. `en-NZ`) should fall back to this locale. */
  allowBaseFallback: boolean
  load: () => Promise<UIMessages>
}

/**
 * Single source of truth for all supported UI locales.
 * To add a new language (e.g. `ja`, `de`, `fr`), add one entry here and its lazy plugin file;
 * the Settings language selector, URL/storage resolver, and fallback loader adapt automatically.
 */
export const SUPPORTED_LOCALES = {
  en: {
    nativeName: 'English',
    aliases: ['en-us', 'en-gb', 'en-au', 'en-ca'],
    allowBaseFallback: true,
    load: async () => EN_MESSAGES,
  },
  'zh-CN': {
    nativeName: '简体中文',
    aliases: ['zh', 'zh-hans', 'zh-hans-cn', 'zh-sg'],
    allowBaseFallback: false,
    load: async () => (await import('../plugins/locales/zh-CN')).ZH_CN_MESSAGES,
  },
} as const satisfies Record<
  string,
  {
    nativeName: string
    aliases: readonly string[]
    allowBaseFallback: boolean
    load: () => Promise<UIMessages>
  }
>

export type LocaleCode = keyof typeof SUPPORTED_LOCALES

export const LOCALE_LIST: readonly LocaleDescriptor[] = (
  Object.keys(SUPPORTED_LOCALES) as LocaleCode[]
).map((code) => ({
  code,
  nativeName: SUPPORTED_LOCALES[code].nativeName,
  aliases: SUPPORTED_LOCALES[code].aliases,
  allowBaseFallback: SUPPORTED_LOCALES[code].allowBaseFallback,
  load: SUPPORTED_LOCALES[code].load,
}))

/**
 * Match a BCP-47 language tag to a registered LocaleCode.
 * Prefers exact registered codes and explicit aliases; only falls back to base-language matching
 * for descriptors with `allowBaseFallback: true` (preventing script-divergent coercions like `zh-TW` -> `zh-CN`).
 */
export function normalizeLocale(raw: string | null | undefined): LocaleCode | null {
  if (!raw) return null
  const lower = raw.trim().toLowerCase().replace(/_/g, '-')
  if (!lower) return null

  for (const entry of LOCALE_LIST) {
    if (entry.code.toLowerCase() === lower) return entry.code
  }
  for (const entry of LOCALE_LIST) {
    if (entry.aliases.includes(lower)) return entry.code
  }

  const base = lower.split('-')[0]
  for (const entry of LOCALE_LIST) {
    if (entry.allowBaseFallback && entry.code.toLowerCase().split('-')[0] === base) {
      return entry.code
    }
  }
  return null
}

export function resolveBrowserLocale(): LocaleCode | null {
  if (typeof navigator === 'undefined') return null
  const candidates =
    Array.isArray(navigator.languages) && navigator.languages.length > 0
      ? navigator.languages
      : navigator.language
        ? [navigator.language]
        : []
  for (const tag of candidates) {
    const matched = normalizeLocale(tag)
    if (matched) return matched
  }
  return null
}
