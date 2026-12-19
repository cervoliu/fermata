import type { VerovioTimemapEntry } from 'verovio/esm'
import type { MeterSpec } from '../../core/types'
import { hasPickupMeasure, meterSpecKey } from '../../core/tickMapper'
import {
  buildCanonicalMeasureMapping,
  CanonicalMeasureMapping,
  MeasureHeader,
} from './scrollCamera'
import { buildTimemapTables, TimemapTables } from './timemapIndex'

export type VerovioToolkit = {
  setOptions: (opts: Record<string, unknown>) => void
  loadData: (data: string) => boolean
  getMEI: (options?: Record<string, unknown>) => string
  getPageCount: () => number
  getPageWithElement: (xmlId: string) => number
  renderToSVG: (page: number) => string
  renderToTimemap: (options?: Record<string, unknown>) => VerovioTimemapEntry[]
}

declare global {
  interface Window {
    __fermataScoreReady?: boolean
  }
}

/** Complete, self-contained Verovio option profiles so switching layouts never leaks state. */
export const CONTINUOUS_VEROVIO_OPTIONS: Record<string, unknown> = {
  scale: 42,
  pageWidth: 2100,
  pageHeight: 2970,
  breaks: 'none',
  condense: 'none',
  condenseFirstPage: false,
  condenseTempoPages: false,
  adjustPageHeight: true,
  adjustPageWidth: true,
  svgViewBox: true,
  header: 'none',
  footer: 'none',
  pageMarginTop: 18,
  pageMarginBottom: 18,
  pageMarginLeft: 18,
  pageMarginRight: 18,
  spacingLinear: 0.22,
  spacingNonLinear: 0.7,
  spacingStaff: 16,
  svgAdditionalAttribute: [
    'measure@n',
    'staff@n',
    'note@grace',
    'dynam@staff',
    'dynam@place',
    'dir@staff',
    'dir@place',
    'hairpin@staff',
    'hairpin@startid',
    'hairpin@endid',
    'slur@staff',
    'slur@startid',
    'slur@endid',
    'tie@startid',
    'tie@endid',
    'tempo@staff',
    'tempo@place',
    'reh@staff',
    'reh@place',
    'fermata@staff',
    'pedal@staff',
    'octave@staff',
    'trill@staff',
  ],
}

export const PAGED_VEROVIO_OPTIONS: Record<string, unknown> = {
  scale: 42,
  pageWidth: 1950,
  pageHeight: 1150,
  breaks: 'auto',
  condense: 'auto',
  condenseFirstPage: false,
  condenseTempoPages: true,
  adjustPageHeight: true,
  adjustPageWidth: false,
  svgViewBox: true,
  header: 'none',
  footer: 'none',
  pageMarginTop: 18,
  pageMarginBottom: 18,
  pageMarginLeft: 18,
  pageMarginRight: 18,
  spacingLinear: 0.3,
  spacingNonLinear: 0.55,
  spacingStaff: 12,
  svgAdditionalAttribute: [
    'measure@n',
    'staff@n',
    'dynam@staff',
    'dynam@place',
    'dir@staff',
    'dir@place',
    'tempo@staff',
    'tempo@place',
    'reh@staff',
    'reh@place',
  ],
}

let toolkitPromise: Promise<VerovioToolkit> | null = null
let toolkitQueue: Promise<unknown> = Promise.resolve()
let loadedSessionKey: string | null = null
let sessionKeySeq = 0

/** Allocate a globally unique session key for tracking shared Verovio WASM toolkit ownership (H-04). */
export function createVerovioSessionKey(prefix: string): string {
  sessionKeySeq += 1
  return `${prefix}-${sessionKeySeq}`
}

export async function getVerovioToolkit(): Promise<VerovioToolkit> {
  if (!toolkitPromise) {
    toolkitPromise = (async () => {
      const [{ default: createVerovioModule }, { VerovioToolkit: VrvToolkit }] = await Promise.all([
        import('verovio/wasm'),
        import('verovio/esm'),
      ])
      const mod = await createVerovioModule()
      return new VrvToolkit(mod) as unknown as VerovioToolkit
    })().catch((err) => {
      toolkitPromise = null
      throw err
    })
  }
  return toolkitPromise
}

/**
 * Execute an operation against the shared Verovio WASM singleton inside a strict serial queue
 * so Scroll and Paged views never interleave `setOptions`/`loadData`/`renderToSVG` calls.
 */
