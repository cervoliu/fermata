import type {
  ExportEncoder,
  ExportFps,
  ExportHealth,
  ExportJob,
  ExportRequestV1,
  ExportResolution,
  ExportScope,
  RenderSessionSnapshotV1,
} from './contracts'

let cachedCsrfToken: string | null = null

async function readErrorMessage(res: Response, fallback: string): Promise<string> {
  try {
    const data = (await res.json()) as { error?: string }
    if (data?.error) return data.error
  } catch {
    // fallback to plain text
  }
  try {
    const text = await res.text()
    if (text.trim()) return text.trim()
  } catch {
    // ignore
  }
  return fallback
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

async function ensureCsrfToken(): Promise<string> {
  if (cachedCsrfToken) return cachedCsrfToken
  const health = await fetchExportHealth()
  if (!health?.csrfToken) {
    throw new Error('Local export service is unavailable.')
  }
  return health.csrfToken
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
  const token = await ensureCsrfToken()
  const res = await fetch(`/api/export/jobs/${encodeURIComponent(jobId)}/cancel`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'X-Fermata-Csrf': token,
    },
  })
  if (!res.ok) {
    throw new Error(await readErrorMessage(res, `Failed to cancel export job (${res.status})`))
  }
  return (await res.json()) as ExportJob
}

export type SubmitUploadStage = 'session' | 'score' | 'audio' | 'starting'

export interface SubmitExportParams {
  snapshot: RenderSessionSnapshotV1
  displayXml: string
  audioFile?: File
  resolution: ExportResolution
  fps: ExportFps
  encoder: ExportEncoder
  scope: ExportScope
  filenameLabel?: string
  onUploadStage?: (stage: SubmitUploadStage) => void
  signal?: AbortSignal
}

export async function submitExportJob(params: SubmitExportParams): Promise<ExportJob> {
  const token = await ensureCsrfToken()
  let sessionId: string | null = null

  try {
    params.onUploadStage?.('session')
    const sessionRes = await fetch('/api/export/sessions', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Fermata-Csrf': token,
      },
      body: JSON.stringify(params.snapshot),
      signal: params.signal,
    })
    if (!sessionRes.ok) {
      throw new Error(await readErrorMessage(sessionRes, `Failed to create render session (${sessionRes.status})`))
    }
    const created = (await sessionRes.json()) as { sessionId: string }
    sessionId = created.sessionId

    params.onUploadStage?.('score')
    const scoreRes = await fetch(`/api/export/sessions/${encodeURIComponent(sessionId)}/score`, {
      method: 'PUT',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/xml; charset=utf-8',
        'X-Fermata-Csrf': token,
      },
      body: params.displayXml,
      signal: params.signal,
    })
    if (!scoreRes.ok) {
      throw new Error(await readErrorMessage(scoreRes, `Failed to upload display score (${scoreRes.status})`))
    }

    if (params.audioFile && params.snapshot.recording.audioKind === 'uploaded') {
      params.onUploadStage?.('audio')
      const audioRes = await fetch(`/api/export/sessions/${encodeURIComponent(sessionId)}/audio`, {
        method: 'PUT',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Fermata-Csrf': token,
        },
        body: params.audioFile,
        signal: params.signal,
      })
      if (!audioRes.ok) {
        throw new Error(await readErrorMessage(audioRes, `Failed to upload audio (${audioRes.status})`))
      }
    }

    params.onUploadStage?.('starting')
    const idempotencyKey =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `exp-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`

    const reqBody: ExportRequestV1 = {
      schemaVersion: 1,
      sessionId,
      resolution: params.resolution,
      fps: params.fps,
      encoder: params.encoder,
      scope: params.scope,
      filenameLabel: params.filenameLabel,
      idempotencyKey,
    }

    const jobRes = await fetch('/api/export/jobs', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Fermata-Csrf': token,
      },
      body: JSON.stringify(reqBody),
      signal: params.signal,
    })
    if (!jobRes.ok) {
      throw new Error(await readErrorMessage(jobRes, `Failed to queue export job (${jobRes.status})`))
    }
    return (await jobRes.json()) as ExportJob
  } catch (err) {
    if (sessionId) {
      void fetch(`/api/export/sessions/${encodeURIComponent(sessionId)}`, {
        method: 'DELETE',
        credentials: 'same-origin',
        headers: { 'X-Fermata-Csrf': token },
      }).catch(() => {})
    }
    throw err
  }
}
