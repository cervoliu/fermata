import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type {
  ExportArtifact,
  ExportEncoder,
  ExportFailure,
  ExportFailureCode,
  ExportProgress,
  FramePlan,
  RenderSessionSnapshot,
} from '../../src/export/contracts'
import {
  partitionFramePlan,
  resolveOutputFrame,
  type FrameChunk,
  type PartitionFramePlanOptions,
} from '../../src/export/framePlan'
import {
  mintWorkerCapability,
  revokeWorkerCapability,
  type LocalSecurityContext,
} from '../localRequest'
import {
  launchCaptureBrowser,
  parsePngDimensions,
  type CaptureBrowserSession,
} from './browserDriver'
import {
  computeWorkerBudget,
  getFreeDiskBytes,
  probeEncoderRuntime,
  type DiscoveredBrowser,
} from './capabilities'
import { sha256FileAsync, type CheckpointStore } from './checkpointStore'
import { getEncoderSpec } from './encoders'
import {
  buildFfmpegVideoOnlyChunkArgs,
  getFfmpegVersion,
  muxChunksWithAudio,
  startFfmpegChunkPipe,
  type FfmpegPipeHandle,
} from './ffmpeg'
import {
  getStagingPartPath,
  isValidExportFilename,
  publishMp4Atomically,
} from './outputStore'
import type { SessionRecord } from './sessionStore'
import { ffprobeAudioFile, ffprobeOutputMp4, ffprobeVideoChunk } from './validation'

const MIN_FREE_DISK_BYTES = 50 * 1024 * 1024 // 50 MiB
const WORKER_STAGGER_MS = 300
const RENDERER_PIPELINE_VERSION = 'phase3-v4'

interface ComputeRenderFingerprintParams {
  snapshot: RenderSessionSnapshot
  plan: FramePlan
  chunks: readonly FrameChunk[]
  encoder: ExportEncoder
  browserVersion?: string
  ffmpegVersion: string
  chunkArgsTemplate: readonly string[]
  rendererPipelineVersion?: string
}

interface RunExportWorkerParams {
  jobId: string
  session: SessionRecord
  plan: FramePlan
  encoder: ExportEncoder
  filename: string
  exportsDir: string
  serverOrigin: string
  browser: DiscoveredBrowser
  security: LocalSecurityContext
  signal: AbortSignal
  checkpointStore: CheckpointStore
  requestedWorkers?: number
  partitionOptions?: PartitionFramePlanOptions
  rendererBuildId?: string
  /** Rebuild missing chunks into checkpointStore without muxing or publishing the movement MP4. */
  skipFinalPublish?: boolean
  onStage: (status: 'preparing' | 'rendering' | 'finalizing', progress: ExportProgress) => void
  onProgress: (progress: ExportProgress) => void
  onBeforePublish?: (artifact: ExportArtifact, stagedSha256: string) => void
  onFingerprint?: (fingerprint: string) => void
  onCheckpointUpdated?: (checkpointBytes: number) => void
  onFrameCaptured?: (
    frameIndex: number,
    png: Buffer,
    workerIndex?: number
  ) => void | Promise<void>
}

type ExportWorkerResult =
  | {
      ok: true
      kind: 'published'
      artifact: ExportArtifact
      progress: ExportProgress
      sha256: string
    }
  | {
      ok: true
      kind: 'checkpoints'
      progress: ExportProgress
      chunks: Array<{ path: string; frameCount: number; codecSignature?: string }>
    }
  | { ok: false; cancelled: true }
  | { ok: false; cancelled: false; failure: ExportFailure }

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item))
  }
  const obj = value as Record<string, unknown>
  const sorted: Record<string, unknown> = {}
  for (const key of Object.keys(obj).sort()) {
    const val = obj[key]
    if (val !== undefined) {
      sorted[key] = canonicalizeValue(val)
    }
  }
  return sorted
}

function hasValidCodecSignature(sig: string | undefined): sig is string {
  if (typeof sig !== 'string' || sig.length === 0) return false
  const parts = sig.split('|')
  if (parts.length < 8) return false
  const extradataHash = parts[parts.length - 1]?.trim() ?? ''
  return extradataHash.length > 0
}

