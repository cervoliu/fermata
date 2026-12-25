import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  isKnownExportEncoder,
  type ExportEncoderChoice,
  type ExportFps,
  type ExportResolution,
  type ExportScope,
  type RenderSessionSnapshot,
} from '../../src/export/contracts'
import { validateRenderSessionSnapshot } from './validation'

export interface PortableRenderRecipe {
  recipeVersion: 1
  resolution: ExportResolution
  fps: ExportFps
  scope: ExportScope
  encoder?: ExportEncoderChoice
  filenameLabel?: string
}

function isValidRecipeScope(raw: unknown): raw is ExportScope {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const s = raw as Record<string, unknown>
  if (s.kind === 'full') return true
  if (s.kind === 'preview') {
    return typeof s.startSec === 'number' && Number.isFinite(s.startSec) && s.startSec >= 0
  }
  if (s.kind === 'measures') {
    return (
      typeof s.firstMeasure === 'number' &&
      Number.isInteger(s.firstMeasure) &&
      typeof s.lastMeasure === 'number' &&
      Number.isInteger(s.lastMeasure) &&
      s.firstMeasure <= s.lastMeasure
    )
  }
  return false
}

/**
 * Read and validate optional `render.json` inside a portable session bundle directory.
 * Returns `undefined` when absent or malformed so callers cleanly fall back to defaults/CLI flags.
 */
export function readBundleRenderRecipe(bundleDir: string): PortableRenderRecipe | undefined {
  const recipePath = path.join(path.resolve(bundleDir), 'render.json')
  if (!fs.existsSync(recipePath)) return undefined
  try {
    const raw = JSON.parse(fs.readFileSync(recipePath, 'utf-8')) as Record<string, unknown>
    if (!raw || raw.recipeVersion !== 1) return undefined
    if (raw.resolution !== '1080p' && raw.resolution !== '4k') return undefined
    if (raw.fps !== 30 && raw.fps !== 60) return undefined
    if (!isValidRecipeScope(raw.scope)) return undefined
    const encoder: ExportEncoderChoice | undefined =
      raw.encoder === 'auto' || isKnownExportEncoder(raw.encoder) ? raw.encoder : undefined
    const filenameLabel =
      typeof raw.filenameLabel === 'string' && raw.filenameLabel.trim()
        ? raw.filenameLabel.trim()
        : undefined
    return {
      recipeVersion: 1,
      resolution: raw.resolution,
      fps: raw.fps,
      scope: raw.scope,
      ...(encoder ? { encoder } : {}),
      ...(filenameLabel ? { filenameLabel } : {}),
    }
  } catch {
    return undefined
  }
}

function copyFileWithCow(src: string, dest: string): void {
  try {
    fs.copyFileSync(src, dest, fs.constants.COPYFILE_FICLONE)
  } catch {
    fs.copyFileSync(src, dest)
  }
}

const SAFE_SESSION_ID_RE = /^ses_[a-z0-9_]{8,48}$/i

export interface SessionRecord {
  sessionId: string
  dir: string
  snapshotPath: string
  scorePath: string
  audioPath: string
  snapshot: RenderSessionSnapshot
  hasScore: boolean
  hasAudio: boolean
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

function sha256FileSync(filePath: string): string {
  const hash = crypto.createHash('sha256')
  const fd = fs.openSync(filePath, 'r')
  try {
    const buf = Buffer.allocUnsafe(64 * 1024)
    let bytesRead = 0
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead))
    }
  } finally {
    fs.closeSync(fd)
  }
  return hash.digest('hex')
}

export class SessionStore {
  private readonly sessionsDir: string
  private readonly sessions = new Map<string, SessionRecord>()

  constructor(sessionsDir: string) {
    this.sessionsDir = path.resolve(sessionsDir)
    fs.mkdirSync(this.sessionsDir, { recursive: true })
  }

  public create(snapshot: RenderSessionSnapshot): SessionRecord {
    const sessionId = `ses_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`
    const dir = path.join(this.sessionsDir, sessionId)
    fs.mkdirSync(dir, { recursive: true })
    const snapshotPath = path.join(dir, 'snapshot.json')
    const scorePath = path.join(dir, 'display.musicxml')
    const audioPath = path.join(dir, 'audio.bin')

    const record: SessionRecord = {
      sessionId,
      dir,
      snapshotPath,
      scorePath,
      audioPath,
      snapshot,
      hasScore: false,
      hasAudio: false,
      sealed: false,
      createdAt: Date.now(),
    }
    this.sessions.set(sessionId, record)
    return record
  }

