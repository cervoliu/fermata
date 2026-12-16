import fs from 'node:fs'
import path from 'node:path'
import { isExportJobActive, type ExportJob } from '../../src/export/contracts'
import { removeStagingPartForJob, resolveSafeArtifactPath } from './outputStore'

const MAX_PERSISTED_JOBS = 40
export const SAFE_JOB_ID_RE = /^exp_[a-z0-9_]{6,48}$/i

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
          job.status = 'interrupted'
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
