import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { EN_MESSAGES, UIKey } from './en'
import {
  LOCALE_LIST,
  SUPPORTED_LOCALES,
  normalizeLocale,
  resolveBrowserLocale,
  type LocaleCode,
  type LocaleDescriptor,
  type UIMessages,
} from './registry'

const STORAGE_KEY = 'fermata.locale'

interface LocaleContextValue {
  locale: LocaleCode
  locales: readonly LocaleDescriptor[]
  setLocale: (next: LocaleCode) => void
  t: (key: UIKey, params?: Record<string, string | number>) => string
}

function resolveInitialLocale(): LocaleCode {
  try {
    const urlLang = normalizeLocale(new URLSearchParams(window.location.search).get('lang'))
    if (urlLang) return urlLang
  } catch {
    // Ignore URL errors in non-browser contexts
  }
  try {
    const stored = normalizeLocale(window.localStorage.getItem(STORAGE_KEY))
    if (stored) return stored
  } catch {
    // Restricted storage / private mode
  }
  return resolveBrowserLocale() ?? 'en'
}

const LocaleContext = createContext<LocaleContextValue | null>(null)

export const LocaleProvider: React.FC<{
  children: React.ReactNode
  fixedLocale?: LocaleCode
  onLocaleReady?: (ready: boolean) => void
}> = ({ children, fixedLocale, onLocaleReady }) => {
  const [locale, setLocaleState] = useState<LocaleCode>(() => fixedLocale ?? resolveInitialLocale())
  const [loadedOverlay, setLoadedOverlay] = useState<{
    locale: LocaleCode
    messages: UIMessages
  }>({ locale: 'en', messages: {} })
  const onLocaleReadyRef = useRef(onLocaleReady)
  onLocaleReadyRef.current = onLocaleReady

  useEffect(() => {
    if (fixedLocale && fixedLocale !== locale) {
      setLocaleState(fixedLocale)
    }
  }, [fixedLocale, locale])

  useEffect(() => {
    document.documentElement.lang = locale
    if (locale === 'en') {
      setLoadedOverlay({ locale: 'en', messages: {} })
      onLocaleReadyRef.current?.(true)
      return
    }
    let cancelled = false
    onLocaleReadyRef.current?.(false)
    const loader = SUPPORTED_LOCALES[locale]?.load
    if (!loader) {
      setLoadedOverlay({ locale, messages: {} })
      onLocaleReadyRef.current?.(true)
      return
    }
    void (async () => {
      try {
        const messages = await loader()
        if (!cancelled) {
          setLoadedOverlay({ locale, messages })
          onLocaleReadyRef.current?.(true)
        }
      } catch {
        // Optional language plugin absent -> gracefully remain in canonical English
        if (!cancelled) {
          setLoadedOverlay({ locale, messages: {} })
          onLocaleReadyRef.current?.(true)
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [locale])

  const setLocale = useCallback((next: LocaleCode) => {
    if (fixedLocale) return
    setLocaleState(next)
    try {
      window.localStorage.setItem(STORAGE_KEY, next)
    } catch {
      // Ignore storage failures
    }
  }, [fixedLocale])

  const activeMessages = loadedOverlay.locale === locale ? loadedOverlay.messages : {}

  const t = useCallback(
    (key: UIKey, params?: Record<string, string | number>): string => {
      const raw =
        (locale !== 'en' && activeMessages[key] && activeMessages[key]!.trim() !== ''
          ? activeMessages[key]!
          : EN_MESSAGES[key]) ?? EN_MESSAGES[key]
      if (!params) return raw
      return raw.replace(/\{(\w+)\}/g, (_, k: string) =>
        params[k] !== undefined ? String(params[k]) : `{${k}}`
      )
    },
    [locale, activeMessages]
  )

  const value = useMemo(
    () => ({ locale, locales: LOCALE_LIST, setLocale, t }),
    [locale, setLocale, t]
  )

  return <LocaleContext.Provider value={value}>{children}</LocaleContext.Provider>
}

export function useLocale(): LocaleContextValue {
  const ctx = useContext(LocaleContext)
  if (!ctx) throw new Error('useLocale() must be used inside <LocaleProvider>')
  return ctx
}
