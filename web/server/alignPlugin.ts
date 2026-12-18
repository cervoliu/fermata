import { spawn, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import type { Plugin } from 'vite'
import type { WorkAudioRef } from '../src/core/types'
import {
  PIPELINE_VERSION,
  alignmentFilePath,
  computeCacheKey,
  deleteOverride,
  ensureCacheDirs,
  getCachePaths,
  isValidAlignmentPoints,
  isValidCacheKey,
  isValidGlobalDelayMs,
  isValidOverrideSegments,
  isValidSha256,
  readCachedAlignment,
  resolveFeatureScore,
  sanitizeAudioExt,
  scoreBlobPath,
  writeOverride,
  writeScoreBlob,
  type AlignmentPayload,
  type RepeatMode,
} from './alignCache'
import {
  applyAlignProgressUpdate,
  createStderrProgressScanner,
  defaultAlignStageLabel,
  type AlignStageId,
} from './alignProgress'
import { createWorkAlignmentBase, loadEffectiveWorkAlignment } from './workAlignment'
import {
  getAudioFileStem,
  isSafeWorkAudioFileName,
  isSafeWorkId,
  resolveCanonicalMovementStudyScore,
  resolveSafeWorkAudioFile,
  resolveWritableExternalWorkDir,
  sha256WorkFileCached,
} from './workPaths'

function parseRepeatModeParam(raw: string | null): RepeatMode {
  if (raw === 'take' || raw === 'skip' || raw === 'auto') return raw
  return 'auto'
}

const MAX_SCORE_BYTES = 32 * 1024 * 1024 // 32 MiB
const MAX_AUDIO_BYTES = 512 * 1024 * 1024 // 512 MiB
const MAX_QUEUED_JOBS = 8
const JOB_TIMEOUT_MS = 5 * 60 * 1000 // 5 minutes
const COMPLETED_JOB_TTL_MS = 10 * 60 * 1000 // 10 minutes
const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const LOCAL_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i

type AlignmentDestination =
  | { kind: 'cache'; cacheKey: string }
  | { kind: 'work'; ref: WorkAudioRef; replaceExisting?: boolean }

interface AlignJob {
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
  status: 'queued' | 'running' | 'done' | 'failed'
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

function sanitizeLabel(raw: string): string {
  // Strip null bytes and ASCII control characters; cap length
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200)
  return cleaned || 'Local Recording'
}

function isAuthorizedLocalRequest(req: IncomingMessage): { ok: true } | { ok: false; reason: string } {
  const remote = req.socket?.remoteAddress ?? ''
  if (remote && !LOOPBACK_ADDRS.has(remote)) {
    return { ok: false, reason: 'Non-loopback client rejected' }
  }
  const host = req.headers.host ?? ''
  if (!LOCAL_HOST_RE.test(host)) {
    return { ok: false, reason: 'Invalid Host header' }
  }
  const origin = req.headers.origin
  if (origin !== undefined) {
    if (origin !== `http://${host}` && origin !== `https://${host}`) {
      return { ok: false, reason: 'Cross-origin request rejected' }
    }
  }
  return { ok: true }
}

function hasContentType(req: IncomingMessage, expectedPrefix: string): boolean {
  const ct = (req.headers['content-type'] ?? '').toLowerCase()
  return ct.startsWith(expectedPrefix)
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body)
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(data)
}

function readTextBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > maxBytes) {
        reject(new Error('Payload too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')))
    req.on('error', reject)
  })
}

function streamBodyToFileAndHash(
  req: IncomingMessage,
  destPath: string,
  maxBytes: number
): Promise<{ sha256: string; bytes: number }> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    const out = fs.createWriteStream(destPath)
    let bytes = 0
    let failed = false

    const fail = (err: Error) => {
      if (failed) return
      failed = true
      out.destroy()
      safeUnlink(destPath)
      reject(err)
    }

    req.on('data', (chunk: Buffer) => {
      if (failed) return
      bytes += chunk.length
      if (bytes > maxBytes) {
        req.destroy()
        fail(new Error('Audio payload exceeds limit'))
        return
      }
      hash.update(chunk)
      if (!out.write(chunk)) {
        req.pause()
        out.once('drain', () => req.resume())
      }
    })

    req.on('end', () => {
      if (!failed) out.end()
    })
    req.on('error', (err) => fail(err))
    out.on('error', (err) => fail(err))
    out.on('finish', () => {
      if (!failed) {
        resolve({ sha256: hash.digest('hex'), bytes })
      }
    })
  })
}

