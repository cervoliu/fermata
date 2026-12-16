import fs from 'node:fs'
import type { AddressInfo } from 'node:net'
import type { Plugin } from 'vite'
import { EXPORT_LIMITS, probeExportHealth } from './export/capabilities'
import { ExportJobManager } from './export/jobManager'
import { buildContentDisposition } from './export/outputStore'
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

      const ensureManager = (): ExportJobManager | null => {
        if (manager) return manager
        try {
          manager = new ExportJobManager({
            webRoot,
            security,
            getServerOrigin,
          })
          managerInitError = null
          return manager
        } catch (err) {
          managerInitError = err instanceof Error ? err.message : String(err)
          return null
        }
      }

      // Attempt eager init safely so invalid FERMATA_EXPORTS_DIR never prevents Vite from starting
      ensureManager()

      server.httpServer?.once('close', () => {
        manager?.shutdown()
      })

      server.middlewares.use((req, res, next) => {
        const rawUrl = req.url ?? ''
        if (!rawUrl.startsWith('/api/export')) {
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
            const { health } = probeExportHealth(webRoot)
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
              if (!fs.existsSync(rec.scorePath)) {
                sendJson(res, 404, { error: 'Render score missing' })
                return
              }
              res.statusCode = 200
              res.setHeader('Content-Type', 'application/xml; charset=utf-8')
              res.setHeader('Cache-Control', 'no-store')
              fs.createReadStream(rec.scorePath).pipe(res)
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

          // GET /api/export/jobs/:id/download
          if (method === 'GET' && pathname.startsWith('/api/export/jobs/') && pathname.endsWith('/download')) {
            const jobId = pathname.slice('/api/export/jobs/'.length, -'/download'.length)
            const resolved = activeManager.resolveDownloadPath(jobId)
            if (!resolved) {
              sendJson(res, 404, { error: 'Export artifact not available' })
              return
            }
            const stat = fs.statSync(resolved.filePath)
            res.statusCode = 200
            res.setHeader('Content-Type', 'video/mp4')
            res.setHeader('Content-Length', String(stat.size))
            res.setHeader('Content-Disposition', buildContentDisposition(resolved.filename))
            res.setHeader('Cache-Control', 'no-store')
            fs.createReadStream(resolved.filePath).pipe(res)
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
            const resEnqueue = activeManager.enqueue(valid.request)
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
