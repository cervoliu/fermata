import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  EXPORT_AUDIO_SAMPLE_RATE,
  isExportJobActive,
  type ExportChapterSummary,
  type ExportJob,
  type ExportRequest,
  type FramePlan,
} from '../../src/export/contracts'
import { writeChaptersSidecarAtomic } from './ffmpeg'
import {
  isValidExportFilename,
  removeStagingPartForJob,
  resolveSafeArtifactPath,
} from './outputStore'
import { isValidSessionId } from './sessionStore'
import { validateExportRequest } from './validation'

const MAX_PERSISTED_HISTORY_JOBS = 40
export const RESUMABLE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000 // 7 days
export const SAFE_JOB_ID_RE = /^exp_[a-z0-9_]{6,48}$/i
export const DURABLE_JOB_RECORD_VERSION = 3 as const

export type DurableJobPhase = 'queued' | 'rendering' | 'muxing' | 'publishing' | 'terminal'

export interface DurableExportMember {
  movementId: string
  sessionId: string
  checkpointId: string
  plan: FramePlan
  chapterTitle: string
  renderFingerprint?: string
}

export interface DurablePendingArtifact {
  filename: string
  bytes: number
  sha256: string
  durationSec: number
  totalFrames: number
  chapters?: ExportChapterSummary[]
  chaptersText?: string
  chaptersFilename?: string
  chapterWarnings?: string[]
}

export interface DurableJobRecord {
  recordVersion: 3
  job: ExportJob
  targetKind: 'work' | 'movement'
  members?: DurableExportMember[]
  workMetadata?: {
    title: string
    artist?: string
    album?: string
  }
  request?: ExportRequest
  filename?: string
  pendingArtifact?: DurablePendingArtifact
  phase: DurableJobPhase
}

export interface ExportStoreLock {
  readonly lockPath: string
  readonly token: string
  release(): void
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

type LockInspection =
  | { state: 'missing' }
  | { state: 'unreadable'; code?: string; message: string }
  | { state: 'corrupt' }
  | { state: 'valid'; pid?: number; token?: string }

function inspectLockFile(lockPath: string): LockInspection {
  let raw: string
  try {
    raw = fs.readFileSync(lockPath, 'utf-8')
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') {
      return { state: 'missing' }
    }
    return {
      state: 'unreadable',
      code,
      message: err instanceof Error ? err.message : String(err),
    }
  }
  try {
    const parsed = JSON.parse(raw) as {
      pid?: unknown
      token?: unknown
    }
    return {
      state: 'valid',
      pid: typeof parsed.pid === 'number' ? parsed.pid : undefined,
      token: typeof parsed.token === 'string' ? parsed.token : undefined,
    }
  } catch {
    return { state: 'corrupt' }
  }
}

function readLockMetadata(lockPath: string): { pid?: number; token?: string } | null {
  const res = inspectLockFile(lockPath)
  return res.state === 'valid' ? { pid: res.pid, token: res.token } : null
}

/**
 * Acquire exclusive ownership of `.fermata-export-state` before running destructive startup
 * recovery, so a second Vite or CLI process in the same checkout cannot mark a live server's
 * active export jobs interrupted or delete their staging `.part` files.
 *
 * Uses atomic hard-link publication from pre-written temp files for both `export.lock` and
 * `export.lock.reclaim`. Challengers never unlink an existing `export.lock.reclaim` (failing
 * closed if an interrupted reclamation left one behind), making concurrent acquisition and
 * stale-lock reclamation strictly mutually exclusive under every process interleaving.
 */