export function runVerovioJob<T>(
  fn: (tk: VerovioToolkit, state: { getLoadedKey: () => string | null; setLoadedKey: (k: string | null) => void }) => T | Promise<T>
): Promise<T> {
  const run = toolkitQueue.then(async () => {
    const tk = await getVerovioToolkit()
    return await fn(tk, {
      getLoadedKey: () => loadedSessionKey,
      setLoadedKey: (k) => {
        loadedSessionKey = k
      },
    })
  })
  toolkitQueue = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

/**
 * Strip `<multiple-rest>N</multiple-rest>` directives from MusicXML `<measure-style>` before
 * Verovio paged engraving so multi-measure rests never collapse canonical measure numbering (H-R2).
 */
export function stripMultipleRestDirectives(musicXml: string): string {
  return musicXml.replace(/<multiple-rest\b[^>]*>[\s\S]*?<\/multiple-rest>/gi, '')
}

/**
 * Enable MEI `<scoreDef optimize="true">` so Verovio's `condense: 'auto'` actually hides
 * empty resting staves per system on scores converted from MusicXML.
 * Uses O(1) targeted tag replacement (avoids parsing & re-serializing 10+ MB MEI DOM trees).
 */
export function injectMeiScoreOptimize(mei: string): string {
  return mei.replace(/<scoreDef\b([^>]*?)(\/?)>/g, (_match, attrs: string, selfClose: string) => {
    if (/\boptimize\s*=/.test(attrs)) {
      return `<scoreDef${attrs.replace(/\boptimize\s*=\s*"[^"]*"/, 'optimize="true"')}${selfClose}>`
    }
    return `<scoreDef optimize="true"${attrs}${selfClose}>`
  })
}

export interface ContinuousEngraveResult {
  svg: string
  mapping: CanonicalMeasureMapping
  timemap: TimemapTables
}

export interface PagedEngraveResult {
  /** Owning session key cached in the worker/toolkit for subsequent lazy page renders (L-01). */
  sessionKey: string
  optimizedMei: string
  totalPages: number
  map: Map<number, number>
  pageStartSeq: Map<number, number>
  idToCanonicalM: Map<string, number>
  timemap: TimemapTables
  targetPage: number
  targetSvg: string
}

/**
 * Shared continuous engraving routine used identically by BOTH Web Worker and main-thread fallback (H-03).
 * Strips `<multiple-rest>` directives and validates canonical measure count.
 */
export function runContinuousEngraving(
  tk: VerovioToolkit,
  musicXml: string,
  meter: MeterSpec
): ContinuousEngraveResult {
  tk.setOptions(CONTINUOUS_VEROVIO_OPTIONS)
  const ok = tk.loadData(stripMultipleRestDirectives(musicXml))
  if (!ok) throw new Error('SCORE_RENDER_FAILED')

  const svg = tk.renderToSVG(1)
  if (!svg || !svg.includes('<svg')) {
    throw new Error('SCORE_RENDER_FAILED')
  }
  const headers = extractSvgMeasureHeaders(svg)
  const expectedMeasures = meter.totalMeasures + (hasPickupMeasure(meter) ? 1 : 0)
  if (headers.length === 0 || (expectedMeasures > 0 && headers.length !== expectedMeasures)) {
    throw new Error(
      `Engraved measure count (${headers.length}) does not match canonical movement (${expectedMeasures}).`
    )
  }
  const ids = new Set<string>()
  for (const { id } of headers) {
    if (!id.trim()) throw new Error('Missing SVG measure ID')
    if (ids.has(id)) throw new Error(`Duplicate SVG measure ID "${id}"`)
    ids.add(id)
  }
  const mapping = buildCanonicalMeasureMapping(headers, meter)
  const rawTimemap = tk.renderToTimemap({ includeMeasures: true, includeRests: true })
  const timemap = buildTimemapTables(rawTimemap, mapping.idToCanonicalM, meter)
  return { svg, mapping, timemap }
}

/**
 * Shared paged engraving routine used identically by BOTH Web Worker and main-thread fallback (H-03).
 * Strips `<multiple-rest>`, injects MEI `optimize="true"`, rejects unresolved page IDs, and validates measure count.
 */
export function runPagedEngraving(
  tk: VerovioToolkit,
  musicXml: string,
  meter: MeterSpec,
  activeM: number,
  sessionKey = ''
): PagedEngraveResult {
  tk.setOptions(PAGED_VEROVIO_OPTIONS)
  const ok = tk.loadData(stripMultipleRestDirectives(musicXml))
  if (!ok) throw new Error('SCORE_RENDER_FAILED')

  const optimizedMei = injectMeiScoreOptimize(tk.getMEI())
  const okOpt = tk.loadData(optimizedMei)
  if (!okOpt) throw new Error('SCORE_RENDER_FAILED')

  const totalPages = Math.max(1, tk.getPageCount())
  const rawTimemap = tk.renderToTimemap({ includeMeasures: true, includeRests: true })

  const headers: Array<{ id: string; n: string; page: number }> = []
  const seenIds = new Set<string>()
  for (const entry of rawTimemap) {
    if (!entry.measureOn || seenIds.has(entry.measureOn)) continue
    seenIds.add(entry.measureOn)
    const rawPage = tk.getPageWithElement(entry.measureOn)
    if (!Number.isInteger(rawPage) || rawPage < 1 || rawPage > totalPages) {
      throw new Error(`Unresolved page number (${rawPage}) for measure ${entry.measureOn}`)
    }
    headers.push({ id: entry.measureOn, n: '', page: rawPage })
  }

  const expectedMeasures = meter.totalMeasures + (hasPickupMeasure(meter) ? 1 : 0)
  if (headers.length === 0 || (expectedMeasures > 0 && headers.length !== expectedMeasures)) {
    throw new Error(
      `Engraved measure count (${headers.length}) does not match canonical movement (${expectedMeasures}).`
    )
  }

  const mapping = buildCanonicalMeasureMapping(headers, meter)
  const map = new Map<number, number>()
  const pageStartSeq = new Map<number, number>()
  mapping.bySeq.forEach((entry, seqIdx) => {
    const p = headers[seqIdx].page
    if (!map.has(entry.mNum)) map.set(entry.mNum, p)
    if (!pageStartSeq.has(p)) pageStartSeq.set(p, seqIdx)
  })

  const timemap = buildTimemapTables(rawTimemap, mapping.idToCanonicalM, meter)
  const targetPage = map.get(activeM) ?? 1
  const targetSvg = tk.renderToSVG(targetPage)
  if (!targetSvg || !targetSvg.includes('<svg')) {
    throw new Error('SCORE_RENDER_FAILED')
  }

  return {
    sessionKey,
    optimizedMei,
    totalPages,
    map,
    pageStartSeq,
    idToCanonicalM: mapping.idToCanonicalM,
    timemap,
    targetPage,
    targetSvg,
  }
}

class VerovioWorkerInfraError extends Error {
  constructor(
    readonly category: 'init' | 'transport',
    message: string
  ) {
    super(message)
  }
}

const WORKER_REQUEST_TIMEOUT_MS = 45_000

let workerInstance: Worker | null = null
let workerFailed = false
let workerReqSeq = 0
const workerPending = new Map<
  number,
  {
    resolve: (val: unknown) => void
    reject: (err: Error) => void
    timer: ReturnType<typeof setTimeout> | null
  }
>()

// H-01: Exact-source in-flight deduplication (nested by parameter key -> exact full musicXml string)
// so distinct scores of equal length and matching prefix/suffix can NEVER collide!
// Least recently used first. Include the retained source in the UTF-16 budget.
const continuousResults: Array<{
  paramKey: string
  musicXml: string
  result: ContinuousEngraveResult
  bytes: number
}> = []
const continuousBudget = 32 * 1024 * 1024
const inflightContinuous = new Map<string, Map<string, Promise<ContinuousEngraveResult>>>()
const inflightPaged = new Map<string, Map<string, Promise<PagedEngraveResult>>>()
const inflightPages = new Map<string, Promise<string>>()

function getNestedInflight<T>(
  outer: Map<string, Map<string, Promise<T>>>,
  paramKey: string,
  musicXml: string
): Promise<T> | undefined {
  return outer.get(paramKey)?.get(musicXml)
}

function setNestedInflight<T>(
  outer: Map<string, Map<string, Promise<T>>>,
  paramKey: string,
  musicXml: string,
  promise: Promise<T>
): void {
  let inner = outer.get(paramKey)
  if (!inner) {
    inner = new Map()
    outer.set(paramKey, inner)
  }
  inner.set(musicXml, promise)
}

function deleteNestedInflight<T>(
  outer: Map<string, Map<string, Promise<T>>>,
  paramKey: string,
  musicXml: string,
  expected: Promise<T>
): void {
  const inner = outer.get(paramKey)
  if (inner && inner.get(musicXml) === expected) {
    inner.delete(musicXml)
    if (inner.size === 0) outer.delete(paramKey)
  }
}

function disableFailedWorker(reason: string): void {
  workerFailed = true
  const old = workerInstance
  workerInstance = null
  try {
    old?.terminate()
  } catch {
    // Ignore terminate errors
  }
  const err = new VerovioWorkerInfraError('transport', reason)
  for (const [, p] of workerPending) {
    if (p.timer !== null) clearTimeout(p.timer)
    p.reject(err)
  }
  workerPending.clear()
}

function getVerovioWorker(): Worker | null {
  if (workerFailed || typeof Worker === 'undefined') return null
  if (!workerInstance) {
    try {
      const w = new Worker(new URL('./verovio.worker.ts', import.meta.url), { type: 'module' })
      w.onmessage = (
        event: MessageEvent<{
          id: number
          ok: boolean
          result?: unknown
          error?: string
          errorCategory?: 'init' | 'engraving'
        }>
      ) => {
        const { id, ok, result, error, errorCategory } = event.data
        const pending = workerPending.get(id)
        if (!pending) return
        if (pending.timer !== null) clearTimeout(pending.timer)
        workerPending.delete(id)
        if (ok) {
          pending.resolve(result)
        } else if (errorCategory === 'init') {
          const initErr = new VerovioWorkerInfraError('init', error || 'VEROVIO_WORKER_INIT_FAILED')
          pending.reject(initErr)
          disableFailedWorker(initErr.message)
        } else {
          pending.reject(new Error(error || 'SCORE_RENDER_FAILED'))
        }
      }
      w.onerror = () => {
        disableFailedWorker('VEROVIO_WORKER_ERROR')
      }
      w.onmessageerror = () => {
        disableFailedWorker('VEROVIO_WORKER_MESSAGE_ERROR')
      }
      workerInstance = w
    } catch {
      workerFailed = true
      return null
    }
  }
  return workerInstance
}

function callWorker<T>(
  payload: Record<string, unknown>,
  timeoutMs = WORKER_REQUEST_TIMEOUT_MS
): Promise<T> {
  const w = getVerovioWorker()
  if (!w) return Promise.reject(new VerovioWorkerInfraError('transport', 'VEROVIO_WORKER_UNAVAILABLE'))
  const id = ++workerReqSeq
  return new Promise<T>((resolve, reject) => {
    // L-02: Bounded watchdog recovers from silent worker hangs without leaking pending entries
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            if (workerPending.has(id)) {
              disableFailedWorker('VEROVIO_WORKER_TIMEOUT')
            }
          }, timeoutMs)
        : null
    workerPending.set(id, {
      resolve: (val) => resolve(val as T),
      reject,
      timer,
    })
    try {
      w.postMessage({ id, ...payload })
    } catch (err) {
      if (timer !== null) clearTimeout(timer)
      workerPending.delete(id)
      reject(
        new VerovioWorkerInfraError(
          'transport',
          err instanceof Error ? err.message : 'VEROVIO_WORKER_POST_FAILED'
        )
      )
    }
  })
}

