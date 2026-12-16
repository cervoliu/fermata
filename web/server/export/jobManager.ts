import crypto from 'node:crypto'
import {
  isExportJobActive,
  isExportJobRunning,
  type ExportEncoder,
  type ExportJob,
  type ExportProgress,
  type ExportRequestV1,
  type FramePlan,
} from '../../src/export/contracts'
import { computeFramePlan } from '../../src/export/framePlan'
import type { LocalSecurityContext } from '../localRequest'
import {
  discoverBrowser,
  EXPORT_LIMITS,
  probeExportHealth,
  type DiscoveredBrowser,
} from './capabilities'
import { runExportWorker } from './exportWorker'
import { acquireExportStoreLock, JobStore, type ExportStoreLock } from './jobStore'
import {
  buildExportFilename,
  ensureExportDirs,
  resolveExportPaths,
  resolveSafeArtifactPath,
  type ExportPaths,
} from './outputStore'
import { SessionStore, type SessionRecord } from './sessionStore'

interface InternalJobEntry {
  job: ExportJob
  session?: SessionRecord
  plan?: FramePlan
  filename?: string
  abortController?: AbortController
}

const PROGRESS_PERSIST_INTERVAL_MS = 1000

export class ExportJobManager {
  private readonly webRoot: string
  private readonly security: LocalSecurityContext
  private readonly getServerOrigin: () => string
  private readonly paths: ExportPaths
  public readonly sessions: SessionStore
  private readonly jobStore: JobStore
  private readonly storeLock: ExportStoreLock
  private readonly onProcessExit: () => void

  private readonly entries = new Map<string, InternalJobEntry>()
  private readonly idempotencyIndex = new Map<string, string>()
  private readonly queue: string[] = []
  private activeJobId: string | null = null
  private shuttingDown = false
  private lastProgressPersistMs = 0

  constructor(params: {
    webRoot: string
    security: LocalSecurityContext
    getServerOrigin: () => string
  }) {
    this.webRoot = params.webRoot
    this.security = params.security
    this.getServerOrigin = params.getServerOrigin
    this.paths = resolveExportPaths(this.webRoot)
    ensureExportDirs(this.paths)

    const lockResult = acquireExportStoreLock(this.paths.stateDir)
    if (!lockResult.ok) {
      throw new Error(lockResult.message)
    }
    this.storeLock = lockResult.lock
    this.onProcessExit = () => {
      this.storeLock.release()
    }
    process.once('exit', this.onProcessExit)

    this.sessions = new SessionStore(this.paths.sessionsDir)
    this.jobStore = new JobStore(this.paths.jobsDir, this.paths.exportsDir)

    const recovered = this.jobStore.loadAndRecover()
    for (const job of recovered) {
      this.entries.set(job.id, { job })
    }
    this.sessions.pruneAbandoned()
  }

  public getPaths(): ExportPaths {
    return this.paths
  }

  private trySaveJob(job: ExportJob): boolean {
    try {
      this.jobStore.saveAtomic(job)
      return true
    } catch (err) {
      console.warn(
        `[fermata-export] Failed to persist job metadata for ${job.id}:`,
        err instanceof Error ? err.message : String(err)
      )
      return false
    }
  }

  public listJobs(): ExportJob[] {
    this.refreshQueuePositions()
    return Array.from(this.entries.values())
      .map((e) => ({ ...e.job, progress: { ...e.job.progress } }))
      .sort((a, b) => {
        const aRun = isExportJobRunning(a.status) ? 0 : a.status === 'queued' ? 1 : 2
        const bRun = isExportJobRunning(b.status) ? 0 : b.status === 'queued' ? 1 : 2
        if (aRun !== bRun) return aRun - bRun
        if (aRun === 1 && bRun === 1) {
          return (a.queuePosition ?? 999) - (b.queuePosition ?? 999)
        }
        return b.createdAt.localeCompare(a.createdAt)
      })
  }

  public getJob(jobId: string): ExportJob | null {
    const entry = this.entries.get(jobId)
    if (!entry) return null
    this.refreshQueuePositions()
    return { ...entry.job, progress: { ...entry.job.progress } }
  }

  public resolveDownloadPath(jobId: string): { filePath: string; filename: string } | null {
    const entry = this.entries.get(jobId)
    if (!entry || entry.job.status !== 'completed' || !entry.job.artifact) {
      return null
    }
    const safe = resolveSafeArtifactPath(this.paths.exportsDir, entry.job.artifact.filename)
    if (!safe) return null
    return { filePath: safe, filename: entry.job.artifact.filename }
  }

