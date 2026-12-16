import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isExportJobActive, type ExportJob } from '../../src/export/contracts'
import { removeStagingPartForJob, resolveSafeArtifactPath } from './outputStore'

const MAX_PERSISTED_JOBS = 40
export const SAFE_JOB_ID_RE = /^exp_[a-z0-9_]{6,48}$/i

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
 * recovery, so a second Vite process in the same checkout cannot mark a live server's active
 * export jobs interrupted or delete their staging `.part` files.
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
      // Re-verify under the exclusive reclaim mutex before unlinking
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
      // Only unlink if a stale/corrupt lock was actually observed; when export.lock is already
      // missing (previous owner released it), skip unlink so we cannot delete a new fast-path
      // owner's lock published while we paused.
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

  public saveAtomic(job: ExportJob): void {
    const target = this.filePathFor(job.id)
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(job, null, 2), 'utf-8')
    fs.renameSync(tmp, target)
  }

  public loadAndRecover(): ExportJob[] {
    if (!fs.existsSync(this.jobsDir)) return []
    const recovered: ExportJob[] = []
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(this.jobsDir, { withFileTypes: true })
    } catch {
      return []
    }

    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue
      const expectedId = ent.name.slice(0, -'.json'.length)
      if (!isValidJobId(expectedId)) continue
      const fullPath = this.filePathFor(expectedId)
      try {
        const job = JSON.parse(fs.readFileSync(fullPath, 'utf-8')) as ExportJob
        if (
          !job ||
          !isValidJobId(job.id) ||
          job.id !== expectedId ||
          typeof job.status !== 'string' ||
          typeof job.createdAt !== 'string'
        ) {
          continue
        }

        if (isExportJobActive(job.status)) {
          // Reconcile verified MP4 published right before a crash or failed terminal metadata save
          const publishedPath = job.artifact
            ? resolveSafeArtifactPath(this.exportsDir, job.artifact.filename)
            : null
          if (publishedPath && job.artifact) {
            const stat = fs.statSync(publishedPath)
            job.status = 'completed'
            job.queuePosition = undefined
            job.finishedAt = job.finishedAt ?? new Date().toISOString()
            job.error = undefined
            job.artifact = {
              ...job.artifact,
              bytes: stat.size,
              downloadUrl: `/api/export/jobs/${encodeURIComponent(job.id)}/download`,
            }
            if (job.progress) {
              job.progress = {
                ...job.progress,
                percentage: 100,
                etaSec: 0,
                stageLabel: 'Completed',
              }
            }
            removeStagingPartForJob(this.exportsDir, job.id)
            try {
              this.saveAtomic(job)
            } catch (saveErr) {
              console.warn(
                `[fermata-export] Failed to persist reconciled completed job ${job.id}:`,
                saveErr instanceof Error ? saveErr.message : String(saveErr)
              )
            }
          } else {
            job.status = 'interrupted'
            job.artifact = undefined
            job.queuePosition = undefined
            job.finishedAt = new Date().toISOString()
            job.error = {
              code: 'SERVER_INTERRUPTED',
              message: 'Export was interrupted when the local server restarted.',
              retryable: true,
            }
            // Only remove staging part belonging strictly to THIS interrupted Fermata job
            removeStagingPartForJob(this.exportsDir, job.id)
            try {
              this.saveAtomic(job)
            } catch (saveErr) {
              console.warn(
                `[fermata-export] Failed to persist recovered interrupted job ${job.id}:`,
                saveErr instanceof Error ? saveErr.message : String(saveErr)
              )
            }
          }
        } else if (job.status === 'completed' && job.artifact) {
          const exists = resolveSafeArtifactPath(this.exportsDir, job.artifact.filename)
          if (!exists) {
            job.artifact = undefined
          }
        }
        recovered.push(job)
      } catch {
        // Skip corrupted job JSON
      }
    }

    recovered.sort((a, b) => b.createdAt.localeCompare(a.createdAt))

    if (recovered.length > MAX_PERSISTED_JOBS) {
      const drop = recovered.splice(MAX_PERSISTED_JOBS)
      for (const old of drop) {
        try {
          if (isValidJobId(old.id)) {
            fs.unlinkSync(this.filePathFor(old.id))
          }
        } catch {
          // ignore
        }
      }
    }

    return recovered
  }
}