/**
 * Engrave a continuous single-system SVG off the main thread in the Verovio Web Worker
 * (exact-source deduplicated per `(meter, musicXml)`, falling back cleanly on worker infra failures).
 */
export function engraveContinuousScore(
  musicXml: string,
  meter: MeterSpec
): Promise<ContinuousEngraveResult> {
  const paramKey = meterSpecKey(meter)
  const hit = continuousResults.findIndex(entry => entry.paramKey === paramKey && entry.musicXml === musicXml)
  if (hit >= 0) {
    const [entry] = continuousResults.splice(hit, 1)
    continuousResults.push(entry)
    return Promise.resolve(entry.result)
  }
  const existing = getNestedInflight(inflightContinuous, paramKey, musicXml)
  if (existing) return existing

  const job = (async () => {
    if (getVerovioWorker()) {
      try {
        return await callWorker<ContinuousEngraveResult>({
          kind: 'engraveContinuous',
          musicXml,
          meter,
        })
      } catch (err) {
        if (!(err instanceof VerovioWorkerInfraError)) {
          throw err
        }
      }
    }

    return await runVerovioJob((tk, state) => {
      state.setLoadedKey(null)
      return runContinuousEngraving(tk, musicXml, meter)
    })
  })().then(result => {
    const bytes = 2 * (musicXml.length + result.svg.length)
    if (bytes <= continuousBudget) {
      continuousResults.push({ paramKey, musicXml, result, bytes })
      while (continuousResults.length > 4 ||
        continuousResults.reduce((sum, entry) => sum + entry.bytes, 0) > continuousBudget) {
        continuousResults.shift()
      }
    }
    return result
  }).finally(() => {
    deleteNestedInflight(inflightContinuous, paramKey, musicXml, job)
  })

  setNestedInflight(inflightContinuous, paramKey, musicXml, job)
  return job
}