  public seal(sessionId: string): { ok: true; record: SessionRecord } | { ok: false; status: number; message: string } {
    const rec = this.get(sessionId)
    if (!rec) return { ok: false, status: 404, message: 'Session not found' }
    if (rec.sealed) return { ok: false, status: 409, message: 'Session already sealed' }
    if (!rec.hasScore || !fs.existsSync(rec.scorePath)) {
      return { ok: false, status: 422, message: 'Score XML has not been uploaded for this session' }
    }
    if (rec.snapshot.recording.audio.kind === 'uploaded' && (!rec.hasAudio || !fs.existsSync(rec.audioPath))) {
      return { ok: false, status: 422, message: 'Audio file has not been uploaded for this session' }
    }
    // Persist snapshot.json atomically so sealed sessions survive server restarts for crash-resume
    const tmpSnap = `${rec.snapshotPath}.${process.pid}.${Date.now()}.tmp`
    try {
      fs.writeFileSync(tmpSnap, JSON.stringify(rec.snapshot, null, 2), 'utf-8')
      fs.renameSync(tmpSnap, rec.snapshotPath)
    } catch (err) {
      safeUnlink(tmpSnap)
      return {
        ok: false,
        status: 507,
        message: `Failed to persist sealed render session snapshot: ${err instanceof Error ? err.message : String(err)}`,
      }
    }
    rec.sealed = true
    return { ok: true, record: rec }
  }

  public get(sessionId: string): SessionRecord | undefined {
    if (!isValidSessionId(sessionId)) return undefined
    return this.sessions.get(sessionId)
  }

  /**
   * Re-hydrate a persisted sealed session from disk after a server restart, validating
   * schema validity and SHA-256 digests. When `opts.verifyDisk` is true, bypasses the
   * in-memory cache and re-verifies on-disk integrity, refreshing or evicting the cached entry.
   */
  public inspectSealed(
    sessionId: string,
    opts?: { verifyDisk?: boolean }
  ):
    | { status: 'ok'; record: SessionRecord }
    | { status: 'missing_or_corrupt' }
    | { status: 'io_error'; message: string } {
    if (!isValidSessionId(sessionId)) return { status: 'missing_or_corrupt' }
    const existing = this.sessions.get(sessionId)
    if (!opts?.verifyDisk && existing?.sealed) return { status: 'ok', record: existing }

    const failCorrupt = (): { status: 'missing_or_corrupt' } => {
      if (this.sessions.get(sessionId)?.sealed) {
        this.sessions.delete(sessionId)
      }
      return { status: 'missing_or_corrupt' }
    }

    const dir = path.resolve(this.sessionsDir, sessionId)
    if (!dir.startsWith(this.sessionsDir + path.sep)) return failCorrupt()

    const snapshotPath = path.join(dir, 'snapshot.json')
    const scorePath = path.join(dir, 'display.musicxml')
    const audioPath = path.join(dir, 'audio.bin')

    let snapshot: RenderSessionSnapshot
    try {
      const valid = validateRenderSessionSnapshot(
        JSON.parse(fs.readFileSync(snapshotPath, 'utf-8'))
      )
      if (!valid.ok) return failCorrupt()
      snapshot = valid.snapshot

      if (sha256FileSync(scorePath) !== snapshot.score.xmlSha256.toLowerCase()) {
        return failCorrupt()
      }
      if (snapshot.recording.audio.kind === 'uploaded') {
        if (!fs.statSync(audioPath).isFile()) return failCorrupt()
        if (sha256FileSync(audioPath) !== snapshot.recording.audio.sha256.toLowerCase()) {
          return failCorrupt()
        }
      }
    } catch (err) {
      if (err instanceof SyntaxError) return failCorrupt()
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') {
        return failCorrupt()
      }
      return {
        status: 'io_error',
        message: err instanceof Error ? err.message : String(err),
      }
    }

