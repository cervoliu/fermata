import { loadScoreMusicXml } from './workLoader'
import { SCORE_EDITIONS, type FermataPlugin, type MovementBundle, type ScoreEdition } from './types'

const MAX_SCORE_CACHE = 4
const DEFAULT_SCORE_LOAD_TIMEOUT_MS = 45_000

interface InflightScoreLoad {
  promise: Promise<string>
  controller: AbortController
  subscribers: number
  timer: ReturnType<typeof setTimeout>
  timedOut: boolean
}

const scoreCache = new Map<string, string>()
const inflightScoreLoads = new Map<string, InflightScoreLoad>()

export function buildScoreCacheKey(bundle: MovementBundle): string | null {
  if (!bundle.scoreUrl) return null
  return [bundle.work.workId, bundle.movementId, bundle.scoreUrl].join('|')
}

export function getCachedScoreXml(cacheKey: string | null): string | null {
  if (!cacheKey) return null
  return scoreCache.get(cacheKey) ?? null
}

/**
 * Shared single-flight canonical-score fetch cache, used by both ScoreVerovioPlugin and the export
 * snapshot builder so the canonical score is fetched at most once.
 */
export function acquireScoreXml(
  bundle: MovementBundle,
  signal?: AbortSignal,
  timeoutMs = DEFAULT_SCORE_LOAD_TIMEOUT_MS
): Promise<string> {
  const key = buildScoreCacheKey(bundle)
  if (!key || !bundle.scoreUrl) {
    return Promise.reject(new Error('Movement has no canonical score URL'))
  }
  if (signal?.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'))
  }

  const cached = scoreCache.get(key)
  if (cached !== undefined) {
    return Promise.resolve(cached)
  }

  let entry = inflightScoreLoads.get(key)
  if (!entry) {
    const url = bundle.scoreUrl
    const controller = new AbortController()
    const created: InflightScoreLoad = {
      promise: Promise.resolve(''),
      controller,
      subscribers: 0,
      timedOut: false,
      timer: setTimeout(() => {
        created.timedOut = true
        if (inflightScoreLoads.get(key) === created) {
          inflightScoreLoads.delete(key)
        }
        controller.abort()
      }, timeoutMs),
    }

    created.promise = loadScoreMusicXml(url, controller.signal)
      .then((xml) => {
        scoreCache.delete(key)
        scoreCache.set(key, xml)
        while (scoreCache.size > MAX_SCORE_CACHE) {
          const oldest = scoreCache.keys().next().value
          if (oldest !== undefined) scoreCache.delete(oldest)
        }
        return xml
      })
      .catch((err) => {
        if (created.timedOut) {
          throw new Error(`Score load timed out after ${timeoutMs}ms`)
        }
        throw err
      })
      .finally(() => {
        clearTimeout(created.timer)
        if (inflightScoreLoads.get(key) === created) {
          inflightScoreLoads.delete(key)
        }
      })

    // Prevent unhandled rejection if the last subscriber cancels before the underlying promise settles
    created.promise.catch(() => {})

    inflightScoreLoads.set(key, created)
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
          if (inflightScoreLoads.get(key) === entry) {
            inflightScoreLoads.delete(key)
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

/** Editions this movement can display, in `SCORE_EDITIONS` order. */
export function availableEditions(bundle: MovementBundle): ScoreEdition[] {
  return SCORE_EDITIONS.filter(
    (e) => e === 'condensed' || (e === 'full' ? Boolean(bundle.fullScoreXml) : Boolean(bundle.scoreUrl))
  )
}

/** The exact display XML of `edition`; fails when this movement has no such edition (never downgrades). */
export async function resolveDisplayMusicXml(
  bundle: MovementBundle,
  edition: ScoreEdition,
  signal?: AbortSignal
): Promise<{ edition: ScoreEdition; xml: string }> {
  if (!availableEditions(bundle).includes(edition)) {
    throw new Error(`Movement "${bundle.movementId}" has no ${edition} score edition`)
  }
  if (edition === 'expanded') return { edition, xml: await acquireScoreXml(bundle, signal) }
  return { edition, xml: edition === 'full' ? bundle.fullScoreXml! : bundle.musicXml }
}

export function evictScoreCacheKey(cacheKey: string): void {
  scoreCache.delete(cacheKey)
}

/**
 * Fill `bundle.plugins` for enabled plugins that derive their data from the canonical score, so preview and
 * export (which freezes `bundle.plugins`) read the same data whatever score edition is on screen.
 */
export async function withScoreDerivedData(
  bundle: MovementBundle,
  plugins: readonly FermataPlugin[]
): Promise<MovementBundle> {
  const derivers = plugins.filter((p) => p.scoreData && bundle.enabledPlugins.includes(p.id))
  if (derivers.length === 0 || !bundle.scoreUrl) return bundle
  const xml = await acquireScoreXml(bundle)
  return {
    ...bundle,
    plugins: {
      ...bundle.plugins,
      ...Object.fromEntries(derivers.map((p) => [p.id, p.scoreData!(xml, bundle.meter, bundle.plugins[p.id])])),
    },
  }
}
