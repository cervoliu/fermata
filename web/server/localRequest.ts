import crypto from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'

const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const LOCAL_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\])(?::(\d+))?$/i
const CSRF_COOKIE_NAME = 'fermata_export_csrf'

export interface LocalSecurityContext {
  readonly csrfSecret: string
  readonly expectedPort: () => number | null
  readonly workerTokens: Map<string, { sessionId: string; expiresAt: number }>
}

export function createLocalSecurityContext(expectedPort: () => number | null): LocalSecurityContext {
  return {
    csrfSecret: crypto.randomBytes(32).toString('hex'),
    expectedPort,
    workerTokens: new Map(),
  }
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf-8')
  const bufB = Buffer.from(b, 'utf-8')
  if (bufA.length !== bufB.length) return false
  return crypto.timingSafeEqual(bufA, bufB)
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!header) return out
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const key = part.slice(0, idx).trim()
    const val = part.slice(idx + 1).trim()
    if (!key) continue
    try {
      out[key] = decodeURIComponent(val)
    } catch {
      // Skip malformed unrelated cookies; if this key was the CSRF cookie, fail closed by clearing any prior value.
      if (key === CSRF_COOKIE_NAME) {
        delete out[key]
      }
    }
  }
  return out
}

export function isAuthorizedLocalRequest(
  req: IncomingMessage,
  ctx: LocalSecurityContext
): { ok: true } | { ok: false; reason: string } {
  const remote = req.socket?.remoteAddress ?? ''
  if (remote && !LOOPBACK_ADDRS.has(remote)) {
    return { ok: false, reason: 'Non-loopback client rejected' }
  }
  const host = req.headers.host ?? ''
  const match = LOCAL_HOST_RE.exec(host)
  if (!match) {
    return { ok: false, reason: 'Invalid Host header' }
  }
  const expectedPort = ctx.expectedPort()
  if (expectedPort !== null) {
    const parsedPort = match[2] !== undefined ? Number(match[2]) : 80
    if (parsedPort !== expectedPort) {
      return { ok: false, reason: 'Host port mismatch' }
    }
  }
  const origin = req.headers.origin
  if (origin !== undefined) {
    if (origin !== `http://${host}` && origin !== `https://${host}`) {
      return { ok: false, reason: 'Cross-origin request rejected' }
    }
  }
  const fetchSite = req.headers['sec-fetch-site']
  if (typeof fetchSite === 'string' && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return { ok: false, reason: 'Cross-site request rejected' }
  }
  return { ok: true }
}

export function setCsrfCookie(res: ServerResponse, ctx: LocalSecurityContext): void {
  res.setHeader(
    'Set-Cookie',
    `${CSRF_COOKIE_NAME}=${encodeURIComponent(ctx.csrfSecret)}; HttpOnly; SameSite=Strict; Path=/api/export`
  )
}

export function verifyCsrfRequest(
  req: IncomingMessage,
  ctx: LocalSecurityContext
): { ok: true } | { ok: false; reason: string } {
  const headerToken = req.headers['x-fermata-csrf']
  const headerStr = Array.isArray(headerToken) ? headerToken[0] : headerToken
  if (!headerStr || !timingSafeEqualStr(headerStr, ctx.csrfSecret)) {
    return { ok: false, reason: 'Missing or invalid X-Fermata-Csrf header' }
  }
  const cookies = parseCookies(req.headers.cookie)
  const cookieToken = cookies[CSRF_COOKIE_NAME]
  if (!cookieToken || !timingSafeEqualStr(cookieToken, ctx.csrfSecret)) {
    return { ok: false, reason: 'Missing or invalid CSRF session cookie' }
  }
  return { ok: true }
}

export function mintWorkerCapability(
  ctx: LocalSecurityContext,
  sessionId: string,
  ttlMs = 6 * 60 * 60 * 1000
): string {
  const token = crypto.randomBytes(32).toString('hex')
  ctx.workerTokens.set(token, {
    sessionId,
    expiresAt: Date.now() + ttlMs,
  })
  return token
}

export function revokeWorkerCapability(ctx: LocalSecurityContext, token: string): void {
  ctx.workerTokens.delete(token)
}

export function verifyWorkerCapability(
  req: IncomingMessage,
  ctx: LocalSecurityContext,
  sessionId: string
): { ok: true } | { ok: false; reason: string } {
  const raw = req.headers['x-fermata-worker-token']
  const token = Array.isArray(raw) ? raw[0] : raw
  if (!token) {
    return { ok: false, reason: 'Missing worker capability token' }
  }
  const now = Date.now()
  for (const [k, entry] of ctx.workerTokens) {
    if (entry.expiresAt <= now) {
      ctx.workerTokens.delete(k)
    }
  }
  for (const [k, entry] of ctx.workerTokens) {
    if (timingSafeEqualStr(k, token)) {
      if (entry.sessionId !== sessionId) {
        return { ok: false, reason: 'Worker capability token session mismatch' }
      }
      if (entry.expiresAt <= now) {
        ctx.workerTokens.delete(k)
        return { ok: false, reason: 'Worker capability token expired' }
      }
      return { ok: true }
    }
  }
  return { ok: false, reason: 'Invalid worker capability token' }
}

export function hasContentType(req: IncomingMessage, expectedPrefix: string): boolean {
  const ct = (req.headers['content-type'] ?? '').toLowerCase()
  return ct.startsWith(expectedPrefix)
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body)
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(data)
}

export function readTextBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let done = false
    req.on('data', (chunk: Buffer) => {
      if (done) return
      total += chunk.length
      if (total > maxBytes) {
        done = true
        req.destroy()
        reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!done) {
        done = true
        resolve(Buffer.concat(chunks).toString('utf-8'))
      }
    })
    req.on('error', (err) => {
      if (!done) {
        done = true
        reject(err)
      }
    })
  })
}
