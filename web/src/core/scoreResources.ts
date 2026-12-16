import { loadFullScoreMusicXml } from './workLoader'
import type { MovementBundle, ScoreEdition } from './types'

const MAX_FULL_SCORE_CACHE = 4
const fullScoreCache = new Map<string, string>()
const inflightFullLoads = new Map<string, Promise<string>>()

export function buildFullScoreCacheKey(bundle: MovementBundle): string | null {
  if (!bundle.fullScoreUrl) return null
  const rm = bundle.reductionMap
  return [
    bundle.work.workId,
    bundle.movementId,
    bundle.fullScoreUrl,
    bundle.meter.numerator,
    bundle.meter.denominator,
    bundle.meter.pickupBeats,
    bundle.meter.totalMeasures,
    bundle.fullScorePreNormalized ? 'pre' : 'norm',
    rm?.trimmedLeadInBars ?? 0,
    rm?.hasPickup ? 1 : 0,
    rm?.pickupTrimQl ?? 0,
    rm?.pickupPadLeftQl ?? 0,
  ].join('|')
}

export function getCachedFullScoreXml(cacheKey: string | null): string | null {
  if (!cacheKey) return null
  return fullScoreCache.get(cacheKey) ?? null
}

/**
 * Shared single-flight full-score acquisition & normalization cache.
 * Used by both ScoreVerovioPlugin and the export snapshot builder so full-score
 * MusicXML is fetched and normalized at most once and never double-normalized.
 */
export function acquireFullScoreXml(
  bundle: MovementBundle,
  signal?: AbortSignal
): Promise<string> {
  const key = buildFullScoreCacheKey(bundle)
  if (!key || !bundle.fullScoreUrl) {
    return Promise.reject(new Error('Movement has no full orchestral score URL'))
  }

  const cached = fullScoreCache.get(key)
  if (cached !== undefined) {
    return Promise.resolve(cached)
  }

  let sharedPromise = inflightFullLoads.get(key)
  if (!sharedPromise) {
    const url = bundle.fullScoreUrl
    sharedPromise = loadFullScoreMusicXml(
      url,
      bundle.meter,
      bundle.reductionMap,
      Boolean(bundle.fullScorePreNormalized)
    )
      .then((xml) => {
        fullScoreCache.delete(key)
        fullScoreCache.set(key, xml)
        while (fullScoreCache.size > MAX_FULL_SCORE_CACHE) {
          const oldest = fullScoreCache.keys().next().value
          if (oldest !== undefined) fullScoreCache.delete(oldest)
        }
        return xml
      })
      .finally(() => {
        if (inflightFullLoads.get(key) === sharedPromise) {
          inflightFullLoads.delete(key)
        }
      })
    inflightFullLoads.set(key, sharedPromise)
  }

  if (!signal) {
    return sharedPromise
  }

  return new Promise<string>((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'))
      return
    }
    const onAbort = () => {
      reject(new DOMException('Aborted', 'AbortError'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    sharedPromise!.then(
      (xml) => {
        signal.removeEventListener('abort', onAbort)
        resolve(xml)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      }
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
  return { edition: 'study', xml: bundle.musicXml }
}

export function evictFullScoreCacheKey(cacheKey: string): void {
  fullScoreCache.delete(cacheKey)
}