  public async enqueue(
    req: ExportRequestV1
  ): Promise<
    | { ok: true; job: ExportJob; deduplicated: boolean }
    | { ok: false; status: number; message: string }
  > {
    if (this.shuttingDown) {
      return { ok: false, status: 503, message: 'Server is shutting down' }
    }

    const existingBeforeProbe = this.idempotencyIndex.get(req.idempotencyKey)
    if (existingBeforeProbe) {
      const existing = this.getJob(existingBeforeProbe)
      if (existing) {
        return { ok: true, job: existing, deduplicated: true }
      }
    }

    const { health, browser } = await probeExportHealth(this.webRoot)

    // Re-check mutable state synchronously after the async health probe to prevent admission races
    if (this.shuttingDown) {
      return { ok: false, status: 503, message: 'Server is shutting down' }
    }
    const existingId = this.idempotencyIndex.get(req.idempotencyKey)
    if (existingId) {
      const existing = this.getJob(existingId)
      if (existing) {
        return { ok: true, job: existing, deduplicated: true }
      }
    }
    if (!health.available) {
      const reason = health.problems[0]?.message ?? 'Export dependencies are unavailable.'
      return { ok: false, status: 503, message: reason }
    }
    if (!health.ffmpeg.encoders.includes(req.encoder)) {
      return {
        ok: false,
        status: 422,
        message: `Requested encoder "${req.encoder}" is not available on this host.`,
      }
    }

    if (this.queue.length >= EXPORT_LIMITS.maxQueuedJobs) {
      return {
        ok: false,
        status: 429,
        message: `Export queue is full (max ${EXPORT_LIMITS.maxQueuedJobs} queued jobs).`,
      }
    }

    const rec = this.sessions.get(req.sessionId)
    if (!rec) {
      return { ok: false, status: 404, message: 'Render session not found' }
    }
    if (rec.sealed) {
      return { ok: false, status: 409, message: 'Render session is already sealed by another job' }
    }

    const planResult = computeFramePlan({
      meter: rec.snapshot.movement.meter,
      alignment: rec.snapshot.recording.alignment,
      durationSec: rec.snapshot.recording.durationSec,
      globalDelayMs: rec.snapshot.recording.globalDelayMs,
      resolution: req.resolution,
      fps: req.fps,
      scope: req.scope,
    })
    if (!planResult.ok) {
      return { ok: false, status: 422, message: planResult.message }
    }

    const sealed = this.sessions.seal(req.sessionId)
    if (!sealed.ok) {
      return { ok: false, status: sealed.status, message: sealed.message }
    }

    const jobId = `exp_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`
    const workTitle = `${rec.snapshot.movement.work.title} · ${rec.snapshot.movement.title}`
    const filename = buildExportFilename({
      workTitle,
      filenameLabel: req.filenameLabel,
      scope: req.scope,
      resolution: req.resolution,
      fps: req.fps,
      jobId,
    })

    const job: ExportJob = {
      id: jobId,
      status: 'queued',
      resolution: req.resolution,
      fps: req.fps,
      encoder: req.encoder,
      scope: req.scope,
      workTitle,
      recordingLabel: rec.snapshot.recording.label,
      createdAt: new Date().toISOString(),
      queuePosition: this.queue.length + 1,
      progress: {
        totalFrames: planResult.plan.frameCount,
        capturedFrames: 0,
        submittedFrames: 0,
        percentage: 0,
        stageLabel: 'Queued for background render…',
      },
    }

    // Transactional persistence before committing to queue
    if (!this.trySaveJob(job)) {
      this.sessions.unseal(req.sessionId)
      return {
        ok: false,
        status: 507,
        message: 'Could not persist export job metadata (check disk space and permissions).',
      }
    }

    this.entries.set(jobId, {
      job,
      session: sealed.record,
      plan: planResult.plan,
      filename,
    })
    this.idempotencyIndex.set(req.idempotencyKey, jobId)
    this.queue.push(jobId)
    this.refreshQueuePositions()

    this.pumpQueue(browser)
    return { ok: true, job: this.getJob(jobId)!, deduplicated: false }
  }

  public cancel(jobId: string): { ok: true; job: ExportJob } | { ok: false; status: number; message: string } {
    const entry = this.entries.get(jobId)
    if (!entry) {
      return { ok: false, status: 404, message: 'Export job not found' }
    }
    if (!isExportJobActive(entry.job.status)) {
      return { ok: true, job: this.getJob(jobId)! }
    }

    const qIdx = this.queue.indexOf(jobId)
    if (qIdx >= 0) {
      this.queue.splice(qIdx, 1)
      entry.job.status = 'cancelled'
      entry.job.queuePosition = undefined
      entry.job.finishedAt = new Date().toISOString()
      entry.job.progress.stageLabel = 'Cancelled'
      if (entry.session) {
        this.sessions.deleteInternal(entry.session.sessionId)
        entry.session = undefined
      }
      this.refreshQueuePositions()
      this.trySaveJob(entry.job)
      return { ok: true, job: this.getJob(jobId)! }
    }

    if (this.activeJobId === jobId) {
      entry.job.status = 'cancelling'
      entry.job.progress.stageLabel = 'Cancelling…'
      this.trySaveJob(entry.job)
      entry.abortController?.abort()
      return { ok: true, job: this.getJob(jobId)! }
    }

    return { ok: true, job: this.getJob(jobId)! }
  }

