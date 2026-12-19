import type {
  AlignmentFile,
  AlignmentPoint,
  AlignmentProgressUpdate,
  AlignmentStageId,
  AlignmentTarget,
  MeasureSegment,
  WorkAudioRef,
} from './types'

export interface AlignHealthResult {
  available: boolean
  pipelineVersion?: string
}

export interface ResolveAlignmentResult {
  status: 'unavailable' | 'done' | 'cancelled'
  alignmentTarget?: AlignmentTarget
  scoreSha256?: string
  audioSha256?: string
  alignment?: AlignmentFile
  hasOverride?: boolean
  fromCache?: boolean
}

const MAX_CLIENT_AUDIO_BYTES = 512 * 1024 * 1024 // 512 MiB
const NEGATIVE_HEALTH_TTL_MS = 10_000

let cachedHealth: { result: AlignHealthResult; expiresAt: number } | null = null
let inflightHealth: Promise<AlignHealthResult> | null = null
const uploadedScores = new Set<string>()

function toHex(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf)
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0')
  }
  return out
}

export async function sha256Text(text: string): Promise<string> {
  const data = new TextEncoder().encode(text)
  const digest = await crypto.subtle.digest('SHA-256', data)
  return toHex(digest)
}

export async function sha256File(file: File): Promise<string> {
  const data = await file.arrayBuffer()
  const digest = await crypto.subtle.digest('SHA-256', data)
  return toHex(digest)
}

export function checkAlignService(): Promise<AlignHealthResult> {
  const now = Date.now()
  if (cachedHealth && now < cachedHealth.expiresAt) {
    return Promise.resolve(cachedHealth.result)
  }
  if (!inflightHealth) {
    inflightHealth = (async () => {
      try {
        const res = await fetch('/api/align/health', { cache: 'no-store' })
        if (!res.ok) {
          const result: AlignHealthResult = { available: false }
          cachedHealth = { result, expiresAt: Date.now() + NEGATIVE_HEALTH_TTL_MS }
          return result
        }
        const data = (await res.json()) as { ok?: boolean; pipelineVersion?: string }
        const result: AlignHealthResult = {
          available: Boolean(data.ok),
          pipelineVersion: data.pipelineVersion,
        }
        cachedHealth = {
          result,
          expiresAt: result.available
            ? Number.POSITIVE_INFINITY
            : Date.now() + NEGATIVE_HEALTH_TTL_MS,
        }
        return result
      } catch {
        const result: AlignHealthResult = { available: false }
        cachedHealth = { result, expiresAt: Date.now() + NEGATIVE_HEALTH_TTL_MS }
        return result
      } finally {
        inflightHealth = null
      }
    })()
  }
  return inflightHealth
}

