import fs from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import type { Plugin } from 'vite'
import {
  discoverMovementRecordings,
  resetWorkAlignmentOverride,
  saveWorkAlignmentOverride,
} from './workAlignment'
import {
  classifyWorkRelativePath,
  extractWorkPathFromRequestPathname,
  isSafeWorkAudioFileName,
  isSafeWorkId,
  resolveExternalWorksDir,
  resolveSafeExternalWorkFile,
  resolveSafeWorkAssetFile,
  resolveSafeWorkAudioFile,
  resolveWorkDir,
  WORK_ASSET_MIME_TYPES,
  WORK_AUDIO_MIME_TYPES,
} from './workPaths'

export {
  classifyWorkRelativePath,
  extractWorkPathFromRequestPathname,
  isSafeWorkAudioFileName,
  isSafeWorkId,
  resolveExternalWorksDir,
  resolveSafeExternalWorkFile,
  resolveSafeWorkAssetFile,
  resolveSafeWorkAudioFile,
  resolveWorkDir,
  WORK_ASSET_MIME_TYPES,
  WORK_AUDIO_MIME_TYPES,
}

const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const LOCAL_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i
const MAX_OVERRIDE_BODY_BYTES = 4 * 1024 * 1024

export interface WorkCatalogEntry {
  workId: string
  title: string
  composer: string
  baseUrl: string
  source: 'external' | 'bundled'
  movements: Array<{
    id: string
    index: number
    title: string
  }>
}

export function listWorksCatalog(webRoot: string): {
  externalWorksDir: string | null
  works: WorkCatalogEntry[]
} {
  const externalDir = resolveExternalWorksDir(webRoot)
  const bundledRoots = [
    path.resolve(webRoot, 'dist', 'works'),
    path.resolve(webRoot, 'public', 'works'),
  ]
  const byId = new Map<string, WorkCatalogEntry>()
  for (const root of bundledRoots) {
    for (const item of scanWorksRoot(root, 'bundled')) {
      byId.set(item.workId, item)
    }
  }
  if (externalDir) {
    for (const item of scanWorksRoot(externalDir, 'external')) {
      byId.set(item.workId, item)
    }
  }
  const works = Array.from(byId.values()).sort((a, b) => a.workId.localeCompare(b.workId))
  return { externalWorksDir: externalDir, works }
}

function scanWorksRoot(root: string, source: 'external' | 'bundled'): WorkCatalogEntry[] {
  if (!fs.existsSync(root)) return []
  const items: WorkCatalogEntry[] = []
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return []
  }
  for (const ent of entries) {
    if (!ent.isDirectory() || !isSafeWorkId(ent.name)) continue
    const manifestPath = path.join(root, ent.name, 'work.json')
    if (!fs.existsSync(manifestPath)) continue
    try {
      const m = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as {
        workId?: string
        title?: string
        composer?: string
        movements?: Array<{ id?: string; index?: number; title?: string }>
      }
      const workId = m.workId || ent.name
      const movements = (m.movements ?? [])
        .filter((mv): mv is { id: string; index?: number; title?: string } => Boolean(mv.id))
        .map((mv, idx) => ({
          id: mv.id,
          index: mv.index ?? idx + 1,
          title: mv.title ?? mv.id,
        }))
      if (movements.length === 0) continue
      items.push({
        workId,
        title: m.title ?? workId,
        composer: m.composer ?? '',
        baseUrl: `/works/${ent.name}`,
        source,
        movements,
      })
    } catch {
      // skip malformed work.json
    }
  }
  return items
}

function isLocalRequest(req: IncomingMessage): boolean {
  const remote = req.socket?.remoteAddress ?? ''
  if (remote && !LOOPBACK_ADDRS.has(remote)) return false
  const host = req.headers.host ?? ''
  if (!LOCAL_HOST_RE.test(host)) return false
  const origin = req.headers.origin
  if (origin !== undefined) {
    if (origin !== `http://${host}` && origin !== `https://${host}`) {
      return false
    }
  }
  return true
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(JSON.stringify(body))
}

function readTextBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > maxBytes) {
        req.destroy()
        reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')))
    req.on('error', reject)
  })
}