/**
 * Engrave a condensed paged score (with MEI `optimize="true"`) off the main thread in the Verovio Web Worker.
 * Deduplicates by exact `(meter, activeM, musicXml)` and returns the owning `sessionKey` (L-01).
 */
export function engravePagedScore(
  sessionKey: string,
  musicXml: string,
  meter: MeterSpec,
  activeM: number
): Promise<PagedEngraveResult> {
  const paramKey = `${meterSpecKey(meter)}|${activeM}`
  const existing = getNestedInflight(inflightPaged, paramKey, musicXml)
  if (existing) return existing

  const job = (async () => {
    if (getVerovioWorker()) {
      try {
        const raw = await callWorker<{
          optimizedMei: string
          totalPages: number
          measurePageEntries: Array<[number, number]>
          pageStartSeqEntries: Array<[number, number]>
          idToCanonicalMEntries: Array<[string, number]>
          timemap: TimemapTables
          targetPage: number
          targetSvg: string
        }>({
          kind: 'engravePaged',
          sessionKey,
          musicXml,
          meter,
          activeM,
        })
        return {
          sessionKey,
          optimizedMei: raw.optimizedMei,
          totalPages: raw.totalPages,
          map: new Map(raw.measurePageEntries),
          pageStartSeq: new Map(raw.pageStartSeqEntries),
          idToCanonicalM: new Map(raw.idToCanonicalMEntries),
          timemap: raw.timemap,
          targetPage: raw.targetPage,
          targetSvg: raw.targetSvg,
        }
      } catch (err) {
        if (!(err instanceof VerovioWorkerInfraError)) {
          throw err
        }
      }
    }

    return await runVerovioJob((tk, state) => {
      state.setLoadedKey(null)
      const res = runPagedEngraving(tk, musicXml, meter, activeM, sessionKey)
      state.setLoadedKey(sessionKey)
      return res
    })
  })().finally(() => {
    deleteNestedInflight(inflightPaged, paramKey, musicXml, job)
  })

  setNestedInflight(inflightPaged, paramKey, musicXml, job)
  return job
}

/**
 * Lazily render a single page of an already-engraved paged score off the main thread.
 * Deduplicates concurrent prefetch + navigation requests and avoids re-sending multi-MB MEI
 * when the worker already caches `sessionKey` (M-04).
 */
