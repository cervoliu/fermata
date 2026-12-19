import type { WorkAudioRef } from '../core/types'
import {
  EXPORT_SCHEMA_VERSION,
  type ExportEncoder,
  type ExportFps,
  type ExportHealth,
  type ExportJob,
  type ExportRequest,
  type ExportResolution,
  type ExportScope,
  type RenderSessionSnapshot,
  type WorkExportMemberTarget,
} from './contracts'

let cachedCsrfToken: string | null = null

export function resetCachedCsrfTokenForTests(): void {
  cachedCsrfToken = null
}

function parseErrorText(raw: string, fallback: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return fallback
  try {
    const data = JSON.parse(trimmed) as { error?: unknown }
    if (typeof data?.error === 'string' && data.error.trim()) {
      return data.error.trim()
    }
  } catch {
    // Plain text error body
  }
  return trimmed
}

export async function readErrorMessage(res: Response, fallback: string): Promise<string> {
  try {
    const raw = await res.text()
    return parseErrorText(raw, fallback)
  } catch {
    return fallback
  }
}

export async function fetchExportHealth(): Promise<ExportHealth | null> {
  try {
    const res = await fetch('/api/export/health', {
      cache: 'no-store',
      credentials: 'same-origin',
    })
    if (!res.ok) return null
    const data = (await res.json()) as ExportHealth
    if (data.csrfToken) {
      cachedCsrfToken = data.csrfToken
    }
    return data
  } catch {
    return null
  }
}

async function ensureCsrfToken(forceRefresh = false): Promise<string> {
  if (!forceRefresh && cachedCsrfToken) return cachedCsrfToken
  cachedCsrfToken = null
  const health = await fetchExportHealth()
  if (!health?.csrfToken) {
    throw new Error('Local export service is unavailable.')
  }
  return health.csrfToken
}

async function fetchMutatingWithCsrfRetry(
  doFetch: (csrfToken: string) => Promise<Response>,
  fallbackError: (status: number) => string
): Promise<{ res: Response; token: string }> {
  let token = await ensureCsrfToken(false)
  let res = await doFetch(token)
  if (res.ok) {
    return { res, token }
  }

  const firstRaw = await res.text().catch(() => '')
  const firstMsg = parseErrorText(firstRaw, fallbackError(res.status))
  if (res.status === 403 && /csrf/i.test(firstMsg)) {
    token = await ensureCsrfToken(true)
    res = await doFetch(token)
    if (res.ok) {
      return { res, token }
    }
    throw new Error(await readErrorMessage(res, fallbackError(res.status)))
  }

  throw new Error(firstMsg)
}

export async function listExportJobs(): Promise<ExportJob[] | null> {
  try {
    const res = await fetch('/api/export/jobs', {
      cache: 'no-store',
      credentials: 'same-origin',
    })
    if (!res.ok) return null
    const data = (await res.json()) as { jobs?: ExportJob[] }
    return Array.isArray(data.jobs) ? data.jobs : null
  } catch {
    return null
  }
}

export async function cancelExportJob(jobId: string): Promise<ExportJob> {
  const { res } = await fetchMutatingWithCsrfRetry(
    (token) =>
      fetch(`/api/export/jobs/${encodeURIComponent(jobId)}/cancel`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'X-Fermata-Csrf': token,
        },
      }),
    (status) => `Failed to cancel export job (${status})`
  )
  return (await res.json()) as ExportJob
}

export async function resumeExportJob(jobId: string): Promise<ExportJob> {
  const { res } = await fetchMutatingWithCsrfRetry(
    (token) =>
      fetch(`/api/export/jobs/${encodeURIComponent(jobId)}/resume`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'X-Fermata-Csrf': token,
        },
      }),
    (status) => `Failed to resume export job (${status})`
  )
  return (await res.json()) as ExportJob
}

export async function discardExportJob(jobId: string): Promise<ExportJob> {
  const { res } = await fetchMutatingWithCsrfRetry(
    (token) =>
      fetch(`/api/export/jobs/${encodeURIComponent(jobId)}/discard`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'X-Fermata-Csrf': token,
        },
      }),
    (status) => `Failed to discard export job (${status})`
  )
  return (await res.json()) as ExportJob
}

export type SubmitUploadStage = 'session' | 'score' | 'audio' | 'starting'

export interface UploadRenderSessionParams {
  snapshot: RenderSessionSnapshot
  displayXml: string
  audioFile?: File
  workAudioRef?: WorkAudioRef
  onUploadStage?: (stage: Exclude<SubmitUploadStage, 'starting'>) => void
  signal?: AbortSignal
}

