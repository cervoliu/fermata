import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type { WorkAudioRef } from '../src/core/types'
import {
  alignmentFilePath,
  readCachedAlignment,
  type AlignmentPayload,
  type CachePaths,
  type RepeatMode,
} from './alignCache'
import {
  applyAlignProgressUpdate,
  createStderrProgressScanner,
  defaultAlignStageLabel,
  type AlignStageId,
} from './alignProgress'
import { createWorkAlignmentBase } from './workAlignment'

export type AlignmentDestination =
  | { kind: 'cache'; cacheKey: string }
  | { kind: 'work'; ref: WorkAudioRef; replaceExisting?: boolean }

export type AlignJobStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled'

export interface AlignJob {
  jobId: string
  dedupKey: string
  destination: AlignmentDestination
  recordingIdArg: string
  scorePath: string
  cleanupScore?: boolean
  featureScorePath?: string
  reductionMapPath?: string
  cleanupExtraPaths?: readonly string[]
  audioPath: string
  cleanupAudio: boolean
  label: string
  repeatMode: RepeatMode
  status: AlignJobStatus
  cancelRequested?: boolean
  subscribers: Set<string>
  detachedSubscribers: Set<string>
  stage?: string
  stageId?: AlignStageId
  progress: number
  detail?: string
  audioDurationSec?: number
  alignment?: AlignmentPayload
  hasOverride?: boolean
  baseSha256?: string
  error?: string
  createdAt: number
  startedAt?: number
  finishedAt?: number
}

export interface NewAlignJobSpec {
  jobId: string
  dedupKey: string
  destination: AlignmentDestination
  recordingIdArg: string
  scorePath: string
  cleanupScore?: boolean
  featureScorePath?: string
  reductionMapPath?: string
  cleanupExtraPaths?: readonly string[]
  audioPath: string
  cleanupAudio: boolean
  label: string
  repeatMode: RepeatMode
  clientId?: string
  requestId?: string
}

export interface AlignJobProgressPayload {
  status: AlignJobStatus
  stage?: string
  stageId?: AlignStageId
  progress: number
  detail?: string
  startedAt?: number
  elapsedMs?: number
  audioDurationSec?: number
  queuePosition?: number
}

export interface AlignJobResponsePayload extends AlignJobProgressPayload {
  jobId: string
  cacheKey?: string
  baseSha256?: string
  alignment?: AlignmentPayload
  hasOverride?: boolean
  error?: string
  detached?: boolean
}

export type SpawnProcessFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions
) => ChildProcess

export type KillProcessFn = (pid: number, signal: NodeJS.Signals) => void

export interface AlignJobManagerOptions {
  webRoot: string
  pipelineDir: string
  cachePaths: CachePaths
  instanceTmpDir: string
  maxQueuedJobs?: number
  jobTimeoutMs?: number
  completedJobTtlMs?: number
  sigkillGraceMs?: number
  spawnProcess?: SpawnProcessFn
  killProcess?: KillProcessFn
  publishWorkAlignment?: typeof createWorkAlignmentBase
}

const DEFAULT_MAX_QUEUED_JOBS = 8
const DEFAULT_JOB_TIMEOUT_MS = 5 * 60 * 1000 // 5 minutes
const DEFAULT_COMPLETED_JOB_TTL_MS = 10 * 60 * 1000 // 10 minutes
const DEFAULT_SIGKILL_GRACE_MS = 1500
const SAFE_TOKEN_RE = /^[a-zA-Z0-9._:-]{1,128}$/

export function sanitizeClientToken(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return SAFE_TOKEN_RE.test(trimmed) ? trimmed : undefined
}

function safeUnlink(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath)
  } catch {
    // ignore cleanup error
  }
}

function sendSignalToProcessTree(
  child: ChildProcess,
  signal: NodeJS.Signals,
  killProcess: KillProcessFn
): void {
  const pid = child.pid
  if (typeof pid === 'number' && pid > 0 && process.platform !== 'win32') {
    try {
      // Negative PID targets the entire detached process group (uv + python align_audio.py)
      killProcess(-pid, signal)
      return
    } catch {
      // Fall back to direct child signal if process group no longer exists or is unsupported
    }
  }
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill(signal)
    } catch {
      // Already exited
    }
  }
}

