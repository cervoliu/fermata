import type { MeterSpec } from '../../core/types'
import { sanitizeVerovioSvg } from './timemapIndex'
import {
  PAGED_VEROVIO_OPTIONS,
  runContinuousEngraving,
  runPagedEngraving,
  VerovioToolkit,
} from './verovioToolkit'

type WorkerRequest =
  | {
      id: number
      kind: 'engraveContinuous'
      musicXml: string
      meter: MeterSpec
    }
  | {
      id: number
      kind: 'engravePaged'
      sessionKey: string
      musicXml: string
      meter: MeterSpec
      activeM: number
    }
  | {
      id: number
      kind: 'renderPagedPage'
      sessionKey: string
      optimizedMei?: string
      page: number
    }

class WorkerInitError extends Error {
  readonly category = 'init' as const
}

const MAX_SESSION_MEI_CACHE = 3
const sessionMeiCache = new Map<string, string>()

let toolkitPromise: Promise<VerovioToolkit> | null = null
let loadedKey: string | null = null
let queue: Promise<void> = Promise.resolve()

async function getWorkerToolkit(): Promise<VerovioToolkit> {
  if (!toolkitPromise) {
    toolkitPromise = (async () => {
      try {
        const [{ default: createVerovioModule }, { VerovioToolkit: VrvToolkit }] = await Promise.all([
          import('verovio/wasm'),
          import('verovio/esm'),
        ])
        const mod = await createVerovioModule()
        return new VrvToolkit(mod) as unknown as VerovioToolkit
      } catch (err) {
        throw new WorkerInitError(
          err instanceof Error ? err.message : 'VEROVIO_WORKER_INIT_FAILED'
        )
      }
    })().catch((err) => {
      toolkitPromise = null
      throw err
    })
  }
  return toolkitPromise
}

function cacheSessionMei(sessionKey: string, mei: string): void {
  sessionMeiCache.delete(sessionKey)
  sessionMeiCache.set(sessionKey, mei)
  while (sessionMeiCache.size > MAX_SESSION_MEI_CACHE) {
    const oldest = sessionMeiCache.keys().next().value
    if (oldest) sessionMeiCache.delete(oldest)
    else break
  }
}

async function handleRequest(req: WorkerRequest): Promise<unknown> {
  const tk = await getWorkerToolkit()

  if (req.kind === 'engraveContinuous') {
    loadedKey = null
    const res = runContinuousEngraving(tk, req.musicXml, req.meter)
    return { ...res, svg: sanitizeVerovioSvg(res.svg) }
  }

  if (req.kind === 'engravePaged') {
    loadedKey = null
    const res = runPagedEngraving(tk, req.musicXml, req.meter, req.activeM)
    loadedKey = req.sessionKey
    cacheSessionMei(req.sessionKey, res.optimizedMei)
    return {
      optimizedMei: res.optimizedMei,
      totalPages: res.totalPages,
      measurePageEntries: Array.from(res.map.entries()),
      pageStartSeqEntries: Array.from(res.pageStartSeq.entries()),
      idToCanonicalMEntries: Array.from(res.idToCanonicalM.entries()),
      timemap: res.timemap,
      targetPage: res.targetPage,
      targetSvg: sanitizeVerovioSvg(res.targetSvg),
    }
  }

  if (req.kind === 'renderPagedPage') {
    if (loadedKey !== req.sessionKey) {
      const mei = req.optimizedMei ?? sessionMeiCache.get(req.sessionKey)
      if (!mei) {
        return { svg: '', cacheMiss: true }
      }
      loadedKey = null
      tk.setOptions(PAGED_VEROVIO_OPTIONS)
      const ok = tk.loadData(mei)
      if (!ok) throw new Error('SCORE_RENDER_FAILED')
      loadedKey = req.sessionKey
      if (req.optimizedMei) cacheSessionMei(req.sessionKey, req.optimizedMei)
    }
    const svg = tk.renderToSVG(req.page)
    if (!svg || !svg.includes('<svg')) {
      throw new Error('SCORE_RENDER_FAILED')
    }
    return { svg: sanitizeVerovioSvg(svg) }
  }

  throw new Error('Unknown Verovio worker request')
}

self.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const req = event.data
  queue = queue.then(async () => {
    try {
      const result = await handleRequest(req)
      self.postMessage({ id: req.id, ok: true, result })
    } catch (err) {
      self.postMessage({
        id: req.id,
        ok: false,
        errorCategory: err instanceof WorkerInitError ? 'init' : 'engraving',
        error: err instanceof Error ? err.message : 'SCORE_RENDER_FAILED',
      })
    }
  })
}
