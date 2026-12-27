import crypto from 'node:crypto'
import fs from 'node:fs'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import {
  createLocalSecurityContext,
  isAuthorizedLocalRequest,
  sendJson,
  verifyWorkerCapability,
  type LocalSecurityContext,
} from '../localRequest'
import {
  classifyWorkRelativePath,
  listWorksCatalog,
  resolveSafeWorkAssetFile,
  resolveWorkDir,
  WORK_ASSET_MIME_TYPES,
} from '../worksPlugin'
import { isValidSessionId, type SessionStore } from './sessionStore'

const STATIC_MIME_TYPES: Record<string, string> = {
  ...WORK_ASSET_MIME_TYPES,
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
}

function pipeStaticFile(
  res: ServerResponse,
  filePath: string,
  contentType: string,
  headOnly = false
): void {
  const stream = fs.createReadStream(filePath)
  stream.once('open', () => {
    if (res.writableEnded || res.destroyed) {
      stream.destroy()
      return
    }
    res.statusCode = 200
    res.setHeader('Content-Type', contentType)
    res.setHeader('Cache-Control', 'no-store')
    if (headOnly) {
      stream.destroy()
      res.end()
      return
    }
    stream.pipe(res)
  })
  stream.on('error', (err: NodeJS.ErrnoException) => {
    stream.destroy()
    if (!res.headersSent) {
      sendJson(res, err.code === 'ENOENT' ? 404 : 500, {
        error: err.code === 'ENOENT' ? 'Not found' : err.message || 'Read failed',
      })
      return
    }
    if (!res.destroyed) res.destroy()
  })
  res.once('close', () => {
    if (!stream.destroyed) stream.destroy()
  })
}

function resolveStaticDistFile(realDistDir: string, pathname: string): string | null {
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    return null
  }
  const rel = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '')
  const candidate = path.resolve(realDistDir, rel)
  if (candidate !== realDistDir && !candidate.startsWith(realDistDir + path.sep)) {
    return null
  }
  try {
    const stat = fs.lstatSync(candidate)
    if (stat.isSymbolicLink() || !stat.isFile()) return null
    const real = fs.realpathSync(candidate)
    if (!real.startsWith(realDistDir + path.sep)) return null
    return real
  } catch {
    return null
  }
}

/**
 * Deterministic content-addressed renderer build identifier derived from built `web/dist/index.html`
 * (which embeds Vite's content-hashed JS/CSS entry filenames). Changes only when frontend assets change.
 */
export function computeRendererBuildId(distDir: string): string {
  const indexPath = path.join(path.resolve(distDir), 'index.html')
  const content = fs.readFileSync(indexPath)
  return crypto.createHash('sha256').update(content).digest('hex').slice(0, 16)
}

interface StandaloneRenderServer {
  readonly origin: string
  readonly port: number
  readonly security: LocalSecurityContext
  readonly rendererBuildId: string
  close(): Promise<void>
}

