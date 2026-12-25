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
  type RepeatMode,
} from './alignCache'
import {
  createAlignJobManager,
  sanitizeClientToken,
  type KillProcessFn,
  type SpawnProcessFn,
} from './alignJobManager'
import { loadEffectiveWorkAlignment } from './workAlignment'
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
const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const LOCAL_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i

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
  const fetchSite = req.headers['sec-fetch-site']
  if (typeof fetchSite === 'string' && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return { ok: false, reason: 'Cross-site request rejected' }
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
    let ended = false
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
      ended = true
      if (!failed) out.end()
    })
    req.on('aborted', () => fail(new Error('Upload aborted by client')))
    req.on('close', () => {
      if (!ended && !req.complete) {
        fail(new Error('Upload aborted by client'))
      }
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

function snapshotFeatureScoreInputs(
  featureScore: { filePath: string; reductionMapPath?: string } | null,
  instanceTmpDir: string,
  jobId: string
): { featureScorePath?: string; reductionMapPath?: string; cleanupPaths: string[] } {
  if (!featureScore) return { cleanupPaths: [] }
  const cleanupPaths: string[] = []
  try {
    const featExt = path.extname(featureScore.filePath).toLowerCase() === '.mxl' ? '.mxl' : '.musicxml'
    const featSnap = path.join(instanceTmpDir, `${jobId}.feature${featExt}`)
    copyFileWithCow(featureScore.filePath, featSnap)
    cleanupPaths.push(featSnap)
    let rmapSnap: string | undefined
    if (featureScore.reductionMapPath) {
      rmapSnap = path.join(instanceTmpDir, `${jobId}.reduction-map.json`)
      copyFileWithCow(featureScore.reductionMapPath, rmapSnap)
      cleanupPaths.push(rmapSnap)
    }
    return { featureScorePath: featSnap, reductionMapPath: rmapSnap, cleanupPaths }
  } catch (err) {
    for (const p of cleanupPaths) safeUnlink(p)
    throw err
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

function decodePathParam(raw: string): string | null {
  try {
    return decodeURIComponent(raw)
  } catch {
    return null
  }
}

export interface FermataAlignPluginOptions {
  spawnProcess?: SpawnProcessFn
  killProcess?: KillProcessFn
  sigkillGraceMs?: number
}

export function fermataAlignPlugin(pluginOptions?: FermataAlignPluginOptions): Plugin {
  return {
    name: 'fermata-local-align',
    configureServer(server) {
      const webRoot = server.config.root
      const pipelineDir = path.resolve(webRoot, '..', 'pipeline')
      const cachePaths = getCachePaths(path.join(pipelineDir, 'cache'))
      ensureCacheDirs(cachePaths)
      try {
        for (const name of fs.readdirSync(cachePaths.tmpDir)) {
          const m = /^run_(\d+)_/.exec(name)
          if (!m) continue
          const pid = Number(m[1])
          if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) continue
          try {
            process.kill(pid, 0)
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ESRCH') {
              fs.rmSync(path.join(cachePaths.tmpDir, name), { recursive: true, force: true })
            }
          }
        }
      } catch {
        // Best-effort sweep of stale temp dirs from crashed runs
      }

      // Instance-owned temp directory so parallel Vite processes never delete each other's uploads
      const instanceTmpDir = path.join(
        cachePaths.tmpDir,
        `run_${process.pid}_${Date.now().toString(36)}`
      )
      fs.mkdirSync(instanceTmpDir, { recursive: true })

      const jobManager = createAlignJobManager({
        webRoot,
        pipelineDir,
        cachePaths,
        instanceTmpDir,
        spawnProcess: pluginOptions?.spawnProcess,
        killProcess: pluginOptions?.killProcess,
        sigkillGraceMs: pluginOptions?.sigkillGraceMs,
      })

      server.httpServer?.once('close', () => {
        jobManager.shutdown()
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
            const existingJobId = jobManager.getActiveJobId(`cache:${cacheKey}`)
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
            let clientDisconnected = false
            res.on('close', () => {
              if (!res.writableEnded) clientDisconnected = true
            })
            const scoreSha = (url.searchParams.get('scoreSha') ?? '').toLowerCase()
            const audioSha = (url.searchParams.get('audioSha') ?? '').toLowerCase()
            const workId = url.searchParams.get('workId')
            const movementId = url.searchParams.get('movementId')
            const fileName = url.searchParams.get('fileName') ?? 'recording.audio'
            const label = sanitizeLabel(url.searchParams.get('label') ?? fileName)
            const repeatMode = parseRepeatModeParam(url.searchParams.get('repeatMode'))
            const clientId = sanitizeClientToken(url.searchParams.get('clientId'))
            const requestId = sanitizeClientToken(url.searchParams.get('requestId'))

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

            if (clientDisconnected || jobManager.isRequestCancelled(requestId)) {
              req.resume()
              if (!res.writableEnded && !res.destroyed) {
                sendJson(res, 200, { status: 'cancelled', cacheKey, progress: 0 })
              }
              return
            }

            const dedupKey = `cache:${cacheKey}`
            const existingBefore = jobManager.getActiveJob(dedupKey)
            if (existingBefore) {
              jobManager.attachSubscriber(existingBefore, clientId, requestId)
              req.resume()
              sendJson(res, 202, {
                jobId: existingBefore.jobId,
                cacheKey,
                ...jobManager.serializeProgress(existingBefore),
              })
              return
            }

            if (jobManager.isQueueFull()) {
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
            if (clientDisconnected || res.destroyed || jobManager.isRequestCancelled(requestId)) {
              safeUnlink(audioPath)
              if (!res.writableEnded && !res.destroyed) {
                sendJson(res, 200, { status: 'cancelled', cacheKey, progress: 0 })
              }
              return
            }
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

            const existingAfter = jobManager.getActiveJob(dedupKey)
            if (existingAfter) {
              safeUnlink(audioPath)
              jobManager.attachSubscriber(existingAfter, clientId, requestId)
              sendJson(res, 202, {
                jobId: existingAfter.jobId,
                cacheKey,
                ...jobManager.serializeProgress(existingAfter),
              })
              return
            }

            let featSnap: ReturnType<typeof snapshotFeatureScoreInputs>
            try {
              featSnap = snapshotFeatureScoreInputs(featureScore, instanceTmpDir, jobId)
            } catch (err) {
              safeUnlink(audioPath)
              sendJson(res, 500, {
                error: `Failed to snapshot feature score: ${err instanceof Error ? err.message : String(err)}`,
              })
              return
            }

            const job = jobManager.enqueue({
              jobId,
              dedupKey,
              destination: { kind: 'cache', cacheKey },
              recordingIdArg: `rec-${cacheKey.slice(0, 12)}`,
              scorePath,
              featureScorePath: featSnap.featureScorePath,
              reductionMapPath: featSnap.reductionMapPath,
              cleanupExtraPaths: featSnap.cleanupPaths,
              audioPath,
              cleanupAudio: true,
              label,
              repeatMode,
              clientId,
              requestId,
            })
            if (!job) {
              safeUnlink(audioPath)
              for (const p of featSnap.cleanupPaths) safeUnlink(p)
              sendJson(res, 429, { error: 'Alignment queue is full; please wait and retry' })
              return
            }

            sendJson(res, job.status === 'cancelled' ? 200 : 202, {
              jobId,
              cacheKey,
              ...jobManager.serializeProgress(job),
            })
            return
          }

          if (method === 'POST' && pathname === '/api/align/jobs/work-audio') {
            if (!hasContentType(req, 'application/json')) {
              sendJson(res, 415, { error: 'Expected Content-Type: application/json' })
              return
            }
            let clientDisconnected = false
            res.on('close', () => {
              if (!res.writableEnded) clientDisconnected = true
            })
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
            const clientId = sanitizeClientToken(body?.clientId)
            const requestId = sanitizeClientToken(body?.requestId)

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
            if (clientDisconnected || res.destroyed || jobManager.isRequestCancelled(requestId)) {
              if (!res.writableEnded && !res.destroyed) {
                sendJson(res, 200, { status: 'cancelled', audioSha256: audioSha, progress: 0 })
              }
              return
            }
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

              const dedupKey = `work:${workId}/${movementId}/${stem.toLowerCase()}:${audioSha}:${repeatMode}`
              const activeJob = jobManager.getActiveJob(dedupKey)
              if (activeJob) {
                if (replaceExisting && activeJob.destination.kind === 'work') {
                  activeJob.destination.replaceExisting = true
                }
                jobManager.attachSubscriber(activeJob, clientId, requestId)
                sendJson(res, 202, {
                  jobId: activeJob.jobId,
                  audioSha256: audioSha,
                  ...jobManager.serializeProgress(activeJob),
                })
                return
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
              if (jobManager.isQueueFull()) {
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
              if (clientDisconnected || res.destroyed || jobManager.isRequestCancelled(requestId)) {
                safeUnlink(audioSnapshotPath)
                safeUnlink(scoreSnapshotPath)
                if (!res.writableEnded && !res.destroyed) {
                  sendJson(res, 200, { status: 'cancelled', audioSha256: audioSha, progress: 0 })
                }
                return
              }
              const racedWorkJob = jobManager.getActiveJob(dedupKey)
              if (racedWorkJob) {
                safeUnlink(audioSnapshotPath)
                safeUnlink(scoreSnapshotPath)
                if (replaceExisting && racedWorkJob.destination.kind === 'work') {
                  racedWorkJob.destination.replaceExisting = true
                }
                jobManager.attachSubscriber(racedWorkJob, clientId, requestId)
                sendJson(res, 202, {
                  jobId: racedWorkJob.jobId,
                  audioSha256: audioSha,
                  ...jobManager.serializeProgress(racedWorkJob),
                })
                return
              }
              let featSnap: ReturnType<typeof snapshotFeatureScoreInputs>
              try {
                featSnap = snapshotFeatureScoreInputs(featureScore, instanceTmpDir, jobId)
              } catch (err) {
                safeUnlink(audioSnapshotPath)
                safeUnlink(scoreSnapshotPath)
                sendJson(res, 500, {
                  error: `Failed to snapshot feature score: ${err instanceof Error ? err.message : String(err)}`,
                })
                return
              }
              const job = jobManager.enqueue({
                jobId,
                dedupKey,
                destination: { kind: 'work', ref, ...(replaceExisting ? { replaceExisting: true } : {}) },
                recordingIdArg: stem,
                scorePath: scoreSnapshotPath,
                cleanupScore: true,
                featureScorePath: featSnap.featureScorePath,
                reductionMapPath: featSnap.reductionMapPath,
                cleanupExtraPaths: featSnap.cleanupPaths,
                audioPath: audioSnapshotPath,
                cleanupAudio: true,
                label,
                repeatMode,
                clientId,
                requestId,
              })
              if (!job) {
                safeUnlink(audioSnapshotPath)
                safeUnlink(scoreSnapshotPath)
                for (const p of featSnap.cleanupPaths) safeUnlink(p)
                sendJson(res, 429, { error: 'Alignment queue is full; please wait and retry' })
                return
              }

              sendJson(res, job.status === 'cancelled' ? 200 : 202, {
                jobId,
                audioSha256: audioSha,
                ...jobManager.serializeProgress(job),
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
            const existingBefore = jobManager.getActiveJob(dedupKey)
            if (existingBefore) {
              jobManager.attachSubscriber(existingBefore, clientId, requestId)
              sendJson(res, 202, {
                jobId: existingBefore.jobId,
                cacheKey,
                audioSha256: audioSha,
                ...jobManager.serializeProgress(existingBefore),
              })
              return
            }
            const scorePath = scoreBlobPath(cachePaths, scoreSha)
            if (!fs.existsSync(scorePath)) {
              sendJson(res, 409, {
                code: 'SCORE_REQUIRED',
                error: 'Score blob not found; upload /api/align/score first',
              })
              return
            }
            if (jobManager.isQueueFull()) {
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
            if (clientDisconnected || res.destroyed || jobManager.isRequestCancelled(requestId)) {
              safeUnlink(audioSnapshotPath)
              if (!res.writableEnded && !res.destroyed) {
                sendJson(res, 200, { status: 'cancelled', cacheKey, audioSha256: audioSha, progress: 0 })
              }
              return
            }
            const racedCacheJob = jobManager.getActiveJob(dedupKey)
            if (racedCacheJob) {
              safeUnlink(audioSnapshotPath)
              jobManager.attachSubscriber(racedCacheJob, clientId, requestId)
              sendJson(res, 202, {
                jobId: racedCacheJob.jobId,
                cacheKey,
                audioSha256: audioSha,
                ...jobManager.serializeProgress(racedCacheJob),
              })
              return
            }
            const job = jobManager.enqueue({
              jobId,
              dedupKey,
              destination: { kind: 'cache', cacheKey },
              recordingIdArg: `rec-${cacheKey.slice(0, 12)}`,
              scorePath,
              audioPath: audioSnapshotPath,
              cleanupAudio: true,
              label,
              repeatMode,
              clientId,
              requestId,
            })
            if (!job) {
              safeUnlink(audioSnapshotPath)
              sendJson(res, 429, { error: 'Alignment queue is full; please wait and retry' })
              return
            }

            sendJson(res, job.status === 'cancelled' ? 200 : 202, {
              jobId,
              cacheKey,
              audioSha256: audioSha,
              ...jobManager.serializeProgress(job),
            })
            return
          }

          const detachReqMatch = pathname.match(/^\/api\/align\/requests\/([^/]+)\/detach$/)
          if (method === 'POST' && detachReqMatch) {
            const requestId = decodePathParam(detachReqMatch[1])
            const clientId = sanitizeClientToken(url.searchParams.get('clientId'))
            if (!requestId) {
              sendJson(res, 400, { error: 'Invalid requestId' })
              return
            }
            sendJson(res, 200, jobManager.detachByRequestId(requestId, { clientId }))
            return
          }

          const detachMatch = pathname.match(/^\/api\/align\/jobs\/([^/]+)\/detach$/)
          if (method === 'POST' && detachMatch) {
            const jobId = decodePathParam(detachMatch[1])
            const clientId = sanitizeClientToken(url.searchParams.get('clientId'))
            const detached = jobId ? jobManager.detachJob(jobId, { clientId }) : null
            if (!detached) {
              sendJson(res, 404, { error: 'Job not found' })
              return
            }
            sendJson(res, 200, detached)
            return
          }

          const cancelReqMatch = pathname.match(/^\/api\/align\/requests\/([^/]+)\/cancel$/)
          if (method === 'POST' && cancelReqMatch) {
            const requestId = decodePathParam(cancelReqMatch[1])
            const clientId = sanitizeClientToken(url.searchParams.get('clientId'))
            if (!requestId) {
              sendJson(res, 400, { error: 'Invalid requestId' })
              return
            }
            sendJson(res, 200, jobManager.cancelByRequestId(requestId, { clientId }))
            return
          }

          const cancelMatch = pathname.match(/^\/api\/align\/jobs\/([^/]+)\/cancel$/)
          if (method === 'POST' && cancelMatch) {
            const jobId = decodePathParam(cancelMatch[1])
            const clientId = sanitizeClientToken(url.searchParams.get('clientId'))
            const cancelled = jobId ? jobManager.cancelJob(jobId, { clientId }) : null
            if (!cancelled) {
              sendJson(res, 404, { error: 'Job not found' })
              return
            }
            sendJson(res, 200, cancelled)
            return
          }

          const jobMatch = pathname.match(/^\/api\/align\/jobs\/([^/]+)$/)
          if (method === 'DELETE' && jobMatch) {
            const jobId = decodePathParam(jobMatch[1])
            const clientId = sanitizeClientToken(url.searchParams.get('clientId'))
            const cancelled = jobId ? jobManager.cancelJob(jobId, { clientId }) : null
            if (!cancelled) {
              sendJson(res, 404, { error: 'Job not found' })
              return
            }
            sendJson(res, 200, cancelled)
            return
          }

          if (method === 'GET' && jobMatch) {
            const jobId = decodePathParam(jobMatch[1])
            const job = jobId ? jobManager.getJob(jobId) : undefined
            if (!job) {
              sendJson(res, 404, { error: 'Job not found' })
              return
            }
            const clientId = sanitizeClientToken(url.searchParams.get('clientId'))
            if (clientId) {
              jobManager.attachSubscriber(job, clientId)
            }
            sendJson(res, 200, jobManager.serializeJob(job))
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