async function ensureScoreUploaded(musicXml: string, scoreSha256: string): Promise<void> {
  if (uploadedScores.has(scoreSha256)) return
  const res = await fetch('/api/align/score', {
    method: 'POST',
    headers: { 'Content-Type': 'application/xml; charset=utf-8' },
    body: musicXml,
  })
  if (!res.ok) {
    const err = await res.text().catch(() => res.statusText)
    throw new Error(`Failed to upload score for alignment: ${err}`)
  }
  uploadedScores.add(scoreSha256)
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'))
      return
    }
    const timer = window.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      window.clearTimeout(timer)
      reject(new DOMException('Aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

const ALIGN_POLL_INTERVAL_MS = 500

export interface CancelAlignmentResult {
  ok: boolean
  notFound?: boolean
  status?: 'queued' | 'running' | 'done' | 'failed' | 'cancelled'
  detached?: boolean
  jobId?: string
  cacheKey?: string
  baseSha256?: string
  alignment?: AlignmentFile
  hasOverride?: boolean
  error?: string
}

interface AlignJobResponse {
  jobId?: string
  cacheKey?: string
  baseSha256?: string
  audioSha256?: string
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled'
  detached?: boolean
  stage?: string
  stageId?: AlignmentStageId
  progress?: number
  detail?: string
  startedAt?: number
  elapsedMs?: number
  audioDurationSec?: number
  queuePosition?: number
  alignment?: AlignmentFile
  hasOverride?: boolean
  error?: string
}

async function parseCancelResponse(res: Response): Promise<CancelAlignmentResult> {
  if (res.status === 404) {
    return { ok: false, notFound: true }
  }
  const data = (await res.json().catch(() => null)) as Partial<AlignJobResponse> | null
  if (!res.ok) {
    return {
      ok: false,
      error: data?.error || res.statusText || `HTTP ${res.status}`,
    }
  }
  return {
    ok: true,
    status: data?.status,
    detached: Boolean(data?.detached),
    jobId: data?.jobId,
    cacheKey: data?.cacheKey,
    baseSha256: data?.baseSha256,
    alignment: data?.alignment,
    hasOverride: Boolean(data?.hasOverride),
    error: data?.error,
  }
}

export async function cancelAlignment(
  jobId: string,
  opts?: { clientId?: string }
): Promise<CancelAlignmentResult> {
  if (!jobId) return { ok: false, error: 'Missing jobId' }
  try {
    const query = opts?.clientId ? `?clientId=${encodeURIComponent(opts.clientId)}` : ''
    const res = await fetch(`/api/align/jobs/${encodeURIComponent(jobId)}/cancel${query}`, {
      method: 'POST',
      cache: 'no-store',
    })
    return await parseCancelResponse(res)
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export async function cancelAlignmentRequest(
  requestId: string,
  opts?: { clientId?: string }
): Promise<CancelAlignmentResult> {
  if (!requestId) return { ok: false, error: 'Missing requestId' }
  try {
    const query = opts?.clientId ? `?clientId=${encodeURIComponent(opts.clientId)}` : ''
    const res = await fetch(`/api/align/requests/${encodeURIComponent(requestId)}/cancel${query}`, {
      method: 'POST',
      cache: 'no-store',
    })
    return await parseCancelResponse(res)
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export async function detachAlignment(jobId: string, clientId: string): Promise<void> {
  if (!jobId || !clientId) return
  try {
    await fetch(
      `/api/align/jobs/${encodeURIComponent(jobId)}/detach?clientId=${encodeURIComponent(clientId)}`,
      { method: 'POST', cache: 'no-store', keepalive: true }
    )
  } catch {
    // Best-effort observer cleanup
  }
}

export async function detachAlignmentRequest(requestId: string, clientId: string): Promise<void> {
  if (!requestId || !clientId) return
  try {
    await fetch(
      `/api/align/requests/${encodeURIComponent(requestId)}/detach?clientId=${encodeURIComponent(clientId)}`,
      { method: 'POST', cache: 'no-store', keepalive: true }
    )
  } catch {
    // Best-effort observer cleanup
  }
}

export async function fetchAlignmentJobStatus(jobId: string): Promise<CancelAlignmentResult> {
  if (!jobId) return { ok: false, error: 'Missing jobId' }
  try {
    const res = await fetch(`/api/align/jobs/${encodeURIComponent(jobId)}`, {
      cache: 'no-store',
    })
    return await parseCancelResponse(res)
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

function normalizeJobProgress(
  data: AlignJobResponse,
  prevMaxProgress: number
): { update: AlignmentProgressUpdate; nextMaxProgress: number } {
  const rawProgress =
    typeof data.progress === 'number' && Number.isFinite(data.progress)
      ? Math.max(0, Math.min(1, data.progress))
      : undefined
  const bounded =
    data.status === 'done'
      ? 1
      : rawProgress !== undefined
        ? Math.min(0.99, rawProgress)
        : undefined
  const nextMaxProgress =
    bounded !== undefined ? Math.max(prevMaxProgress, bounded) : prevMaxProgress

  const stageId: AlignmentStageId | undefined =
    data.stageId ?? (data.status === 'queued' ? 'queued' : data.status === 'done' ? 'done' : undefined)

  return {
    nextMaxProgress,
    update: {
      ...(stageId ? { stageId } : {}),
      ...(data.stage ? { stage: data.stage } : {}),
      ...(bounded !== undefined ? { progress: nextMaxProgress } : {}),
      ...(data.detail ? { detail: data.detail } : {}),
      ...(typeof data.startedAt === 'number' && Number.isFinite(data.startedAt)
        ? { startedAt: data.startedAt }
        : {}),
      ...(typeof data.elapsedMs === 'number' && Number.isFinite(data.elapsedMs)
        ? { elapsedMs: Math.max(0, data.elapsedMs) }
        : {}),
      ...(typeof data.audioDurationSec === 'number' &&
      Number.isFinite(data.audioDurationSec) &&
      data.audioDurationSec > 0
        ? { audioDurationSec: data.audioDurationSec }
        : {}),
      ...(typeof data.queuePosition === 'number' &&
      Number.isInteger(data.queuePosition) &&
      data.queuePosition > 0
        ? { queuePosition: data.queuePosition }
        : {}),
    },
  }
}

type PollJobResult =
  | {
      status: 'done'
      cacheKey?: string
      baseSha256?: string
      alignment: AlignmentFile
      hasOverride: boolean
    }
  | { status: 'cancelled' }

async function pollJob(
  jobId: string,
  signal?: AbortSignal,
  onProgress?: (update: AlignmentProgressUpdate) => void,
  initialProgress = 0,
  clientId?: string
): Promise<PollJobResult> {
  let maxProgress = Math.max(0, Math.min(0.99, initialProgress))
  const clientQuery = clientId ? `?clientId=${encodeURIComponent(clientId)}` : ''
  while (true) {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }
    const res = await fetch(`/api/align/jobs/${encodeURIComponent(jobId)}${clientQuery}`, {
      cache: 'no-store',
      signal,
    })
    if (!res.ok) {
      throw new Error(`Alignment job poll failed (${res.status})`)
    }
    const data = (await res.json()) as AlignJobResponse
    if (data.status === 'cancelled') {
      return { status: 'cancelled' }
    }
    const { update, nextMaxProgress } = normalizeJobProgress(data, maxProgress)
    maxProgress = nextMaxProgress
    if (onProgress && Object.keys(update).length > 0) {
      onProgress(update)
    }
    if (data.status === 'done' && data.alignment) {
      return {
        status: 'done',
        cacheKey: data.cacheKey,
        baseSha256: data.baseSha256,
        alignment: data.alignment,
        hasOverride: Boolean(data.hasOverride),
      }
    }
    if (data.status === 'failed') {
      throw new Error(data.error || 'Automatic alignment failed')
    }
    await sleep(ALIGN_POLL_INTERVAL_MS, signal)
  }
}

export async function resolveAlignment(params: {
  musicXml: string
  audioFile: File
  label: string
  workId?: string
  movementId?: string
  repeatMode?: 'auto' | 'take' | 'skip'
  clientId?: string
  requestId?: string
  signal?: AbortSignal
  onJobId?: (jobId: string) => void
  onProgress?: (update: AlignmentProgressUpdate) => void
}): Promise<ResolveAlignmentResult> {
  const health = await checkAlignService()
  if (!health.available) {
    return { status: 'unavailable' }
  }
  if (params.audioFile.size > MAX_CLIENT_AUDIO_BYTES) {
    throw new Error('Audio file exceeds 512 MiB automatic alignment limit')
  }
  if (params.signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError')
  }

  const [scoreSha256, audioSha256] = await Promise.all([
    sha256Text(params.musicXml),
    sha256File(params.audioFile),
  ])
  if (params.signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError')
  }

  // 1. Check content-addressed cache first (zero audio upload on hit!)
  const cacheQuery = new URLSearchParams({
    scoreSha: scoreSha256,
    audioSha: audioSha256,
  })
  if (params.workId && params.movementId) {
    cacheQuery.set('workId', params.workId)
    cacheQuery.set('movementId', params.movementId)
  }
  if (params.repeatMode) {
    cacheQuery.set('repeatMode', params.repeatMode)
  }
  const cacheUrl = `/api/align/cache?${cacheQuery.toString()}`
  const cacheRes = await fetch(cacheUrl, { cache: 'no-store', signal: params.signal })
  if (cacheRes.ok) {
    const cached = (await cacheRes.json()) as {
      hit: boolean
      cacheKey: string
      alignment?: AlignmentFile
      hasOverride?: boolean
      activeJobId?: string | null
    }
    if (cached.hit && cached.alignment) {
      return {
        status: 'done',
        alignmentTarget: { kind: 'cache', cacheKey: cached.cacheKey },
        scoreSha256,
        audioSha256,
        alignment: cached.alignment,
        hasOverride: Boolean(cached.hasOverride),
        fromCache: true,
      }
    }
    if (cached.activeJobId) {
      params.onJobId?.(cached.activeJobId)
      const done = await pollJob(
        cached.activeJobId,
        params.signal,
        params.onProgress,
        0,
        params.clientId
      )
      if (done.status === 'cancelled') {
        return { status: 'cancelled' }
      }
      return {
        status: 'done',
        alignmentTarget: done.cacheKey ? { kind: 'cache', cacheKey: done.cacheKey } : undefined,
        scoreSha256,
        audioSha256,
        alignment: done.alignment,
        hasOverride: done.hasOverride,
        fromCache: false,
      }
    }
  }

  // 2. Cache miss -> upload score blob (deduped) and submit audio alignment job
  params.onProgress?.({
    stageId: 'uploading',
    stage: 'Uploading audio for automatic alignment…',
    progress: 0.01,
  })
  await ensureScoreUploaded(params.musicXml, scoreSha256)
  if (params.signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError')
  }

  const jobQuery = new URLSearchParams({
    scoreSha: scoreSha256,
    audioSha: audioSha256,
    fileName: params.audioFile.name,
    label: params.label,
  })
  if (params.workId && params.movementId) {
    jobQuery.set('workId', params.workId)
    jobQuery.set('movementId', params.movementId)
  }
  if (params.repeatMode) {
    jobQuery.set('repeatMode', params.repeatMode)
  }
  if (params.clientId) {
    jobQuery.set('clientId', params.clientId)
  }
  if (params.requestId) {
    jobQuery.set('requestId', params.requestId)
  }
  const jobRes = await fetch(`/api/align/jobs?${jobQuery.toString()}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: params.audioFile,
    signal: params.signal,
  })
  if (!jobRes.ok) {
    const errText = await jobRes.text().catch(() => jobRes.statusText)
    throw new Error(`Failed to start alignment job: ${errText}`)
  }

  const submitted = (await jobRes.json()) as AlignJobResponse & { cacheKey: string }

  if (submitted.status === 'cancelled') {
    return { status: 'cancelled' }
  }
  if (submitted.status === 'done' && submitted.alignment) {
    return {
      status: 'done',
      alignmentTarget: { kind: 'cache', cacheKey: submitted.cacheKey },
      scoreSha256,
      audioSha256,
      alignment: submitted.alignment,
      hasOverride: Boolean(submitted.hasOverride),
      fromCache: true,
    }
  }
  if (!submitted.jobId) {
    throw new Error(submitted.error || 'Missing jobId from alignment service')
  }
  if (params.signal?.aborted) {
    if (params.signal.reason === 'detach') {
      if (params.clientId) void detachAlignment(submitted.jobId, params.clientId)
    } else {
      void cancelAlignment(submitted.jobId, { clientId: params.clientId })
    }
    throw new DOMException('Aborted', 'AbortError')
  }
  params.onJobId?.(submitted.jobId)

  const initial = normalizeJobProgress(submitted, 0.01)
  if (params.onProgress && Object.keys(initial.update).length > 0) {
    params.onProgress(initial.update)
  }

  const done = await pollJob(
    submitted.jobId,
    params.signal,
    params.onProgress,
    initial.nextMaxProgress,
    params.clientId
  )
  if (done.status === 'cancelled') {
    return { status: 'cancelled' }
  }
  return {
    status: 'done',
    alignmentTarget: done.cacheKey ? { kind: 'cache', cacheKey: done.cacheKey } : undefined,
    scoreSha256,
    audioSha256,
    alignment: done.alignment,
    hasOverride: done.hasOverride,
    fromCache: false,
  }
}

/**
 * Align a work-bundled local audio file directly on disk (zero browser audio upload).
 * - `scoreSource: 'canonical'` -> work-directory owned (`movements/<mvt>/alignments/<stem>.json`), zero score upload.
 * - `scoreSource: 'imported'` -> cache-owned strictly (`pipeline/cache`), never writes into the work directory.
 */
export async function resolveWorkAudioAlignment(params: {
  workAudioRef: WorkAudioRef
  scoreSource: 'canonical' | 'imported'
  musicXml?: string
  audioSha256?: string
  label: string
  replaceExisting?: boolean
  repeatMode?: 'auto' | 'take' | 'skip'
  clientId?: string
  requestId?: string
  signal?: AbortSignal
  onJobId?: (jobId: string) => void
  onProgress?: (update: AlignmentProgressUpdate) => void
}): Promise<ResolveAlignmentResult> {
  const health = await checkAlignService()
  if (!health.available) {
    return { status: 'unavailable' }
  }
  if (params.signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError')
  }

  const scoreSha256 =
    params.scoreSource === 'imported' && params.musicXml
      ? await sha256Text(params.musicXml)
      : undefined
  if (params.signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError')
  }

  const postJob = () =>
    fetch('/api/align/jobs/work-audio', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        workId: params.workAudioRef.workId,
        movementId: params.workAudioRef.movementId,
        fileName: params.workAudioRef.fileName,
        scoreSource: params.scoreSource,
        ...(params.replaceExisting ? { replaceExisting: true } : {}),
        ...(scoreSha256 ? { scoreSha: scoreSha256 } : {}),
        label: params.label,
        ...(params.repeatMode ? { repeatMode: params.repeatMode } : {}),
        ...(params.clientId ? { clientId: params.clientId } : {}),
        ...(params.requestId ? { requestId: params.requestId } : {}),
      }),
      signal: params.signal,
    })

  let jobRes = await postJob()
  if (
    jobRes.status === 409 &&
    params.scoreSource === 'imported' &&
    params.musicXml &&
    scoreSha256
  ) {
    const body = (await jobRes.json().catch(() => null)) as { code?: string; error?: string } | null
    if (body?.code === 'SCORE_REQUIRED') {
      params.onProgress?.({
        stageId: 'starting',
        stage: 'Starting local audio alignment…',
        progress: 0.01,
      })
      await ensureScoreUploaded(params.musicXml, scoreSha256)
      if (params.signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError')
      }
      jobRes = await postJob()
    } else {
      throw new Error(body?.error || 'Local alignment conflict')
    }
  }

  if (!jobRes.ok) {
    const errText = await jobRes.text().catch(() => jobRes.statusText)
    throw new Error(`Failed to start local alignment job: ${errText}`)
  }

  const submitted = (await jobRes.json()) as AlignJobResponse
  const resolvedAudioSha = submitted.audioSha256 ?? params.audioSha256?.toLowerCase()

  const buildTarget = (
    cacheKey?: string,
    baseSha256?: string
  ): AlignmentTarget | undefined => {
    if (params.scoreSource === 'canonical' && baseSha256) {
      return { kind: 'work', ref: params.workAudioRef, baseSha256 }
    }
    if (params.scoreSource === 'imported' && cacheKey) {
      return { kind: 'cache', cacheKey }
    }
    return undefined
  }

  if (submitted.status === 'cancelled') {
    return { status: 'cancelled' }
  }
  if (submitted.status === 'done' && submitted.alignment) {
    return {
      status: 'done',
      alignmentTarget: buildTarget(submitted.cacheKey, submitted.baseSha256),
      scoreSha256,
      audioSha256: resolvedAudioSha,
      alignment: submitted.alignment,
      hasOverride: Boolean(submitted.hasOverride),
      fromCache: true,
    }
  }
  if (!submitted.jobId) {
    throw new Error(submitted.error || 'Missing jobId from alignment service')
  }
  if (params.signal?.aborted) {
    if (params.signal.reason === 'detach') {
      if (params.clientId) void detachAlignment(submitted.jobId, params.clientId)
    } else {
      void cancelAlignment(submitted.jobId, { clientId: params.clientId })
    }
    throw new DOMException('Aborted', 'AbortError')
  }
  params.onJobId?.(submitted.jobId)

  const initial = normalizeJobProgress(submitted, 0)
  if (params.onProgress && Object.keys(initial.update).length > 0) {
    params.onProgress(initial.update)
  }

  const done = await pollJob(
    submitted.jobId,
    params.signal,
    params.onProgress,
    initial.nextMaxProgress,
    params.clientId
  )
  if (done.status === 'cancelled') {
    return { status: 'cancelled' }
  }
  return {
    status: 'done',
    alignmentTarget: buildTarget(done.cacheKey, done.baseSha256),
    scoreSha256,
    audioSha256: resolvedAudioSha,
    alignment: done.alignment,
    hasOverride: done.hasOverride,
    fromCache: false,
  }
}

function workOverrideUrl(ref: WorkAudioRef): string {
  return `/api/works/${encodeURIComponent(ref.workId)}/movements/${encodeURIComponent(ref.movementId)}/recordings/${encodeURIComponent(ref.fileName)}/override`
}

export async function saveAlignmentOverride(
  target: AlignmentTarget,
  points: AlignmentPoint[],
  globalDelayMs: number,
  segments?: readonly MeasureSegment[] | null
): Promise<boolean> {
  if (target.kind === 'work') {
    try {
      const res = await fetch(workOverrideUrl(target.ref), {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'If-Match': target.baseSha256,
        },
        body: JSON.stringify({
          points,
          globalDelayMs,
          ...(segments !== undefined ? { segments } : {}),
        }),
      })
      return res.ok
    } catch {
      return false
    }
  }

  const health = await checkAlignService()
  if (!health.available) return false
  try {
    const res = await fetch('/api/align/override', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cacheKey: target.cacheKey,
        points,
        globalDelayMs,
        ...(segments !== undefined ? { segments } : {}),
      }),
    })
    return res.ok
  } catch {
    return false
  }
}

export async function resetAlignmentOverride(
  target: AlignmentTarget
): Promise<AlignmentFile | null> {
  if (target.kind === 'work') {
    try {
      const res = await fetch(workOverrideUrl(target.ref), {
        method: 'DELETE',
        headers: {
          'If-Match': target.baseSha256,
        },
      })
      if (!res.ok) return null
      const data = (await res.json()) as { alignment?: AlignmentFile | null }
      return data.alignment ?? null
    } catch {
      return null
    }
  }

  const health = await checkAlignService()
  if (!health.available) return null
  try {
    const res = await fetch(
      `/api/align/override?cacheKey=${encodeURIComponent(target.cacheKey)}`,
      { method: 'DELETE' }
    )
    if (!res.ok) return null
    const data = (await res.json()) as { alignment?: AlignmentFile | null }
    return data.alignment ?? null
  } catch {
    return null
  }
}
