import fs from 'node:fs'
import path from 'node:path'
import type {
  ExportArtifact,
  ExportEncoder,
  ExportFailure,
  ExportFailureCode,
  ExportProgress,
  FramePlan,
} from '../../src/export/contracts'
import { frameTimestampSec } from '../../src/export/framePlan'
import {
  mintWorkerCapability,
  revokeWorkerCapability,
  type LocalSecurityContext,
} from '../localRequest'
import { launchCaptureBrowser, parsePngDimensions, type CaptureBrowserSession } from './browserDriver'
import { getFreeDiskBytes, type DiscoveredBrowser } from './capabilities'
import { startFfmpegPipe, type FfmpegPipeHandle } from './ffmpeg'
import { getStagingPartPath, publishMp4Atomically } from './outputStore'
import type { SessionRecord } from './sessionStore'
import { ffprobeAudioFile, ffprobeOutputMp4 } from './validation'

const MIN_FREE_DISK_BYTES = 50 * 1024 * 1024 // 50 MiB

export interface RunExportWorkerParams {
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
  onStage: (status: 'preparing' | 'rendering' | 'finalizing', progress: ExportProgress) => void
  onProgress: (progress: ExportProgress) => void
  onBeforePublish?: (artifact: ExportArtifact) => void
}

export type ExportWorkerResult =
  | { ok: true; artifact: ExportArtifact; progress: ExportProgress }
  | { ok: false; cancelled: true }
  | { ok: false; cancelled: false; failure: ExportFailure }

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
    onStage,
    onProgress,
  } = params

  const partPath = getStagingPartPath(exportsDir, jobId)
  const finalPath = path.join(exportsDir, filename)
  const audioPath =
    session.snapshot.recording.audioKind === 'uploaded' ? session.audioPath : null

  const progress: ExportProgress = {
    totalFrames: plan.frameCount,
    capturedFrames: 0,
    submittedFrames: 0,
    encodedFrames: 0,
    percentage: 0,
    stageLabel: 'Validating media & launching headless browser…',
  }

  let browserSession: CaptureBrowserSession | null = null
  let ffmpegPipe: FfmpegPipeHandle | null = null
  let ffmpegFinished = false
  const workerToken = mintWorkerCapability(security, session.sessionId)

  const onAbort = () => {
    ffmpegPipe?.abort()
    if (browserSession) {
      void browserSession.close()
    }
  }
  signal.addEventListener('abort', onAbort, { once: true })

  const checkCancelled = () => {
    if (signal.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }
  }

  try {
    onStage('preparing', { ...progress })
    checkCancelled()

    const freeBytes = await getFreeDiskBytes(exportsDir)
    if (freeBytes !== undefined && freeBytes < MIN_FREE_DISK_BYTES) {
      return {
        ok: false,
        cancelled: false,
        failure: makeFailure(
          'DISK_FULL',
          `Insufficient disk space in export directory (${Math.round(freeBytes / (1024 * 1024))} MiB free).`,
          false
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

    try {
      browserSession = await launchCaptureBrowser({
        browser,
        plan,
        serverOrigin,
        sessionId: session.sessionId,
        workerToken,
        launchTimeoutMs: 25_000,
      })
    } catch (err) {
      if (signal.aborted) return { ok: false, cancelled: true }
      return {
        ok: false,
        cancelled: false,
        failure: makeFailure(
          'BROWSER_LAUNCH_FAILED',
          err instanceof Error ? err.message : String(err),
          true
        ),
      }
    }

    checkCancelled()
    progress.stageLabel = 'Engraving score & waiting for capture readiness…'
    onStage('preparing', { ...progress })

    try {
      const ready = await browserSession.waitReady(120_000, signal)
      if (ready.stageWidth !== plan.viewportWidth || ready.stageHeight !== plan.viewportHeight) {
        return {
          ok: false,
          cancelled: false,
          failure: makeFailure(
            'FRAME_MISMATCH',
            `Capture stage dimensions ${ready.stageWidth}x${ready.stageHeight} did not match ${plan.viewportWidth}x${plan.viewportHeight}.`,
            false
          ),
        }
      }
    } catch (err) {
      if (signal.aborted) return { ok: false, cancelled: true }
      return {
        ok: false,
        cancelled: false,
        failure: makeFailure(
          'SCORE_LOAD_FAILED',
          err instanceof Error ? err.message : String(err),
          true
        ),
      }
    }

    checkCancelled()

    ffmpegPipe = startFfmpegPipe({
      plan,
      encoder,
      audioPath,
      outputPartPath: partPath,
      onEncodedFrames: (n) => {
        progress.encodedFrames = n
      },
    })

    const renderStartMs = Date.now()
    let smoothedFps = 0
    let lastFrameMs = renderStartMs

    progress.stageLabel = 'Rendering frames…'
    onStage('rendering', { ...progress })

    const frameTimeoutMs = session.snapshot.score.mode === 'paged' ? 60_000 : 15_000

    for (let i = 0; i < plan.frameCount; i++) {
      checkCancelled()
      const sequence = i + 1
      const timeSec = frameTimestampSec(plan, i)

      let receipt
      try {
        receipt = await browserSession.renderFrame(sequence, timeSec, frameTimeoutMs, signal)
      } catch (err) {
        if (signal.aborted) return { ok: false, cancelled: true }
        return {
          ok: false,
          cancelled: false,
          failure: makeFailure(
            'FRAME_TIMEOUT',
            err instanceof Error ? err.message : String(err),
            true,
            { frameIndex: i }
          ),
        }
      }

      checkCancelled()
      let png: Buffer
      try {
        png = await browserSession.capturePng(30_000, signal)
      } catch (err) {
        if (signal.aborted) return { ok: false, cancelled: true }
        return {
          ok: false,
          cancelled: false,
          failure: makeFailure(
            'FRAME_TIMEOUT',
            err instanceof Error ? err.message : String(err),
            true,
            { frameIndex: i, measure: receipt.measure, page: receipt.page }
          ),
        }
      }

      if (i === 0) {
        const dims = parsePngDimensions(png)
        if (!dims || dims.width !== plan.outputWidth || dims.height !== plan.outputHeight) {
          return {
            ok: false,
            cancelled: false,
            failure: makeFailure(
              'FRAME_MISMATCH',
              `Captured PNG dimensions ${dims ? `${dims.width}x${dims.height}` : 'invalid'} did not match expected ${plan.outputWidth}x${plan.outputHeight}.`,
              false,
              { frameIndex: 0 }
            ),
          }
        }
      }

      progress.capturedFrames = i + 1
      progress.currentMeasure = receipt.measure
      progress.currentMediaTimeSec = Number(timeSec.toFixed(3))

      try {
        await ffmpegPipe.writeFrame(png, signal)
      } catch (err) {
        if (signal.aborted) return { ok: false, cancelled: true }
        return {
          ok: false,
          cancelled: false,
          failure: makeFailure(
            'ENCODER_FAILED',
            err instanceof Error ? err.message : String(err),
            true,
            { frameIndex: i, measure: receipt.measure, page: receipt.page }
          ),
        }
      }

      progress.submittedFrames = i + 1
      const nowMs = Date.now()
      const dtSec = Math.max(0.001, (nowMs - lastFrameMs) / 1000)
      lastFrameMs = nowMs
      const instFps = 1 / dtSec
      smoothedFps = smoothedFps === 0 ? instFps : smoothedFps * 0.85 + instFps * 0.15
      const remainingFrames = plan.frameCount - (i + 1)
      progress.renderedFps = Number(smoothedFps.toFixed(1))
      progress.etaSec = smoothedFps > 0 ? Math.max(0, Math.round(remainingFrames / smoothedFps)) : undefined
      progress.percentage = Math.min(99, Math.round(((i + 1) / plan.frameCount) * 98))

      onProgress({ ...progress })
    }

    checkCancelled()
    progress.stageLabel = 'Finalizing MP4 & muxing audio…'
    progress.percentage = 99
    onStage('finalizing', { ...progress })

    // Close browser early to free RAM while FFmpeg flushes MP4 moov atom (+faststart)
    await browserSession.close()
    browserSession = null

    try {
      await ffmpegPipe.finish(signal, 120_000)
      ffmpegFinished = true
    } catch (err) {
      if (signal.aborted) return { ok: false, cancelled: true }
      return {
        ok: false,
        cancelled: false,
        failure: makeFailure(
          'ENCODER_FAILED',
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
      plan.outputDurationSec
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
    const artifact: ExportArtifact = {
      filename,
      bytes: partStat.size,
      durationSec: Number(validation.durationSec.toFixed(3)),
      downloadUrl: `/api/export/jobs/${encodeURIComponent(jobId)}/download`,
    }
    // Persist pending artifact metadata BEFORE atomic publish so a crash or failed terminal save
    // after publication can still reconcile and serve the verified MP4 on restart.
    params.onBeforePublish?.(artifact)
    publishMp4Atomically(partPath, finalPath)

    progress.percentage = 100
    progress.etaSec = 0
    progress.stageLabel = 'Completed'

    return {
      ok: true,
      progress: { ...progress },
      artifact,
    }
  } catch (err) {
    if (signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
      return { ok: false, cancelled: true }
    }
    return {
      ok: false,
      cancelled: false,
      failure: makeFailure(
        'INTERNAL_ERROR',
        err instanceof Error ? err.message : String(err),
        true
      ),
    }
  } finally {
    signal.removeEventListener('abort', onAbort)
    revokeWorkerCapability(security, workerToken)
    if (ffmpegPipe && !ffmpegFinished) {
      await ffmpegPipe.abortAndWait(5000)
    }
    if (browserSession) {
      await browserSession.close().catch(() => {})
    }
    if (!fs.existsSync(finalPath)) {
      safeUnlink(partPath)
    }
  }
}