export function renderPagedScorePage(
  sessionKey: string,
  optimizedMei: string,
  page: number
): Promise<string> {
  const dedupeKey = `${sessionKey}|${page}`
  const existing = inflightPages.get(dedupeKey)
  if (existing) return existing

  const job = (async () => {
    if (getVerovioWorker()) {
      try {
        const res = await callWorker<{ svg: string; cacheMiss?: boolean }>({
          kind: 'renderPagedPage',
          sessionKey,
          page,
        })
        if (res.cacheMiss) {
          const retry = await callWorker<{ svg: string }>({
            kind: 'renderPagedPage',
            sessionKey,
            optimizedMei,
            page,
          })
          if (!retry.svg || !retry.svg.includes('<svg')) throw new Error('SCORE_RENDER_FAILED')
          return retry.svg
        }
        if (!res.svg || !res.svg.includes('<svg')) {
          throw new Error('SCORE_RENDER_FAILED')
        }
        return res.svg
      } catch (err) {
        if (!(err instanceof VerovioWorkerInfraError)) {
          throw err
        }
      }
    }

    return await runVerovioJob((tk, state) => {
      if (state.getLoadedKey() !== sessionKey) {
        state.setLoadedKey(null)
        tk.setOptions(PAGED_VEROVIO_OPTIONS)
        const ok = tk.loadData(optimizedMei)
        if (!ok) throw new Error('SCORE_RENDER_FAILED')
        state.setLoadedKey(sessionKey)
      }
      const svg = tk.renderToSVG(page)
      if (!svg || !svg.includes('<svg')) {
        throw new Error('SCORE_RENDER_FAILED')
      }
      return svg
    })
  })().finally(() => {
    if (inflightPages.get(dedupeKey) === job) {
      inflightPages.delete(dedupeKey)
    }
  })

  inflightPages.set(dedupeKey, job)
  return job
}

export function isValidCoord(v: number): boolean {
  return Number.isFinite(v) && v > -1e7 && v < 1e8
}

/** Extract ordered (xmlId, data-n) pairs from Verovio SVG without attribute-order assumptions. */
export function extractSvgMeasureHeaders(svg: string): MeasureHeader[] {
  const out: MeasureHeader[] = []
  const tagRegex = /<g\b[^>]*\bclass="measure"[^>]*>/g
  let match: RegExpExecArray | null
  while ((match = tagRegex.exec(svg)) !== null) {
    const tag = match[0]
    const idMatch = /\bid="([^"]+)"/.exec(tag)
    const nMatch = /\bdata-n="([^"]+)"/.exec(tag)
    out.push({ id: idMatch ? idMatch[1] : '', n: nMatch ? nMatch[1] : '' })
  }
  return out
}

const MAX_STAVES_PER_PART = 16

/**
 * Extract per-staff fallback labels from MusicXML <part-list>, expanding multi-staff parts
 * safely (bounded to MAX_STAVES_PER_PART to prevent malformed XML OOM).
 */
export function extractFallbackStaffLabels(musicXml: string): string[] {
  const labels: string[] = []
  try {
    const parser = new DOMParser()
    const doc = parser.parseFromString(musicXml, 'application/xml')
    const scoreParts = Array.from(doc.querySelectorAll('part-list > score-part'))
    for (const sp of scoreParts) {
      const id = sp.getAttribute('id') ?? ''
      const name = sp.querySelector('part-name')?.textContent?.trim() || id || 'Staff'
      const partEl = id ? doc.querySelector(`part[id="${id}"]`) : null
      const stavesText = partEl?.querySelector('attributes > staves')?.textContent
      const parsedStaves = stavesText ? Number.parseInt(stavesText, 10) : 1
      const stavesCount =
        Number.isFinite(parsedStaves) && parsedStaves > 0
          ? Math.min(MAX_STAVES_PER_PART, parsedStaves)
          : 1
      for (let i = 0; i < stavesCount; i++) {
        labels.push(stavesCount > 1 ? `${name} (${i + 1})` : name)
      }
    }
  } catch {
    // Graceful fallback
  }
  return labels
}

const SMUFL_FONT_RE = /\b(?:Leipzig|Bravura|Leland|Petaluma|Sebastian)\b/i

function containsSmuflDynamicGlyph(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code >= 0xe520 && code <= 0xe54f) return true
  }
  return false
}

export interface VisualBBox {
  x: number
  y: number
  width: number
  height: number
}

/**
 * Measure a control element's true visual bounding box, compensating for SMuFL music-font
 * (`Leipzig`, etc.) em-box ascent/descent inflation on `<text>` elements (e.g. metronome
 * markings `(♩ = ♩)` whose raw `getBBox()` reports ~2144 units of height instead of ~850,
 * and whose vertical box otherwise depends on webfont load timing).
 */
export function measureControlVisualBBox(el: SVGGraphicsElement): VisualBBox | null {
  let b: DOMRect
  try {
    b = el.getBBox()
  } catch {
    return null
  }
  if (!isValidCoord(b.x) || !isValidCoord(b.y) || (b.width === 0 && b.height === 0)) {
    return null
  }

  const smuflTspans = el.querySelectorAll('tspan[font-family]')
  if (smuflTspans.length > 0) {
    let leipzigFs = 0
    let hasDynamGlyph = false
    for (const ts of Array.from(smuflTspans)) {
      const ff = ts.getAttribute('font-family') ?? ''
      if (!SMUFL_FONT_RE.test(ff)) continue
      const fs = Number.parseFloat(ts.getAttribute('font-size') ?? '')
      if (Number.isFinite(fs) && fs > leipzigFs) leipzigFs = fs
      if (containsSmuflDynamicGlyph(ts.textContent ?? '')) hasDynamGlyph = true
    }

    if (leipzigFs > 0) {
      const textEl = el.querySelector('text')
      const textY = Number.parseFloat(textEl?.getAttribute('y') ?? '')
      if (Number.isFinite(textY)) {
        let baseFs = 0
        for (const ts of Array.from(el.querySelectorAll('tspan[font-size]'))) {
          const ff = ts.getAttribute('font-family') ?? ''
          if (SMUFL_FONT_RE.test(ff)) continue
          if (!(ts.textContent ?? '').trim()) continue
          const fs = Number.parseFloat(ts.getAttribute('font-size') ?? '')
          if (Number.isFinite(fs) && fs > baseFs) baseFs = fs
        }
        const ascent = Math.max(
          baseFs * 0.85,
          leipzigFs * (hasDynamGlyph ? 0.6 : 0.75)
        )
        const descent = Math.max(
          baseFs * 0.28,
          leipzigFs * (hasDynamGlyph ? 0.35 : 0.16)
        )
        const visTop = textY - ascent
        const visBot = textY + descent
        return {
          x: b.x,
          y: visTop,
          width: b.width,
          height: Math.max(120, visBot - visTop),
        }
      }
    }
  }

  return { x: b.x, y: b.y, width: b.width, height: b.height }
}

