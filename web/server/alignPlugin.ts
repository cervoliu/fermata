import { spawn, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import type { Plugin } from 'vite'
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
  isValidSha256,
  readCachedAlignment,
  sanitizeAudioExt,
  scoreBlobPath,
  sha256Buffer,
  writeOverride,
  writeScoreBlob,
  type AlignmentOverride,
  type AlignmentPayload,
} from './alignCache'
import { resolveWorkDir } from './worksPlugin'

const MAX_SCORE_BYTES = 32 * 1024 * 1024 // 32 MiB
const MAX_AUDIO_BYTES = 512 * 1024 * 1024 // 512 MiB
const MAX_QUEUED_JOBS = 8
const JOB_TIMEOUT_MS = 5 * 60 * 1000 // 5 minutes
const COMPLETED_JOB_TTL_MS = 10 * 60 * 1000 // 10 minutes
const SAFE_ID_RE = /^[a-z0-9_-]{1,64}$/i
const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const LOCAL_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i

interface ResolvedFeatureScore {
  filePath: string
  reductionMapPath?: string
  sha256: string
}

interface AlignJob {
  jobId: string
  cacheKey: string
  scorePath: string
  featureScorePath?: string
  reductionMapPath?: string
  audioPath: string
  label: string
  expandRepeats: boolean
  status: 'queued' | 'running' | 'done' | 'failed'
  stage?: string
  alignment?: AlignmentPayload
  hasOverride?: boolean
  error?: string
  createdAt: number
  finishedAt?: number
}

