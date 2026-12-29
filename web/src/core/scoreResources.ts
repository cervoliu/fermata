import { loadFullScoreMusicXml } from './workLoader'
import type { FermataPlugin, MovementBundle, ScoreEdition } from './types'

const MAX_FULL_SCORE_CACHE = 4
const DEFAULT_FULL_SCORE_LOAD_TIMEOUT_MS = 45_000

interface InflightFullLoad {
  promise: Promise<string>
  controller: AbortController
  subscribers: number
  timer: ReturnType<typeof setTimeout>
  timedOut: boolean
}

const fullScoreCache = new Map<string, string>()
const inflightFullLoads = new Map<string, InflightFullLoad>()

export function buildFullScoreCacheKey(bundle: MovementBundle): string | null {
  if (!bundle.fullScoreUrl) return null
  return [bundle.work.workId, bundle.movementId, bundle.fullScoreUrl].join('|')
}

export function getCachedFullScoreXml(cacheKey: string | null): string | null {
  if (!cacheKey) return null
  return fullScoreCache.get(cacheKey) ?? null
}

/**
 * Shared single-flight full-score fetch cache, used by both ScoreVerovioPlugin and the export
 * snapshot builder so the canonical full score is fetched at most once.
 */
export function acquireFullScoreXml(
  bundle: MovementBundle,
  signal?: AbortSignal,
  timeoutMs = DEFAULT_FULL_SCORE_LOAD_TIMEOUT_MS
): Promise<string> {
  const key = buildFullScoreCacheKey(bundle)
  if (!key || !bundle.fullScoreUrl) {
    return Promise.reject(new Error('Movement has no full orchestral score URL'))
  }
  if (signal?.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'))
  }

  const cached = fullScoreCache.get(key)
  if (cached !== undefined) {
    return Promise.resolve(cached)
  }

  let entry = inflightFullLoads.get(key)
  if (!entry) {
    const url = bundle.fullScoreUrl
    const controller = new AbortController()
    const created: InflightFullLoad = {
      promise: Promise.resolve(''),
      controller,
      subscribers: 0,
      timedOut: false,
      timer: setTimeout(() => {
        created.timedOut = true
        if (inflightFullLoads.get(key) === created) {
          inflightFullLoads.delete(key)
        }
        controller.abort()
      }, timeoutMs),
    }

    created.promise = loadFullScoreMusicXml(url, controller.signal)
      .then((xml) => {
        fullScoreCache.delete(key)
        fullScoreCache.set(key, xml)
        while (fullScoreCache.size > MAX_FULL_SCORE_CACHE) {
          const oldest = fullScoreCache.keys().next().value
          if (oldest !== undefined) fullScoreCache.delete(oldest)
        }
        return xml
      })
      .catch((err) => {
        if (created.timedOut) {
          throw new Error(`Full score load timed out after ${timeoutMs}ms`)
        }
        throw err
      })
      .finally(() => {
        clearTimeout(created.timer)
        if (inflightFullLoads.get(key) === created) {
          inflightFullLoads.delete(key)
        }
      })

    // Prevent unhandled rejection if the last subscriber cancels before the underlying promise settles
    created.promise.catch(() => {})

    inflightFullLoads.set(key, created)
    entry = created
  }

  entry.subscribers += 1

  return new Promise<string>((resolve, reject) => {
    let settled = false

    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      entry!.subscribers = Math.max(0, entry!.subscribers - 1)
      fn()
    }

    const onAbort = () => {
      finish(() => {
        if (entry!.subscribers === 0) {
          clearTimeout(entry!.timer)
          if (inflightFullLoads.get(key) === entry) {
            inflightFullLoads.delete(key)
          }
          entry!.controller.abort()
        }
        reject(new DOMException('Aborted', 'AbortError'))
      })
    }

    signal?.addEventListener('abort', onAbort, { once: true })

    entry!.promise.then(
      (xml) => finish(() => resolve(xml)),
      (err) => finish(() => reject(err))
    )
  })
}

export async function resolveDisplayMusicXml(
  bundle: MovementBundle,
  requestedEdition: ScoreEdition,
  signal?: AbortSignal
): Promise<{ edition: ScoreEdition; xml: string }> {
  if (requestedEdition === 'full' && bundle.fullScoreUrl) {
    const xml = await acquireFullScoreXml(bundle, signal)
    return { edition: 'full', xml }
  }
  return { edition: 'condensed', xml: bundle.musicXml }
}

export function evictFullScoreCacheKey(cacheKey: string): void {
  fullScoreCache.delete(cacheKey)
}

/**
 * Fill `bundle.plugins` for enabled plugins that derive their data from the full score, so preview and
 * export (which freezes `bundle.plugins`) read the same data whatever score edition is on screen.
 */
export async function withScoreDerivedData(
  bundle: MovementBundle,
  plugins: readonly FermataPlugin[]
): Promise<MovementBundle> {
  const derivers = plugins.filter((p) => p.scoreData && bundle.enabledPlugins.includes(p.id))
  if (derivers.length === 0 || !bundle.fullScoreUrl) return bundle
  const xml = await acquireFullScoreXml(bundle)
  return {
    ...bundle,
    plugins: {
      ...bundle.plugins,
      ...Object.fromEntries(derivers.map((p) => [p.id, p.scoreData!(xml, bundle.meter, bundle.plugins[p.id])])),
    },
  }
}