/**
 * O(N log N) lane-isolated, direction-aware collision avoidance across `<g class="dir">`,
 * `<g class="dynam">`, `<g class="tempo">`, and `<g class="reh">` markings.
 *
 * - Partitions by `(system, staff, placement)` so adjacent staves never interfere and
 *   below-staff labels ALWAYS push downward (away from the staff), never upward into notes.
 * - Places same-onset compact dynamic glyph + text pairs (`p dim`, `p dolce`) side-by-side
 *   horizontally when they fit cleanly within the measure without colliding; otherwise
 *   separates vertically by the exact minimum clearance away from the staff.
 * - Idempotent across repeated calls and preserves any native Verovio transform.
 */
export function resolveDirCollisions(root: Element): void {
  const controlEls = Array.from(
    root.querySelectorAll<SVGGElement>('g.dir, g.dynam, g.tempo, g.reh')
  )
  if (controlEls.length <= 1) return

  type Placement = 'above' | 'below'
  type ControlBox = {
    el: SVGGElement
    measureEl: Element | null
    origTransform: string
    domIdx: number
    origX: number
    origY: number
    origBottom: number
    x: number
    right: number
    w: number
    y: number
    bottom: number
    h: number
    isDynamGlyph: boolean
    totalShiftX: number
    totalShiftY: number
  }

  // Restore original transforms first so repeated calls are strictly idempotent
  for (const el of controlEls) {
    const orig = el.dataset.fmOrigTransform ?? (el.getAttribute('transform') ?? '')
    el.dataset.fmOrigTransform = orig
    if (orig) el.setAttribute('transform', orig)
    else el.removeAttribute('transform')
  }

  // Lazy per-system staff Y-center table (measured once from first measure per system)
  const systemIds = new WeakMap<Element, number>()
  let nextSystemId = 1
  const getSystemId = (sysEl: Element | null): number => {
    if (!sysEl) return 0
    let id = systemIds.get(sysEl)
    if (id === undefined) {
      id = nextSystemId++
      systemIds.set(sysEl, id)
    }
    return id
  }

  type StaffBand = { key: string; centerY: number }
  const systemStaffCache = new Map<number, StaffBand[]>()
  const getSystemStaves = (sysEl: Element | null, sysId: number): StaffBand[] => {
    let cached = systemStaffCache.get(sysId)
    if (cached) return cached
    cached = []
    const container = sysEl ?? root
    const firstMeasure = container.querySelector('g.measure')
    const staffEls = firstMeasure
      ? Array.from(firstMeasure.querySelectorAll<SVGGElement>(':scope > g.staff'))
      : Array.from(container.querySelectorAll<SVGGElement>('g.staff'))
    for (let i = 0; i < staffEls.length; i++) {
      const sEl = staffEls[i]
      let sb: DOMRect
      try {
        sb = sEl.getBBox()
      } catch {
        continue
      }
      if (!isValidCoord(sb.y) || sb.height <= 0) continue
      const key = sEl.getAttribute('data-n')?.trim() || String(i + 1)
      cached.push({ key, centerY: sb.y + sb.height * 0.5 })
    }
    systemStaffCache.set(sysId, cached)
    return cached
  }

  const measureRightCache = new WeakMap<Element, number>()
  const getMeasureRight = (measureEl: Element): number | null => {
    const cached = measureRightCache.get(measureEl)
    if (cached !== undefined) return cached
    try {
      const mb = (measureEl as SVGGraphicsElement).getBBox()
      if (isValidCoord(mb.x) && mb.width > 0) {
        const right = mb.x + mb.width
        measureRightCache.set(measureEl, right)
        return right
      }
    } catch {
      // ignore
    }
    return null
  }

  const lanes = new Map<string, { place: Placement; boxes: ControlBox[] }>()

  for (let domIdx = 0; domIdx < controlEls.length; domIdx++) {
    const el = controlEls[domIdx]
    if (el.style.display === 'none') continue
    const b = measureControlVisualBBox(el)
    if (!b || b.width <= 0) continue

    const sysEl = el.closest('g.system')
    const sysId = getSystemId(sysEl)
    const cls = (el.getAttribute('class') ?? '').trim().split(/\s+/)[0] ?? ''
    const centerY = b.y + b.height * 0.5

    let staffKey = el.getAttribute('data-staff')?.trim().split(/\s+/)[0] ?? ''
    let staffCenterY: number | null = null
    const rawPlace = el.getAttribute('data-place')?.trim().toLowerCase()
    const explicitPlace: Placement | null =
      rawPlace === 'above' || rawPlace === 'below' ? rawPlace : null

    if (!staffKey || !explicitPlace) {
      const staves = getSystemStaves(sysEl, sysId)
      if (staffKey) {
        const match = staves.find((s) => s.key === staffKey)
        if (match) staffCenterY = match.centerY
      } else if (staves.length > 0) {
        let best = staves[0]
        let bestDist = Math.abs(centerY - best.centerY)
        for (let i = 1; i < staves.length; i++) {
          const d = Math.abs(centerY - staves[i].centerY)
          if (d < bestDist) {
            bestDist = d
            best = staves[i]
          }
        }
        staffKey = best.key
        staffCenterY = best.centerY
      } else {
        staffKey = '0'
      }
    }

    const place: Placement =
      explicitPlace ??
      (staffCenterY !== null
        ? centerY < staffCenterY
          ? 'above'
          : 'below'
        : 'above')

    const isDynamGlyph =
      cls === 'dynam' &&
      (el.textContent ?? '').trim() === '' &&
      el.querySelector('use') !== null

    const h = Math.max(120, b.height)
    const box: ControlBox = {
      el,
      measureEl: el.closest('g.measure'),
      origTransform: el.dataset.fmOrigTransform ?? '',
      domIdx,
      origX: b.x,
      origY: b.y,
      origBottom: b.y + h,
      x: b.x,
      right: b.x + b.width,
      w: b.width,
      y: b.y,
      bottom: b.y + h,
      h,
      isDynamGlyph,
      totalShiftX: 0,
      totalShiftY: 0,
    }

    const laneKey = `${sysId}:${staffKey}:${place}`
    let lane = lanes.get(laneKey)
    if (!lane) {
      lane = { place, boxes: [] }
      lanes.set(laneKey, lane)
    }
    lane.boxes.push(box)
  }

  const padX = 40
  const padY = 65
  const HORIZ_GAP = 90
  const SAME_ONSET_TOL = 180
  const MAX_DYNAM_GLYPH_W = 950

  const overlaps2D = (
    ax1: number,
    ax2: number,
    ay1: number,
    ay2: number,
    bx1: number,
    bx2: number,
    by1: number,
    by2: number
  ): boolean =>
    ax1 < bx2 + padX && ax2 > bx1 - padX && ay1 < by2 + padY && ay2 > by1 - padY

  for (const { place, boxes } of lanes.values()) {
    if (boxes.length <= 1) continue

    // Transitive sort: order strictly by origX, then locally order same-onset clusters
    boxes.sort((a, b) => a.origX - b.origX || a.domIdx - b.domIdx)
    let cStart = 0
    while (cStart < boxes.length) {
      let cEnd = cStart + 1
      const anchorX = boxes[cStart].origX
      while (cEnd < boxes.length && boxes[cEnd].origX - anchorX <= SAME_ONSET_TOL) {
        cEnd++
      }
      if (cEnd - cStart > 1) {
        const slice = boxes.slice(cStart, cEnd)
        slice.sort((a, b) => {
          if (place === 'below') {
            // Pure dynamic glyph (`p`, `pp`, `f`) stays anchored first; then closest to staff
            if (a.isDynamGlyph !== b.isDynamGlyph) return a.isDynamGlyph ? -1 : 1
            if (Math.abs(a.origY - b.origY) > 10) return a.origY - b.origY
          } else {
            // Above-staff: closest to staff (larger bottom Y) stays anchored first
            if (Math.abs(a.origBottom - b.origBottom) > 10) return b.origBottom - a.origBottom
            if (a.isDynamGlyph !== b.isDynamGlyph) return a.isDynamGlyph ? -1 : 1
          }
          return a.origX - b.origX || a.domIdx - b.domIdx
        })
        for (let k = 0; k < slice.length; k++) {
          boxes[cStart + k] = slice[k]
        }
      }
      cStart = cEnd
    }

    const active: ControlBox[] = []

    for (let idx = 0; idx < boxes.length; idx++) {
      const cur = boxes[idx]
      for (let i = active.length - 1; i >= 0; i--) {
        if (active[i].right + padX <= cur.origX) {
          active.splice(i, 1)
        }
      }

      // 1) Try horizontal side-by-side placement for same-onset `dynamGlyph + text` (e.g. `p dim`)
      if (!cur.isDynamGlyph) {
        let anchorDynam: ControlBox | null = null
        for (const prev of active) {
          if (
            prev.isDynamGlyph &&
            prev.w <= MAX_DYNAM_GLYPH_W &&
            Math.abs(cur.origX - prev.origX) <= SAME_ONSET_TOL &&
            overlaps2D(cur.x, cur.right, cur.y, cur.bottom, prev.x, prev.right, prev.y, prev.bottom)
          ) {
            if (!anchorDynam || prev.right > anchorDynam.right) {
              anchorDynam = prev
            }
          }
        }
        if (anchorDynam) {
          const candX = anchorDynam.right + HORIZ_GAP
          const dx = candX - cur.x
          const candRight = cur.right + dx
          let fitsHoriz = dx > 0 && dx <= MAX_DYNAM_GLYPH_W + HORIZ_GAP
          if (fitsHoriz && cur.measureEl) {
            const mRight = getMeasureRight(cur.measureEl)
            if (mRight !== null && candRight > mRight - 40) {
              fitsHoriz = false
            }
          }
          if (fitsHoriz) {
            for (const other of active) {
              if (other === anchorDynam) continue
              if (
                overlaps2D(candX, candRight, cur.y, cur.bottom, other.x, other.right, other.y, other.bottom)
              ) {
                fitsHoriz = false
                break
              }
            }
          }
          if (fitsHoriz) {
            for (let j = idx + 1; j < boxes.length; j++) {
              const nxt = boxes[j]
              if (nxt.origX >= candRight + padX) break
              if (
                overlaps2D(candX, candRight, cur.y, cur.bottom, nxt.x, nxt.right, nxt.y, nxt.bottom)
              ) {
                fitsHoriz = false
                break
              }
            }
          }
          if (fitsHoriz) {
            cur.x = candX
            cur.right = candRight
            cur.totalShiftX += dx
          }
        }
      }

      // 2) Vertical separation strictly AWAY from the staff (exact minimum clearance)
      for (let pass = 0; pass < 12; pass++) {
        let shifted = false
        for (const prev of active) {
          if (
            overlaps2D(cur.x, cur.right, cur.y, cur.bottom, prev.x, prev.right, prev.y, prev.bottom)
          ) {
            const dy =
              place === 'above'
                ? prev.y - padY - cur.bottom
                : prev.bottom + padY - cur.y
            if ((place === 'above' && dy < 0) || (place === 'below' && dy > 0)) {
              cur.y += dy
              cur.bottom += dy
              cur.totalShiftY += dy
              shifted = true
            }
          }
        }
        if (!shifted) break
      }

      if (Math.abs(cur.totalShiftX) >= 0.5 || Math.abs(cur.totalShiftY) >= 0.5) {
        const shiftTransform = `translate(${cur.totalShiftX.toFixed(0)}, ${cur.totalShiftY.toFixed(0)})`
        cur.el.setAttribute(
          'transform',
          cur.origTransform ? `${shiftTransform} ${cur.origTransform}` : shiftTransform
        )
      }
      active.push(cur)
    }
  }
}