export function acquireExportStoreLock(
  stateDir: string,
  opts?: { onReclaimAcquired?: () => void; onReclaimChecked?: () => void }
): { ok: true; lock: ExportStoreLock } | { ok: false; ownerPid?: number; message: string } {
  const resolvedStateDir = path.resolve(stateDir)
  fs.mkdirSync(resolvedStateDir, { recursive: true })
  const lockPath = path.join(resolvedStateDir, 'export.lock')
  const reclaimLockPath = path.join(resolvedStateDir, 'export.lock.reclaim')
  const token = `${process.pid}_${crypto.randomBytes(6).toString('hex')}`
  const reclaimToken = `${process.pid}_reclaim_${crypto.randomBytes(6).toString('hex')}`
  const tmpPath = path.join(resolvedStateDir, `.export.lock.${token}.tmp`)
  const reclaimTmpPath = path.join(resolvedStateDir, `.export.reclaim.${reclaimToken}.tmp`)
  const nowIso = new Date().toISOString()
  const payload = JSON.stringify({
    pid: process.pid,
    token,
    startedAt: nowIso,
  })
  const reclaimPayload = JSON.stringify({
    pid: process.pid,
    token: reclaimToken,
    startedAt: nowIso,
  })

  const busyResult = (ownerPid?: number) => ({
    ok: false as const,
    ownerPid,
    message:
      ownerPid !== undefined
        ? `Export store is already owned by another running Fermata process (pid ${ownerPid}). Stop that process or set a separate FERMATA_EXPORTS_DIR.`
        : 'Could not acquire exclusive lock on export state directory.',
  })

  const makeHandle = (): ExportStoreLock => {
    let released = false
    return {
      lockPath,
      token,
      release: () => {
        if (released) return
        released = true
        try {
          const current = readLockMetadata(lockPath)
          if (current?.token === token) {
            fs.unlinkSync(lockPath)
          }
        } catch {
          // ignore if already removed
        }
      },
    }
  }

  fs.writeFileSync(tmpPath, payload, { encoding: 'utf-8', flag: 'wx' })
  fs.writeFileSync(reclaimTmpPath, reclaimPayload, { encoding: 'utf-8', flag: 'wx' })
  try {
    try {
      fs.linkSync(tmpPath, lockPath)
      return { ok: true, lock: makeHandle() }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw err
      }
    }

    const existing = inspectLockFile(lockPath)
    if (existing.state === 'unreadable') {
      return {
        ok: false,
        message: `Cannot read existing export store lock (${lockPath}): ${existing.message}. Refusing to overwrite or unlink it.`,
      }
    }
    if (existing.state === 'valid' && existing.pid !== undefined && isPidAlive(existing.pid)) {
      return busyResult(existing.pid)
    }

    // Serialize stale-lock reclamation via a single-shot atomic hard-link mutex.
    // Never unlink an existing reclaim lock: if another process holds it (or crashed mid-reclaim),
    // fail closed so no interleaving can delete a live reclaimer's lock.
    try {
      fs.linkSync(reclaimTmpPath, reclaimLockPath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw err
      }
      const reclaimOwner = readLockMetadata(reclaimLockPath)
      if (reclaimOwner?.pid !== undefined && isPidAlive(reclaimOwner.pid)) {
        return busyResult(reclaimOwner.pid)
      }
      return {
        ok: false,
        ownerPid: reclaimOwner?.pid,
        message: `Export store reclaim lock (${reclaimLockPath}) exists from an interrupted recovery. Verify no Fermata server is running and remove it before retrying.`,
      }
    }

    try {
      opts?.onReclaimAcquired?.()
      const rechecked = inspectLockFile(lockPath)
      if (rechecked.state === 'unreadable') {
        return {
          ok: false,
          message: `Cannot read existing export store lock (${lockPath}): ${rechecked.message}. Refusing to overwrite or unlink it.`,
        }
      }
      if (rechecked.state === 'valid' && rechecked.pid !== undefined && isPidAlive(rechecked.pid)) {
        return busyResult(rechecked.pid)
      }
      opts?.onReclaimChecked?.()
      if (rechecked.state !== 'missing') {
        try {
          fs.unlinkSync(lockPath)
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
        }
      }
      try {
        fs.linkSync(tmpPath, lockPath)
        return { ok: true, lock: makeHandle() }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      }
    } finally {
      try {
        if (readLockMetadata(reclaimLockPath)?.token === reclaimToken) {
          fs.unlinkSync(reclaimLockPath)
        }
      } catch {
        // ignore
      }
    }
  } finally {
    for (const p of [tmpPath, reclaimTmpPath]) {
      try {
        if (fs.existsSync(p)) fs.unlinkSync(p)
      } catch {
        // ignore
      }
    }
  }

  return busyResult(readLockMetadata(lockPath)?.pid)
}

export function isValidJobId(id: unknown): id is string {
  return typeof id === 'string' && SAFE_JOB_ID_RE.test(id)
}