/**
 * Terminate a spawned process and its detached process group cleanly.
 * Keeps SIGKILL escalation armed until stdio `close` (not leader `exit`) so
 * descendants that outlive the `uv` wrapper while ignoring SIGTERM are still killed.
 */
export function terminateProcessTree(
  child: ChildProcess,
  graceMs: number = DEFAULT_SIGKILL_GRACE_MS,
  killProcess: KillProcessFn = (pid, sig) => process.kill(pid, sig),
  isClosed?: () => boolean
): () => void {
  if (isClosed?.()) {
    return () => {}
  }

  sendSignalToProcessTree(child, 'SIGTERM', killProcess)

  let closed = Boolean(isClosed?.())
  let killTimer: NodeJS.Timeout | null = null
  const clear = () => {
    if (closed) return
    closed = true
    if (killTimer) {
      clearTimeout(killTimer)
      killTimer = null
    }
    child.off('close', clear)
  }

  if (!closed) {
    child.once('close', clear)
    killTimer = setTimeout(() => {
      killTimer = null
      if (!closed && !isClosed?.()) {
        sendSignalToProcessTree(child, 'SIGKILL', killProcess)
      }
    }, Math.max(10, graceMs))
    killTimer.unref?.()
  }

  return clear
}

export function createAlignJobManager(options: AlignJobManagerOptions) {
  const {
    webRoot,
    pipelineDir,
    cachePaths,
    instanceTmpDir,
    maxQueuedJobs = DEFAULT_MAX_QUEUED_JOBS,
    jobTimeoutMs = DEFAULT_JOB_TIMEOUT_MS,
    completedJobTtlMs = DEFAULT_COMPLETED_JOB_TTL_MS,
    sigkillGraceMs = DEFAULT_SIGKILL_GRACE_MS,
    spawnProcess = (cmd, args, opts) => spawn(cmd, args, opts),
    killProcess = (pid, sig) => process.kill(pid, sig),
    publishWorkAlignment = createWorkAlignmentBase,
  } = options

  fs.mkdirSync(instanceTmpDir, { recursive: true })

  const jobsById = new Map<string, AlignJob>()
  const activeJobByKey = new Map<string, string>()
  const jobIdByRequestId = new Map<string, { jobId: string; createdAt: number }>()
  const cancelledRequestIds = new Map<string, number>()
  const detachedClientsByRequestId = new Map<string, { clients: Set<string>; ts: number }>()
  const queue: AlignJob[] = []
  let currentChild: ChildProcess | null = null
  let currentChildClosed = true
  let cancelRunningJob: (() => boolean) | null = null
  let runningJobId: string | null = null
  let running = false
  let shuttingDown = false

  const pruneOldState = () => {
    const now = Date.now()
    for (const [id, job] of jobsById) {
      if (job.finishedAt && now - job.finishedAt > completedJobTtlMs) {
        jobsById.delete(id)
      }
    }
    for (const [reqId, entry] of jobIdByRequestId) {
      if (now - entry.createdAt > completedJobTtlMs && !jobsById.has(entry.jobId)) {
        jobIdByRequestId.delete(reqId)
      }
    }
    for (const [reqId, ts] of cancelledRequestIds) {
      if (now - ts > completedJobTtlMs) {
        cancelledRequestIds.delete(reqId)
      }
    }
    for (const [reqId, entry] of detachedClientsByRequestId) {
      if (now - entry.ts > completedJobTtlMs) {
        detachedClientsByRequestId.delete(reqId)
      }
    }
  }

  const serializeProgress = (job: AlignJob): AlignJobProgressPayload => {
    const now = Date.now()
    const queueIndex = job.status === 'queued' ? queue.indexOf(job) : -1
    const queuePosition = queueIndex >= 0 ? queueIndex + 1 : undefined
    const elapsedMs =
      job.startedAt !== undefined
        ? Math.max(0, (job.finishedAt ?? now) - job.startedAt)
        : job.status === 'queued'
          ? Math.max(0, now - job.createdAt)
          : undefined

    return {
      status: job.status,
      stage: job.stage,
      ...(job.stageId ? { stageId: job.stageId } : {}),
      progress: job.progress,
      ...(job.detail ? { detail: job.detail } : {}),
      ...(job.startedAt !== undefined ? { startedAt: job.startedAt } : {}),
      ...(elapsedMs !== undefined ? { elapsedMs } : {}),
      ...(job.audioDurationSec !== undefined ? { audioDurationSec: job.audioDurationSec } : {}),
      ...(queuePosition !== undefined ? { queuePosition } : {}),
    }
  }

  const serializeJob = (job: AlignJob): AlignJobResponsePayload => ({
    jobId: job.jobId,
    ...(job.destination.kind === 'cache' ? { cacheKey: job.destination.cacheKey } : {}),
    ...(job.baseSha256 ? { baseSha256: job.baseSha256 } : {}),
    ...serializeProgress(job),
    alignment: job.alignment,
    hasOverride: job.hasOverride,
    error: job.error,
  })

  const pumpQueue = () => {
    if (running || shuttingDown) return
    pruneOldState()
    const job = queue.shift()
    if (!job) return
    running = true
    runningJobId = job.jobId
    job.status = 'running'
    job.startedAt = Date.now()
    job.stageId = 'starting'
    job.stage = defaultAlignStageLabel('starting')
    job.progress = Math.max(job.progress, 0.01)

    const tmpOutPath = path.join(instanceTmpDir, `${job.jobId}.alignment.json`)
    const logPath = path.join(cachePaths.jobsDir, `${job.jobId}.log`)

    const args = [
      '--directory',
      pipelineDir,
      'run',
      '--frozen',
      'python',
      'align_audio.py',
      '--score',
      job.scorePath,
      '--audio',
      job.audioPath,
      '--output',
      tmpOutPath,
      `--recording-id=${job.recordingIdArg}`,
      `--label=${job.label}`,
      '--log-file',
      logPath,
    ]
    if (job.featureScorePath) {
      args.push('--feature-score', job.featureScorePath)
    }
    if (job.reductionMapPath) {
      args.push('--reduction-map', job.reductionMapPath)
    }
    args.push('--repeats', job.repeatMode)

    let finalized = false
    let publishing = false
    let runnerReleased = false
    let childClosed = false
    let timeoutHandle: NodeJS.Timeout | null = null
    let clearKillTimer: (() => void) | null = null

    const releaseRunner = () => {
      if (runnerReleased) return
      runnerReleased = true
      if (clearKillTimer) {
        clearKillTimer()
        clearKillTimer = null
      }
      if (runningJobId === job.jobId) {
        runningJobId = null
        cancelRunningJob = null
        currentChild = null
        currentChildClosed = true
      }
      running = false
      if (!shuttingDown) {
        pumpQueue()
      }
    }

    const finalizeJobState = (outcome: {
      status: 'done' | 'failed' | 'cancelled'
      alignment?: AlignmentPayload
      hasOverride?: boolean
      baseSha256?: string
      error?: string
    }) => {
      if (finalized) return
      finalized = true
      if (timeoutHandle) {
        clearTimeout(timeoutHandle)
        timeoutHandle = null
      }
      if (job.cleanupAudio) {
        safeUnlink(job.audioPath)
      }
      if (job.cleanupScore) {
        safeUnlink(job.scorePath)
      }
      if (job.cleanupExtraPaths) {
        for (const p of job.cleanupExtraPaths) safeUnlink(p)
      }
      safeUnlink(tmpOutPath)
      job.status = outcome.status
      if (outcome.status === 'done') {
        job.stageId = 'done'
        job.stage = 'Synced'
        job.progress = 1
        job.detail = undefined
      } else {
        job.stage = undefined
        job.detail = undefined
      }
      job.alignment = outcome.alignment
      job.hasOverride = outcome.hasOverride
      job.baseSha256 = outcome.baseSha256
      job.error = outcome.error
      job.finishedAt = Date.now()
      if (activeJobByKey.get(job.dedupKey) === job.jobId) {
        activeJobByKey.delete(job.dedupKey)
      }
    }

    let child: ChildProcess
    try {
      child = spawnProcess('uv', args, {
        cwd: pipelineDir,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      })
    } catch (err) {
      finalizeJobState({
        status: 'failed',
        error: `Failed to spawn uv/align_audio.py: ${
          err instanceof Error ? err.message : String(err)
        }`,
      })
      releaseRunner()
      return
    }

    currentChild = child
    currentChildClosed = false

    // Returns true if the job was cancelled; false if atomic disk publication is already committing.
    cancelRunningJob = () => {
      if (publishing || finalized) {
        return false
      }
      job.cancelRequested = true
      finalizeJobState({ status: 'cancelled' })
      if (!childClosed) {
        clearKillTimer = terminateProcessTree(
          child,
          sigkillGraceMs,
          killProcess,
          () => childClosed
        )
      } else {
        releaseRunner()
      }
      return true
    }

    timeoutHandle = setTimeout(() => {
      if (publishing || finalized) return
      finalizeJobState({
        status: 'failed',
        error: 'Alignment timed out after 5 minutes',
      })
      if (!childClosed) {
        clearKillTimer = terminateProcessTree(
          child,
          sigkillGraceMs,
          killProcess,
          () => childClosed
        )
      } else {
        releaseRunner()
      }
    }, jobTimeoutMs)

    let stderrLogTail = ''
    let receivedStructuredProgress = false
    const stderrScanner = createStderrProgressScanner(
      (update) => {
        if (finalized || job.cancelRequested) return
        receivedStructuredProgress = true
        const next = applyAlignProgressUpdate(
          {
            stageId: job.stageId ?? 'starting',
            stage: job.stage ?? defaultAlignStageLabel('starting'),
            progress: job.progress,
            detail: job.detail,
            audioDurationSec: job.audioDurationSec,
          },
          update
        )
        job.stageId = next.stageId
        job.stage = next.stage
        job.progress = next.progress
        job.detail = next.detail
        job.audioDurationSec = next.audioDurationSec
      },
      (logLine) => {
        stderrLogTail = (stderrLogTail + (stderrLogTail ? '\n' : '') + logLine).slice(-4000)
        if (!receivedStructuredProgress && !finalized && !job.cancelRequested) {
          job.stage = logLine.slice(0, 140)
        }
      }
    )

    child.stderr?.on('data', (buf: Buffer) => {
      stderrScanner.push(buf.toString('utf-8'))
    })

    child.on('error', (err) => {
      childClosed = true
      currentChildClosed = true
      finalizeJobState({
        status: 'failed',
        error: `Failed to spawn uv/align_audio.py: ${err.message}`,
      })
      releaseRunner()
    })

    child.on('close', (code) => {
      childClosed = true
      currentChildClosed = true
      stderrScanner.flush()
      if (finalized || job.cancelRequested) {
        safeUnlink(tmpOutPath)
        releaseRunner()
        return
      }
      if (code === 0 && fs.existsSync(tmpOutPath)) {
        // Enter non-cancellable atomic commit phase so cancelled jobs can never publish
        // and publication can never be torn down mid-write.
        publishing = true
        if (job.destination.kind === 'work') {
          const workDest = job.destination
          void (async () => {
            try {
              const produced = JSON.parse(
                fs.readFileSync(tmpOutPath, 'utf-8')
              ) as AlignmentPayload
              const published = await publishWorkAlignment(webRoot, workDest.ref, produced, {
                replaceExisting: Boolean(workDest.replaceExisting),
              })
              if (published.state === 'ready') {
                finalizeJobState({
                  status: 'done',
                  alignment: published.alignment,
                  hasOverride: published.hasOverride,
                  baseSha256: published.baseSha256,
                })
                releaseRunner()
                return
              }
              finalizeJobState({
                status: 'failed',
                error:
                  published.state === 'conflict'
                    ? published.reason
                    : 'Work alignment missing after publication',
              })
              releaseRunner()
            } catch (err) {
              finalizeJobState({
                status: 'failed',
                error: err instanceof Error ? err.message : String(err),
              })
              releaseRunner()
            }
          })()
          return
        }

        try {
          const finalPath = alignmentFilePath(cachePaths, job.destination.cacheKey)
          fs.renameSync(tmpOutPath, finalPath)
          const cached = readCachedAlignment(cachePaths, job.destination.cacheKey)
          if (cached.hit) {
            finalizeJobState({
              status: 'done',
              alignment: cached.alignment,
              hasOverride: cached.hasOverride,
            })
            releaseRunner()
            return
          }
          finalizeJobState({
            status: 'failed',
            error: 'Alignment file missing after write',
          })
          releaseRunner()
        } catch (err) {
          finalizeJobState({
            status: 'failed',
            error: err instanceof Error ? err.message : String(err),
          })
          releaseRunner()
        }
      } else {
        const lastLines = stderrLogTail
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
          .slice(-4)
          .join(' | ')
        finalizeJobState({
          status: 'failed',
          error: lastLines || `align_audio.py exited with code ${code}`,
        })
        releaseRunner()
      }
    })
  }

  const attachSubscriber = (job: AlignJob, clientId?: string, requestId?: string): void => {
    const cleanClient = sanitizeClientToken(clientId)
    if (
      cleanClient &&
      !job.detachedSubscribers.has(cleanClient) &&
      (job.status === 'queued' || job.status === 'running')
    ) {
      job.subscribers.add(cleanClient)
    }
    const cleanReq = sanitizeClientToken(requestId)
    if (cleanReq) {
      jobIdByRequestId.set(cleanReq, { jobId: job.jobId, createdAt: Date.now() })
    }
  }

  const isRequestCancelled = (requestId?: string): boolean => {
    const cleanReq = sanitizeClientToken(requestId)
    return Boolean(cleanReq && cancelledRequestIds.has(cleanReq))
  }

  const enqueue = (spec: NewAlignJobSpec): AlignJob | null => {
    pruneOldState()
    const cleanReq = sanitizeClientToken(spec.requestId)
    if (cleanReq && cancelledRequestIds.has(cleanReq)) {
      if (spec.cleanupAudio) safeUnlink(spec.audioPath)
      if (spec.cleanupScore) safeUnlink(spec.scorePath)
      if (spec.cleanupExtraPaths) {
        for (const p of spec.cleanupExtraPaths) safeUnlink(p)
      }
      const cancelledJob: AlignJob = {
        ...spec,
        status: 'cancelled',
        cancelRequested: true,
        subscribers: new Set<string>(),
        detachedSubscribers: new Set<string>(),
        stageId: 'queued',
        progress: 0,
        createdAt: Date.now(),
        finishedAt: Date.now(),
      }
      jobsById.set(cancelledJob.jobId, cancelledJob)
      jobIdByRequestId.set(cleanReq, { jobId: cancelledJob.jobId, createdAt: cancelledJob.createdAt })
      return cancelledJob
    }

    if (queue.length >= maxQueuedJobs) {
      return null
    }
    const subscribers = new Set<string>()
    const detachedSubscribers = new Set<string>()
    const cleanClient = sanitizeClientToken(spec.clientId)
    const preDetached = cleanReq ? detachedClientsByRequestId.get(cleanReq)?.clients : undefined
    if (cleanClient) {
      if (preDetached?.has(cleanClient)) {
        detachedSubscribers.add(cleanClient)
      } else {
        subscribers.add(cleanClient)
      }
    }
    const job: AlignJob = {
      ...spec,
      status: 'queued',
      subscribers,
      detachedSubscribers,
      stageId: 'queued',
      stage: defaultAlignStageLabel('queued'),
      progress: 0,
      createdAt: Date.now(),
    }
    jobsById.set(job.jobId, job)
    activeJobByKey.set(job.dedupKey, job.jobId)
    if (cleanReq) {
      jobIdByRequestId.set(cleanReq, { jobId: job.jobId, createdAt: job.createdAt })
    }
    queue.push(job)
    pumpQueue()
    return job
  }

  const cancelJob = (
    jobId: string,
    opts?: { clientId?: string }
  ): AlignJobResponsePayload | null => {
    const job = jobsById.get(jobId)
    if (!job) return null

    const cleanClient = sanitizeClientToken(opts?.clientId)
    if (
      cleanClient &&
      (job.status === 'queued' || job.status === 'running') &&
      job.subscribers.size > 0
    ) {
      job.subscribers.delete(cleanClient)
      job.detachedSubscribers.add(cleanClient)
      if (job.subscribers.size > 0) {
        // Other consumers still rely on this deduplicated job: detach only this consumer
        return {
          ...serializeJob(job),
          status: 'cancelled',
          detached: true,
        }
      }
    }

    if (job.status === 'queued') {
      const idx = queue.indexOf(job)
      if (idx >= 0) {
        queue.splice(idx, 1)
      }
      job.cancelRequested = true
      if (job.cleanupAudio) {
        safeUnlink(job.audioPath)
      }
      if (job.cleanupScore) {
        safeUnlink(job.scorePath)
      }
      if (job.cleanupExtraPaths) {
        for (const p of job.cleanupExtraPaths) safeUnlink(p)
      }
      if (activeJobByKey.get(job.dedupKey) === job.jobId) {
        activeJobByKey.delete(job.dedupKey)
      }
      job.status = 'cancelled'
      job.stage = undefined
      job.detail = undefined
      job.finishedAt = Date.now()
      return serializeJob(job)
    }

    if (job.status === 'running' && runningJobId === job.jobId && cancelRunningJob) {
      cancelRunningJob()
      return serializeJob(job)
    }

    return serializeJob(job)
  }

  const detachJob = (
    jobId: string,
    opts?: { clientId?: string }
  ): AlignJobResponsePayload | null => {
    const job = jobsById.get(jobId)
    if (!job) return null
    const cleanClient = sanitizeClientToken(opts?.clientId)
    if (cleanClient) {
      job.subscribers.delete(cleanClient)
      job.detachedSubscribers.add(cleanClient)
    }
    return serializeJob(job)
  }

  const detachByRequestId = (
    requestId: string,
    opts?: { clientId?: string }
  ): AlignJobResponsePayload => {
    pruneOldState()
    const cleanReq = sanitizeClientToken(requestId)
    const cleanClient = sanitizeClientToken(opts?.clientId)
    if (cleanReq) {
      const mapped = jobIdByRequestId.get(cleanReq)
      if (mapped) {
        const res = detachJob(mapped.jobId, { clientId: cleanClient })
        if (res) return res
      }
      if (cleanClient) {
        let entry = detachedClientsByRequestId.get(cleanReq)
        if (!entry) {
          entry = { clients: new Set<string>(), ts: Date.now() }
          detachedClientsByRequestId.set(cleanReq, entry)
        }
        entry.clients.add(cleanClient)
        entry.ts = Date.now()
      }
    }
    return {
      jobId: '',
      status: 'queued',
      progress: 0,
      detached: true,
    }
  }

  const cancelByRequestId = (
    requestId: string,
    opts?: { clientId?: string }
  ): AlignJobResponsePayload => {
    pruneOldState()
    const cleanReq = sanitizeClientToken(requestId)
    if (cleanReq) {
      cancelledRequestIds.set(cleanReq, Date.now())
      const mapped = jobIdByRequestId.get(cleanReq)
      if (mapped) {
        const res = cancelJob(mapped.jobId, opts)
        if (res) return res
      }
    }
    return {
      jobId: '',
      status: 'cancelled',
      progress: 0,
    }
  }

  const removeInstanceTmpDir = () => {
    try {
      fs.rmSync(instanceTmpDir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }

  const onProcessExit = () => {
    if (currentChild && !currentChildClosed) {
      sendSignalToProcessTree(currentChild, 'SIGKILL', killProcess)
    }
    removeInstanceTmpDir()
  }
  process.once('exit', onProcessExit)

  const shutdown = () => {
    shuttingDown = true
    while (queue.length > 0) {
      const queued = queue.shift()!
      if (queued.cleanupAudio) {
        safeUnlink(queued.audioPath)
      }
      if (queued.cleanupScore) {
        safeUnlink(queued.scorePath)
      }
      if (queued.cleanupExtraPaths) {
        for (const p of queued.cleanupExtraPaths) safeUnlink(p)
      }
      if (activeJobByKey.get(queued.dedupKey) === queued.jobId) {
        activeJobByKey.delete(queued.dedupKey)
      }
      queued.status = 'failed'
      queued.stage = undefined
      queued.error = 'Server shutting down'
      queued.finishedAt = Date.now()
    }
    if (currentChild && !currentChildClosed) {
      const child = currentChild
      terminateProcessTree(
        child,
        sigkillGraceMs,
        killProcess,
        () => currentChildClosed
      )
      child.once('close', () => {
        process.off('exit', onProcessExit)
        removeInstanceTmpDir()
      })
    } else {
      process.off('exit', onProcessExit)
      removeInstanceTmpDir()
    }
  }

  return {
    enqueue,
    attachSubscriber,
    isRequestCancelled,
    detachJob,
    detachByRequestId,
    cancelJob,
    cancelByRequestId,
    shutdown,
    getJob: (jobId: string) => jobsById.get(jobId),
    getActiveJob: (dedupKey: string) => {
      const id = activeJobByKey.get(dedupKey)
      return id ? jobsById.get(id) : undefined
    },
    getActiveJobId: (dedupKey: string) => activeJobByKey.get(dedupKey),
    isQueueFull: () => queue.length >= maxQueuedJobs,
    serializeProgress,
    serializeJob,
  }
}
