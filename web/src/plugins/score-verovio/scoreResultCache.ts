/**
 * Workbench cache for the two slow score steps: Verovio engraving and director planning.
 *
 * Each slot (one step of one work/movement/edition) keeps only its latest result in IndexedDB,
 * stored with the key it was computed for: a hash of every input plus the dev server's hash of
 * that step's code (`/__fermata/code-hash`). Any other key misses and overwrites the slot.
 *
 * The code hash is read once per page load, just before the first job starts the step's worker.
 * Hot module replacement never reloads those workers, so after a code edit they keep running the
 * old code and their results stay filed under the old hash; a full reload picks up the new code
 * and the new hash together. Without the endpoint (built bundles, the export CLI) or without
 * IndexedDB (tests), results are always computed.
 */

type Step = 'engrave' | 'director'

const DB_NAME = 'fermata-score-cache'
const STORE = 'slots'

let dbPromise: Promise<IDBDatabase> | null = null

function openDb(): Promise<IDBDatabase> {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1)
    req.onupgradeneeded = () => req.result.createObjectStore(STORE)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  return dbPromise
}

async function slotRequest<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb()
  return new Promise((resolve, reject) => {
    const req = run(db.transaction(STORE, mode).objectStore(STORE))
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

let codeHashes: Promise<Record<Step, string> | null> | null = null

async function codeHash(step: Step): Promise<string | null> {
  if (typeof indexedDB === 'undefined') return null
  codeHashes ??= fetch('/__fermata/code-hash', { cache: 'no-store' })
    .then((res) => (res.ok ? (res.json() as Promise<Record<Step, string>>) : null))
    .catch(() => null)
  return (await codeHashes)?.[step] ?? null
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

/** Canonical JSON for hashing structured inputs: typed arrays, Maps and Sets keep their contents. */
export function hashableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v) => {
    if (ArrayBuffer.isView(v)) return Array.from(v as unknown as ArrayLike<number>)
    if (v instanceof Map) return { __map: Array.from(v.entries()) }
    if (v instanceof Set) return { __set: Array.from(v) }
    return v
  })
}

/**
 * Return the slot's stored result when it was computed from the same inputs and code,
 * otherwise compute it and store it as the slot's latest result.
 */
export async function withScoreCache<T>(
  step: Step,
  slot: string,
  inputHash: () => Promise<string>,
  compute: () => Promise<T>
): Promise<T> {
  const code = await codeHash(step)
  if (!code) return compute()
  const id = `${step}:${slot}`
  const key = `${code}:${await inputHash()}`
  try {
    const hit = await slotRequest<{ key: string; value: T } | undefined>('readonly', (s) => s.get(id))
    if (hit?.key === key) return hit.value
  } catch {
    // Unreadable cache: compute below
  }
  const value = await compute()
  slotRequest('readwrite', (s) => s.put({ key, value }, id)).catch(() => {})
  return value
}