export async function startStandaloneRenderServer(params: {
  webRoot: string
  distDir?: string
  sessions?: SessionStore
}): Promise<StandaloneRenderServer> {
  const resolvedWebRoot = path.resolve(params.webRoot)
  const resolvedDistDir = path.resolve(params.distDir ?? path.join(resolvedWebRoot, 'dist'))
  const indexHtmlPath = path.join(resolvedDistDir, 'index.html')
  if (!fs.existsSync(indexHtmlPath)) {
    throw new Error(
      `Built frontend not found at ${indexHtmlPath}. Run \`npm run build\` in web/ before invoking fermata-export.`
    )
  }
  const realDistDir = fs.realpathSync(resolvedDistDir)
  const rendererBuildId = computeRendererBuildId(realDistDir)

  let boundPort: number | null = null
  const security = createLocalSecurityContext(() => boundPort)

  const handleRequest = (req: IncomingMessage, res: ServerResponse): void => {
    const method = (req.method ?? 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { error: 'Method not allowed' })
      return
    }
    const auth = isAuthorizedLocalRequest(req, security)
    if (!auth.ok) {
      sendJson(res, 403, { error: auth.reason })
      return
    }

    const rawUrl = req.url ?? '/'
    const rawPathPart = rawUrl.split(/[?#]/, 1)[0] ?? '/'
    if (rawPathPart.startsWith('//')) {
      sendJson(res, 400, { error: 'Bad Request' })
      return
    }
    let pathname: string
    try {
      pathname = decodeURIComponent(rawPathPart).replace(/\\/g, '/').replace(/\/{2,}/g, '/')
    } catch {
      sendJson(res, 400, { error: 'Bad Request' })
      return
    }

    // Worker-only capability-gated render hydration endpoints (identical to exportPlugin.ts)
    if (pathname.startsWith('/api/export/render/')) {
      if (!params.sessions) {
        sendJson(res, 404, { error: 'Render session not found' })
        return
      }
      if (method !== 'GET') {
        sendJson(res, 405, { error: 'GET required' })
        return
      }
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
      const rec = params.sessions.get(sessionId) ?? params.sessions.loadSealed(sessionId)
      if (!rec) {
        sendJson(res, 404, { error: 'Render session not found' })
        return
      }
      if (isScore) {
        pipeStaticFile(res, rec.scorePath, 'application/xml; charset=utf-8', false)
        return
      }
      sendJson(res, 200, rec.snapshot)
      return
    }

    // Works catalog & work assets (for ?cliPrep=1)
    if (pathname === '/api/works') {
      sendJson(res, 200, listWorksCatalog(resolvedWebRoot))
      return
    }
    if (pathname.startsWith('/works/')) {
      const relPath = pathname.slice('/works/'.length)
      const slashIdx = relPath.indexOf('/')
      const firstSeg = slashIdx >= 0 ? relPath.slice(0, slashIdx) : relPath
      const relInsideWork = slashIdx >= 0 ? relPath.slice(slashIdx + 1) : ''
      // Standalone capture server only needs public scores/guides/manifests — never serve sources/, overrides, or work audio
      if (classifyWorkRelativePath(relInsideWork) !== 'public') {
        sendJson(res, 403, { error: 'Forbidden' })
        return
      }
      const safeFile = resolveSafeWorkAssetFile(resolvedWebRoot, relPath)
      if (!safeFile) {
        sendJson(res, 404, { error: 'Work asset not found' })
        return
      }
      const workDir = resolveWorkDir(resolvedWebRoot, firstSeg)
      if (!workDir) {
        sendJson(res, 404, { error: 'Work asset not found' })
        return
      }
      const realWorkRoot = fs.realpathSync(workDir)
      if (classifyWorkRelativePath(path.relative(realWorkRoot, safeFile)) !== 'public') {
        sendJson(res, 403, { error: 'Forbidden' })
        return
      }
      const ext = path.extname(safeFile).toLowerCase()
      pipeStaticFile(
        res,
        safeFile,
        STATIC_MIME_TYPES[ext] ?? 'application/octet-stream',
        method === 'HEAD'
      )
      return
    }

    // Never allow work assets (including dist/works/...) to leak via generic static fallback
    if (pathname.startsWith('/dist/works/') || pathname.startsWith('/public/works/')) {
      sendJson(res, 403, { error: 'Forbidden' })
      return
    }

    // Built frontend assets from web/dist/
    const staticFile = resolveStaticDistFile(realDistDir, pathname)
    if (!staticFile) {
      sendJson(res, 404, { error: 'Not found' })
      return
    }
    const distWorksRoot = path.join(realDistDir, 'works')
    if (staticFile === distWorksRoot || staticFile.startsWith(distWorksRoot + path.sep)) {
      sendJson(res, 403, { error: 'Forbidden' })
      return
    }
    const ext = path.extname(staticFile).toLowerCase()
    pipeStaticFile(
      res,
      staticFile,
      STATIC_MIME_TYPES[ext] ?? 'application/octet-stream',
      method === 'HEAD'
    )
  }

  const server = http.createServer(handleRequest)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })

  const addr = server.address() as AddressInfo
  boundPort = addr.port
  const origin = `http://127.0.0.1:${boundPort}`

  return {
    origin,
    port: boundPort,
    security,
    rendererBuildId,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}
