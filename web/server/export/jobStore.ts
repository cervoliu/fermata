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

function readLockMetadata(lockPath: string): { pid?: number; token?: string } | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf-8')) as {
      pid?: unknown
      token?: unknown
    }
    return {
      pid: typeof parsed.pid === 'number' ? parsed.pid : undefined,
      token: typeof parsed.token === 'string' ? parsed.token : undefined,
    }
  } catch {
    return null
  }
}

/**
 * Acquire exclusive ownership of `.fermata-export-state` before running destructive startup
 * recovery, so a second Vite process in the same checkout cannot mark a live server's active
 * export jobs interrupted or delete their staging `.part` files.
 *
 * Uses atomic hard-link publication from a pre-written temp file (so `export.lock` is never
 * observable in an empty/half-written state) and an atomic `mkdir` reclaim mutex (so two
 * concurrent processes reclaiming a stale lock can never unlink each other's newly acquired lock).
 */
export function acquireExportStoreLock(
  stateDir: string
): { ok: true; lock: ExportStoreLock } | { ok: false; ownerPid?: number; message: string } {
  const resolvedStateDir = path.resolve(stateDir)
  fs.mkdirSync(resolvedStateDir, { recursive: true })
  const lockPath = path.join(resolvedStateDir, 'export.lock')
  const reclaimDir = path.join(resolvedStateDir, '.export.lock.reclaim')
  const token = `${process.pid}_${crypto.randomBytes(6).toString('hex')}`
  const tmpPath = path.join(resolvedStateDir, `.export.lock.${token}.tmp`)
  const payload = JSON.stringify({
    pid: process.pid,
    token,
    startedAt: new Date().toISOString(),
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
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.linkSync(tmpPath, lockPath)
        return { ok: true, lock: makeHandle() }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw err
        }
      }

      const existing = readLockMetadata(lockPath)
      if (existing?.pid !== undefined && isPidAlive(existing.pid)) {
        return {
          ok: false,
          ownerPid: existing.pid,
          message: `Export store is already owned by another running Fermata process (pid ${existing.pid}). Stop that process or set a separate FERMATA_EXPORTS_DIR.`,
        }
      }

      // Serialize stale-lock reclamation via an atomic directory lock
      let acquiredReclaim = false
      try {
        fs.mkdirSync(reclaimDir)
        acquiredReclaim = true
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw err
        }
        // Clean up abandoned reclaim dir only if clearly stale (> 10s old)
        try {
          const stat = fs.statSync(reclaimDir)
          if (Date.now() - stat.mtimeMs > 10_000) {
            fs.rmdirSync(reclaimDir)
          }
        } catch {
          // another process finished reclaiming
        }
        continue
      }

      try {
        // Re-verify under the reclaim mutex before unlinking
        const rechecked = readLockMetadata(lockPath)
        if (rechecked?.pid !== undefined && isPidAlive(rechecked.pid)) {
          return {
            ok: false,
            ownerPid: rechecked.pid,
            message: `Export store is already owned by another running Fermata process (pid ${rechecked.pid}). Stop that process or set a separate FERMATA_EXPORTS_DIR.`,
          }
        }
        try {
          fs.unlinkSync(lockPath)
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
        }
        try {
          fs.linkSync(tmpPath, lockPath)
          return { ok: true, lock: makeHandle() }
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
        }
      } finally {
        if (acquiredReclaim) {
          try {
            fs.rmdirSync(reclaimDir)
          } catch {
            // ignore
          }
        }
      }
    }
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath)
    } catch {
      // ignore
    }
  }

  const finalOwner = readLockMetadata(lockPath)
  return {
    ok: false,
    ownerPid: finalOwner?.pid,
    message:
      finalOwner?.pid !== undefined
        ? `Export store is already owned by another running Fermata process (pid ${finalOwner.pid}). Stop that process or set a separate FERMATA_EXPORTS_DIR.`
        : 'Could not acquire exclusive lock on export state directory.',
  }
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