function isRecordObj(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

function normalizeProgress(raw: unknown): ExportJob['progress'] {
  if (!isRecordObj(raw)) {
    return { totalFrames: 0, capturedFrames: 0, submittedFrames: 0, percentage: 0 }
  }
  const num = (v: unknown, fallback = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback)
  return {
    ...(raw as unknown as ExportJob['progress']),
    totalFrames: num(raw.totalFrames),
    capturedFrames: num(raw.capturedFrames),
    submittedFrames: num(raw.submittedFrames),
    percentage: num(raw.percentage),
    chunks:
      isRecordObj(raw.chunks) &&
      typeof raw.chunks.total === 'number' &&
      typeof raw.chunks.completed === 'number' &&
      typeof raw.chunks.activeWorkers === 'number'
        ? {
            total: raw.chunks.total,
            completed: raw.chunks.completed,
            activeWorkers: raw.chunks.activeWorkers,
          }
        : undefined,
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

function isValidPersistedFramePlan(raw: unknown): raw is FramePlan {
  if (!isRecordObj(raw)) return false
  if (raw.fps !== 30 && raw.fps !== 60) return false
  const samplesPerFrame = EXPORT_AUDIO_SAMPLE_RATE / raw.fps
  return (
    typeof raw.startSec === 'number' &&
    Number.isFinite(raw.startSec) &&
    raw.startSec >= 0 &&
    typeof raw.endSec === 'number' &&
    Number.isFinite(raw.endSec) &&
    raw.endSec > raw.startSec &&
    (raw.scoreStartOffsetSec === undefined ||
      (typeof raw.scoreStartOffsetSec === 'number' && Number.isFinite(raw.scoreStartOffsetSec))) &&
    typeof raw.introFrames === 'number' &&
    Number.isInteger(raw.introFrames) &&
    raw.introFrames >= 0 &&
    typeof raw.scoreFrames === 'number' &&
    Number.isInteger(raw.scoreFrames) &&
    raw.scoreFrames > 0 &&
    typeof raw.outroFrames === 'number' &&
    Number.isInteger(raw.outroFrames) &&
    raw.outroFrames >= 0 &&
    typeof raw.introFadeOutFrames === 'number' &&
    Number.isInteger(raw.introFadeOutFrames) &&
    raw.introFadeOutFrames >= 0 &&
    typeof raw.outroFadeInFrames === 'number' &&
    Number.isInteger(raw.outroFadeInFrames) &&
    raw.outroFadeInFrames >= 0 &&
    typeof raw.frameCount === 'number' &&
    Number.isInteger(raw.frameCount) &&
    raw.frameCount === raw.introFrames + raw.scoreFrames + raw.outroFrames &&
    raw.viewportWidth === 1920 &&
    raw.viewportHeight === 1080 &&
    (raw.deviceScaleFactor === 1 || raw.deviceScaleFactor === 2) &&
    (raw.outputWidth === 1920 || raw.outputWidth === 3840) &&
    (raw.outputHeight === 1080 || raw.outputHeight === 2160) &&
    typeof raw.introAudioSamples === 'number' &&
    Number.isInteger(raw.introAudioSamples) &&
    raw.introAudioSamples >= 0 &&
    typeof raw.sourceAudioSamples === 'number' &&
    Number.isInteger(raw.sourceAudioSamples) &&
    raw.sourceAudioSamples > 0 &&
    typeof raw.outputAudioSamples === 'number' &&
    Number.isInteger(raw.outputAudioSamples) &&
    raw.outputAudioSamples === raw.frameCount * samplesPerFrame &&
    typeof raw.outputDurationSec === 'number' &&
    Number.isFinite(raw.outputDurationSec) &&
    raw.outputDurationSec > 0
  )
}

function parsePersistedMembers(raw: unknown): DurableExportMember[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const parsed: DurableExportMember[] = []
  for (const item of raw) {
    if (!isRecordObj(item)) return undefined
    if (
      typeof item.movementId !== 'string' ||
      !item.movementId.trim() ||
      typeof item.sessionId !== 'string' ||
      !isValidSessionId(item.sessionId) ||
      typeof item.checkpointId !== 'string' ||
      !isValidJobId(item.checkpointId) ||
      typeof item.chapterTitle !== 'string' ||
      !isValidPersistedFramePlan(item.plan)
    ) {
      return undefined
    }
    parsed.push({
      movementId: item.movementId,
      sessionId: item.sessionId,
      checkpointId: item.checkpointId,
      plan: item.plan,
      chapterTitle: item.chapterTitle,
      ...(typeof item.renderFingerprint === 'string'
        ? { renderFingerprint: item.renderFingerprint }
        : {}),
    })
  }
  return parsed
}

function parsePendingArtifact(raw: unknown): DurablePendingArtifact | undefined {
  if (!isRecordObj(raw)) return undefined
  if (
    !isValidExportFilename(raw.filename) ||
    typeof raw.bytes !== 'number' ||
    !Number.isInteger(raw.bytes) ||
    raw.bytes <= 0 ||
    typeof raw.sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/i.test(raw.sha256) ||
    typeof raw.durationSec !== 'number' ||
    !Number.isFinite(raw.durationSec) ||
    raw.durationSec <= 0 ||
    typeof raw.totalFrames !== 'number' ||
    !Number.isInteger(raw.totalFrames) ||
    raw.totalFrames <= 0
  ) {
    return undefined
  }
  return {
    filename: raw.filename,
    bytes: raw.bytes,
    sha256: raw.sha256.toLowerCase(),
    durationSec: raw.durationSec,
    totalFrames: raw.totalFrames,
    ...(Array.isArray(raw.chapters) ? { chapters: raw.chapters as ExportChapterSummary[] } : {}),
    ...(typeof raw.chaptersText === 'string' ? { chaptersText: raw.chaptersText } : {}),
    ...(typeof raw.chaptersFilename === 'string' ? { chaptersFilename: raw.chaptersFilename } : {}),
    ...(Array.isArray(raw.chapterWarnings)
      ? { chapterWarnings: raw.chapterWarnings as string[] }
      : {}),
  }
}

function parsePersistedRecord(raw: unknown, expectedId: string): DurableJobRecord | null {
  if (!isRecordObj(raw) || raw.recordVersion !== DURABLE_JOB_RECORD_VERSION || !isRecordObj(raw.job)) {
    return null
  }
  const job = raw.job as unknown as ExportJob
  if (
    !isValidJobId(job.id) ||
    job.id !== expectedId ||
    typeof job.status !== 'string' ||
    typeof job.createdAt !== 'string'
  ) {
    return null
  }
  const targetKind: 'work' | 'movement' =
    raw.targetKind === 'work' || job.targetKind === 'work' ? 'work' : 'movement'
  job.targetKind = targetKind
  job.progress = normalizeProgress((raw.job as Record<string, unknown>).progress)
  const phaseRaw = raw.phase
  const phase: DurableJobPhase =
    phaseRaw === 'queued' ||
    phaseRaw === 'rendering' ||
    phaseRaw === 'muxing' ||
    phaseRaw === 'publishing' ||
    phaseRaw === 'terminal'
      ? phaseRaw
      : isExportJobActive(job.status)
        ? 'rendering'
        : 'terminal'

  const members = parsePersistedMembers(raw.members)
  const filename = isValidExportFilename(raw.filename) ? raw.filename : undefined
  const validatedReq = raw.request !== undefined ? validateExportRequest(raw.request) : null
  const request = validatedReq?.ok ? validatedReq.request : undefined
  const pendingArtifact = parsePendingArtifact(raw.pendingArtifact)
  const workMetadata =
    isRecordObj(raw.workMetadata) && typeof raw.workMetadata.title === 'string'
      ? {
          title: raw.workMetadata.title,
          ...(typeof raw.workMetadata.artist === 'string' ? { artist: raw.workMetadata.artist } : {}),
          ...(typeof raw.workMetadata.album === 'string' ? { album: raw.workMetadata.album } : {}),
        }
      : undefined

  return {
    recordVersion: DURABLE_JOB_RECORD_VERSION,
    job,
    targetKind,
    members,
    workMetadata,
    request,
    filename,
    pendingArtifact,
    phase,
  }
}

export class JobStore {
  private readonly jobsDir: string
  private readonly exportsDir: string

  constructor(jobsDir: string, exportsDir: string) {
    this.jobsDir = path.resolve(jobsDir)
    this.exportsDir = path.resolve(exportsDir)
    fs.mkdirSync(this.jobsDir, { recursive: true })
  }

  private filePathFor(jobId: string): string {
    if (!isValidJobId(jobId)) {
      throw new Error(`Invalid export job ID: ${String(jobId)}`)
    }
    const target = path.resolve(this.jobsDir, `${jobId}.json`)
    if (!target.startsWith(this.jobsDir + path.sep)) {
      throw new Error(`Job path escapes jobsDir: ${jobId}`)
    }
    return target
  }

  public saveRecordAtomic(record: DurableJobRecord): void {
    const target = this.filePathFor(record.job.id)
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(record, null, 2), 'utf-8')
    fs.renameSync(tmp, target)
  }

  public saveAtomic(job: ExportJob): void {
    this.saveRecordAtomic({
      recordVersion: DURABLE_JOB_RECORD_VERSION,
      job,
      targetKind: job.targetKind ?? 'movement',
      phase: isExportJobActive(job.status) ? 'rendering' : 'terminal',
    })
  }

  public loadAndRecoverRecords(nowMs = Date.now()): {
    records: DurableJobRecord[]
    expiredSessionIds: string[]
    expiredCheckpointIds: string[]
    hadReadErrors: boolean
  } {
    if (!fs.existsSync(this.jobsDir)) {
      return { records: [], expiredSessionIds: [], expiredCheckpointIds: [], hadReadErrors: false }
    }
    const recovered: DurableJobRecord[] = []
    const expiredSessionIds: string[] = []
    const expiredCheckpointIds: string[] = []
    let hadReadErrors = false
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(this.jobsDir, { withFileTypes: true })
    } catch {
      return { records: [], expiredSessionIds: [], expiredCheckpointIds: [], hadReadErrors: true }
    }

    const expireMembers = (record: DurableJobRecord) => {
      if (!record.members) return
      for (const m of record.members) {
        expiredSessionIds.push(m.sessionId)
        expiredCheckpointIds.push(m.checkpointId)
      }
      record.members = undefined
    }

    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue
      const expectedId = ent.name.slice(0, -'.json'.length)
      if (!isValidJobId(expectedId)) continue
      const fullPath = this.filePathFor(expectedId)
      try {
        const lstat = fs.lstatSync(fullPath)
        if (lstat.isSymbolicLink() || !lstat.isFile()) continue
        const raw = JSON.parse(fs.readFileSync(fullPath, 'utf-8')) as unknown
        const record = parsePersistedRecord(raw, expectedId)
        if (!record) continue

        let dirty = false
        const { job } = record

        if (job.status === 'cancelling') {
          // Preserve user cancellation intent across restarts so cancelled jobs never become resumable
          job.status = 'cancelled'
          job.artifact = undefined
          job.queuePosition = undefined
          job.resumable = false
          job.checkpointBytes = undefined
          job.finishedAt = new Date(nowMs).toISOString()
          job.error = undefined
          if (job.progress) {
            job.progress = { ...job.progress, stageLabel: 'Cancelled' }
          }
          expireMembers(record)
          record.pendingArtifact = undefined
          record.phase = 'terminal'
          removeStagingPartForJob(this.exportsDir, job.id)
          dirty = true
        } else if (isExportJobActive(job.status)) {
          // Reconcile verified MP4 published right before a crash ONLY when staged SHA-256 & byte size match
          const pending = record.pendingArtifact
          const publishedPath = pending
            ? resolveSafeArtifactPath(this.exportsDir, pending.filename)
            : null
          let verifiedPublished = false
          if (publishedPath && pending) {
            try {
              const stat = fs.statSync(publishedPath)
              if (stat.isFile() && stat.size === pending.bytes) {
                const actualSha = sha256FileSync(publishedPath)
                if (actualSha === pending.sha256) {
                  verifiedPublished = true
                  if (pending.chaptersText && pending.chaptersFilename) {
                    const sidecarPath = path.join(path.dirname(publishedPath), pending.chaptersFilename)
                    if (!fs.existsSync(sidecarPath)) {
                      try {
                        writeChaptersSidecarAtomic(publishedPath, pending.chaptersText)
                      } catch {
                        // best effort sidecar repair
                      }
                    }
                  }
                }
              }
            } catch {
              verifiedPublished = false
            }
          }

          if (verifiedPublished && pending) {
            job.status = 'completed'
            job.queuePosition = undefined
            job.resumable = false
            job.finishedAt = job.finishedAt ?? new Date(nowMs).toISOString()
            job.error = undefined
            job.artifact = {
              filename: pending.filename,
              bytes: pending.bytes,
              durationSec: pending.durationSec,
              downloadUrl: `/api/export/jobs/${encodeURIComponent(job.id)}/download`,
              ...(pending.chapters ? { chapters: pending.chapters } : {}),
              ...(pending.chaptersText ? { chaptersText: pending.chaptersText } : {}),
              ...(pending.chaptersFilename
                ? {
                    chaptersFilename: pending.chaptersFilename,
                    chaptersDownloadUrl: `/api/export/jobs/${encodeURIComponent(job.id)}/chapters`,
                  }
                : {}),
              ...(pending.chapterWarnings ? { chapterWarnings: pending.chapterWarnings } : {}),
            }
            if (job.progress) {
              job.progress = {
                ...job.progress,
                percentage: 100,
                etaSec: 0,
                stageLabel: 'Completed',
              }
            }
            expireMembers(record)
            record.pendingArtifact = undefined
            record.phase = 'terminal'
            removeStagingPartForJob(this.exportsDir, job.id)
            dirty = true
          } else {
            const hasDurableInputs = Boolean(
              record.members && record.members.length > 0 && record.request && record.filename
            )
            job.status = 'interrupted'
            job.artifact = undefined
            job.queuePosition = undefined
            job.finishedAt = new Date(nowMs).toISOString()
            job.resumable = hasDurableInputs
            job.error = {
              code: 'SERVER_INTERRUPTED',
              message: 'Export was interrupted when the local server restarted.',
              retryable: true,
            }
            record.pendingArtifact = undefined
            record.phase = 'terminal'
            removeStagingPartForJob(this.exportsDir, job.id)
            dirty = true
          }
        } else if (job.status === 'completed' && job.artifact) {
          const exists = resolveSafeArtifactPath(this.exportsDir, job.artifact.filename)
          if (!exists) {
            job.artifact = undefined
            dirty = true
          }
        }

        // Enforce 7-day retention on resumable jobs so abandoned sessions/checkpoints don't accumulate forever
        if (job.resumable) {
          const refTime = Date.parse(job.finishedAt ?? job.createdAt)
          if (Number.isFinite(refTime) && nowMs - refTime > RESUMABLE_RETENTION_MS) {
            job.resumable = false
            job.checkpointBytes = undefined
            expireMembers(record)
            dirty = true
          }
        }

        if (dirty) {
          try {
            const hasExtraFields = Boolean(
              (record.members && record.members.length > 0) ||
                record.request ||
                record.filename ||
                record.workMetadata ||
                record.pendingArtifact
            )
            if (hasExtraFields) {
              this.saveRecordAtomic(record)
            } else {
              this.saveAtomic(job)
            }
          } catch (saveErr) {
            console.warn(
              `[fermata-export] Failed to persist recovered job ${job.id}:`,
              saveErr instanceof Error ? saveErr.message : String(saveErr)
            )
          }
        }
        recovered.push(record)
      } catch {
        // Flag read error so startup GC does not treat an unreadable owner as an orphan
        hadReadErrors = true
      }
    }

    recovered.sort((a, b) => b.job.createdAt.localeCompare(a.job.createdAt))

    // Exempt resumable jobs from the 40-item history cap so durable checkpoints are never silently evicted
    const resumableRecords = recovered.filter((r) => r.job.resumable)
    const historyRecords = recovered.filter((r) => !r.job.resumable)
    if (historyRecords.length > MAX_PERSISTED_HISTORY_JOBS) {
      const drop = historyRecords.splice(MAX_PERSISTED_HISTORY_JOBS)
      for (const old of drop) {
        if (old.members) {
          for (const m of old.members) {
            expiredSessionIds.push(m.sessionId)
            expiredCheckpointIds.push(m.checkpointId)
          }
        }
        try {
          if (isValidJobId(old.job.id)) {
            fs.unlinkSync(this.filePathFor(old.job.id))
          }
        } catch {
          // ignore
        }
      }
    }

    const kept = [...resumableRecords, ...historyRecords].sort((a, b) =>
      b.job.createdAt.localeCompare(a.job.createdAt)
    )
    return { records: kept, expiredSessionIds, expiredCheckpointIds, hadReadErrors }
  }

  public loadAndRecover(): ExportJob[] {
    return this.loadAndRecoverRecords().records.map((r) => r.job)
  }
}
