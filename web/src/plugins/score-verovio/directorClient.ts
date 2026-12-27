/**
 * Main-thread client for `director.worker.ts` (ADR-5 item 3).
 *
 * - Instantiates one shared ES module Web Worker lazily using Vite's static URL literal.
 * - Tracks uploaded scene keys so resizes & recording rebinds reuse the Worker's LRU scene cache,
 *   automatically retrying with `planWithScene` on cache eviction.
 * - Falls back cleanly when `typeof Worker === 'undefined'` (Vitest/jsdom) or on infra failure.
 */
import type { PresentationPlan } from './trajectorySampler'
import type { CameraKnot } from './scrollCamera'
import type {
  DirectorWorkerPlanParams,
  DirectorWorkerRequest,
  DirectorWorkerResponse,
  DirectorWorkerScenePayload,
} from './director.worker'

declare global {
  interface Window {
    /** Last committed Worker plan, read by `web/scripts/director-baseline.mjs`. */
    __fermataDirectorPlan?: {
      plan: PresentationPlan
      cameraKnots: readonly CameraKnot[]
      workerMs: number
    }
  }
}

// Large movements can plan for most of a minute; export waits up to 120 s for the first ready frame.
const WORKER_TIMEOUT_MS = 120_000

interface PendingJob {
  resolve: (resp: DirectorWorkerResponse) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

let worker: Worker | null = null
let workerFailed = false
let nextReqId = 1
let nextModelRev = 1
const pending = new Map<number, PendingJob>()
const uploadedBySession = new Map<string, { readonly modelData: object; readonly modelRev: number }>()
const sessionRev = new Map<string, number>()

export function canUseDirectorWorker(): boolean {
  return typeof Worker !== 'undefined' && !workerFailed
}

function failWorker(reason: string): void {
  workerFailed = true
  if (worker) {
    try { worker.terminate() } catch { /* ignore */ }
    worker = null
  }
  uploadedBySession.clear()
  for (const job of pending.values()) {
    clearTimeout(job.timer)
    job.reject(new Error(reason))
  }
  pending.clear()
}

function getWorker(): Worker | null {
  if (!canUseDirectorWorker()) return null
  if (worker) return worker
  try {
    const w = new Worker(new URL('./director.worker.ts', import.meta.url), { type: 'module' })
    w.onmessage = (ev: MessageEvent<DirectorWorkerResponse>) => {
      const msg = ev.data
      if (!msg) return
      const job = pending.get(msg.id)
      if (!job) return
      pending.delete(msg.id)
      clearTimeout(job.timer)
      job.resolve(msg)
    }
    w.onerror = (ev) => {
      failWorker(ev.message || 'DIRECTOR_WORKER_ERROR')
    }
    w.onmessageerror = () => {
      failWorker('DIRECTOR_WORKER_MESSAGE_ERROR')
    }
    worker = w
    return w
  } catch (err) {
    failWorker(err instanceof Error ? err.message : 'DIRECTOR_WORKER_INIT_FAILED')
    return null
  }
}

function dispatchRaw(req: DirectorWorkerRequest): Promise<DirectorWorkerResponse> {
  const w = getWorker()
  if (!w) return Promise.reject(new Error('DIRECTOR_WORKER_UNAVAILABLE'))
  return new Promise<DirectorWorkerResponse>((resolve, reject) => {
    const timer = setTimeout(() => {
      // Do NOT delete req.id before failWorker(): failWorker() must reject this timed-out job too!
      failWorker('DIRECTOR_WORKER_TIMEOUT')
    }, WORKER_TIMEOUT_MS)
    pending.set(req.id, { resolve, reject, timer })
    try {
      w.postMessage(req)
    } catch (err) {
      pending.delete(req.id)
      clearTimeout(timer)
      reject(err instanceof Error ? err : new Error('DIRECTOR_WORKER_POST_FAILED'))
    }
  })
}

/**
 * Execute `planDirectedPresentation` off the main thread in `director.worker.ts`.
 * Reuses cached scene geometry when `scene.modelData` is unchanged; retries automatically on LRU miss.
 */
export async function planDirectedInWorker(
  scene: DirectorWorkerScenePayload,
  params: DirectorWorkerPlanParams
): Promise<PresentationPlan> {
  const revAtStart = sessionRev.get(scene.sessionKey) ?? 0
  const cached = uploadedBySession.get(scene.sessionKey)

  if (cached && cached.modelData === scene.modelData) {
    const id = nextReqId++
    const resp = await dispatchRaw({ id, kind: 'plan', params: { ...params, modelRev: cached.modelRev } })
    if (resp.ok) return resp.plan
    if ('superseded' in resp) throw new Error('DIRECTOR_WORKER_SUPERSEDED')
    if (!resp.cacheMiss) throw new Error(resp.error)
    if (uploadedBySession.get(scene.sessionKey)?.modelRev === cached.modelRev) {
      uploadedBySession.delete(scene.sessionKey)
    }
    // If scene was explicitly released while in flight, do not re-upload stale scene
    if ((sessionRev.get(scene.sessionKey) ?? 0) !== revAtStart) {
      throw new Error('DIRECTOR_WORKER_SCENE_RELEASED')
    }
  }

  // Record the queued model revision synchronously BEFORE posting so an interleaved
  // `planWithScene A -> planWithScene B -> request A` sequence can never send a stale
  // parameter-only `plan` that resolves against B in FIFO Worker execution order.
  const modelRev = nextModelRev++
  uploadedBySession.set(scene.sessionKey, { modelData: scene.modelData, modelRev })
  const id = nextReqId++
  const forget = () => {
    if (uploadedBySession.get(scene.sessionKey)?.modelRev === modelRev) uploadedBySession.delete(scene.sessionKey)
  }
  let resp: DirectorWorkerResponse
  try {
    resp = await dispatchRaw({
      id,
      kind: 'planWithScene',
      scene: { ...scene, modelRev },
      params: { ...params, modelRev },
    })
  } catch (err) {
    forget()
    throw err
  }
  if (resp.ok) {
    if ((sessionRev.get(scene.sessionKey) ?? 0) !== revAtStart) forget()
    return resp.plan
  }
  // A superseded upload still landed in the Worker's scene cache, so keep it on record.
  if ('superseded' in resp) throw new Error('DIRECTOR_WORKER_SUPERSEDED')
  forget()
  throw new Error(resp.cacheMiss ? 'DIRECTOR_WORKER_CACHE_MISS' : resp.error)
}

export function releaseDirectorWorkerScene(sessionKey: string): void {
  sessionRev.set(sessionKey, (sessionRev.get(sessionKey) ?? 0) + 1)
  uploadedBySession.delete(sessionKey)
  if (!worker || workerFailed) return
  try {
    worker.postMessage({ id: nextReqId++, kind: 'releaseScene', sessionKey } satisfies DirectorWorkerRequest)
  } catch {
    /* ignore */
  }
}

/** Test-only helper to reset client state cleanly between unit tests. */
export function resetDirectorWorkerClientForTests(): void {
  if (worker) {
    try { worker.terminate() } catch { /* ignore */ }
    worker = null
  }
  workerFailed = false
  nextReqId = 1
  nextModelRev = 1
  for (const job of pending.values()) clearTimeout(job.timer)
  pending.clear()
  uploadedBySession.clear()
  sessionRev.clear()
}
