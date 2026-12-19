import crypto from 'node:crypto'
import {
  isExportJobActive,
  isExportJobRunning,
  type ExportEncoder,
  type ExportJob,
  type ExportProgress,
  type ExportRequest,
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
import { CheckpointStore } from './checkpointStore'
import { runExportWorker } from './exportWorker'
import {
  acquireExportStoreLock,
  DURABLE_JOB_RECORD_VERSION,
  isValidJobId,
  JobStore,
  type DurableJobPhase,
  type DurableJobRecord,
  type ExportStoreLock,
} from './jobStore'
import {
  buildExportFilename,
  ensureExportDirs,
  isValidExportFilename,
  resolveExportPaths,
  resolveSafeArtifactPath,
  type ExportPaths,
} from './outputStore'
import { SessionStore, type SessionRecord } from './sessionStore'

interface InternalJobEntry {
  job: ExportJob
  sessionId?: string
  session?: SessionRecord
  request?: ExportRequest
  plan?: FramePlan
  filename?: string
  renderFingerprint?: string
  phase: DurableJobPhase
  abortController?: AbortController
}

const PROGRESS_PERSIST_INTERVAL_MS = 1000

function cloneJob(job: ExportJob): ExportJob {
  const progress = job.progress ?? {
    totalFrames: 0,
    capturedFrames: 0,
    submittedFrames: 0,
    percentage: 0,
  }
  return {
    ...job,
    progress: {
      ...progress,
      ...(progress.chunks ? { chunks: { ...progress.chunks } } : {}),
    },
  }
}

export class ExportJobManager {
  private readonly webRoot: string
  private readonly security: LocalSecurityContext
  private readonly getServerOrigin: () => string
  private readonly paths: ExportPaths
  public readonly sessions: SessionStore
  private readonly jobStore: JobStore
  private readonly checkpoints: CheckpointStore
  private readonly storeLock: ExportStoreLock
  private readonly onProcessExit: () => void

  private readonly entries = new Map<string, InternalJobEntry>()
  private readonly idempotencyIndex = new Map<string, string>()
  private readonly queue: string[] = []
  private activeJobId: string | null = null
  private activeWorkerPromise: Promise<void> | null = null
  private shuttingDown = false
  private lockReleased = false
  private shutdownReleaseScheduled = false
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

    try {
      this.sessions = new SessionStore(this.paths.sessionsDir)
      this.jobStore = new JobStore(this.paths.jobsDir, this.paths.exportsDir)
      this.checkpoints = new CheckpointStore(this.paths.checkpointsDir)

      const { records, expiredSessionIds, hadReadErrors } = this.jobStore.loadAndRecoverRecords()
      for (const expiredId of expiredSessionIds) {
        this.sessions.deleteInternal(expiredId)
      }

      // Hydrate all referenced sealed sessions BEFORE running abandoned-session & checkpoint GC
      const protectedSessionIds = new Set<string>()
      const protectedJobIds = new Set<string>()
      for (const rec of records) {
        let hydratedSession: SessionRecord | undefined
        let dirty = false

        if (rec.job.resumable) {
          const loaded = rec.sessionId ? this.sessions.loadSealed(rec.sessionId) : null
          const hasDurableInputs = Boolean(
            loaded &&
              rec.sessionId &&
              rec.request &&
              rec.plan &&
              isValidExportFilename(rec.filename)
          )
          if (loaded && rec.sessionId && hasDurableInputs) {
            hydratedSession = loaded
            protectedSessionIds.add(rec.sessionId)
            protectedJobIds.add(rec.job.id)
            const cpBytes = this.checkpoints.computeCheckpointBytes(rec.job.id)
            const nextCheckpointBytes = cpBytes > 0 ? cpBytes : undefined
            if (rec.job.checkpointBytes !== nextCheckpointBytes) {
              rec.job.checkpointBytes = nextCheckpointBytes
              dirty = true
            }
          } else {
            if (rec.sessionId) {
              this.sessions.deleteInternal(rec.sessionId)
            }
            rec.job.resumable = false
            rec.job.checkpointBytes = undefined
            rec.sessionId = undefined
            this.checkpoints.deleteCheckpoint(rec.job.id)
            dirty = true
          }
        } else {
          // Clean checkpoints for completed, reconciled, expired, cancelled, or non-retryable jobs
          this.checkpoints.deleteCheckpoint(rec.job.id)
          if (rec.job.checkpointBytes !== undefined) {
            rec.job.checkpointBytes = undefined
            dirty = true
          }
        }

        if (dirty) {
          this.trySaveRecord(rec)
        }

        this.entries.set(rec.job.id, {
          job: rec.job,
          sessionId: rec.sessionId,
          session: hydratedSession,
          request: rec.request,
          plan: rec.plan,
          filename: rec.filename,
          renderFingerprint: rec.renderFingerprint,
          phase: rec.phase,
        })
      }

      // Only prune unreferenced sessions/checkpoints when the job inventory was read completely
      if (!hadReadErrors) {
        this.sessions.pruneAbandoned(protectedSessionIds)
        this.checkpoints.pruneOrphanedCheckpoints(protectedJobIds)
      }
    } catch (err) {
      process.off('exit', this.onProcessExit)
      this.storeLock.release()
      throw err
    }
  }

  public getPaths(): ExportPaths {
    return this.paths
  }

  private toDurableRecord(entry: InternalJobEntry): DurableJobRecord {
    return {
      recordVersion: DURABLE_JOB_RECORD_VERSION,
      job: entry.job,
      sessionId: entry.sessionId,
      request: entry.request,
      plan: entry.plan,
      filename: entry.filename,
      renderFingerprint: entry.renderFingerprint,
      phase: entry.phase,
    }
  }

  private trySaveRecord(record: DurableJobRecord): boolean {
    try {
      this.jobStore.saveRecordAtomic(record)
      return true
    } catch (err) {
      console.warn(
        `[fermata-export] Failed to persist job metadata for ${record.job.id}:`,
        err instanceof Error ? err.message : String(err)
      )
      return false
    }
  }

  private trySaveEntry(entry: InternalJobEntry): boolean {
    return this.trySaveRecord(this.toDurableRecord(entry))
  }

  public listJobs(): ExportJob[] {
    this.refreshQueuePositions()
    return Array.from(this.entries.values())
      .map((e) => cloneJob(e.job))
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
    return cloneJob(entry.job)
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
    req: ExportRequest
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
      segments: rec.snapshot.recording.segments,
      durationSec: rec.snapshot.recording.durationSec,
      globalDelayMs: rec.snapshot.recording.globalDelayMs,
      resolution: req.resolution,
      supersample: req.supersample,
      fps: req.fps,
      scope: req.scope,
      editorial: rec.snapshot.editorial,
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

    const entry: InternalJobEntry = {
      job,
      sessionId: sealed.record.sessionId,
      session: sealed.record,
      request: req,
      plan: planResult.plan,
      filename,
      phase: 'queued',
    }

    // Transactional durable persistence before committing to queue
    if (!this.trySaveEntry(entry)) {
      this.sessions.unseal(req.sessionId)
      return {
        ok: false,
        status: 507,
        message: 'Could not persist export job metadata (check disk space and permissions).',
      }
    }

    this.entries.set(jobId, entry)
    this.idempotencyIndex.set(req.idempotencyKey, jobId)
    this.queue.push(jobId)
    this.refreshQueuePositions()

    this.pumpQueue(browser)
    return { ok: true, job: this.getJob(jobId)!, deduplicated: false }
  }

  private clearResumableState(jobId: string, entry: InternalJobEntry, deleteSession = true): void {
    if (deleteSession && entry.sessionId) {
      this.sessions.deleteInternal(entry.sessionId)
      entry.sessionId = undefined
      entry.session = undefined
    }
    entry.job.resumable = false
    entry.job.checkpointBytes = undefined
    this.checkpoints.deleteCheckpoint(jobId)
    this.trySaveEntry(entry)
  }

  private checkResumableEntry(
    jobId: string
  ): { ok: true; entry: InternalJobEntry } | { ok: false; status: number; message: string } {
    if (this.shuttingDown) {
      return { ok: false, status: 503, message: 'Server is shutting down' }
    }
    const entry = this.entries.get(jobId)
    if (!entry) {
      return { ok: false, status: 404, message: 'Export job not found' }
    }
    if (
      isExportJobActive(entry.job.status) ||
      this.activeJobId === jobId ||
      this.queue.includes(jobId)
    ) {
      return { ok: false, status: 409, message: 'Export job is already active' }
    }
    if (
      !entry.job.resumable ||
      (entry.job.status !== 'interrupted' && entry.job.status !== 'failed')
    ) {
      return { ok: false, status: 409, message: 'Export job is not resumable' }
    }
    if (!isValidExportFilename(entry.filename)) {
      this.clearResumableState(jobId, entry, true)
      return {
        ok: false,
        status: 409,
        message: 'Export job has a missing or invalid filename and cannot be resumed',
      }
    }
    if (!entry.sessionId || !entry.request || !entry.plan) {
      this.clearResumableState(jobId, entry, false)
      return { ok: false, status: 410, message: 'Resumable export inputs are no longer available' }
    }
    return { ok: true, entry }
  }

  public async resume(
    jobId: string
  ): Promise<{ ok: true; job: ExportJob } | { ok: false; status: number; message: string }> {
    if (!isValidJobId(jobId)) {
      return { ok: false, status: 400, message: 'Invalid export job ID' }
    }
    const preCheck = this.checkResumableEntry(jobId)
    if (!preCheck.ok) return preCheck

    const { health, browser } = await probeExportHealth(this.webRoot)

    // Re-check mutable state synchronously after the async health probe to prevent concurrent races
    const postCheck = this.checkResumableEntry(jobId)
    if (!postCheck.ok) return postCheck
    const current = postCheck.entry

    if (!health.available) {
      const reason = health.problems[0]?.message ?? 'Export dependencies are unavailable.'
      return { ok: false, status: 503, message: reason }
    }
    if (!health.ffmpeg.encoders.includes(current.job.encoder)) {
      return {
        ok: false,
        status: 422,
        message: `Requested encoder "${current.job.encoder}" is not available on this host.`,
      }
    }
    if (this.queue.length >= EXPORT_LIMITS.maxQueuedJobs) {
      return {
        ok: false,
        status: 429,
        message: `Export queue is full (max ${EXPORT_LIMITS.maxQueuedJobs} queued jobs).`,
      }
    }

    const hydrated = this.sessions.loadSealed(current.sessionId!, { verifyDisk: true })
    if (!hydrated) {
      this.clearResumableState(jobId, current, true)
      return {
        ok: false,
        status: 410,
        message: 'Sealed render session is missing or corrupted and cannot be resumed.',
      }
    }

    const prevJob = cloneJob(current.job)
    const prevPhase = current.phase
    const prevSession = current.session

    current.session = hydrated
    current.job.status = 'queued'
    current.job.resumable = false
    current.job.error = undefined
    current.job.finishedAt = undefined
    current.job.artifact = undefined
    current.job.queuePosition = this.queue.length + 1
    current.job.progress = {
      ...current.job.progress,
      ...(current.job.progress.chunks
        ? { chunks: { ...current.job.progress.chunks, activeWorkers: 0 } }
        : {}),
      stageLabel: 'Queued for background resume…',
    }
    current.phase = 'queued'

    // Persist durably BEFORE pushing to queue so restart recovery sees the queued state
    if (!this.trySaveEntry(current)) {
      current.job = prevJob
      current.phase = prevPhase
      current.session = prevSession
      return {
        ok: false,
        status: 507,
        message: 'Could not persist resumed export job metadata (check disk space and permissions).',
      }
    }

    this.queue.push(jobId)
    this.refreshQueuePositions()
    this.pumpQueue(browser)
    return { ok: true, job: this.getJob(jobId)! }
  }

  public discard(
    jobId: string
  ): { ok: true; job: ExportJob } | { ok: false; status: number; message: string } {
    if (!isValidJobId(jobId)) {
      return { ok: false, status: 400, message: 'Invalid export job ID' }
    }
    const entry = this.entries.get(jobId)
    if (!entry) {
      return { ok: false, status: 404, message: 'Export job not found' }
    }
    if (
      isExportJobActive(entry.job.status) ||
      this.activeJobId === jobId ||
      this.queue.includes(jobId)
    ) {
      return {
        ok: false,
        status: 409,
        message: 'Cannot discard checkpoint of an active export job. Cancel it first.',
      }
    }

    this.clearResumableState(jobId, entry, true)
    return { ok: true, job: this.getJob(jobId)! }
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
      entry.job.resumable = false
      entry.job.checkpointBytes = undefined
      entry.job.finishedAt = new Date().toISOString()
      entry.job.progress.stageLabel = 'Cancelled'
      entry.phase = 'terminal'
      if (entry.sessionId) {
        this.sessions.deleteInternal(entry.sessionId)
        entry.sessionId = undefined
        entry.session = undefined
      }
      this.checkpoints.deleteCheckpoint(jobId)
      this.refreshQueuePositions()
      this.trySaveEntry(entry)
      return { ok: true, job: this.getJob(jobId)! }
    }

    if (this.activeJobId === jobId) {
      entry.job.status = 'cancelling'
      entry.job.progress.stageLabel = 'Cancelling…'
      this.trySaveEntry(entry)
      entry.abortController?.abort()
      return { ok: true, job: this.getJob(jobId)! }
    }

    return { ok: true, job: this.getJob(jobId)! }
  }

  private releaseStoreLockOnce(): void {
    if (this.lockReleased) return
    this.lockReleased = true
    process.off('exit', this.onProcessExit)
    this.storeLock.release()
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
      entry.job.resumable = Boolean(
        entry.sessionId && entry.plan && isValidExportFilename(entry.filename) && entry.request
      )
      if (entry.job.resumable) {
        const cpBytes = this.checkpoints.computeCheckpointBytes(id)
        entry.job.checkpointBytes = cpBytes > 0 ? cpBytes : undefined
      } else {
        this.checkpoints.deleteCheckpoint(id)
        entry.job.checkpointBytes = undefined
      }
      entry.job.error = {
        code: 'SERVER_INTERRUPTED',
        message: 'Server shut down before export started.',
        retryable: true,
      }
      entry.phase = 'terminal'
      // Preserve sealed sessions & checkpoints on shutdown so interrupted jobs remain resumable after restart
      this.trySaveEntry(entry)
    }
    if (this.activeJobId) {
      const active = this.entries.get(this.activeJobId)
      if (active) {
        active.abortController?.abort()
      }
    }
    this.sessions.purgeAllUnsealed()
    const inflight = this.activeWorkerPromise
    if (inflight) {
      if (!this.shutdownReleaseScheduled) {
        this.shutdownReleaseScheduled = true
        void inflight.finally(() => {
          this.releaseStoreLockOnce()
        })
      }
    } else {
      this.releaseStoreLockOnce()
    }
  }

  public async shutdownAsync(timeoutMs = 10_000): Promise<void> {
    const inflight = this.activeWorkerPromise
    this.shutdown()
    const pending = inflight ?? this.activeWorkerPromise
    if (!pending) return
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      await Promise.race([
        pending,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            timer = null
            resolve()
          }, timeoutMs)
        }),
      ])
    } finally {
      if (timer !== null) {
        clearTimeout(timer)
      }
      this.releaseStoreLockOnce()
    }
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
    if (!entry) {
      this.pumpQueue(preDiscoveredBrowser)
      return
    }
    if (!entry.session || !entry.plan || !isValidExportFilename(entry.filename)) {
      entry.job.status = 'failed'
      entry.job.queuePosition = undefined
      entry.job.resumable = false
      entry.job.checkpointBytes = undefined
      entry.job.finishedAt = new Date().toISOString()
      entry.job.progress.stageLabel = 'Failed'
      entry.job.error = {
        code: 'INTERNAL_ERROR',
        message: 'Export job has missing or invalid render inputs or filename.',
        retryable: false,
      }
      entry.phase = 'terminal'
      if (entry.sessionId) {
        this.sessions.deleteInternal(entry.sessionId)
        entry.sessionId = undefined
        entry.session = undefined
      }
      this.checkpoints.deleteCheckpoint(nextId)
      this.trySaveEntry(entry)
      this.refreshQueuePositions()
      this.pumpQueue(preDiscoveredBrowser)
      return
    }

    this.activeJobId = nextId
    this.refreshQueuePositions()

    const ac = new AbortController()
    entry.abortController = ac
    entry.job.status = 'preparing'
    entry.job.startedAt = new Date().toISOString()
    entry.job.resumable = false
    entry.phase = 'rendering'
    this.trySaveEntry(entry)

    const session = entry.session
    const plan = entry.plan
    const filename = entry.filename
    const encoder: ExportEncoder = entry.job.encoder
    const requestedWorkers = entry.request?.workers

    let keepSessionForResume = false

    const workerPromise: Promise<void> = (async () => {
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
        checkpointStore: this.checkpoints,
        requestedWorkers,
        onFingerprint: (fingerprint) => {
          entry.renderFingerprint = fingerprint
          this.trySaveEntry(entry)
        },
        onCheckpointUpdated: (checkpointBytes) => {
          entry.job.checkpointBytes = checkpointBytes > 0 ? checkpointBytes : undefined
          this.trySaveEntry(entry)
        },
        onStage: (status, progress) => {
          if (entry.job.status === 'cancelling') return
          entry.job.status = status
          entry.job.progress = progress
          if (status === 'finalizing') {
            entry.phase = 'muxing'
          }
          this.trySaveEntry(entry)
          this.lastProgressPersistMs = Date.now()
        },
        onProgress: (progress: ExportProgress) => {
          if (entry.job.status === 'cancelling') return
          entry.job.progress = progress
          const now = Date.now()
          if (now - this.lastProgressPersistMs >= PROGRESS_PERSIST_INTERVAL_MS) {
            this.lastProgressPersistMs = now
            this.trySaveEntry(entry)
          }
        },
        onBeforePublish: (artifact) => {
          // Durably record pending artifact metadata before atomic MP4 publish; throws if disk
          // cannot store the metadata so we never publish an un-reconcilable file.
          entry.job.artifact = artifact
          entry.phase = 'publishing'
          this.jobStore.saveRecordAtomic(this.toDurableRecord(entry))
        },
      })
    })()
      .then((res) => {
        entry.job.finishedAt = new Date().toISOString()
        entry.phase = 'terminal'
        if (res.ok) {
          entry.job.status = 'completed'
          entry.job.resumable = false
          entry.job.checkpointBytes = undefined
          entry.job.progress = res.progress
          entry.job.artifact = res.artifact
          if (!this.trySaveEntry(entry) && !this.trySaveEntry(entry)) {
            console.warn(
              `[fermata-export] Terminal completed metadata save failed for ${nextId}; artifact metadata was pre-persisted for restart reconciliation.`
            )
          }
        } else if (res.cancelled) {
          const interruptedByShutdown = this.shuttingDown && entry.job.status !== 'cancelling'
          entry.job.status = interruptedByShutdown ? 'interrupted' : 'cancelled'
          entry.job.artifact = undefined
          entry.job.progress.stageLabel = interruptedByShutdown ? 'Interrupted' : 'Cancelled'
          if (interruptedByShutdown) {
            keepSessionForResume = true
            entry.job.resumable = true
            entry.job.error = {
              code: 'SERVER_INTERRUPTED',
              message: 'Server shut down during export.',
              retryable: true,
            }
          } else {
            entry.job.resumable = false
          }
          this.trySaveEntry(entry)
        } else {
          entry.job.status = 'failed'
          entry.job.artifact = undefined
          entry.job.error = res.failure
          entry.job.progress.stageLabel = 'Failed'
          keepSessionForResume = res.failure.retryable
          entry.job.resumable = res.failure.retryable
          this.trySaveEntry(entry)
        }
      })
      .catch((err: unknown) => {
        entry.job.finishedAt = new Date().toISOString()
        entry.phase = 'terminal'
        entry.job.status = 'failed'
        entry.job.artifact = undefined
        entry.job.resumable = true
        keepSessionForResume = true
        entry.job.error = {
          code: 'INTERNAL_ERROR',
          message: err instanceof Error ? err.message : String(err),
          retryable: true,
        }
        entry.job.progress.stageLabel = 'Failed'
        this.trySaveEntry(entry)
      })
      .finally(() => {
        if (!keepSessionForResume) {
          this.sessions.deleteInternal(session.sessionId)
          this.checkpoints.deleteCheckpoint(nextId)
          entry.sessionId = undefined
          entry.session = undefined
          entry.job.checkpointBytes = undefined
          this.trySaveEntry(entry)
        } else {
          const cpBytes = this.checkpoints.computeCheckpointBytes(nextId)
          entry.job.checkpointBytes = cpBytes > 0 ? cpBytes : undefined
          this.trySaveEntry(entry)
        }
        entry.abortController = undefined
        this.activeJobId = null
        if (this.activeWorkerPromise === workerPromise) {
          this.activeWorkerPromise = null
        }
        if (!this.shuttingDown) {
          this.pumpQueue()
        }
      })

    this.activeWorkerPromise = workerPromise
  }
}