function resolveFeatureScore(
  webRoot: string,
  workId: string | null,
  movementId: string | null
): ResolvedFeatureScore | null {
  if (!workId || !movementId || !SAFE_ID_RE.test(workId) || !SAFE_ID_RE.test(movementId)) {
    return null
  }
  const workDir = resolveWorkDir(webRoot, workId)
  if (!workDir) return null
  const manifestPath = path.join(workDir, 'work.json')
  if (!fs.existsSync(manifestPath)) return null

  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as {
      movements?: Array<{
        id?: string
        paths?: { featureScore?: string; reductionMap?: string }
      }>
    }
    const mvt = manifest.movements?.find((m) => m.id === movementId)
    const rel = mvt?.paths?.featureScore
    if (!rel) return null
    const mvtDir = path.resolve(workDir, 'movements', movementId)
    const candidate = path.resolve(mvtDir, rel)
    if (!candidate.startsWith(mvtDir + path.sep) || !fs.existsSync(candidate)) {
      return null
    }
    let reductionMapPath: string | undefined
    let rmapSha = ''
    const rmapRel = mvt?.paths?.reductionMap
    if (rmapRel) {
      const rmapCandidate = path.resolve(mvtDir, rmapRel)
      if (rmapCandidate.startsWith(mvtDir + path.sep) && fs.existsSync(rmapCandidate)) {
        reductionMapPath = rmapCandidate
        rmapSha = sha256Buffer(fs.readFileSync(rmapCandidate))
      }
    }
    const featSha = sha256Buffer(fs.readFileSync(candidate))
    const combinedSha = rmapSha ? sha256Buffer(`${featSha}:${rmapSha}`) : featSha
    return { filePath: candidate, reductionMapPath, sha256: combinedSha }
  } catch {
    return null
  }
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
      const activeJobByCacheKey = new Map<string, string>()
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

      const pumpQueue = () => {
        if (running || shuttingDown) return
        pruneOldJobs()
        const job = queue.shift()
        if (!job) return
        running = true
        job.status = 'running'
        job.stage = 'Starting SyncToolbox MrMsDTW…'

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
          `--recording-id=rec-${job.cacheKey.slice(0, 12)}`,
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
        if (job.expandRepeats) {
          args.push('--expand-repeats')
        }

        let finalized = false
        let timeoutHandle: NodeJS.Timeout | null = null

        const finalizeOnce = (outcome: {
          status: 'done' | 'failed'
          alignment?: AlignmentPayload
          hasOverride?: boolean
          error?: string
        }) => {
          if (finalized) return
          finalized = true
          if (timeoutHandle) {
            clearTimeout(timeoutHandle)
            timeoutHandle = null
          }
          safeUnlink(job.audioPath)
          if (outcome.status === 'failed') {
            safeUnlink(tmpOutPath)
          }
          job.status = outcome.status
          job.stage = outcome.status === 'done' ? 'Synced' : undefined
          job.alignment = outcome.alignment
          job.hasOverride = outcome.hasOverride
          job.error = outcome.error
          job.finishedAt = Date.now()
          if (activeJobByCacheKey.get(job.cacheKey) === job.jobId) {
            activeJobByCacheKey.delete(job.cacheKey)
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

        let stderrTail = ''
        child.stderr?.on('data', (buf: Buffer) => {
          const text = buf.toString('utf-8')
          stderrTail = (stderrTail + text).slice(-4000)
          const lines = text
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean)
          if (lines.length > 0 && !finalized) {
            job.stage = lines[lines.length - 1].slice(0, 140)
          }
        })

        child.on('error', (err) => {
          finalizeOnce({
            status: 'failed',
            error: `Failed to spawn uv/align_audio.py: ${err.message}`,
          })
        })

        child.on('close', (code) => {
          if (finalized) return
          if (code === 0 && fs.existsSync(tmpOutPath)) {
            try {
              const finalPath = alignmentFilePath(cachePaths, job.cacheKey)
              fs.renameSync(tmpOutPath, finalPath)
              const cached = readCachedAlignment(cachePaths, job.cacheKey)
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
            const lastLines = stderrTail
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
          safeUnlink(queued.audioPath)
          if (activeJobByCacheKey.get(queued.cacheKey) === queued.jobId) {
            activeJobByCacheKey.delete(queued.cacheKey)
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
            const expandRepeats = url.searchParams.get('expandRepeats') === '1'
            if (!isValidSha256(scoreSha) || !isValidSha256(audioSha)) {
              sendJson(res, 400, { error: 'Invalid scoreSha or audioSha' })
              return
            }
            const featureScore = resolveFeatureScore(webRoot, workId, movementId)
            const cacheKey = computeCacheKey({
              scoreSha256: scoreSha,
              featureScoreSha256: featureScore?.sha256,
              audioSha256: audioSha,
              expandRepeats,
            })
            const cached = readCachedAlignment(cachePaths, cacheKey)
            if (cached.hit) {
              sendJson(res, 200, cached)
              return
            }
            const existingJobId = activeJobByCacheKey.get(cacheKey)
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
            const expandRepeats = url.searchParams.get('expandRepeats') === '1'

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
              expandRepeats,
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

            const existingBefore = activeJobByCacheKey.get(cacheKey)
            if (existingBefore) {
              const existing = jobsById.get(existingBefore)
              if (existing) {
                req.resume()
                sendJson(res, 202, {
                  jobId: existing.jobId,
                  cacheKey,
                  status: existing.status,
                  stage: existing.stage,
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

            const existingAfter = activeJobByCacheKey.get(cacheKey)
            if (existingAfter) {
              const existing = jobsById.get(existingAfter)
              if (existing) {
                safeUnlink(audioPath)
                sendJson(res, 202, {
                  jobId: existing.jobId,
                  cacheKey,
                  status: existing.status,
                  stage: existing.stage,
                })
                return
              }
            }

            const job: AlignJob = {
              jobId,
              cacheKey,
              scorePath,
              featureScorePath: featureScore?.filePath,
              reductionMapPath: featureScore?.reductionMapPath,
              audioPath,
              label,
              expandRepeats,
              status: 'queued',
              stage: 'Queued for alignment…',
              createdAt: Date.now(),
            }
            jobsById.set(jobId, job)
            activeJobByCacheKey.set(cacheKey, jobId)
            queue.push(job)
            pumpQueue()

            sendJson(res, 202, {
              jobId,
              cacheKey,
              status: job.status,
              stage: job.stage,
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
              cacheKey: job.cacheKey,
              status: job.status,
              stage: job.stage,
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
              !body.cacheKey ||
              !isValidCacheKey(body.cacheKey) ||
              !isValidAlignmentPoints(body.points) ||
              !isValidGlobalDelayMs(delayMs)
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
