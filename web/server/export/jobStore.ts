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

/**
 * Acquire exclusive ownership of `.fermata-export-state` before running destructive startup
 * recovery, so a second Vite process in the same checkout cannot mark a live server's active
 * export jobs interrupted or delete their staging `.part` files.
 */
export function acquireExportStoreLock(
  stateDir: string
): { ok: true; lock: ExportStoreLock } | { ok: false; ownerPid?: number; message: string } {
  const resolvedStateDir = path.resolve(stateDir)
  fs.mkdirSync(resolvedStateDir, { recursive: true })
  const lockPath = path.join(resolvedStateDir, 'export.lock')
  const token = `${process.pid}_${crypto.randomBytes(6).toString('hex')}`
  const payload = JSON.stringify({
    pid: process.pid,
    token,
    startedAt: new Date().toISOString(),
  })

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx')
      try {
        fs.writeFileSync(fd, payload, 'utf-8')
      } finally {
        fs.closeSync(fd)
      }
      let released = false
      const release = () => {
        if (released) return
        released = true
        try {
          const current = JSON.parse(fs.readFileSync(lockPath, 'utf-8')) as { token?: string }
          if (current.token === token) {
            fs.unlinkSync(lockPath)
          }
        } catch {
          // ignore if already removed
        }
      }
      return { ok: true, lock: { lockPath, token, release } }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw err
      }
      // Inspect existing lock owner
      let existingPid: number | undefined
      try {
        const raw = JSON.parse(fs.readFileSync(lockPath, 'utf-8')) as { pid?: number }
        if (typeof raw.pid === 'number') existingPid = raw.pid
      } catch {
        // Corrupt/empty lock file from crashed process -> treat as stale
      }

      if (existingPid !== undefined && isPidAlive(existingPid)) {
        return {
          ok: false,
          ownerPid: existingPid,
          message: `Export store is already owned by another running Fermata process (pid ${existingPid}). Stop that process or set a separate FERMATA_EXPORTS_DIR.`,
        }
      }

      // Stale lock from dead process: remove and retry once
      try {
        fs.unlinkSync(lockPath)
      } catch {
        // ignore race
      }
    }
  }

  return {
    ok: false,
    message: 'Could not acquire exclusive lock on export state directory.',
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
            this.saveAtomic(job)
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
            this.saveAtomic(job)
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