export async function deleteUnsealedSession(sessionId: string, token?: string): Promise<void> {
  try {
    const csrf = token ?? (await ensureCsrfToken())
    await fetch(`/api/export/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
      credentials: 'same-origin',
      headers: { 'X-Fermata-Csrf': csrf },
    })
  } catch {
    // best-effort cleanup
  }
}

export async function uploadRenderSession(
  params: UploadRenderSessionParams
): Promise<{ sessionId: string; token: string }> {
  let token = await ensureCsrfToken()
  let sessionId: string | null = null

  try {
    params.onUploadStage?.('session')
    const sessionAttempt = await fetchMutatingWithCsrfRetry(
      (csrf) =>
        fetch('/api/export/sessions', {
          method: 'POST',
          credentials: 'same-origin',
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'X-Fermata-Csrf': csrf,
          },
          body: JSON.stringify(params.snapshot),
          signal: params.signal,
        }),
      (status) => `Failed to create render session (${status})`
    )
    token = sessionAttempt.token
    const created = (await sessionAttempt.res.json()) as { sessionId: string }
    sessionId = created.sessionId

    params.onUploadStage?.('score')
    const scoreAttempt = await fetchMutatingWithCsrfRetry(
      (csrf) =>
        fetch(`/api/export/sessions/${encodeURIComponent(sessionId!)}/score`, {
          method: 'PUT',
          credentials: 'same-origin',
          headers: {
            'Content-Type': 'application/xml; charset=utf-8',
            'X-Fermata-Csrf': csrf,
          },
          body: params.displayXml,
          signal: params.signal,
        }),
      (status) => `Failed to upload display score (${status})`
    )
    token = scoreAttempt.token

    if (params.snapshot.recording.audio.kind === 'uploaded') {
      if (params.workAudioRef) {
        params.onUploadStage?.('audio')
        const refAttempt = await fetchMutatingWithCsrfRetry(
          (csrf) =>
            fetch(`/api/export/sessions/${encodeURIComponent(sessionId!)}/audio-ref`, {
              method: 'PUT',
              credentials: 'same-origin',
              headers: {
                'Content-Type': 'application/json; charset=utf-8',
                'X-Fermata-Csrf': csrf,
              },
              body: JSON.stringify(params.workAudioRef),
              signal: params.signal,
            }),
          (status) => `Failed to attach local work audio (${status})`
        )
        token = refAttempt.token
      } else if (params.audioFile) {
        params.onUploadStage?.('audio')
        const audioAttempt = await fetchMutatingWithCsrfRetry(
          (csrf) =>
            fetch(`/api/export/sessions/${encodeURIComponent(sessionId!)}/audio`, {
              method: 'PUT',
              credentials: 'same-origin',
              headers: {
                'Content-Type': 'application/octet-stream',
                'X-Fermata-Csrf': csrf,
              },
              body: params.audioFile,
              signal: params.signal,
            }),
          (status) => `Failed to upload audio (${status})`
        )
        token = audioAttempt.token
      }
    }

    return { sessionId, token }
  } catch (err) {
    if (sessionId) {
      await deleteUnsealedSession(sessionId, token)
    }
    throw err
  }
}

export async function enqueueExportJob(
  reqBody: ExportRequest,
  signal?: AbortSignal
): Promise<ExportJob> {
  const jobAttempt = await fetchMutatingWithCsrfRetry(
    (csrf) =>
      fetch('/api/export/jobs', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'X-Fermata-Csrf': csrf,
        },
        body: JSON.stringify(reqBody),
        signal,
      }),
    (status) => `Failed to queue export job (${status})`
  )
  return (await jobAttempt.res.json()) as ExportJob
}

function makeIdempotencyKey(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `exp-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

export interface SubmitExportParams {
  snapshot: RenderSessionSnapshot
  displayXml: string
  audioFile?: File
  workAudioRef?: WorkAudioRef
  resolution: ExportResolution
  supersample?: boolean
  fps: ExportFps
  encoder: ExportEncoder
  scope: ExportScope
  filenameLabel?: string
  workers?: number
  onUploadStage?: (stage: SubmitUploadStage) => void
  signal?: AbortSignal
}

export async function submitExportJob(params: SubmitExportParams): Promise<ExportJob> {
  const { sessionId, token } = await uploadRenderSession({
    snapshot: params.snapshot,
    displayXml: params.displayXml,
    audioFile: params.audioFile,
    workAudioRef: params.workAudioRef,
    onUploadStage: params.onUploadStage,
    signal: params.signal,
  })

  try {
    params.onUploadStage?.('starting')
    const reqBody: ExportRequest = {
      schemaVersion: EXPORT_SCHEMA_VERSION,
      target: {
        kind: 'movement',
        sessionId,
        scope: params.scope,
      },
      resolution: params.resolution,
      ...(params.supersample ? { supersample: true } : {}),
      fps: params.fps,
      encoder: params.encoder,
      filenameLabel: params.filenameLabel,
      idempotencyKey: makeIdempotencyKey(),
      ...(params.workers !== undefined ? { workers: params.workers } : {}),
    }
    return await enqueueExportJob(reqBody, params.signal)
  } catch (err) {
    await deleteUnsealedSession(sessionId, token)
    throw err
  }
}

export interface SubmitWorkExportParams {
  workId: string
  workTitle?: string
  artist?: string
  movements: WorkExportMemberTarget[]
  resolution: ExportResolution
  supersample?: boolean
  fps: ExportFps
  encoder: ExportEncoder
  filenameLabel?: string
  workers?: number
  onUploadStage?: (stage: SubmitUploadStage) => void
  signal?: AbortSignal
}

export async function submitWorkExportJob(params: SubmitWorkExportParams): Promise<ExportJob> {
  params.onUploadStage?.('starting')
  const reqBody: ExportRequest = {
    schemaVersion: EXPORT_SCHEMA_VERSION,
    target: {
      kind: 'work',
      workId: params.workId,
      ...(params.workTitle ? { workTitle: params.workTitle } : {}),
      ...(params.artist ? { artist: params.artist } : {}),
      movements: params.movements,
    },
    resolution: params.resolution,
    ...(params.supersample ? { supersample: true } : {}),
    fps: params.fps,
    encoder: params.encoder,
    filenameLabel: params.filenameLabel,
    idempotencyKey: makeIdempotencyKey(),
    ...(params.workers !== undefined ? { workers: params.workers } : {}),
  }
  return enqueueExportJob(reqBody, params.signal)
}
