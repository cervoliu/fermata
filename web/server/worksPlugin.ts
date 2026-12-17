import fs from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import type { Plugin } from 'vite'
import { expandHome, readEnvLocalValue } from './envLocal'

const SAFE_ID_RE = /^[a-z0-9_-]{1,64}$/i
const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const LOCAL_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i

const MIME_TYPES: Record<string, string> = {
  '.json': 'application/json; charset=utf-8',
  '.musicxml': 'application/xml; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.mxl': 'application/vnd.recordare.musicxml',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
}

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

export function resolveExternalWorksDir(webRoot: string): string | null {
  const raw = process.env.FERMATA_WORKS_DIR ?? readEnvLocalValue(webRoot, 'FERMATA_WORKS_DIR')
  if (!raw) return null
  const resolved = path.resolve(expandHome(raw))
  return fs.existsSync(resolved) && fs.statSync(resolved).isDirectory() ? resolved : null
}

export function resolveSafeExternalWorkFile(
  externalDir: string,
  relPath: string
): string | null {
  const firstSeg = relPath.split('/')[0]
  if (!firstSeg || !SAFE_ID_RE.test(firstSeg)) {
    return null
  }
  const workRoot = path.resolve(externalDir, firstSeg)
  if (!workRoot.startsWith(externalDir + path.sep) || !fs.existsSync(workRoot)) {
    return null
  }
  const target = path.resolve(externalDir, relPath)
  try {
    const workRootStat = fs.lstatSync(workRoot)
    if (workRootStat.isSymbolicLink() || !workRootStat.isDirectory()) return null
    const realWorkRoot = fs.realpathSync(workRoot)
    const lstat = fs.lstatSync(target)
    if (lstat.isSymbolicLink() || !lstat.isFile()) return null
    const realTarget = fs.realpathSync(target)
    if (!realTarget.startsWith(realWorkRoot + path.sep)) return null
    return realTarget
  } catch {
    return null
  }
}

export function resolveWorkDir(webRoot: string, workId: string): string | null {
  if (!SAFE_ID_RE.test(workId)) return null
  const roots: string[] = []
  const external = resolveExternalWorksDir(webRoot)
  if (external) roots.push(external)
  roots.push(path.resolve(webRoot, 'public', 'works'))
  roots.push(path.resolve(webRoot, 'dist', 'works'))

  for (const root of roots) {
    const candidate = path.resolve(root, workId)
    if (
      candidate.startsWith(root + path.sep) &&
      fs.existsSync(path.join(candidate, 'work.json'))
    ) {
      return candidate
    }
  }
  return null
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

export function resolveSafeWorkAssetFile(webRoot: string, relPath: string): string | null {
  const externalDir = resolveExternalWorksDir(webRoot)
  if (externalDir) {
    const extHit = resolveSafeExternalWorkFile(externalDir, relPath)
    if (extHit) return extHit
  }
  for (const bundledDir of [
    path.resolve(webRoot, 'public', 'works'),
    path.resolve(webRoot, 'dist', 'works'),
  ]) {
    if (!fs.existsSync(bundledDir)) continue
    const hit = resolveSafeExternalWorkFile(bundledDir, relPath)
    if (hit) return hit
  }
  return null
}

export const WORK_ASSET_MIME_TYPES = MIME_TYPES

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
    if (!ent.isDirectory() || !SAFE_ID_RE.test(ent.name)) continue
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
  return LOCAL_HOST_RE.test(host)
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(JSON.stringify(body))
}

export function fermataWorksPlugin(): Plugin {
  return {
    name: 'fermata-external-works',
    configureServer(server) {
      const webRoot = server.config.root

      server.middlewares.use((req, res, next) => {
        const rawUrl = req.url ?? ''
        const method = (req.method ?? 'GET').toUpperCase()
        if (method !== 'GET' && method !== 'HEAD') {
          next()
          return
        }

        const url = new URL(rawUrl, 'http://localhost')
        const pathname = url.pathname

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
          const works = Array.from(byId.values()).sort((a, b) =>
            a.workId.localeCompare(b.workId)
          )
          sendJson(res, 200, { externalWorksDir: externalDir, works })
          return
        }

        if (pathname.startsWith('/works/')) {
          const externalDir = resolveExternalWorksDir(webRoot)
          if (!externalDir) {
            next()
            return
          }
          let relPath: string
          try {
            relPath = decodeURIComponent(pathname.slice('/works/'.length))
          } catch {
            res.statusCode = 400
            res.end('Bad Request')
            return
          }
          const firstSeg = relPath.split('/')[0]
          if (!firstSeg || !SAFE_ID_RE.test(firstSeg)) {
            next()
            return
          }
          const workRoot = path.resolve(externalDir, firstSeg)
          if (!workRoot.startsWith(externalDir + path.sep) || !fs.existsSync(workRoot)) {
            next()
            return
          }
          const safeTarget = resolveSafeExternalWorkFile(externalDir, relPath)
          if (!safeTarget) {
            res.statusCode = 404
            res.end('Not found')
            return
          }
          const ext = path.extname(safeTarget).toLowerCase()
          res.statusCode = 200
          res.setHeader('Content-Type', MIME_TYPES[ext] ?? 'application/octet-stream')
          res.setHeader('Cache-Control', 'no-store')
          if (method === 'HEAD') {
            res.end()
            return
          }
          fs.createReadStream(safeTarget).pipe(res)
          return
        }

        next()
      })
    },
  }
}