function parseIfMatchHeader(req: IncomingMessage): string {
  const raw = req.headers['if-match']
  if (typeof raw !== 'string') return ''
  return raw.trim().replace(/^W\//i, '').replace(/^"(.*)"$/, '$1').trim()
}

function parseSingleByteRange(
  rangeHeader: string,
  fileSize: number
): { ok: true; start: number; end: number } | { ok: false; unsatisfiable: boolean } {
  const trimmed = rangeHeader.trim()
  if (!trimmed.startsWith('bytes=')) return { ok: false, unsatisfiable: false }
  const spec = trimmed.slice('bytes='.length).trim()
  if (spec.includes(',')) return { ok: false, unsatisfiable: false }
  const dashIdx = spec.indexOf('-')
  if (dashIdx < 0) return { ok: false, unsatisfiable: true }

  const startStr = spec.slice(0, dashIdx).trim()
  const endStr = spec.slice(dashIdx + 1).trim()
  if (fileSize <= 0) return { ok: false, unsatisfiable: true }

  if (startStr === '') {
    if (!/^\d+$/.test(endStr)) return { ok: false, unsatisfiable: true }
    const suffix = Number.parseInt(endStr, 10)
    if (!Number.isFinite(suffix) || suffix <= 0) return { ok: false, unsatisfiable: true }
    return { ok: true, start: Math.max(0, fileSize - suffix), end: fileSize - 1 }
  }

  if (!/^\d+$/.test(startStr)) return { ok: false, unsatisfiable: true }
  const start = Number.parseInt(startStr, 10)
  if (!Number.isFinite(start) || start >= fileSize) {
    return { ok: false, unsatisfiable: true }
  }
  if (endStr === '') {
    return { ok: true, start, end: fileSize - 1 }
  }
  if (!/^\d+$/.test(endStr)) return { ok: false, unsatisfiable: true }
  const requestedEnd = Number.parseInt(endStr, 10)
  if (!Number.isFinite(requestedEnd) || requestedEnd < start) {
    return { ok: false, unsatisfiable: true }
  }
  return { ok: true, start, end: Math.min(fileSize - 1, requestedEnd) }
}

export function serveWorkFileWithRange(
  req: IncomingMessage,
  res: ServerResponse,
  safeTarget: string,
  method: string
): void {
  let stat: fs.Stats
  try {
    stat = fs.statSync(safeTarget)
  } catch {
    res.statusCode = 404
    res.end('Not found')
    return
  }

  const ext = path.extname(safeTarget).toLowerCase()
  const fileSize = stat.size
  res.setHeader('Content-Type', WORK_ASSET_MIME_TYPES[ext] ?? 'application/octet-stream')
  res.setHeader('Accept-Ranges', 'bytes')
  res.setHeader('Cache-Control', 'no-store')

  const rawRange = typeof req.headers.range === 'string' ? req.headers.range : undefined
  let start = 0
  let end = fileSize > 0 ? fileSize - 1 : 0
  let isPartial = false

  if (rawRange) {
    const parsed = parseSingleByteRange(rawRange, fileSize)
    if (parsed.ok) {
      start = parsed.start
      end = parsed.end
      isPartial = true
    } else if (parsed.unsatisfiable) {
      res.statusCode = 416
      res.setHeader('Content-Range', `bytes */${fileSize}`)
      res.end()
      return
    }
  }

  const contentLength = fileSize === 0 ? 0 : end - start + 1
  if (isPartial) {
    res.statusCode = 206
    res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`)
  } else {
    res.statusCode = 200
  }
  res.setHeader('Content-Length', String(contentLength))

  if (method === 'HEAD' || contentLength === 0) {
    res.end()
    return
  }

  const stream = fs.createReadStream(safeTarget, isPartial ? { start, end } : undefined)
  stream.on('error', () => {
    stream.destroy()
    if (!res.headersSent) {
      res.statusCode = 500
      res.end('Failed to read file')
    } else if (!res.destroyed) {
      res.destroy()
    }
  })
  res.once('close', () => {
    if (!stream.destroyed) {
      stream.destroy()
    }
  })
  stream.pipe(res)
}

function checkBundledAliasConfinement(
  rootDir: string,
  relPath: string,
  req: IncomingMessage
): { allowed: true } | { allowed: false; status: number; message: string } {
  const slashIdx = relPath.indexOf('/')
  const workId = slashIdx >= 0 ? relPath.slice(0, slashIdx) : relPath
  const relInsideWork = slashIdx >= 0 ? relPath.slice(slashIdx + 1) : ''
  const rawClass = classifyWorkRelativePath(relInsideWork)
  if (rawClass === 'forbidden') return { allowed: false, status: 403, message: 'Forbidden' }
  if (rawClass === 'private-audio' && !isLocalRequest(req)) {
    return { allowed: false, status: 403, message: 'Local access only' }
  }
  if (!isSafeWorkId(workId)) return { allowed: false, status: 403, message: 'Forbidden' }

  const workRoot = path.resolve(rootDir, workId)
  const target = path.resolve(rootDir, relPath)
  try {
    const realWorkRoot = fs.realpathSync(workRoot)
    if (fs.existsSync(target)) {
      const lstat = fs.lstatSync(target)
      if (lstat.isSymbolicLink()) return { allowed: false, status: 403, message: 'Forbidden' }
      const realTarget = fs.realpathSync(target)
      if (!realTarget.startsWith(realWorkRoot + path.sep)) {
        return { allowed: false, status: 403, message: 'Forbidden' }
      }
      const canonicalClass = classifyWorkRelativePath(path.relative(realWorkRoot, realTarget))
      if (canonicalClass === 'forbidden') {
        return { allowed: false, status: 403, message: 'Forbidden' }
      }
      if (canonicalClass === 'private-audio' && !isLocalRequest(req)) {
        return { allowed: false, status: 403, message: 'Local access only' }
      }
    }
  } catch {
    // Non-existent path will 404 downstream
  }
  return { allowed: true }
}

export function fermataWorksPlugin(): Plugin {
  return {
    name: 'fermata-external-works',
    configureServer(server) {
      const webRoot = server.config.root

      server.middlewares.use((req, res, next) => {
        const rawUrl = req.url ?? ''
        const method = (req.method ?? 'GET').toUpperCase()
        const rawPathPart = rawUrl.split(/[?#]/, 1)[0] ?? '/'
        // Reject scheme-relative targets (e.g. //works/...) so authority parsing cannot bypass guards
        if (rawPathPart.startsWith('//')) {
          res.statusCode = 400
          res.end('Bad Request')
          return
        }
        const url = new URL(rawUrl, 'http://localhost')

        let pathname: string
        try {
          pathname = decodeURIComponent(rawPathPart).replace(/\\/g, '/').replace(/\/{2,}/g, '/')
        } catch {
          res.statusCode = 400
          res.end('Bad Request')
          return
        }

        // Enforce private-asset boundary BEFORE method dispatch so non-GET/HEAD requests
        // or bundled aliases cannot bypass middleware into Vite's static handler.
        const workReq = extractWorkPathFromRequestPathname(rawPathPart, webRoot)
        if (workReq) {
          const relPath = workReq.relPath
          const slashIdx = relPath.indexOf('/')
          const firstSeg = slashIdx >= 0 ? relPath.slice(0, slashIdx) : relPath
          const relInsideWork = slashIdx >= 0 ? relPath.slice(slashIdx + 1) : ''

          const rawClass = classifyWorkRelativePath(relInsideWork)
          if (rawClass === 'forbidden') {
            res.statusCode = 403
            res.end('Forbidden')
            return
          }
          if (rawClass === 'private-audio' && !isLocalRequest(req)) {
            res.statusCode = 403
            res.end('Local access only')
            return
          }
          if (method !== 'GET' && method !== 'HEAD') {
            res.statusCode = 405
            res.end('Method Not Allowed')
            return
          }

          if (workReq.kind === 'bundled-alias') {
            if (workReq.rootDir) {
              const check = checkBundledAliasConfinement(workReq.rootDir, relPath, req)
              if (!check.allowed) {
                res.statusCode = check.status
                res.end(check.message)
                return
              }
            }
            next()
            return
          }

          const externalDir = resolveExternalWorksDir(webRoot)
          if (!externalDir) {
            // Validate bundled public/works path against symlink escapes before Vite fallthrough
            const bundledCheck = checkBundledAliasConfinement(
              path.resolve(webRoot, 'public', 'works'),
              relPath,
              req
            )
            if (!bundledCheck.allowed) {
              res.statusCode = bundledCheck.status
              res.end(bundledCheck.message)
              return
            }
            next()
            return
          }
          if (!firstSeg || !isSafeWorkId(firstSeg)) {
            next()
            return
          }
          const workRoot = path.resolve(externalDir, firstSeg)
          if (!workRoot.startsWith(externalDir + path.sep) || !fs.existsSync(workRoot)) {
            const bundledCheck = checkBundledAliasConfinement(
              path.resolve(webRoot, 'public', 'works'),
              relPath,
              req
            )
            if (!bundledCheck.allowed) {
              res.statusCode = bundledCheck.status
              res.end(bundledCheck.message)
              return
            }
            next()
            return
          }
          const safeTarget = resolveSafeExternalWorkFile(externalDir, relPath)
          if (!safeTarget) {
            res.statusCode = 404
            res.end('Not found')
            return
          }
          const realWorkRoot = fs.realpathSync(workRoot)
          const canonicalClass = classifyWorkRelativePath(path.relative(realWorkRoot, safeTarget))
          if (canonicalClass === 'forbidden') {
            res.statusCode = 403
            res.end('Forbidden')
            return
          }
          if (canonicalClass === 'private-audio' && !isLocalRequest(req)) {
            res.statusCode = 403
            res.end('Local access only')
            return
          }
          serveWorkFileWithRange(req, res, safeTarget, method)
          return
        }

        // PUT / DELETE /api/works/:workId/movements/:movementId/recordings/:fileName/override
        const overrideMatch = pathname.match(
          /^\/api\/works\/([^/]+)\/movements\/([^/]+)\/recordings\/([^/]+)\/override$/
        )
        if (overrideMatch) {
          if (!isLocalRequest(req)) {
            sendJson(res, 403, { error: 'Local access only' })
            return
          }
          const [, workId, movementId, fileName] = overrideMatch
          if (!isSafeWorkId(workId) || !isSafeWorkId(movementId) || !isSafeWorkAudioFileName(fileName)) {
            sendJson(res, 400, { error: 'Invalid work recording reference' })
            return
          }
          const ref = { workId, movementId, fileName }

          if (method === 'PUT') {
            const ct = (req.headers['content-type'] ?? '').toLowerCase()
            if (!ct.startsWith('application/json')) {
              sendJson(res, 415, { error: 'Expected Content-Type: application/json' })
              return
            }
            void (async () => {
              const text = await readTextBody(req, MAX_OVERRIDE_BODY_BYTES)
              let parsed: unknown
              try {
                parsed = JSON.parse(text)
              } catch {
                sendJson(res, 400, { error: 'Malformed JSON body' })
                return
              }
              const body =
                parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
              const baseSha256 =
                parseIfMatchHeader(req) ||
                (typeof body?.baseSha256 === 'string' ? body.baseSha256.trim() : '')
              if (!body || !baseSha256) {
                sendJson(res, 400, { error: 'Missing If-Match / baseSha256 precondition' })
                return
              }
              const result = await saveWorkAlignmentOverride(webRoot, ref, baseSha256, {
                points: body.points,
                globalDelayMs: body.globalDelayMs,
                segments: body.segments,
              })
              if (result.state !== 'ready') {
                sendJson(res, 409, {
                  error: result.state === 'conflict' ? result.reason : 'Base alignment missing',
                })
                return
              }
              sendJson(res, 200, {
                ok: true,
                alignment: result.alignment,
                hasOverride: result.hasOverride,
                baseSha256: result.baseSha256,
              })
            })().catch((err: unknown) => {
              const status = (err as { statusCode?: number }).statusCode ?? 500
              sendJson(res, status, { error: err instanceof Error ? err.message : String(err) })
            })
            return
          }

          if (method === 'DELETE') {
            const baseSha256 =
              parseIfMatchHeader(req) || (url.searchParams.get('baseSha256') ?? '').trim()
            if (!baseSha256) {
              sendJson(res, 400, { error: 'Missing If-Match / baseSha256 precondition' })
              return
            }
            void resetWorkAlignmentOverride(webRoot, ref, baseSha256)
              .then((result) => {
                if (result.state !== 'ready') {
                  sendJson(res, 409, {
                    error: result.state === 'conflict' ? result.reason : 'Base alignment missing',
                  })
                  return
                }
                sendJson(res, 200, {
                  ok: true,
                  alignment: result.alignment,
                  hasOverride: result.hasOverride,
                  baseSha256: result.baseSha256,
                })
              })
              .catch((err: unknown) => {
                sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) })
              })
            return
          }

          sendJson(res, 405, { error: 'Method not allowed' })
          return
        }

        if (method !== 'GET' && method !== 'HEAD') {
          next()
          return
        }

        if (pathname === '/api/works') {
          if (!isLocalRequest(req)) {
            sendJson(res, 403, { error: 'Local access only' })
            return
          }
          const externalDir = resolveExternalWorksDir(webRoot)
          const bundledDir = path.resolve(webRoot, 'public', 'works')
          const byId = new Map<string, WorkCatalogEntry>()
          for (const item of scanWorksRoot(bundledDir, 'bundled')) {
            byId.set(item.workId, item)
          }
          if (externalDir) {
            for (const item of scanWorksRoot(externalDir, 'external')) {
              byId.set(item.workId, item)
            }
          }
          const works = Array.from(byId.values()).sort((a, b) => a.workId.localeCompare(b.workId))
          sendJson(res, 200, { externalWorksDir: externalDir, works })
          return
        }

        const recordingsMatch = pathname.match(
          /^\/api\/works\/([^/]+)\/movements\/([^/]+)\/recordings$/
        )
        if (recordingsMatch) {
          if (!isLocalRequest(req)) {
            sendJson(res, 403, { error: 'Local access only' })
            return
          }
          const [, workId, movementId] = recordingsMatch
          if (!isSafeWorkId(workId) || !isSafeWorkId(movementId)) {
            sendJson(res, 400, { error: 'Invalid workId or movementId' })
            return
          }
          void discoverMovementRecordings(webRoot, workId, movementId)
            .then((discovered) => {
              sendJson(res, 200, discovered)
            })
            .catch((err: unknown) => {
              sendJson(res, 500, {
                error: err instanceof Error ? err.message : String(err),
              })
            })
          return
        }

        next()
      })
    },
  }
}
