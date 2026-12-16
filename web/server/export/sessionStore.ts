import crypto from 'node:crypto'
import fs from 'node:fs'
import type { IncomingMessage } from 'node:http'
import path from 'node:path'
import type { RenderSessionSnapshotV1 } from '../../src/export/contracts'
import { EXPORT_LIMITS } from './capabilities'

const SAFE_SESSION_ID_RE = /^ses_[a-z0-9_]{8,48}$/i
const ABANDONED_SESSION_TTL_MS = 30 * 60 * 1000 // 30 minutes

export interface SessionRecord {
  sessionId: string
  dir: string
  scorePath: string
  audioPath: string
  snapshot: RenderSessionSnapshotV1
  hasScore: boolean
  hasAudio: boolean
  activeUploads: number
  sealed: boolean
  createdAt: number
}

export function isValidSessionId(id: string): boolean {
  return SAFE_SESSION_ID_RE.test(id)
}

function safeUnlink(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath)
  } catch {
    // ignore
  }
}

function streamReqToFile(
  req: IncomingMessage,
  destPath: string,
  maxBytes: number
): Promise<{ sha256: string; bytes: number }> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    const out = fs.createWriteStream(destPath, { flags: 'wx' })
    let bytes = 0
    let failed = false

    const fail = (err: Error) => {
      if (failed) return
      failed = true
      out.destroy()
      safeUnlink(destPath)
      reject(err)
    }

    req.on('data', (chunk: Buffer) => {
      if (failed) return
      bytes += chunk.length
      if (bytes > maxBytes) {
        req.destroy()
        fail(Object.assign(new Error('Upload exceeds size limit'), { statusCode: 413 }))
        return
      }
      hash.update(chunk)
      if (!out.write(chunk)) {
        req.pause()
        out.once('drain', () => req.resume())
      }
    })

    req.on('end', () => {
      if (!failed) out.end()
    })
    req.on('error', fail)
    out.on('error', fail)
    out.on('finish', () => {
      if (!failed) resolve({ sha256: hash.digest('hex'), bytes })
    })
  })
}

export class SessionStore {
  private readonly sessionsDir: string
  private readonly sessions = new Map<string, SessionRecord>()

  constructor(sessionsDir: string) {
    this.sessionsDir = path.resolve(sessionsDir)
    fs.mkdirSync(this.sessionsDir, { recursive: true })
  }