    const createdMs = Date.parse(snapshot.createdAt)
    const record: SessionRecord = {
      sessionId,
      dir,
      snapshotPath,
      scorePath,
      audioPath,
      snapshot,
      hasScore: true,
      hasAudio: snapshot.recording.audio.kind === 'uploaded',
      sealed: true,
      createdAt: Number.isFinite(createdMs) ? createdMs : Date.now(),
    }
    this.sessions.set(sessionId, record)
    return { status: 'ok', record }
  }

  public loadSealed(sessionId: string, opts?: { verifyDisk?: boolean }): SessionRecord | null {
    const res = this.inspectSealed(sessionId, opts)
    return res.status === 'ok' ? res.record : null
  }

  /** Internal job-manager cleanup after job completes, fails non-retryably, cancels, or is discarded. */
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

  /**
   * Create and seal a session directly from Node-side inputs (used by headless CLI & batch runs).
   * Copies source audio (CoW clone when supported) into the session directory so moving or editing
   * the user's source recording never breaks crash-resume or full-work synthesis.
   */
  public sealFromLocalFiles(params: {
    snapshot: RenderSessionSnapshot
    displayXml: string
    audioSourcePath?: string
  }): SessionRecord {
    const valid = validateRenderSessionSnapshot(params.snapshot)
    if (!valid.ok) {
      throw new Error(`Invalid snapshot: ${valid.message}`)
    }
    const rec = this.create(valid.snapshot)
    try {
      const xmlBuf = Buffer.from(params.displayXml, 'utf-8')
      const xmlSha = crypto.createHash('sha256').update(xmlBuf).digest('hex')
      if (xmlSha !== valid.snapshot.score.xmlSha256.toLowerCase()) {
        throw new Error('Display score XML SHA-256 mismatch against snapshot.')
      }
      fs.writeFileSync(rec.scorePath, xmlBuf)
      rec.hasScore = true

      if (valid.snapshot.recording.audio.kind === 'uploaded') {
        if (!params.audioSourcePath || !fs.existsSync(params.audioSourcePath)) {
          throw new Error('Uploaded recording snapshot requires a readable local audio file.')
        }
        copyFileWithCow(params.audioSourcePath, rec.audioPath)
        const copiedSha = sha256FileSync(rec.audioPath)
        if (copiedSha !== valid.snapshot.recording.audio.sha256.toLowerCase()) {
          throw new Error('Copied audio SHA-256 mismatch against snapshot.')
        }
        rec.hasAudio = true
      }

      const sealed = this.seal(rec.sessionId)
      if (!sealed.ok) {
        throw new Error(sealed.message)
      }
      return sealed.record
    } catch (err) {
      this.deleteInternal(rec.sessionId)
      throw err
    }
  }

  /**
   * Export a sealed session as a portable directory using the exact same layout
   * (`snapshot.json`, `display.musicxml`, optional `audio.bin`, and optional `render.json`).
   */
  public exportBundle(
    sessionId: string,
    destDir: string,
    renderRecipe?: PortableRenderRecipe
  ): void {
    const rec = this.loadSealed(sessionId, { verifyDisk: true })
    if (!rec) {
      throw new Error(`Sealed session "${sessionId}" is missing or failed integrity verification.`)
    }
    const resolvedDest = path.resolve(destDir)
    if (fs.existsSync(resolvedDest)) {
      const stat = fs.lstatSync(resolvedDest)
      if (!stat.isDirectory()) {
        throw new Error(`Bundle destination "${resolvedDest}" exists and is not a directory.`)
      }
      if (fs.readdirSync(resolvedDest).length > 0) {
        throw new Error(
          `Bundle destination "${resolvedDest}" already exists and is not empty. Choose an empty directory or remove it first.`
        )
      }
    }

    const parentDir = path.dirname(resolvedDest)
    fs.mkdirSync(parentDir, { recursive: true })
    const stageDir = path.join(
      parentDir,
      `.fermata-bundle-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`
    )
    fs.mkdirSync(stageDir, { recursive: true })
    try {
      copyFileWithCow(rec.scorePath, path.join(stageDir, 'display.musicxml'))
      if (rec.snapshot.recording.audio.kind === 'uploaded') {
        copyFileWithCow(rec.audioPath, path.join(stageDir, 'audio.bin'))
      }
      if (renderRecipe) {
        fs.writeFileSync(
          path.join(stageDir, 'render.json'),
          JSON.stringify(renderRecipe, null, 2),
          'utf-8'
        )
      }
      fs.writeFileSync(
        path.join(stageDir, 'snapshot.json'),
        JSON.stringify(rec.snapshot, null, 2),
        'utf-8'
      )
      if (fs.existsSync(resolvedDest)) {
        fs.rmdirSync(resolvedDest)
      }
      fs.renameSync(stageDir, resolvedDest)
    } catch (err) {
      try {
        fs.rmSync(stageDir, { recursive: true, force: true })
      } catch {
        // ignore cleanup error
      }
      throw err
    }
  }

  /**
   * Import and verify a portable session directory into this store as a sealed session.
   */
  public importBundle(bundleDir: string): {
    record: SessionRecord
    renderRecipe?: PortableRenderRecipe
  } {
    const resolved = path.resolve(bundleDir)
    const snapshotPath = path.join(resolved, 'snapshot.json')
    const scorePath = path.join(resolved, 'display.musicxml')
    const audioPath = path.join(resolved, 'audio.bin')

    if (!fs.existsSync(snapshotPath) || !fs.existsSync(scorePath)) {
      throw new Error(`Portable session bundle "${resolved}" is missing snapshot.json or display.musicxml.`)
    }

    const parsedSnap = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8')) as unknown
    const valid = validateRenderSessionSnapshot(parsedSnap)
    if (!valid.ok) {
      throw new Error(`Invalid bundle snapshot.json: ${valid.message}`)
    }
    const displayXml = fs.readFileSync(scorePath, 'utf-8')
    const record = this.sealFromLocalFiles({
      snapshot: valid.snapshot,
      displayXml,
      audioSourcePath:
        valid.snapshot.recording.audio.kind === 'uploaded' ? audioPath : undefined,
    })

    const renderRecipe = readBundleRenderRecipe(resolved)
    return { record, renderRecipe }
  }
}