function copyFileWithCow(src: string, dest: string): void {
  try {
    fs.copyFileSync(src, dest, fs.constants.COPYFILE_FICLONE)
  } catch {
    fs.copyFileSync(src, dest)
  }
}

function sha256FileAsync(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    const stream = fs.createReadStream(filePath)
    stream.on('data', (chunk: Buffer) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

function safeUnlink(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath)
  } catch {
    // ignore cleanup error
  }
}

export function fermataAlignPlugin(): Plugin {
  return {
    name: 'fermata-local-align',
    configureServer(server) {
      const webRoot = server.config.root
      const pipelineDir = path.resolve(webRoot, '..', 'pipeline')
      const cachePaths = getCachePaths(path.join(pipelineDir, 'cache'))
      ensureCacheDirs(cachePaths)

      // Instance-owned temp directory so parallel Vite processes never delete each other's uploads
      const instanceTmpDir = path.join(
        cachePaths.tmpDir,
        `run_${process.pid}_${Date.now().toString(36)}`
      )
      fs.mkdirSync(instanceTmpDir, { recursive: true })

      const jobsById = new Map<string, AlignJob>()
      const activeJobByKey = new Map<string, string>()
      const queue: AlignJob[] = []
      let currentChild: ChildProcess | null = null
      let running = false
      let shuttingDown = false

      const pruneOldJobs = () => {
        const now = Date.now()
        for (const [id, job] of jobsById) {
          if (job.finishedAt && now - job.finishedAt > COMPLETED_JOB_TTL_MS) {
            jobsById.delete(id)
          }
        }
      }

      const serializeJobProgress = (job: AlignJob) => {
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
          ...(job.audioDurationSec !== undefined
            ? { audioDurationSec: job.audioDurationSec }
            : {}),
          ...(queuePosition !== undefined ? { queuePosition } : {}),
        }
      }

      const pumpQueue = () => {
        if (running || shuttingDown) return
        pruneOldJobs()
        const job = queue.shift()
        if (!job) return
        running = true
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
        let timeoutHandle: NodeJS.Timeout | null = null

        const finalizeOnce = (outcome: {
          status: 'done' | 'failed'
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
          }
          job.alignment = outcome.alignment
          job.hasOverride = outcome.hasOverride
          job.baseSha256 = outcome.baseSha256
          job.error = outcome.error
          job.finishedAt = Date.now()
          if (activeJobByKey.get(job.dedupKey) === job.jobId) {
            activeJobByKey.delete(job.dedupKey)
          }
          currentChild = null
          running = false
          if (!shuttingDown) {
            pumpQueue()
          }
        }

        let child: ChildProcess
        try {
          child = spawn('uv', args, {
            cwd: pipelineDir,
            stdio: ['ignore', 'pipe', 'pipe'],
          })
        } catch (err) {
          finalizeOnce({
            status: 'failed',
            error: `Failed to spawn uv/align_audio.py: ${
              err instanceof Error ? err.message : String(err)
            }`,
          })
          return
        }

        currentChild = child
        timeoutHandle = setTimeout(() => {
          if (!child.killed) {
            child.kill('SIGTERM')
          }
          finalizeOnce({
            status: 'failed',
            error: 'Alignment timed out after 5 minutes',
          })
        }, JOB_TIMEOUT_MS)

        let stderrLogTail = ''
        let receivedStructuredProgress = false
        const stderrScanner = createStderrProgressScanner(
          (update) => {
            if (finalized) return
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
            if (!receivedStructuredProgress && !finalized) {
              job.stage = logLine.slice(0, 140)
            }
          }
        )

        child.stderr?.on('data', (buf: Buffer) => {
          stderrScanner.push(buf.toString('utf-8'))
        })

        child.on('error', (err) => {
          finalizeOnce({
            status: 'failed',
            error: `Failed to spawn uv/align_audio.py: ${err.message}`,
          })
        })

        child.on('close', (code) => {
          stderrScanner.flush()
          if (finalized) return
          if (code === 0 && fs.existsSync(tmpOutPath)) {
            if (job.destination.kind === 'work') {
              const workDest = job.destination
              void (async () => {
                try {
                  const produced = JSON.parse(
                    fs.readFileSync(tmpOutPath, 'utf-8')
                  ) as AlignmentPayload
                  const published = await createWorkAlignmentBase(webRoot, workDest.ref, produced, {
                    replaceExisting: Boolean(workDest.replaceExisting),
                  })
                  if (published.state === 'ready') {
                    finalizeOnce({
                      status: 'done',
                      alignment: published.alignment,
                      hasOverride: published.hasOverride,
                      baseSha256: published.baseSha256,
                    })
                    return
                  }
                  finalizeOnce({
                    status: 'failed',
                    error:
                      published.state === 'conflict'
                        ? published.reason
                        : 'Work alignment missing after publication',
                  })
                } catch (err) {
                  finalizeOnce({
                    status: 'failed',
                    error: err instanceof Error ? err.message : String(err),
                  })
                }
              })()
              return
            }

            try {
              const finalPath = alignmentFilePath(cachePaths, job.destination.cacheKey)
              fs.renameSync(tmpOutPath, finalPath)
              const cached = readCachedAlignment(cachePaths, job.destination.cacheKey)
              if (cached.hit) {
                finalizeOnce({
                  status: 'done',
                  alignment: cached.alignment,
                  hasOverride: cached.hasOverride,
                })
                return
              }
              finalizeOnce({
                status: 'failed',
                error: 'Alignment file missing after write',
              })
            } catch (err) {
              finalizeOnce({
                status: 'failed',
                error: err instanceof Error ? err.message : String(err),
              })
            }
          } else {
            const lastLines = stderrLogTail
              .split(/\r?\n/)
              .map((l) => l.trim())
              .filter(Boolean)
              .slice(-4)
              .join(' | ')
            finalizeOnce({
              status: 'failed',
              error: lastLines || `align_audio.py exited with code ${code}`,
            })
          }
        })
      }

      server.httpServer?.once('close', () => {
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
          queued.error = 'Server shutting down'
        }
        if (currentChild && !currentChild.killed) {
          currentChild.kill('SIGTERM')
        }
        try {
          fs.rmSync(instanceTmpDir, { recursive: true, force: true })
        } catch {
          // ignore
        }
      })

      server.middlewares.use((req, res, next) => {
        const rawUrl = req.url ?? ''
        if (!rawUrl.startsWith('/api/align')) {
          next()
          return
        }

        const auth = isAuthorizedLocalRequest(req)
        if (!auth.ok) {
          sendJson(res, 403, { error: auth.reason })
          return
        }

        void (async () => {
          const url = new URL(rawUrl, 'http://localhost')
          const pathname = url.pathname
          const method = (req.method ?? 'GET').toUpperCase()

          if (method === 'GET' && pathname === '/api/align/health') {
            sendJson(res, 200, { ok: true, pipelineVersion: PIPELINE_VERSION })
            return
          }

          if (method === 'GET' && pathname === '/api/align/cache') {
            const scoreSha = url.searchParams.get('scoreSha') ?? ''
            const audioSha = url.searchParams.get('audioSha') ?? ''
            const workId = url.searchParams.get('workId')
            const movementId = url.searchParams.get('movementId')
            const repeatMode = parseRepeatModeParam(url.searchParams.get('repeatMode'))
            if (!isValidSha256(scoreSha) || !isValidSha256(audioSha)) {
              sendJson(res, 400, { error: 'Invalid scoreSha or audioSha' })
              return
            }
            const featureScore = resolveFeatureScore(webRoot, workId, movementId)
            const cacheKey = computeCacheKey({
              scoreSha256: scoreSha,
              featureScoreSha256: featureScore?.sha256,
              audioSha256: audioSha,
              repeatMode,
            })
            const cached = readCachedAlignment(cachePaths, cacheKey)
            if (cached.hit) {
              sendJson(res, 200, cached)
              return
            }
            const existingJobId = activeJobByKey.get(`cache:${cacheKey}`)
            sendJson(res, 200, {
              hit: false,
              cacheKey,
              activeJobId: existingJobId ?? null,
            })
            return
          }

          if (method === 'POST' && pathname === '/api/align/score') {
            if (!hasContentType(req, 'application/xml')) {
              sendJson(res, 415, { error: 'Expected Content-Type: application/xml' })
              return
            }
            const xmlText = await readTextBody(req, MAX_SCORE_BYTES)
            if (!xmlText.trim()) {
              sendJson(res, 400, { error: 'Empty MusicXML payload' })
              return
            }
            const scoreSha256 = writeScoreBlob(cachePaths, xmlText)
            sendJson(res, 200, { scoreSha256 })
            return
          }

          if (method === 'POST' && pathname === '/api/align/jobs') {
            if (!hasContentType(req, 'application/octet-stream')) {
              sendJson(res, 415, { error: 'Expected Content-Type: application/octet-stream' })
              return
            }
            const scoreSha = (url.searchParams.get('scoreSha') ?? '').toLowerCase()
            const audioSha = (url.searchParams.get('audioSha') ?? '').toLowerCase()
            const workId = url.searchParams.get('workId')
            const movementId = url.searchParams.get('movementId')
            const fileName = url.searchParams.get('fileName') ?? 'recording.audio'
            const label = sanitizeLabel(url.searchParams.get('label') ?? fileName)
            const repeatMode = parseRepeatModeParam(url.searchParams.get('repeatMode'))

            if (!isValidSha256(scoreSha) || !isValidSha256(audioSha)) {
              sendJson(res, 400, { error: 'Invalid scoreSha or audioSha' })
              return
            }

            const scorePath = scoreBlobPath(cachePaths, scoreSha)
            if (!fs.existsSync(scorePath)) {
              sendJson(res, 400, { error: 'Score blob not found; upload /api/align/score first' })
              return
            }

            const featureScore = resolveFeatureScore(webRoot, workId, movementId)
            const cacheKey = computeCacheKey({
              scoreSha256: scoreSha,
              featureScoreSha256: featureScore?.sha256,
              audioSha256: audioSha,
              repeatMode,
            })

            const cachedBefore = readCachedAlignment(cachePaths, cacheKey)
            if (cachedBefore.hit) {
              req.resume()
              sendJson(res, 200, {
                status: 'done',
                cacheKey,
                alignment: cachedBefore.alignment,
                hasOverride: cachedBefore.hasOverride,
              })
              return
            }

            const dedupKey = `cache:${cacheKey}`
            const existingBefore = activeJobByKey.get(dedupKey)
            if (existingBefore) {
              const existing = jobsById.get(existingBefore)
              if (existing) {
                req.resume()
                sendJson(res, 202, {
                  jobId: existing.jobId,
                  cacheKey,
                  ...serializeJobProgress(existing),
                })
                return
              }
            }

            if (queue.length >= MAX_QUEUED_JOBS) {
              sendJson(res, 429, { error: 'Alignment queue is full; please wait and retry' })
              return
            }

            const jobId = `job_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`
            const ext = sanitizeAudioExt(fileName)
            const audioPath = path.join(instanceTmpDir, `${jobId}${ext}`)

            const { sha256: actualSha, bytes } = await streamBodyToFileAndHash(
              req,
              audioPath,
              MAX_AUDIO_BYTES
            )
            if (bytes === 0) {
              safeUnlink(audioPath)
              sendJson(res, 400, { error: 'Empty audio body' })
              return
            }
            if (actualSha !== audioSha) {
              safeUnlink(audioPath)
              sendJson(res, 400, {
                error: 'audioSha mismatch between query param and uploaded bytes',
              })
              return
            }

            // Recheck cache & in-flight map after async upload completes (dedup concurrent identical uploads)
            const cachedAfter = readCachedAlignment(cachePaths, cacheKey)
            if (cachedAfter.hit) {
              safeUnlink(audioPath)
              sendJson(res, 200, {
                status: 'done',
                cacheKey,
                alignment: cachedAfter.alignment,
                hasOverride: cachedAfter.hasOverride,
              })
              return
            }

            const existingAfter = activeJobByKey.get(dedupKey)
            if (existingAfter) {
              const existing = jobsById.get(existingAfter)
              if (existing) {
                safeUnlink(audioPath)
                sendJson(res, 202, {
                  jobId: existing.jobId,
                  cacheKey,
                  ...serializeJobProgress(existing),
                })
                return
              }
            }

            const job: AlignJob = {
              jobId,
              dedupKey,
              destination: { kind: 'cache', cacheKey },
              recordingIdArg: `rec-${cacheKey.slice(0, 12)}`,
              scorePath,
              featureScorePath: featureScore?.filePath,
              reductionMapPath: featureScore?.reductionMapPath,
              audioPath,
              cleanupAudio: true,
              label,
              repeatMode,
              status: 'queued',
              stageId: 'queued',
              stage: defaultAlignStageLabel('queued'),
              progress: 0,
              createdAt: Date.now(),
            }
            jobsById.set(jobId, job)
            activeJobByKey.set(dedupKey, jobId)
            queue.push(job)
            pumpQueue()

            sendJson(res, 202, {
              jobId,
              cacheKey,
              ...serializeJobProgress(job),
            })
            return
          }

          if (method === 'POST' && pathname === '/api/align/jobs/work-audio') {
            if (!hasContentType(req, 'application/json')) {
              sendJson(res, 415, { error: 'Expected Content-Type: application/json' })
              return
            }
            const rawBody = await readTextBody(req, 16 * 1024)
            let parsed: unknown
            try {
              parsed = JSON.parse(rawBody)
            } catch {
              sendJson(res, 400, { error: 'Malformed JSON body' })
              return
            }
            const body =
              parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
            const workId = typeof body?.workId === 'string' ? body.workId : ''
            const movementId = typeof body?.movementId === 'string' ? body.movementId : ''
            const fileName = typeof body?.fileName === 'string' ? body.fileName : ''
            const scoreSource = body?.scoreSource === 'imported' ? 'imported' : 'canonical'
            const replaceExisting = body?.replaceExisting === true
            const repeatMode = parseRepeatModeParam(
              typeof body?.repeatMode === 'string' ? body.repeatMode : null
            )

            if (
              !isSafeWorkId(workId) ||
              !isSafeWorkId(movementId) ||
              !isSafeWorkAudioFileName(fileName)
            ) {
              sendJson(res, 400, { error: 'Invalid work audio reference' })
              return
            }

            const ref: WorkAudioRef = { workId, movementId, fileName }
            const safeAudioPath = resolveSafeWorkAudioFile(webRoot, workId, movementId, fileName)
            if (!safeAudioPath) {
              sendJson(res, 404, { error: 'Work audio file not found' })
              return
            }
            const { sha256: audioSha, size } = await sha256WorkFileCached(safeAudioPath)
            if (size <= 0 || size > MAX_AUDIO_BYTES) {
              sendJson(res, 400, { error: 'Work audio file is empty or exceeds size limit' })
              return
            }

            const stem = getAudioFileStem(fileName)
            const label = sanitizeLabel(
              typeof body?.label === 'string' && body.label.trim() ? body.label : stem
            )

            if (scoreSource === 'canonical') {
              const existing = await loadEffectiveWorkAlignment(webRoot, ref)
              if (existing.state === 'ready' && !replaceExisting) {
                sendJson(res, 200, {
                  status: 'done',
                  audioSha256: audioSha,
                  alignment: existing.alignment,
                  hasOverride: existing.hasOverride,
                  baseSha256: existing.baseSha256,
                })
                return
              }
              if (existing.state === 'conflict' && (!replaceExisting || !existing.replaceable)) {
                sendJson(res, 409, { error: existing.reason })
                return
              }
              if (!resolveWritableExternalWorkDir(webRoot, workId)) {
                sendJson(res, 409, {
                  error: 'Work directory is not a writable external FERMATA_WORKS_DIR work.',
                })
                return
              }

              const dedupKey = `work:${workId}/${movementId}/${stem.toLowerCase()}`
              const activeId = activeJobByKey.get(dedupKey)
              if (activeId) {
                const activeJob = jobsById.get(activeId)
                if (activeJob) {
                  if (replaceExisting && activeJob.destination.kind === 'work') {
                    activeJob.destination.replaceExisting = true
                  }
                  sendJson(res, 202, {
                    jobId: activeJob.jobId,
                    audioSha256: audioSha,
                    ...serializeJobProgress(activeJob),
                  })
                  return
                }
              }

              const studyScore = await resolveCanonicalMovementStudyScore(
                webRoot,
                workId,
                movementId
              )
              if (!studyScore) {
                sendJson(res, 404, { error: 'Canonical movement study score not found' })
                return
              }
              if (queue.length >= MAX_QUEUED_JOBS) {
                sendJson(res, 429, { error: 'Alignment queue is full; please wait and retry' })
                return
              }

              const featureScore = resolveFeatureScore(webRoot, workId, movementId)
              const jobId = `job_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`
              const snapExt = sanitizeAudioExt(fileName)
              const audioSnapshotPath = path.join(instanceTmpDir, `${jobId}${snapExt}`)
              const scoreSnapshotPath = path.join(instanceTmpDir, `${jobId}.study.musicxml`)
              try {
                copyFileWithCow(safeAudioPath, audioSnapshotPath)
                copyFileWithCow(studyScore.filePath, scoreSnapshotPath)
                const [snapAudioSha, snapScoreSha] = await Promise.all([
                  sha256FileAsync(audioSnapshotPath),
                  sha256FileAsync(scoreSnapshotPath),
                ])
                if (snapAudioSha !== audioSha || snapScoreSha !== studyScore.sha256) {
                  safeUnlink(audioSnapshotPath)
                  safeUnlink(scoreSnapshotPath)
                  sendJson(res, 409, {
                    error: 'Work audio or score changed on disk while snapshotting alignment inputs; retry.',
                  })
                  return
                }
              } catch (err) {
                safeUnlink(audioSnapshotPath)
                safeUnlink(scoreSnapshotPath)
                sendJson(res, 500, {
                  error: `Failed to snapshot work inputs: ${err instanceof Error ? err.message : String(err)}`,
                })
                return
              }
              const job: AlignJob = {
                jobId,
                dedupKey,
                destination: { kind: 'work', ref, ...(replaceExisting ? { replaceExisting: true } : {}) },
                recordingIdArg: stem,
                scorePath: scoreSnapshotPath,
                cleanupScore: true,
                featureScorePath: featureScore?.filePath,
                reductionMapPath: featureScore?.reductionMapPath,
                audioPath: audioSnapshotPath,
                cleanupAudio: true,
                label,
                repeatMode,
                status: 'queued',
                stageId: 'queued',
                stage: defaultAlignStageLabel('queued'),
                progress: 0,
                createdAt: Date.now(),
              }
              jobsById.set(jobId, job)
              activeJobByKey.set(dedupKey, jobId)
              queue.push(job)
              pumpQueue()

              sendJson(res, 202, {
                jobId,
                audioSha256: audioSha,
                ...serializeJobProgress(job),
              })
              return
            }

            // Imported MusicXML paired with work audio -> cache-owned strictly, never writes to work dir
            const scoreSha =
              typeof body?.scoreSha === 'string' ? body.scoreSha.toLowerCase() : ''
            if (!isValidSha256(scoreSha)) {
              sendJson(res, 400, { error: 'Invalid scoreSha for imported score alignment' })
              return
            }
            const cacheKey = computeCacheKey({
              scoreSha256: scoreSha,
              audioSha256: audioSha,
              repeatMode,
            })
            const cachedBefore = readCachedAlignment(cachePaths, cacheKey)
            if (cachedBefore.hit) {
              sendJson(res, 200, {
                status: 'done',
                cacheKey,
                audioSha256: audioSha,
                alignment: cachedBefore.alignment,
                hasOverride: cachedBefore.hasOverride,
              })
              return
            }
            const dedupKey = `cache:${cacheKey}`
            const existingBefore = activeJobByKey.get(dedupKey)
            if (existingBefore) {
              const existing = jobsById.get(existingBefore)
              if (existing) {
                sendJson(res, 202, {
                  jobId: existing.jobId,
                  cacheKey,
                  audioSha256: audioSha,
                  ...serializeJobProgress(existing),
                })
                return
              }
            }
            const scorePath = scoreBlobPath(cachePaths, scoreSha)
            if (!fs.existsSync(scorePath)) {
              sendJson(res, 409, {
                code: 'SCORE_REQUIRED',
                error: 'Score blob not found; upload /api/align/score first',
              })
              return
            }
            if (queue.length >= MAX_QUEUED_JOBS) {
              sendJson(res, 429, { error: 'Alignment queue is full; please wait and retry' })
              return
            }
            const jobId = `job_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`
            const snapExt = sanitizeAudioExt(fileName)
            const audioSnapshotPath = path.join(instanceTmpDir, `${jobId}${snapExt}`)
            try {
              copyFileWithCow(safeAudioPath, audioSnapshotPath)
              const snapAudioSha = await sha256FileAsync(audioSnapshotPath)
              if (snapAudioSha !== audioSha) {
                safeUnlink(audioSnapshotPath)
                sendJson(res, 409, {
                  error: 'Work audio changed on disk while snapshotting alignment input; retry.',
                })
                return
              }
            } catch (err) {
              safeUnlink(audioSnapshotPath)
              sendJson(res, 500, {
                error: `Failed to snapshot work audio: ${err instanceof Error ? err.message : String(err)}`,
              })
              return
            }
            const job: AlignJob = {
              jobId,
              dedupKey,
              destination: { kind: 'cache', cacheKey },
              recordingIdArg: `rec-${cacheKey.slice(0, 12)}`,
              scorePath,
              audioPath: audioSnapshotPath,
              cleanupAudio: true,
              label,
              repeatMode,
              status: 'queued',
              stageId: 'queued',
              stage: defaultAlignStageLabel('queued'),
              progress: 0,
              createdAt: Date.now(),
            }
            jobsById.set(jobId, job)
            activeJobByKey.set(dedupKey, jobId)
            queue.push(job)
            pumpQueue()

            sendJson(res, 202, {
              jobId,
              cacheKey,
              audioSha256: audioSha,
              ...serializeJobProgress(job),
            })
            return
          }

          if (method === 'GET' && pathname.startsWith('/api/align/jobs/')) {
            const jobId = pathname.slice('/api/align/jobs/'.length)
            const job = jobsById.get(jobId)
            if (!job) {
              sendJson(res, 404, { error: 'Job not found' })
              return
            }
            sendJson(res, 200, {
              jobId: job.jobId,
              ...(job.destination.kind === 'cache' ? { cacheKey: job.destination.cacheKey } : {}),
              ...(job.baseSha256 ? { baseSha256: job.baseSha256 } : {}),
              ...serializeJobProgress(job),
              alignment: job.alignment,
              hasOverride: job.hasOverride,
              error: job.error,
            })
            return
          }

          if (method === 'PUT' && pathname === '/api/align/override') {
            if (!hasContentType(req, 'application/json')) {
              sendJson(res, 415, { error: 'Expected Content-Type: application/json' })
              return
            }
            const text = await readTextBody(req, 4 * 1024 * 1024)
            let body: {
              cacheKey?: string
              globalDelayMs?: unknown
              segments?: unknown
              points?: unknown
            }
            try {
              body = JSON.parse(text) as typeof body
            } catch {
              sendJson(res, 400, { error: 'Malformed JSON body' })
              return
            }
            const delayMs = body.globalDelayMs ?? 0
            if (
              !body ||
              typeof body !== 'object' ||
              !body.cacheKey ||
              !isValidCacheKey(body.cacheKey) ||
              !isValidAlignmentPoints(body.points) ||
              !isValidGlobalDelayMs(delayMs) ||
              !isValidOverrideSegments(body.segments)
            ) {
              sendJson(res, 400, { error: 'Invalid override payload' })
              return
            }
            if (!fs.existsSync(alignmentFilePath(cachePaths, body.cacheKey))) {
              sendJson(res, 404, { error: 'Base alignment not found for cacheKey' })
              return
            }
            writeOverride(cachePaths, body.cacheKey, {
              schemaVersion: 2,
              updatedAt: new Date().toISOString(),
              globalDelayMs: delayMs,
              ...(body.segments !== undefined ? { segments: body.segments } : {}),
              points: body.points,
            })
            sendJson(res, 200, { ok: true, cacheKey: body.cacheKey })
            return
          }

          if (method === 'DELETE' && pathname === '/api/align/override') {
            const cacheKey = url.searchParams.get('cacheKey') ?? ''
            if (!isValidCacheKey(cacheKey)) {
              sendJson(res, 400, { error: 'Invalid cacheKey' })
              return
            }
            deleteOverride(cachePaths, cacheKey)
            const cached = readCachedAlignment(cachePaths, cacheKey)
            sendJson(res, 200, {
              ok: true,
              cacheKey,
              alignment: cached.hit ? cached.alignment : null,
            })
            return
          }

          sendJson(res, 404, { error: 'Unknown align API endpoint' })
        })().catch((err: unknown) => {
          sendJson(res, 500, {
            error: err instanceof Error ? err.message : String(err),
          })
        })
      })
    },
  }
}