  public pruneAbandoned(): void {
    const now = Date.now()
    for (const [id, rec] of this.sessions) {
      if (!rec.sealed && rec.activeUploads === 0 && now - rec.createdAt > ABANDONED_SESSION_TTL_MS) {
        this.deleteInternal(id)
      }
    }
    try {
      for (const ent of fs.readdirSync(this.sessionsDir, { withFileTypes: true })) {
        if (!ent.isDirectory() || !isValidSessionId(ent.name)) continue
        if (this.sessions.has(ent.name)) continue
        const full = path.join(this.sessionsDir, ent.name)
        try {
          const stat = fs.statSync(full)
          if (now - stat.mtimeMs > ABANDONED_SESSION_TTL_MS) {
            fs.rmSync(full, { recursive: true, force: true })
          }
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }

  public create(snapshot: RenderSessionSnapshotV1): SessionRecord {
    this.pruneAbandoned()
    const sessionId = `ses_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`
    const dir = path.join(this.sessionsDir, sessionId)
    fs.mkdirSync(dir, { recursive: true })
    const scorePath = path.join(dir, 'display.musicxml')
    const audioPath = path.join(dir, 'audio.bin')

    const record: SessionRecord = {
      sessionId,
      dir,
      scorePath,
      audioPath,
      snapshot,
      hasScore: false,
      hasAudio: false,
      activeUploads: 0,
      sealed: false,
      createdAt: Date.now(),
    }
    this.sessions.set(sessionId, record)
    return record
  }

  public get(sessionId: string): SessionRecord | undefined {
    if (!isValidSessionId(sessionId)) return undefined
    return this.sessions.get(sessionId)
  }

  private async receiveUpload(
    rec: SessionRecord,
    req: IncomingMessage,
    opts: {
      destPath: string
      maxBytes: number
      expectedSha256?: string
      emptyLabel: string
      mismatchLabel: string
      onCommitted: () => void
    }
  ): Promise<{ ok: true; bytes: number; sha256: string } | { ok: false; status: number; message: string }> {
    const tmpPath = `${opts.destPath}.${crypto.randomBytes(6).toString('hex')}.tmp`
    rec.activeUploads += 1
    try {
      const { sha256, bytes } = await streamReqToFile(req, tmpPath, opts.maxBytes)
      if (this.sessions.get(rec.sessionId) !== rec || rec.sealed) {
        safeUnlink(tmpPath)
        return { ok: false, status: 409, message: 'Session was sealed or deleted during upload' }
      }
      if (bytes === 0) {
        safeUnlink(tmpPath)
        return { ok: false, status: 400, message: opts.emptyLabel }
      }
      if (opts.expectedSha256 && sha256 !== opts.expectedSha256.toLowerCase()) {
        safeUnlink(tmpPath)
        return { ok: false, status: 422, message: opts.mismatchLabel }
      }
      fs.renameSync(tmpPath, opts.destPath)
      opts.onCommitted()
      return { ok: true, bytes, sha256 }
    } catch (err) {
      safeUnlink(tmpPath)
      const status = (err as { statusCode?: number }).statusCode ?? 500
      return { ok: false, status, message: err instanceof Error ? err.message : String(err) }
    } finally {
      rec.activeUploads = Math.max(0, rec.activeUploads - 1)
    }
  }

  public async uploadScore(
    sessionId: string,
    req: IncomingMessage
  ): Promise<{ ok: true } | { ok: false; status: number; message: string }> {
    const rec = this.get(sessionId)
    if (!rec) return { ok: false, status: 404, message: 'Session not found' }
    if (rec.sealed) return { ok: false, status: 409, message: 'Session already sealed' }

    const res = await this.receiveUpload(rec, req, {
      destPath: rec.scorePath,
      maxBytes: EXPORT_LIMITS.maxScoreBytes,
      expectedSha256: rec.snapshot.score.xmlSha256,
      emptyLabel: 'Empty score payload',
      mismatchLabel: 'Score XML SHA-256 mismatch against snapshot',
      onCommitted: () => {
        rec.hasScore = true
      },
    })
    return res.ok ? { ok: true } : res
  }

  public async uploadAudio(
    sessionId: string,
    req: IncomingMessage
  ): Promise<{ ok: true; bytes: number; sha256: string } | { ok: false; status: number; message: string }> {
    const rec = this.get(sessionId)
    if (!rec) return { ok: false, status: 404, message: 'Session not found' }
    if (rec.sealed) return { ok: false, status: 409, message: 'Session already sealed' }
    if (rec.snapshot.recording.audioKind !== 'uploaded') {
      return { ok: false, status: 409, message: 'Session does not accept audio upload (audioKind=silence)' }
    }

    return this.receiveUpload(rec, req, {
      destPath: rec.audioPath,
      maxBytes: EXPORT_LIMITS.maxAudioBytes,
      expectedSha256: rec.snapshot.recording.audioSha256,
      emptyLabel: 'Empty audio payload',
      mismatchLabel: 'Audio SHA-256 mismatch against snapshot',
      onCommitted: () => {
        rec.hasAudio = true
      },
    })
  }

  public seal(sessionId: string): { ok: true; record: SessionRecord } | { ok: false; status: number; message: string } {
    const rec = this.get(sessionId)
    if (!rec) return { ok: false, status: 404, message: 'Session not found' }
    if (rec.sealed) return { ok: false, status: 409, message: 'Session already sealed' }
    if (rec.activeUploads > 0) {
      return { ok: false, status: 409, message: 'Cannot seal session while an upload is still in flight' }
    }
    if (!rec.hasScore || !fs.existsSync(rec.scorePath)) {
      return { ok: false, status: 422, message: 'Score XML has not been uploaded for this session' }
    }
    if (rec.snapshot.recording.audioKind === 'uploaded' && (!rec.hasAudio || !fs.existsSync(rec.audioPath))) {
      return { ok: false, status: 422, message: 'Audio file has not been uploaded for this session' }
    }
    rec.sealed = true
    return { ok: true, record: rec }
  }

  public unseal(sessionId: string): void {
    const rec = this.get(sessionId)
    if (rec) rec.sealed = false
  }

  /** Public HTTP DELETE endpoint: refuses to delete a sealed session owned by an active/queued job. */
  public deleteUnsealed(
    sessionId: string
  ): { ok: true } | { ok: false; status: number; message: string } {
    const rec = this.get(sessionId)
    if (!rec) return { ok: false, status: 404, message: 'Session not found' }
    if (rec.sealed) {
      return { ok: false, status: 409, message: 'Cannot delete a sealed session owned by a queued/running job' }
    }
    this.deleteInternal(sessionId)
    return { ok: true }
  }

  /** Internal job-manager cleanup after job completes, fails, or cancels. */
  public deleteInternal(sessionId: string): boolean {
    const rec = this.sessions.get(sessionId)
    this.sessions.delete(sessionId)
    const dir = rec?.dir ?? (isValidSessionId(sessionId) ? path.join(this.sessionsDir, sessionId) : null)
    if (!dir) return false
    try {
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true })
        return true
      }
    } catch {
      // ignore
    }
    return Boolean(rec)
  }

  public purgeAllUnsealed(): void {
    for (const [id, rec] of this.sessions) {
      if (!rec.sealed) {
        this.deleteInternal(id)
      }
    }
  }
}
