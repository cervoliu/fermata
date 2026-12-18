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
  audioPath: string
  cleanupAudio: boolean
  label: string
  repeatMode: RepeatMode
  status: AlignJobStatus
  cancelRequested?: boolean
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
  audioPath: string
  cleanupAudio: boolean
  label: string
  repeatMode: RepeatMode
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
  try {
    child.kill(signal)
  } catch {
    // Already exited
  }
}

export function terminateProcessTree(
  child: ChildProcess,
  graceMs: number = DEFAULT_SIGKILL_GRACE_MS,
  killProcess: KillProcessFn = (pid, sig) => process.kill(pid, sig)
): () => void {
  if (child.exitCode !== null || child.signalCode !== null) {
    return () => {}
  }

  sendSignalToProcessTree(child, 'SIGTERM', killProcess)

  let cleared = false
  let killTimer: NodeJS.Timeout | null = null
  const clear = () => {
    if (cleared) return
    cleared = true
    if (killTimer) {
      clearTimeout(killTimer)
      killTimer = null
    }
    child.off('exit', clear)
    child.off('close', clear)
  }

  if (child.exitCode === null && child.signalCode === null) {
    child.once('exit', clear)
    child.once('close', clear)
    killTimer = setTimeout(() => {
      killTimer = null
      if (child.exitCode === null && child.signalCode === null) {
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
  const queue: AlignJob[] = []
  let currentChild: ChildProcess | null = null
  let cancelRunningJob: (() => void) | null = null
  let runningJobId: string | null = null
  let running = false
  let shuttingDown = false

  const pruneOldJobs = () => {
    const now = Date.now()
    for (const [id, job] of jobsById) {
      if (job.finishedAt && now - job.finishedAt > completedJobTtlMs) {
        jobsById.delete(id)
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
    pruneOldJobs()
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

    cancelRunningJob = () => {
      job.cancelRequested = true
      finalizeJobState({ status: 'cancelled' })
      if (!childClosed) {
        clearKillTimer = terminateProcessTree(child, sigkillGraceMs, killProcess)
      } else {
        releaseRunner()
      }
    }

    timeoutHandle = setTimeout(() => {
      finalizeJobState({
        status: 'failed',
        error: 'Alignment timed out after 5 minutes',
      })
      if (!childClosed) {
        clearKillTimer = terminateProcessTree(child, sigkillGraceMs, killProcess)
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
      finalizeJobState({
        status: 'failed',
        error: `Failed to spawn uv/align_audio.py: ${err.message}`,
      })
      releaseRunner()
    })

    child.on('close', (code) => {
      childClosed = true
      stderrScanner.flush()
      if (finalized || job.cancelRequested) {
        safeUnlink(tmpOutPath)
        releaseRunner()
        return
      }
      if (code === 0 && fs.existsSync(tmpOutPath)) {
        if (job.destination.kind === 'work') {
          const workDest = job.destination
          void (async () => {
            try {
              if (finalized || job.cancelRequested) {
                safeUnlink(tmpOutPath)
                releaseRunner()
                return
              }
              const produced = JSON.parse(
                fs.readFileSync(tmpOutPath, 'utf-8')
              ) as AlignmentPayload
              if (finalized || job.cancelRequested) {
                safeUnlink(tmpOutPath)
                releaseRunner()
                return
              }
              const published = await publishWorkAlignment(webRoot, workDest.ref, produced, {
                replaceExisting: Boolean(workDest.replaceExisting),
              })
              if (finalized || job.cancelRequested) {
                safeUnlink(tmpOutPath)
                releaseRunner()
                return
              }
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
          if (finalized || job.cancelRequested) {
            safeUnlink(tmpOutPath)
            releaseRunner()
            return
          }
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

  const enqueue = (spec: NewAlignJobSpec): AlignJob | null => {
    if (queue.length >= maxQueuedJobs) {
      return null
    }
    const job: AlignJob = {
      ...spec,
      status: 'queued',
      stageId: 'queued',
      stage: defaultAlignStageLabel('queued'),
      progress: 0,
      createdAt: Date.now(),
    }
    jobsById.set(job.jobId, job)
    activeJobByKey.set(job.dedupKey, job.jobId)
    queue.push(job)
    pumpQueue()
    return job
  }

  const cancelJob = (jobId: string): AlignJob | null => {
    const job = jobsById.get(jobId)
    if (!job) return null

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
      if (activeJobByKey.get(job.dedupKey) === job.jobId) {
        activeJobByKey.delete(job.dedupKey)
      }
      job.status = 'cancelled'
      job.stage = undefined
      job.detail = undefined
      job.finishedAt = Date.now()
      return job
    }

    if (job.status === 'running' && runningJobId === job.jobId && cancelRunningJob) {
      cancelRunningJob()
      return job
    }

    return job
  }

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
      if (activeJobByKey.get(queued.dedupKey) === queued.jobId) {
        activeJobByKey.delete(queued.dedupKey)
      }
      queued.status = 'failed'
      queued.stage = undefined
      queued.error = 'Server shutting down'
      queued.finishedAt = Date.now()
    }
    if (currentChild) {
      terminateProcessTree(currentChild, sigkillGraceMs, killProcess)
    }
    try {
      fs.rmSync(instanceTmpDir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }

  return {
    enqueue,
    cancelJob,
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
