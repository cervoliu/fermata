import fs from 'node:fs'
import type { ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import type { Plugin, ViteDevServer } from 'vite'
import { EXPORT_LIMITS, probeExportHealth } from './export/capabilities'
import { ExportJobManager } from './export/jobManager'
import { buildContentDisposition, resolveExportPaths, type ExportPaths } from './export/outputStore'
import { isValidSessionId } from './export/sessionStore'
import { validateExportRequest, validateRenderSessionSnapshot } from './export/validation'
import {
  createLocalSecurityContext,
  hasContentType,
  isAuthorizedLocalRequest,
  readTextBody,
  sendJson,
  setCsrfCookie,
  verifyCsrfRequest,
  verifyWorkerCapability,
} from './localRequest'
import { isSafeWorkAudioFileName, isSafeWorkId, resolveSafeWorkAudioFile } from './workPaths'

function pipeFileResponse(
  res: ServerResponse,
  filePath: string,
  headers: Record<string, string>,
  notFoundMessage: string
): void {
  const stream = fs.createReadStream(filePath)

  stream.once('open', () => {
    if (res.writableEnded || res.destroyed) {
      stream.destroy()
      return
    }
    res.statusCode = 200
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    for (const [k, v] of Object.entries(headers)) {
      res.setHeader(k, v)
    }
    stream.pipe(res)
  })

  stream.on('error', (err: NodeJS.ErrnoException) => {
    stream.destroy()
    if (!res.headersSent) {
      res.removeHeader('Content-Length')
      res.removeHeader('Content-Disposition')
      res.removeHeader('Content-Type')
      const status = err.code === 'ENOENT' ? 404 : 500
      sendJson(res, status, {
        error: status === 404 ? notFoundMessage : err.message || 'Failed to read file',
      })
      return
    }
    if (!res.destroyed) {
      res.destroy()
    }
  })

  res.once('close', () => {
    if (!stream.destroyed) {
      stream.destroy()
    }
  })
}

function normalizePosix(p: string): string {
  return p.split(path.sep).join('/')
}

function isPathInsideAnyRoot(candidatePath: string, protectedRoots: readonly string[]): boolean {
  const resolved = path.resolve(candidatePath)
  const candidates = [resolved]
  try {
    const real = fs.realpathSync(resolved)
    if (real !== resolved) candidates.push(real)
  } catch {
    // Also check realpath of parent directory when the target file does not exist yet
    try {
      const realParent = fs.realpathSync(path.dirname(resolved))
      const viaParent = path.join(realParent, path.basename(resolved))
      if (!candidates.includes(viaParent)) candidates.push(viaParent)
    } catch {
      // ignore
    }
  }
  const normalizedRoots: string[] = []
  for (const r of protectedRoots) {
    const rr = path.resolve(r)
    normalizedRoots.push(rr)
    try {
      const realRoot = fs.realpathSync(rr)
      if (realRoot !== rr) normalizedRoots.push(realRoot)
    } catch {
      // ignore
    }
  }
  for (const c of candidates) {
    for (const root of normalizedRoots) {
      if (c === root || c.startsWith(root + path.sep)) {
        return true
      }
    }
  }
  return false
}

export function isExportApiUrl(rawUrl: string): boolean {
  const rawPath = rawUrl.split(/[?#]/, 1)[0] ?? ''
  return rawPath === '/api/export' || rawPath.startsWith('/api/export/')
}

export function isRequestTargetingProtectedExportDir(
  rawUrl: string,
  webRoot: string,
  protectedRoots: readonly string[]
): boolean {
  if (protectedRoots.length === 0) return false
  const rawPath = rawUrl.split(/[?#]/, 1)[0] ?? ''
  let decodedRaw: string
  let normalizedPath: string
  try {
    decodedRaw = decodeURIComponent(rawPath)
    normalizedPath = decodeURIComponent(new URL(rawUrl, 'http://localhost').pathname)
  } catch {
    return false
  }

  for (const p of new Set([decodedRaw, normalizedPath])) {
    if (p.startsWith('/@fs/')) {
      const fsPath = p.slice('/@fs'.length)
      if (isPathInsideAnyRoot(fsPath, protectedRoots)) return true
      continue
    }
    const rel = p.replace(/^\/+/, '')
    if (!rel) continue
    if (
      isPathInsideAnyRoot(path.resolve(webRoot, rel), protectedRoots) ||
      isPathInsideAnyRoot(path.resolve(webRoot, '..', rel), protectedRoots)
    ) {
      return true
    }
  }
  return false
}

function registerProtectedExportDirs(
  server: ViteDevServer,
  paths: ExportPaths,
  protectedRoots: Set<string>
): void {
  const rawDirs = [paths.exportsDir, paths.stateDir]
  const deny = server.config.server.fs.deny
  for (const raw of rawDirs) {
    const resolved = path.resolve(raw)
    protectedRoots.add(resolved)
    try {
      protectedRoots.add(fs.realpathSync(resolved))
    } catch {
      // ignore
    }
    const posix = normalizePosix(resolved)
    for (const pattern of [posix, `${posix}/**`]) {
      if (!deny.includes(pattern)) {
        deny.push(pattern)
      }
    }
  }
}

export function resolveLoopbackOriginFromAddress(
  addr: string | AddressInfo | null | undefined,
  fallbackPort: number
): string {
  if (addr && typeof addr === 'object') {
    const port = addr.port
    const rawHost = addr.address
    if (rawHost === '::' || rawHost === '0.0.0.0' || !rawHost) {
      return `http://localhost:${port}`
    }
    if (rawHost.includes(':')) {
      return `http://[${rawHost}]:${port}`
    }
    return `http://${rawHost}:${port}`
  }
  return `http://localhost:${fallbackPort}`
}

export function fermataExportPlugin(): Plugin {
  return {
    name: 'fermata-video-export',
    configureServer(server) {
      const webRoot = server.config.root

      const getServerPort = (): number | null => {
        const addr = server.httpServer?.address()
        if (addr && typeof addr === 'object') {
          return (addr as AddressInfo).port
        }
        return server.config.server.port ?? 5173
      }

      const getServerOrigin = (): string =>
        resolveLoopbackOriginFromAddress(
          server.httpServer?.address(),
          server.config.server.port ?? 5173
        )

      const security = createLocalSecurityContext(getServerPort)

      let manager: ExportJobManager | null = null
      let managerInitError: string | null = null
      const protectedRoots = new Set<string>()
      try {
        registerProtectedExportDirs(server, resolveExportPaths(webRoot), protectedRoots)
      } catch {
        // Invalid export dir config is surfaced via /api/export/health
      }

      const ensureManager = (): ExportJobManager | null => {
        if (manager) return manager
        try {
          const next = new ExportJobManager({
            webRoot,
            security,
            getServerOrigin,
          })
          registerProtectedExportDirs(server, next.getPaths(), protectedRoots)
          manager = next
          managerInitError = null
          return manager
        } catch (err) {
          managerInitError = err instanceof Error ? err.message : String(err)
          return null
        }
      }

      // Initialize only AFTER Vite actually binds its HTTP port so a second failed startup
      // (EADDRINUSE on strictPort) never runs startup recovery against a live instance.
      server.httpServer?.once('listening', () => {
        ensureManager()
      })

      server.httpServer?.once('close', () => {
        manager?.shutdown()
      })

      server.middlewares.use((req, res, next) => {
        const rawUrl = req.url ?? ''
        if (!isExportApiUrl(rawUrl)) {
          if (
            protectedRoots.size > 0 &&
            isRequestTargetingProtectedExportDir(rawUrl, webRoot, Array.from(protectedRoots))
          ) {
            sendJson(res, 403, { error: 'Access to export storage directory is restricted' })
            return
          }
          next()
          return
        }

        const auth = isAuthorizedLocalRequest(req, security)
        if (!auth.ok) {
          sendJson(res, 403, { error: auth.reason })
          return
        }

        void (async () => {
          const url = new URL(rawUrl, 'http://localhost')
          const pathname = url.pathname
          const method = (req.method ?? 'GET').toUpperCase()

          // GET /api/export/health -> also mints/refreshes local HttpOnly CSRF cookie and retries manager init
          if (method === 'GET' && pathname === '/api/export/health') {
            const mgr = ensureManager()
            const { health } = await probeExportHealth(webRoot)
            if (!mgr && managerInitError) {
              health.available = false
              health.output.writable = false
              if (!health.problems.some((p) => p.code === 'OUTPUT_NOT_WRITABLE')) {
                health.problems.push({
                  code: 'OUTPUT_NOT_WRITABLE',
                  message: managerInitError,
                })
              }
            }
            setCsrfCookie(res, security)
            sendJson(res, 200, { ...health, csrfToken: security.csrfSecret })
            return
          }

          const activeManager = ensureManager()
          if (!activeManager) {
            sendJson(res, 503, {
              error: managerInitError ?? 'Export service storage is not available.',
            })
            return
          }

          // Worker-only capability-gated hydration endpoints
          if (method === 'GET' && pathname.startsWith('/api/export/render/')) {
            const rest = pathname.slice('/api/export/render/'.length)
            const isScore = rest.endsWith('/score')
            const sessionId = isScore ? rest.slice(0, -'/score'.length) : rest
            if (!isValidSessionId(sessionId)) {
              sendJson(res, 400, { error: 'Invalid sessionId' })
              return
            }
            const cap = verifyWorkerCapability(req, security, sessionId)
            if (!cap.ok) {
              sendJson(res, 403, { error: cap.reason })
              return
            }
            const rec = activeManager.sessions.get(sessionId)
            if (!rec) {
              sendJson(res, 404, { error: 'Render session not found' })
              return
            }
            if (isScore) {
              pipeFileResponse(
                res,
                rec.scorePath,
                {
                  'Content-Type': 'application/xml; charset=utf-8',
                  'Cache-Control': 'no-store',
                },
                'Render score missing'
              )
              return
            }
            sendJson(res, 200, rec.snapshot)
            return
          }

          // GET /api/export/jobs
          if (method === 'GET' && pathname === '/api/export/jobs') {
            sendJson(res, 200, { jobs: activeManager.listJobs() })
            return
          }

          // GET /api/export/jobs/:id/chapters
          if (method === 'GET' && pathname.startsWith('/api/export/jobs/') && pathname.endsWith('/chapters')) {
            const jobId = pathname.slice('/api/export/jobs/'.length, -'/chapters'.length)
            const resolved = activeManager.resolveChaptersDownloadPath(jobId)
            if (!resolved) {
              sendJson(res, 404, { error: 'Chapter list file not available' })
              return
            }
            let stat: fs.Stats
            try {
              stat = fs.statSync(resolved.filePath)
            } catch {
              sendJson(res, 404, { error: 'Chapter list file not available' })
              return
            }
            pipeFileResponse(
              res,
              resolved.filePath,
              {
                'Content-Type': 'text/plain; charset=utf-8',
                'Content-Length': String(stat.size),
                'Content-Disposition': buildContentDisposition(resolved.filename),
                'Cache-Control': 'no-store',
              },
              'Chapter list file not available'
            )
            return
          }

          // GET /api/export/jobs/:id/download
          if (method === 'GET' && pathname.startsWith('/api/export/jobs/') && pathname.endsWith('/download')) {
            const jobId = pathname.slice('/api/export/jobs/'.length, -'/download'.length)
            const resolved = activeManager.resolveDownloadPath(jobId)
            if (!resolved) {
              sendJson(res, 404, { error: 'Export artifact not available' })
              return
            }
            let stat: fs.Stats
            try {
              stat = fs.statSync(resolved.filePath)
            } catch {
              sendJson(res, 404, { error: 'Export artifact not available' })
              return
            }
            pipeFileResponse(
              res,
              resolved.filePath,
              {
                'Content-Type': 'video/mp4',
                'Content-Length': String(stat.size),
                'Content-Disposition': buildContentDisposition(resolved.filename),
                'Cache-Control': 'no-store',
              },
              'Export artifact not available'
            )
            return
          }

          // GET /api/export/jobs/:id
          if (method === 'GET' && pathname.startsWith('/api/export/jobs/')) {
            const jobId = pathname.slice('/api/export/jobs/'.length)
            const job = activeManager.getJob(jobId)
            if (!job) {
              sendJson(res, 404, { error: 'Export job not found' })
              return
            }
            sendJson(res, 200, job)
            return
          }

          // All mutating endpoints require local CSRF verification
          if (method === 'POST' || method === 'PUT' || method === 'DELETE') {
            const csrf = verifyCsrfRequest(req, security)
            if (!csrf.ok) {
              sendJson(res, 403, { error: csrf.reason })
              return
            }
          }

          // POST /api/export/sessions
          if (method === 'POST' && pathname === '/api/export/sessions') {
            if (!hasContentType(req, 'application/json')) {
              sendJson(res, 415, { error: 'Expected Content-Type: application/json' })
              return
            }
            const text = await readTextBody(req, EXPORT_LIMITS.maxSnapshotBytes)
            let parsed: unknown
            try {
              parsed = JSON.parse(text)
            } catch {
              sendJson(res, 400, { error: 'Malformed JSON body' })
              return
            }
            const valid = validateRenderSessionSnapshot(parsed)
            if (!valid.ok) {
              sendJson(res, 422, { error: valid.message })
              return
            }
            const rec = activeManager.sessions.create(valid.snapshot)
            sendJson(res, 201, { sessionId: rec.sessionId })
            return
          }

          // PUT /api/export/sessions/:id/score
          if (method === 'PUT' && pathname.startsWith('/api/export/sessions/') && pathname.endsWith('/score')) {
            if (!hasContentType(req, 'application/xml')) {
              sendJson(res, 415, { error: 'Expected Content-Type: application/xml' })
              return
            }
            const sessionId = pathname.slice('/api/export/sessions/'.length, -'/score'.length)
            const result = await activeManager.sessions.uploadScore(sessionId, req)
            if (!result.ok) {
              sendJson(res, result.status, { error: result.message })
              return
            }
            sendJson(res, 200, { ok: true })
            return
          }

          // PUT /api/export/sessions/:id/audio-ref (zero-upload CoW attach from FERMATA_WORKS_DIR audio/)
          if (method === 'PUT' && pathname.startsWith('/api/export/sessions/') && pathname.endsWith('/audio-ref')) {
            if (!hasContentType(req, 'application/json')) {
              sendJson(res, 415, { error: 'Expected Content-Type: application/json' })
              return
            }
            const sessionId = pathname.slice('/api/export/sessions/'.length, -'/audio-ref'.length)
            const text = await readTextBody(req, 16 * 1024)
            let parsed: unknown
            try {
              parsed = JSON.parse(text)
            } catch {
              sendJson(res, 400, { error: 'Malformed JSON body' })
              return
            }
            const body = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
            const workId = typeof body?.workId === 'string' ? body.workId : ''
            const movementId = typeof body?.movementId === 'string' ? body.movementId : ''
            const fileName = typeof body?.fileName === 'string' ? body.fileName : ''
            if (!isSafeWorkId(workId) || !isSafeWorkId(movementId) || !isSafeWorkAudioFileName(fileName)) {
              sendJson(res, 400, { error: 'Invalid work audio reference' })
              return
            }
            const safeAudioPath = resolveSafeWorkAudioFile(webRoot, workId, movementId, fileName)
            if (!safeAudioPath) {
              sendJson(res, 404, { error: 'Work audio file not found' })
              return
            }
            const result = activeManager.sessions.attachLocalAudio(sessionId, safeAudioPath)
            if (!result.ok) {
              sendJson(res, result.status, { error: result.message })
              return
            }
            sendJson(res, 200, { ok: true, bytes: result.bytes, sha256: result.sha256 })
            return
          }

          // PUT /api/export/sessions/:id/audio
          if (method === 'PUT' && pathname.startsWith('/api/export/sessions/') && pathname.endsWith('/audio')) {
            if (!hasContentType(req, 'application/octet-stream')) {
              sendJson(res, 415, { error: 'Expected Content-Type: application/octet-stream' })
              return
            }
            const sessionId = pathname.slice('/api/export/sessions/'.length, -'/audio'.length)
            const result = await activeManager.sessions.uploadAudio(sessionId, req)
            if (!result.ok) {
              sendJson(res, result.status, { error: result.message })
              return
            }
            sendJson(res, 200, { ok: true, bytes: result.bytes, sha256: result.sha256 })
            return
          }

          // DELETE /api/export/sessions/:id (unsealed only; sealed sessions are owned by JobManager)
          if (method === 'DELETE' && pathname.startsWith('/api/export/sessions/')) {
            const sessionId = pathname.slice('/api/export/sessions/'.length)
            const resDel = activeManager.sessions.deleteUnsealed(sessionId)
            if (!resDel.ok) {
              sendJson(res, resDel.status, { error: resDel.message })
              return
            }
            sendJson(res, 200, { ok: true })
            return
          }

          // POST /api/export/jobs
          if (method === 'POST' && pathname === '/api/export/jobs') {
            if (!hasContentType(req, 'application/json')) {
              sendJson(res, 415, { error: 'Expected Content-Type: application/json' })
              return
            }
            const text = await readTextBody(req, 64 * 1024)
            let parsed: unknown
            try {
              parsed = JSON.parse(text)
            } catch {
              sendJson(res, 400, { error: 'Malformed JSON body' })
              return
            }
            const valid = validateExportRequest(parsed)
            if (!valid.ok) {
              sendJson(res, 422, { error: valid.message })
              return
            }
            const resEnqueue = await activeManager.enqueue(valid.request)
            if (!resEnqueue.ok) {
              sendJson(res, resEnqueue.status, { error: resEnqueue.message })
              return
            }
            sendJson(res, resEnqueue.deduplicated ? 200 : 202, resEnqueue.job)
            return
          }

          // POST /api/export/jobs/:id/cancel
          if (method === 'POST' && pathname.startsWith('/api/export/jobs/') && pathname.endsWith('/cancel')) {
            const jobId = pathname.slice('/api/export/jobs/'.length, -'/cancel'.length)
            const resCancel = activeManager.cancel(jobId)
            if (!resCancel.ok) {
              sendJson(res, resCancel.status, { error: resCancel.message })
              return
            }
            sendJson(res, 200, resCancel.job)
            return
          }

          // POST /api/export/jobs/:id/resume
          if (method === 'POST' && pathname.startsWith('/api/export/jobs/') && pathname.endsWith('/resume')) {
            const jobId = pathname.slice('/api/export/jobs/'.length, -'/resume'.length)
            const resResume = await activeManager.resume(jobId)
            if (!resResume.ok) {
              sendJson(res, resResume.status, { error: resResume.message })
              return
            }
            sendJson(res, 202, resResume.job)
            return
          }

          // POST /api/export/jobs/:id/discard
          if (method === 'POST' && pathname.startsWith('/api/export/jobs/') && pathname.endsWith('/discard')) {
            const jobId = pathname.slice('/api/export/jobs/'.length, -'/discard'.length)
            const resDiscard = activeManager.discard(jobId)
            if (!resDiscard.ok) {
              sendJson(res, resDiscard.status, { error: resDiscard.message })
              return
            }
            sendJson(res, 200, resDiscard.job)
            return
          }

          sendJson(res, 404, { error: 'Unknown export API endpoint' })
        })().catch((err: unknown) => {
          const status = (err as { statusCode?: number }).statusCode ?? 500
          sendJson(res, status, {
            error: err instanceof Error ? err.message : String(err),
          })
        })
      })
    },
  }
}