function isDiskFullError(err: unknown): boolean {
  if (!err) return false
  const code = (err as NodeJS.ErrnoException)?.code
  if (code === 'ENOSPC' || code === 'EDQUOT') return true
  const msg = err instanceof Error ? err.message : String(err)
  return /\bENOSPC\b|no space left on device|disk full/i.test(msg)
}

export function computeRenderFingerprint(params: ComputeRenderFingerprintParams): string {
  const payload = {
    fingerprintVersion: 4,
    rendererPipelineVersion: params.rendererPipelineVersion ?? RENDERER_PIPELINE_VERSION,
    snapshot: {
      schemaVersion: params.snapshot.schemaVersion,
      locale: params.snapshot.locale,
      movement: params.snapshot.movement,
      score: params.snapshot.score,
      recording: params.snapshot.recording,
      settings: params.snapshot.settings,
      ...(params.snapshot.editorial ? { editorial: params.snapshot.editorial } : {}),
    },
    plan: params.plan,
    chunks: params.chunks.map((chunk) => ({
      index: chunk.index,
      startFrame: chunk.startFrame,
      endFrame: chunk.endFrame,
      frameCount: chunk.frameCount,
    })),
    encoder: params.encoder,
    browserVersion: params.browserVersion ?? '',
    ffmpegVersion: params.ffmpegVersion,
    chunkArgsTemplate: [...params.chunkArgsTemplate],
  }
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(canonicalizeValue(payload)))
    .digest('hex')
}

function makeFailure(
  code: ExportFailureCode,
  message: string,
  retryable = true,
  extra?: Partial<Pick<ExportFailure, 'frameIndex' | 'measure' | 'page'>>
): ExportFailure {
  return { code, message, retryable, ...extra }
}

function safeUnlink(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath)
  } catch {
    // ignore
  }
}

function cloneProgress(progress: ExportProgress): ExportProgress {
  return {
    ...progress,
    ...(progress.chunks ? { chunks: { ...progress.chunks } } : {}),
  }
}

function cancellableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  if (signal.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'))
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(new DOMException('Aborted', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export async function runExportWorker(
  params: RunExportWorkerParams
): Promise<ExportWorkerResult> {
  const {
    jobId,
    session,
    plan,
    encoder,
    filename,
    exportsDir,
    serverOrigin,
    browser,
    security,
    signal,
    checkpointStore,
    onStage,
    onProgress,
  } = params

  if (!isValidExportFilename(filename)) {
    return {
      ok: false,
      cancelled: false,
      failure: makeFailure(
        'INTERNAL_ERROR',
        `Invalid export filename: ${String(filename)}`,
        false
      ),
    }
  }

  const partPath = getStagingPartPath(exportsDir, jobId)
  const finalPath = path.join(exportsDir, filename)
  const audioPath =
    session.snapshot.recording.audio.kind === 'uploaded' ? session.audioPath : null

  const progress: ExportProgress = {
    totalFrames: plan.frameCount,
    capturedFrames: 0,
    submittedFrames: 0,
    encodedFrames: 0,
    percentage: 0,
    stageLabel: 'Validating media & preparing render chunks…',
  }

  const checkCancelled = () => {
    if (signal.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }
  }

  try {
    onStage('preparing', cloneProgress(progress))
    checkCancelled()

    // 1. Partition frame plan & compute deterministic render fingerprint
    const chunks = partitionFramePlan(plan, params.partitionOptions)
    const ffmpegVersion = await getFfmpegVersion()
    const placeholderChunk: FrameChunk = {
      index: 0,
      startFrame: 0,
      endFrame: 0,
      frameCount: 0,
      startSec: 0,
      durationSec: 0,
    }
    // Worker-dependent thread limits apply only at launch, outside the resume fingerprint.
    const chunkArgsTemplate = buildFfmpegVideoOnlyChunkArgs({
      plan,
      chunk: placeholderChunk,
      encoder,
      outputChunkTmpPath: '__CHUNK__',
    })
    const renderFingerprint = computeRenderFingerprint({
      snapshot: session.snapshot,
      plan,
      chunks,
      encoder,
      browserVersion: browser.version,
      ffmpegVersion,
      chunkArgsTemplate,
      rendererPipelineVersion: params.rendererBuildId
        ? `${RENDERER_PIPELINE_VERSION}:${params.rendererBuildId}`
        : RENDERER_PIPELINE_VERSION,
    })
    params.onFingerprint?.(renderFingerprint)

    checkCancelled()

    // 2. Validate disk space and audio stream before spawning workers or muxing
    const freeBytes = await getFreeDiskBytes(exportsDir)
    if (freeBytes !== undefined && freeBytes < MIN_FREE_DISK_BYTES) {
      return {
        ok: false,
        cancelled: false,
        failure: makeFailure(
          'DISK_FULL',
          `Insufficient disk space in export directory (${Math.round(freeBytes / (1024 * 1024))} MiB free).`,
          true
        ),
      }
    }

    if (audioPath) {
      const probe = await ffprobeAudioFile(audioPath)
      if (!probe.ok) {
        return {
          ok: false,
          cancelled: false,
          failure: makeFailure('INVALID_AUDIO', probe.message, false),
        }
      }
    }

    checkCancelled()

    // 3. Prepare or load durable chunk checkpoint asynchronously off the event loop and verify codecSignature consistency
    const checkpointState = await checkpointStore.prepareOrLoadAsync(
      {
        jobId,
        renderFingerprint,
        plan,
        encoder,
        chunks,
      },
      signal
    )
    const completedChunks = new Map(checkpointState.completedChunks)

    let referenceCodecSignature: string | undefined
    let codecSignaturesConsistent = true
    for (const rec of completedChunks.values()) {
      if (!hasValidCodecSignature(rec.codecSignature)) {
        codecSignaturesConsistent = false
        break
      }
      if (referenceCodecSignature === undefined) {
        referenceCodecSignature = rec.codecSignature
      } else if (rec.codecSignature !== referenceCodecSignature) {
        codecSignaturesConsistent = false
        break
      }
    }

    if (!codecSignaturesConsistent) {
      checkpointStore.deleteCheckpoint(jobId)
      await checkpointStore.prepareOrLoadAsync(
        {
          jobId,
          renderFingerprint,
          plan,
          encoder,
          chunks,
        },
        signal
      )
      completedChunks.clear()
      referenceCodecSignature = undefined
    }

    let completedFramesBase = 0
    for (const rec of completedChunks.values()) {
      completedFramesBase += rec.frameCount
    }
    const remainingChunks = chunks.filter((chunk) => !completedChunks.has(chunk.index))
    params.onCheckpointUpdated?.(checkpointStore.computeCheckpointBytes(jobId))

    progress.capturedFrames = Math.min(plan.frameCount, completedFramesBase)
    progress.submittedFrames = Math.min(plan.frameCount, completedFramesBase)
    progress.encodedFrames = Math.min(plan.frameCount, completedFramesBase)
    progress.chunks = {
      total: chunks.length,
      completed: completedChunks.size,
      activeWorkers: 0,
    }
    progress.percentage =
      plan.frameCount > 0
        ? Math.min(98, Math.round((completedFramesBase / plan.frameCount) * 98))
        : 0

    const encoderSpec = getEncoderSpec(encoder)
    const resolutionTag = plan.outputWidth >= 3840 ? '4k' : '1080p'

    // 4 & 5. Render remaining chunks via persistent multi-worker Chromium pool.
    // All-chunks-completed fast path skips browser launch entirely and jumps to finalizing/muxing.
    if (remainingChunks.length > 0) {
      // Qualify encoder at target resolution & fps before spawning Chromium workers (catches 4K HW limits)
      const encProbe = await probeEncoderRuntime(encoder, {
        resolution: resolutionTag,
        fps: plan.fps,
      })
      if (!encProbe.ok) {
        return {
          ok: false,
          cancelled: false,
          failure: makeFailure(
            'ENCODER_UNAVAILABLE',
            `Encoder "${encoder}" failed runtime check for ${resolutionTag}@${plan.fps}: ${encProbe.reason ?? 'unknown error'}`,
            false
          ),
        }
      }

      const budget = computeWorkerBudget(resolutionTag, plan.deviceScaleFactor)
      const defaultWorkers =
        encoderSpec.defaultWorkerCap !== undefined
          ? Math.min(budget.defaultWorkers, encoderSpec.defaultWorkerCap)
          : budget.defaultWorkers
      const requested =
        params.requestedWorkers !== undefined && Number.isFinite(params.requestedWorkers)
          ? Math.floor(params.requestedWorkers)
          : defaultWorkers
      const workerCount = Math.max(
        1,
        Math.min(remainingChunks.length, budget.maxWorkers, requested)
      )

      const internalAc = new AbortController()
      const combinedSignal = internalAc.signal
      const staggerAc = new AbortController()
      const onExternalAbort = () => {
        internalAc.abort()
      }
      const onCombinedForStagger = () => {
        staggerAc.abort()
      }
      if (signal.aborted) {
        internalAc.abort()
        staggerAc.abort()
      } else {
        signal.addEventListener('abort', onExternalAbort, { once: true })
        combinedSignal.addEventListener('abort', onCombinedForStagger, { once: true })
      }

      let firstFailure: ExportFailure | null = null
      const failPool = (failure: ExportFailure) => {
        if (!firstFailure) {
          firstFailure = failure
        }
        if (!internalAc.signal.aborted) {
          internalAc.abort()
        }
      }

      const initialCompletedFrames = completedFramesBase
      let renderStartMs = Date.now()
      let renderingStageEmitted = false
      let activeWorkers = 0
      let nextQueueIdx = 0

      interface WorkerInflightCounters {
        captured: number
        submitted: number
        encoded: number
      }
      const workerInflight: WorkerInflightCounters[] = Array.from({ length: workerCount }, () => ({
        captured: 0,
        submitted: 0,
        encoded: 0,
      }))

      const syncAggregateProgress = () => {
        let inflightCaptured = 0
        let inflightSubmitted = 0
        let inflightEncoded = 0
        for (const w of workerInflight) {
          inflightCaptured += w.captured
          inflightSubmitted += w.submitted
          inflightEncoded += w.encoded
        }
        const totalCaptured = Math.min(plan.frameCount, completedFramesBase + inflightCaptured)
        const totalSubmitted = Math.min(plan.frameCount, completedFramesBase + inflightSubmitted)
        const totalEncoded = Math.min(plan.frameCount, completedFramesBase + inflightEncoded)

        progress.capturedFrames = totalCaptured
        progress.submittedFrames = totalSubmitted
        progress.encodedFrames = totalEncoded
        progress.chunks = {
          total: chunks.length,
          completed: completedChunks.size,
          activeWorkers,
        }

        const sessionSubmitted = Math.max(0, totalSubmitted - initialCompletedFrames)
        if (renderingStageEmitted && sessionSubmitted > 0) {
          const elapsedSec = Math.max(0.001, (Date.now() - renderStartMs) / 1000)
          const aggFps = sessionSubmitted / elapsedSec
          const remainingFrames = Math.max(0, plan.frameCount - totalSubmitted)
          progress.renderedFps = Number(aggFps.toFixed(1))
          progress.etaSec = aggFps > 0 ? Math.max(0, Math.round(remainingFrames / aggFps)) : undefined
        }
        progress.percentage =
          plan.frameCount > 0
            ? Math.min(98, Math.round((totalSubmitted / plan.frameCount) * 98))
            : 0
      }

      progress.stageLabel =
        workerCount > 1
          ? `Launching ${workerCount} headless browsers & engraving score…`
          : 'Engraving score & waiting for capture readiness…'
      onStage('preparing', cloneProgress(progress))

      const frameTimeoutMs = session.snapshot.score.mode === 'paged' ? 60_000 : 15_000

      const runPoolWorker = async (workerIndex: number): Promise<void> => {
        if (workerIndex > 0) {
          try {
            await cancellableSleep(workerIndex * WORKER_STAGGER_MS, staggerAc.signal)
          } catch {
            // Woken early by external abort, worker failure, or all remaining chunks already claimed
          }
        }
        if (combinedSignal.aborted || nextQueueIdx >= remainingChunks.length) {
          return
        }

        const workerToken = mintWorkerCapability(security, session.sessionId)
        let browserSession: CaptureBrowserSession | null = null
        let activePipe: FfmpegPipeHandle | null = null
        let activePipeFinished = false
        let activeTmpPath: string | null = null
        let countedActive = false

        const onCombinedAbort = () => {
          activePipe?.abort()
          if (browserSession) {
            void browserSession.close()
          }
        }
        combinedSignal.addEventListener('abort', onCombinedAbort, { once: true })

        try {
          if (combinedSignal.aborted) return

          try {
            browserSession = await launchCaptureBrowser({
              browser,
              plan,
              serverOrigin,
              sessionId: session.sessionId,
              workerToken,
              launchTimeoutMs: 25_000,
              signal: combinedSignal,
            })
          } catch (err) {
            if (combinedSignal.aborted) return
            failPool(
              makeFailure(
                'BROWSER_LAUNCH_FAILED',
                err instanceof Error ? err.message : String(err),
                true
              )
            )
            return
          }

          if (combinedSignal.aborted) return

          try {
            const ready = await browserSession.waitReady(120_000, combinedSignal)
            if (
              ready.stageWidth !== plan.viewportWidth ||
              ready.stageHeight !== plan.viewportHeight
            ) {
              failPool(
                makeFailure(
                  'FRAME_MISMATCH',
                  `Capture stage dimensions ${ready.stageWidth}x${ready.stageHeight} did not match ${plan.viewportWidth}x${plan.viewportHeight}.`,
                  false
                )
              )
              return
            }
          } catch (err) {
            if (combinedSignal.aborted) return
            failPool(
              makeFailure(
                'SCORE_LOAD_FAILED',
                err instanceof Error ? err.message : String(err),
                true
              )
            )
            return
          }

          activeWorkers += 1
          countedActive = true
          let localSeq = 0
          let checkedPngDimensions = false

          while (!combinedSignal.aborted) {
            const queueIdx = nextQueueIdx++
            if (nextQueueIdx >= remainingChunks.length && !staggerAc.signal.aborted) {
              staggerAc.abort()
            }
            if (queueIdx >= remainingChunks.length) break
            const chunk = remainingChunks[queueIdx]

            if (!renderingStageEmitted) {
              renderingStageEmitted = true
              renderStartMs = Date.now()
              progress.stageLabel =
                workerCount > 1
                  ? `Rendering ${chunks.length} chunks (${workerCount} workers)…`
                  : 'Rendering frames…'
              syncAggregateProgress()
              onStage('rendering', cloneProgress(progress))
            }

            const tmpPath = checkpointStore.chunkTempPath(jobId, chunk.index)
            safeUnlink(tmpPath)
            activeTmpPath = tmpPath
            activePipeFinished = false
            workerInflight[workerIndex] = { captured: 0, submitted: 0, encoded: 0 }

            const chunkPipe = startFfmpegChunkPipe({
              plan,
              chunk,
              encoder,
              workerCount,
              outputChunkTmpPath: tmpPath,
              onEncodedFrames: (n) => {
                workerInflight[workerIndex].encoded = Math.min(chunk.frameCount, n)
              },
            })
            activePipe = chunkPipe

            let pendingWrite: {
              frameIndex: number
              measure?: number
              page?: number
              promise: Promise<void>
              error?: unknown
            } | null = null

            const reportWriteFailure = (
              record: { frameIndex: number; measure?: number; page?: number },
              err: unknown
            ) => {
              if (
                combinedSignal.aborted ||
                (err instanceof DOMException && err.name === 'AbortError')
              ) {
                return
              }
              const errCode: ExportFailureCode = isDiskFullError(err)
                ? 'DISK_FULL'
                : 'ENCODER_FAILED'
              failPool(
                makeFailure(
                  errCode,
                  err instanceof Error ? err.message : String(err),
                  true,
                  {
                    frameIndex: record.frameIndex,
                    measure: record.measure,
                    page: record.page,
                  }
                )
              )
            }

            const awaitPendingWrite = async (): Promise<boolean> => {
              if (!pendingWrite) return true
              const record = pendingWrite
              pendingWrite = null
              await record.promise
              if (record.error !== undefined) {
                reportWriteFailure(record, record.error)
                return false
              }
              if (combinedSignal.aborted) {
                return false
              }
              workerInflight[workerIndex].submitted += 1
              syncAggregateProgress()
              onProgress(cloneProgress(progress))
              return true
            }

            try {
              let cachedTitleHold: { png: Buffer; measure: number; page?: number } | null = null
              let cachedOutroHold: { png: Buffer; measure: number; page?: number } | null = null

              for (let frameIdx = chunk.startFrame; frameIdx < chunk.endFrame; frameIdx++) {
                if (combinedSignal.aborted) return

                // Fail fast if the prior overlapped pipe write already errored before starting
                // another Chromium render + PNG capture cycle.
                if (pendingWrite?.error !== undefined) {
                  await awaitPendingWrite()
                  return
                }

                const resolvedFrame = resolveOutputFrame(plan, frameIdx)
                const timeSec = resolvedFrame.mediaTimeSec

                const staticCache =
                  resolvedFrame.isStaticOpaqueHold
                    ? resolvedFrame.phase === 'title'
                      ? cachedTitleHold
                      : resolvedFrame.phase === 'outro'
                        ? cachedOutroHold
                        : null
                    : null

                let png: Buffer
                let receiptMeasure: number
                let receiptPage: number | undefined

                if (staticCache) {
                  png = staticCache.png
                  receiptMeasure = staticCache.measure
                  receiptPage = staticCache.page
                } else {
                  let receipt
                  try {
                    receipt = await browserSession.renderFrame(
                      {
                        sequence: ++localSeq,
                        outputFrame: frameIdx,
                        timeSec,
                        phase: resolvedFrame.phase,
                        overlayOpacity: resolvedFrame.overlayOpacity,
                      },
                      frameTimeoutMs,
                      combinedSignal
                    )
                  } catch (err) {
                    if (combinedSignal.aborted) return
                    failPool(
                      makeFailure(
                        'FRAME_TIMEOUT',
                        err instanceof Error ? err.message : String(err),
                        true,
                        { frameIndex: frameIdx }
                      )
                    )
                    return
                  }

                  if (combinedSignal.aborted) return

                  // Fail fast before capturePng if FFmpeg errored while Chromium rendered.
                  if (pendingWrite?.error !== undefined) {
                    await awaitPendingWrite()
                    return
                  }

                  try {
                    png = await browserSession.capturePng(30_000, combinedSignal)
                  } catch (err) {
                    if (combinedSignal.aborted) return
                    failPool(
                      makeFailure(
                        'FRAME_TIMEOUT',
                        err instanceof Error ? err.message : String(err),
                        true,
                        { frameIndex: frameIdx, measure: receipt.measure, page: receipt.page }
                      )
                    )
                    return
                  }

                  if (!checkedPngDimensions) {
                    checkedPngDimensions = true
                    const expectedCaptureWidth = plan.viewportWidth * plan.deviceScaleFactor
                    const expectedCaptureHeight = plan.viewportHeight * plan.deviceScaleFactor
                    const dims = parsePngDimensions(png)
                    if (
                      !dims ||
                      dims.width !== expectedCaptureWidth ||
                      dims.height !== expectedCaptureHeight
                    ) {
                      failPool(
                        makeFailure(
                          'FRAME_MISMATCH',
                          `Captured PNG dimensions ${dims ? `${dims.width}x${dims.height}` : 'invalid'} did not match expected ${expectedCaptureWidth}x${expectedCaptureHeight}.`,
                          false,
                          { frameIndex: frameIdx }
                        )
                      )
                      return
                    }
                  }

                  receiptMeasure = receipt.measure
                  receiptPage = receipt.page

                  if (resolvedFrame.isStaticOpaqueHold) {
                    if (resolvedFrame.phase === 'title') {
                      cachedTitleHold = { png, measure: receiptMeasure, page: receiptPage }
                    } else if (resolvedFrame.phase === 'outro') {
                      cachedOutroHold = { png, measure: receiptMeasure, page: receiptPage }
                    }
                  }
                }

                if (pendingWrite?.error !== undefined) {
                  await awaitPendingWrite()
                  return
                }

                if (params.onFrameCaptured) {
                  await params.onFrameCaptured(frameIdx, png, workerIndex)
                }

                if (combinedSignal.aborted) return

                workerInflight[workerIndex].captured += 1
                progress.currentMeasure = receiptMeasure
                progress.currentMediaTimeSec = Number(timeSec.toFixed(3))

                // Bounded 1-in-flight pipe write: strictly settle frame i-1 before writing frame i.
                if (!(await awaitPendingWrite())) return

                const writeRecord: {
                  frameIndex: number
                  measure?: number
                  page?: number
                  promise: Promise<void>
                  error?: unknown
                } = {
                  frameIndex: frameIdx,
                  measure: receiptMeasure,
                  page: receiptPage,
                  promise: Promise.resolve(),
                }
                const p = chunkPipe.writeFrame(png, combinedSignal)
                writeRecord.promise = p.catch((err: unknown) => {
                  const writeErr = err ?? new Error('ffmpeg pipe write failed')
                  writeRecord.error = writeErr
                  reportWriteFailure(writeRecord, writeErr)
                })
                pendingWrite = writeRecord
              }

              if (combinedSignal.aborted) return

              // Strictly drain the final in-flight write before closing ffmpeg stdin in finish().
              if (!(await awaitPendingWrite())) return

              if (combinedSignal.aborted) return

              try {
                await chunkPipe.finish(combinedSignal, 120_000)
                activePipeFinished = true
                activePipe = null
              } catch (err) {
                if (combinedSignal.aborted) return
                const errCode: ExportFailureCode = isDiskFullError(err)
                  ? 'DISK_FULL'
                  : 'ENCODER_FAILED'
                failPool(
                  makeFailure(
                    errCode,
                    err instanceof Error ? err.message : String(err),
                    true,
                    { frameIndex: chunk.endFrame - 1 }
                  )
                )
                return
              }
            } finally {
              if (!activePipeFinished) {
                await chunkPipe.abortAndWait(5000)
                activePipeFinished = true
                activePipe = null
              }
              if (pendingWrite) {
                await pendingWrite.promise.catch(() => {})
                pendingWrite = null
              }
            }

            if (combinedSignal.aborted) return

            const chunkProbe = await ffprobeVideoChunk(
              tmpPath,
              plan.outputWidth,
              plan.outputHeight,
              chunk.frameCount,
              plan.fps,
              encoderSpec.codec,
              encoderSpec.mp4Tag
            )
            if (!chunkProbe.ok) {
              safeUnlink(tmpPath)
              failPool(
                makeFailure(
                  'OUTPUT_VALIDATION_FAILED',
                  `Chunk ${chunk.index} validation failed: ${chunkProbe.message}`,
                  true,
                  { frameIndex: chunk.startFrame }
                )
              )
              return
            }

            if (referenceCodecSignature === undefined) {
              referenceCodecSignature = chunkProbe.codecSignature
            } else if (chunkProbe.codecSignature !== referenceCodecSignature) {
              safeUnlink(tmpPath)
              failPool(
                makeFailure(
                  'ENCODER_FAILED',
                  `Chunk ${chunk.index} codec signature "${chunkProbe.codecSignature}" diverged from reference "${referenceCodecSignature}".`,
                  true,
                  { frameIndex: chunk.startFrame }
                )
              )
              return
            }

            if (combinedSignal.aborted) return

            const chunkSha256 = await sha256FileAsync(tmpPath, combinedSignal)
            if (combinedSignal.aborted) return

            const committed = checkpointStore.commitChunk({
              jobId,
              chunk,
              tmpFilePath: tmpPath,
              codecSignature: chunkProbe.codecSignature,
              precomputedSha256: chunkSha256,
            })
            activeTmpPath = null
            activePipe = null

            completedChunks.set(chunk.index, committed)
            completedFramesBase += chunk.frameCount
            workerInflight[workerIndex] = { captured: 0, submitted: 0, encoded: 0 }
            syncAggregateProgress()
            onProgress(cloneProgress(progress))
            params.onCheckpointUpdated?.(checkpointStore.computeCheckpointBytes(jobId))
          }
        } catch (err) {
          if (combinedSignal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
            return
          }
          const errCode: ExportFailureCode = isDiskFullError(err) ? 'DISK_FULL' : 'INTERNAL_ERROR'
          failPool(
            makeFailure(
              errCode,
              err instanceof Error ? err.message : String(err),
              true
            )
          )
        } finally {
          combinedSignal.removeEventListener('abort', onCombinedAbort)
          if (countedActive) {
            activeWorkers = Math.max(0, activeWorkers - 1)
          }
          workerInflight[workerIndex] = { captured: 0, submitted: 0, encoded: 0 }
          if (activePipe && !activePipeFinished) {
            await activePipe.abortAndWait(5000)
          }
          if (activeTmpPath) {
            safeUnlink(activeTmpPath)
          }
          if (browserSession) {
            await browserSession.close().catch(() => {})
          }
          revokeWorkerCapability(security, workerToken)
        }
      }

      try {
        const workerPromises = Array.from({ length: workerCount }, (_, idx) => runPoolWorker(idx))
        await Promise.allSettled(workerPromises)
      } finally {
        signal.removeEventListener('abort', onExternalAbort)
        combinedSignal.removeEventListener('abort', onCombinedForStagger)
      }

      if (signal.aborted) {
        return { ok: false, cancelled: true }
      }
      if (firstFailure) {
        return { ok: false, cancelled: false, failure: firstFailure }
      }
      if (completedChunks.size !== chunks.length) {
        return {
          ok: false,
          cancelled: false,
          failure: makeFailure(
            'INTERNAL_ERROR',
            `Incomplete chunk set after worker pool exit (${completedChunks.size}/${chunks.length} chunks completed).`,
            true
          ),
        }
      }
    }

    // 6. Finalizing & single-pass concat + canonical audio mux (skipped when rebuilding chunks only)
    checkCancelled()
    progress.capturedFrames = plan.frameCount
    progress.submittedFrames = plan.frameCount
    progress.encodedFrames = plan.frameCount
    progress.chunks = {
      total: chunks.length,
      completed: chunks.length,
      activeWorkers: 0,
    }
    if (params.skipFinalPublish) {
      progress.percentage = 100
      progress.etaSec = 0
      progress.stageLabel = 'Movement chunks ready'
      const committedList = checkpointStore.listCommittedChunks(jobId)
      return {
        ok: true,
        kind: 'checkpoints',
        progress: cloneProgress(progress),
        chunks: committedList,
      }
    }
    progress.stageLabel = 'Finalizing MP4 & muxing audio…'
    progress.percentage = 99
    onStage('finalizing', cloneProgress(progress))

    const concatListPath = checkpointStore.writeConcatList(jobId, chunks, plan.fps)
    safeUnlink(partPath)

    try {
      await muxChunksWithAudio({
        plan,
        concatListPath,
        audioPath,
        outputPartPath: partPath,
        encoder,
        signal,
      })
    } catch (err) {
      if (signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
        return { ok: false, cancelled: true }
      }
      const errCode: ExportFailureCode = isDiskFullError(err) ? 'DISK_FULL' : 'ENCODER_FAILED'
      return {
        ok: false,
        cancelled: false,
        failure: makeFailure(
          errCode,
          err instanceof Error ? err.message : String(err),
          true
        ),
      }
    }

    checkCancelled()

    const validation = await ffprobeOutputMp4(
      partPath,
      plan.outputWidth,
      plan.outputHeight,
      plan.outputDurationSec,
      {
        expectedFrameCount: plan.frameCount,
        expectedFps: plan.fps,
        verifyTimestamps: true,
        expectedCodec: encoderSpec.codec,
        expectedTag: encoderSpec.mp4Tag,
      }
    )
    if (!validation.ok) {
      safeUnlink(partPath)
      return {
        ok: false,
        cancelled: false,
        failure: makeFailure('OUTPUT_VALIDATION_FAILED', validation.message, true),
      }
    }

    // Final cancellation guard right before atomic publication
    checkCancelled()
    const partStat = fs.statSync(partPath)
    const stagedSha256 = await sha256FileAsync(partPath, signal)
    checkCancelled()
    const artifact: ExportArtifact = {
      filename,
      bytes: partStat.size,
      durationSec: Number(validation.durationSec.toFixed(3)),
    }
    // Persist pending artifact metadata & staged SHA-256 BEFORE atomic publish so a crash
    // after publication can verify ownership and reconcile the exact staged MP4 on restart.
    params.onBeforePublish?.(artifact, stagedSha256)
    publishMp4Atomically(partPath, finalPath)

    progress.percentage = 100
    progress.etaSec = 0
    progress.stageLabel = 'Completed'

    return {
      ok: true,
      kind: 'published',
      progress: cloneProgress(progress),
      artifact,
      sha256: stagedSha256,
    }
  } catch (err) {
    if (signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
      return { ok: false, cancelled: true }
    }
    const errCode: ExportFailureCode = isDiskFullError(err) ? 'DISK_FULL' : 'INTERNAL_ERROR'
    return {
      ok: false,
      cancelled: false,
      failure: makeFailure(
        errCode,
        err instanceof Error ? err.message : String(err),
        true
      ),
    }
  } finally {
    if (!fs.existsSync(finalPath)) {
      safeUnlink(partPath)
    }
  }
}