  public shutdown(): void {
    this.shuttingDown = true
    while (this.queue.length > 0) {
      const id = this.queue.shift()!
      const entry = this.entries.get(id)
      if (!entry) continue
      entry.job.status = 'interrupted'
      entry.job.queuePosition = undefined
      entry.job.finishedAt = new Date().toISOString()
      entry.job.error = {
        code: 'SERVER_INTERRUPTED',
        message: 'Server shut down before export started.',
        retryable: true,
      }
      this.trySaveJob(entry.job)
      if (entry.session) {
        this.sessions.deleteInternal(entry.session.sessionId)
        entry.session = undefined
      }
    }
    if (this.activeJobId) {
      const active = this.entries.get(this.activeJobId)
      if (active) {
        active.abortController?.abort()
      }
    }
    this.sessions.purgeAllUnsealed()
    process.off('exit', this.onProcessExit)
    this.storeLock.release()
  }

  private refreshQueuePositions(): void {
    for (const entry of this.entries.values()) {
      entry.job.queuePosition = undefined
    }
    this.queue.forEach((id, idx) => {
      const entry = this.entries.get(id)
      if (entry) entry.job.queuePosition = idx + 1
    })
  }

  private pumpQueue(preDiscoveredBrowser?: DiscoveredBrowser): void {
    if (this.activeJobId || this.shuttingDown) return
    const nextId = this.queue.shift()
    if (!nextId) return
    const entry = this.entries.get(nextId)
    if (!entry || !entry.session || !entry.plan || !entry.filename) {
      this.pumpQueue(preDiscoveredBrowser)
      return
    }

    this.activeJobId = nextId
    this.refreshQueuePositions()

    const ac = new AbortController()
    entry.abortController = ac
    entry.job.status = 'preparing'
    entry.job.startedAt = new Date().toISOString()
    this.trySaveJob(entry.job)

    const session = entry.session
    const plan = entry.plan
    const filename = entry.filename
    const encoder: ExportEncoder = entry.job.encoder

    void (async () => {
      const browser = preDiscoveredBrowser ?? (await discoverBrowser())
      return runExportWorker({
        jobId: nextId,
        session,
        plan,
        encoder,
        filename,
        exportsDir: this.paths.exportsDir,
        serverOrigin: this.getServerOrigin(),
        browser,
        security: this.security,
        signal: ac.signal,
        onStage: (status, progress) => {
          if (entry.job.status === 'cancelling') return
          entry.job.status = status
          entry.job.progress = progress
          this.trySaveJob(entry.job)
          this.lastProgressPersistMs = Date.now()
        },
        onProgress: (progress: ExportProgress) => {
          if (entry.job.status === 'cancelling') return
          entry.job.progress = progress
          const now = Date.now()
          if (now - this.lastProgressPersistMs >= PROGRESS_PERSIST_INTERVAL_MS) {
            this.lastProgressPersistMs = now
            this.trySaveJob(entry.job)
          }
        },
        onBeforePublish: (artifact) => {
          // Durably record pending artifact metadata before atomic MP4 publish; throws if disk
          // cannot store the metadata so we never publish an un-reconcilable file.
          entry.job.artifact = artifact
          this.jobStore.saveAtomic(entry.job)
        },
      })
    })()
      .then((res) => {
        entry.job.finishedAt = new Date().toISOString()
        if (res.ok) {
          entry.job.status = 'completed'
          entry.job.progress = res.progress
          entry.job.artifact = res.artifact
          if (!this.trySaveJob(entry.job) && !this.trySaveJob(entry.job)) {
            console.warn(
              `[fermata-export] Terminal completed metadata save failed for ${nextId}; artifact metadata was pre-persisted for restart reconciliation.`
            )
          }
        } else if (res.cancelled) {
          entry.job.status = this.shuttingDown ? 'interrupted' : 'cancelled'
          entry.job.artifact = undefined
          entry.job.progress.stageLabel = this.shuttingDown ? 'Interrupted' : 'Cancelled'
          if (this.shuttingDown) {
            entry.job.error = {
              code: 'SERVER_INTERRUPTED',
              message: 'Server shut down during export.',
              retryable: true,
            }
          }
          this.trySaveJob(entry.job)
        } else {
          entry.job.status = 'failed'
          entry.job.artifact = undefined
          entry.job.error = res.failure
          entry.job.progress.stageLabel = 'Failed'
          this.trySaveJob(entry.job)
        }
      })
      .catch((err: unknown) => {
        entry.job.finishedAt = new Date().toISOString()
        entry.job.status = 'failed'
        entry.job.artifact = undefined
        entry.job.error = {
          code: 'INTERNAL_ERROR',
          message: err instanceof Error ? err.message : String(err),
          retryable: true,
        }
        entry.job.progress.stageLabel = 'Failed'
        this.trySaveJob(entry.job)
      })
      .finally(() => {
        this.sessions.deleteInternal(session.sessionId)
        entry.session = undefined
        entry.abortController = undefined
        this.activeJobId = null
        if (!this.shuttingDown) {
          this.pumpQueue()
        }
      })
  }
}