export interface ChordNoteIndex {
  noteMap: Map<string, SVGGElement>
  noteToChord: Map<string, SVGGElement>
  chordToNoteIds: Map<SVGGElement, string[]>
}

/**
 * Diffed 60fps active-note and shared-chord-stem highlighter (zero layout reflow).
 * Uses separate `--fm-chord-color` on chords so uncolored sibling notes never inherit a motif color.
 */
export function applyActiveHighlights(
  nextNoteIds: readonly string[],
  prevNoteIds: Set<string>,
  index: ChordNoteIndex,
  colorMap: Map<string, string>,
  forceRefresh: boolean
): Set<string> {
  const nextIds = new Set<string>(nextNoteIds)
  const touchedChords = new Set<SVGGElement>()

  for (const id of prevNoteIds) {
    if (!nextIds.has(id)) {
      const el = index.noteMap.get(id)
      if (el) {
        el.classList.remove('fm-note-active')
        el.style.removeProperty('--fm-note-color')
      }
      const chord = index.noteToChord.get(id)
      if (chord) touchedChords.add(chord)
    }
  }

  for (const id of nextIds) {
    if (!prevNoteIds.has(id) || forceRefresh) {
      const el = index.noteMap.get(id)
      if (!el) continue
      const motifColor = colorMap.get(id)
      if (motifColor) {
        el.style.setProperty('--fm-note-color', motifColor)
      } else {
        el.style.removeProperty('--fm-note-color')
      }
      el.classList.add('fm-note-active')
      const chord = index.noteToChord.get(id)
      if (chord) touchedChords.add(chord)
    }
  }

  for (const chord of touchedChords) {
    const children = index.chordToNoteIds.get(chord) ?? []
    let anyActive = false
    let chordColor: string | undefined
    for (const cid of children) {
      if (nextIds.has(cid)) {
        anyActive = true
        const c = colorMap.get(cid)
        if (c && !chordColor) chordColor = c
      }
    }
    if (anyActive) {
      if (chordColor) chord.style.setProperty('--fm-chord-color', chordColor)
      else chord.style.removeProperty('--fm-chord-color')
      chord.classList.add('fm-chord-active')
    } else {
      chord.classList.remove('fm-chord-active')
      chord.style.removeProperty('--fm-chord-color')
    }
  }

  return nextIds
}

/** Clear all active highlight classes on an indexed SVG subtree. */
export function clearActiveHighlights(
  prevNoteIds: Set<string>,
  index: ChordNoteIndex
): void {
  const touchedChords = new Set<SVGGElement>()
  for (const id of prevNoteIds) {
    const el = index.noteMap.get(id)
    if (el) {
      el.classList.remove('fm-note-active')
      el.style.removeProperty('--fm-note-color')
    }
    const chord = index.noteToChord.get(id)
    if (chord) touchedChords.add(chord)
  }
  for (const chord of touchedChords) {
    chord.classList.remove('fm-chord-active')
    chord.style.removeProperty('--fm-chord-color')
  }
}
