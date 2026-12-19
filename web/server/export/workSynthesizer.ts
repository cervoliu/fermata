import fs from 'node:fs'
import path from 'node:path'
import { chaptersFilenameForMp4 } from '../../src/export/chapters'
import type {
  ExportArtifact,
  ExportChapterSummary,
  ExportEncoder,
  ExportFailure,
  ExportFps,
  ExportProgress,
  FramePlan,
} from '../../src/export/contracts'
import type { LocalSecurityContext } from '../localRequest'
import type { DiscoveredBrowser } from './capabilities'
import { sha256FileAsync, type CheckpointStore } from './checkpointStore'
import { getEncoderSpec } from './encoders'
import { runExportWorker } from './exportWorker'
import {
  synthesizeChapteredWorkMp4,
  writeChaptersSidecarAtomic,
  type ChapteredWorkMovementInput,
} from './ffmpeg'
import {
  getStagingPartPath,
  isValidExportFilename,
  publishMp4Atomically,
} from './outputStore'
import type { SessionRecord } from './sessionStore'
import { ffprobeOutputMp4, verifyChapteredMp4Chapters } from './validation'

export interface ChapteredWorkMemberInput {
  movementId: string
  checkpointId: string
  session: SessionRecord
  plan: FramePlan
  chapterTitle: string
}

export interface PendingChapteredWorkArtifact {
  filename: string
  path: string
  bytes: number
  sha256: string
  durationSec: number
  totalFrames: number
  chapters: ExportChapterSummary[]
  chaptersText: string
  chaptersFilename: string
  chapterWarnings?: string[]
}

export interface ExecuteChapteredWorkParams {
  jobId: string
  members: readonly ChapteredWorkMemberInput[]
  encoder: ExportEncoder
  fps: ExportFps
  outputWidth: number
  outputHeight: number
  filename: string
  title: string
  artist?: string
  album?: string
  exportsDir: string
  assemblyDir: string
  serverOrigin: string
  browser: DiscoveredBrowser
  security: LocalSecurityContext
  signal: AbortSignal
  checkpointStore: CheckpointStore
  requestedWorkers?: number
  rendererBuildId?: string
  onMemberFingerprint?: (memberIndex: number, fingerprint: string) => void
  onMemberStatus?: (memberIndex: number, status: 'rendering' | 'ready' | 'failed') => void
  onStage: (status: 'preparing' | 'rendering' | 'finalizing', progress: ExportProgress) => void
  onProgress: (progress: ExportProgress) => void
  onCheckpointUpdated?: (totalCheckpointBytes: number) => void
  onBeforePublish?: (pending: PendingChapteredWorkArtifact, artifact: ExportArtifact) => void
  log?: (msg: string) => void
}

export type ExecuteChapteredWorkResult =
  | {
      ok: true
      artifact: ExportArtifact
      sha256: string
      progress: ExportProgress
    }
  | { ok: false; cancelled: true }
  | { ok: false; cancelled: false; failure: ExportFailure }

function safeUnlink(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath)
  } catch {
    // ignore
  }
}

/**
 * Shared server-side execution engine for single chaptered full-work MP4 exports.
 * Used identically by both Workbench `ExportJobManager` and headless CLI `batchRunner`:
 * 1. Renders each movement's video-only chunks into `CheckpointStore` (`skipFinalPublish: true`).
 * 2. Synthesizes ONE chaptered MP4 with zero-gap continuous 48 kHz PCM->AAC audio + FFMETADATA1 chapters.
 * 3. Validates video/audio/timestamps AND chapter titles/boundaries via ffprobe.
 * 4. Persists staged SHA-256 via `onBeforePublish`, publishes atomically, and writes `<video>.chapters.txt`.
 */
export async function executeChapteredWorkRender(
  params: ExecuteChapteredWorkParams
): Promise<ExecuteChapteredWorkResult> {
  const {
    jobId,
    members,
    encoder,
    fps,
    outputWidth,
    outputHeight,
    filename,
    title,
    artist,
    album,
    exportsDir,
    assemblyDir,
    serverOrigin,
    browser,
    security,
    signal,
    checkpointStore,
    requestedWorkers,
    rendererBuildId,
    onStage,
    onProgress,
  } = params

  if (members.length === 0) {
    return {
      ok: false,
      cancelled: false,
      failure: {
        code: 'INVALID_RANGE',
        message: 'Chaptered work export requires at least one movement.',
        retryable: false,
      },
    }
  }

  if (!isValidExportFilename(filename)) {
    return {
      ok: false,
      cancelled: false,
      failure: {
        code: 'INTERNAL_ERROR',
        message: `Invalid export filename: ${String(filename)}`,
        retryable: false,
      },
    }
  }

  const totalFrames = members.reduce((sum, m) => sum + m.plan.frameCount, 0)
  const totalMovements = members.length
  const partPath = getStagingPartPath(exportsDir, jobId)
  const finalPath = path.join(exportsDir, filename)

  const computeTotalCheckpointBytes = (): number => {
    let total = 0
    for (const m of members) {
      total += checkpointStore.computeCheckpointBytes(m.checkpointId)
    }
    return total
  }

  const checkCancelled = () => {
    if (signal.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }
  }

  const movementInputs: ChapteredWorkMovementInput[] = []
  let priorFrames = 0
  let publishedOnDisk = false

  try {
    checkCancelled()

    for (let i = 0; i < members.length; i++) {
      checkCancelled()
      const member = members[i]
      const mvtOffset = priorFrames
      params.onMemberStatus?.(i, 'rendering')

      const toAggregateProgress = (sub: ExportProgress): ExportProgress => {
        const captured = Math.min(totalFrames, mvtOffset + sub.capturedFrames)
        const submitted = Math.min(totalFrames, mvtOffset + sub.submittedFrames)
        const encoded =
          sub.encodedFrames !== undefined
            ? Math.min(totalFrames, mvtOffset + sub.encodedFrames)
            : undefined
        const pct = totalFrames > 0 ? Math.min(98, Math.round((submitted / totalFrames) * 98)) : 0
        const remainingFrames = Math.max(0, totalFrames - submitted)
        const etaSec =
          sub.renderedFps && sub.renderedFps > 0
            ? Math.max(0, Math.round(remainingFrames / sub.renderedFps))
            : sub.etaSec
        return {
          totalFrames,
          capturedFrames: captured,
          submittedFrames: submitted,
          ...(encoded !== undefined ? { encodedFrames: encoded } : {}),
          currentMeasure: sub.currentMeasure,
          currentMediaTimeSec: sub.currentMediaTimeSec,
          currentMovementIndex: i + 1,
          totalMovements,
          currentMovementTitle: member.chapterTitle,
          renderedFps: sub.renderedFps,
          etaSec,
          percentage: pct,
          stageLabel:
            totalMovements > 1
              ? `[${i + 1}/${totalMovements}] ${member.chapterTitle} — ${sub.stageLabel ?? 'Rendering…'}`
              : sub.stageLabel,
          ...(sub.chunks ? { chunks: { ...sub.chunks } } : {}),
        }
      }

      const workerRes = await runExportWorker({
        jobId: member.checkpointId,
        session: member.session,
        plan: member.plan,
        encoder,
        filename,
        exportsDir,
        serverOrigin,
        browser,
        security,
        signal,
        checkpointStore,
        requestedWorkers,
        rendererBuildId,
        skipFinalPublish: true,
        onFingerprint: (fp) => params.onMemberFingerprint?.(i, fp),
        onCheckpointUpdated: () => params.onCheckpointUpdated?.(computeTotalCheckpointBytes()),
        onStage: (status, prog) => {
          onStage(status === 'finalizing' ? 'rendering' : status, toAggregateProgress(prog))
        },
        onProgress: (prog) => {
          onProgress(toAggregateProgress(prog))
        },
      })

      if (!workerRes.ok) {
        if (workerRes.cancelled) {
          return { ok: false, cancelled: true }
        }
        params.onMemberStatus?.(i, 'failed')
        return { ok: false, cancelled: false, failure: workerRes.failure }
      }

      if (workerRes.kind !== 'checkpoints') {
        params.onMemberStatus?.(i, 'failed')
        return {
          ok: false,
          cancelled: false,
          failure: {
            code: 'INTERNAL_ERROR',
            message: `Expected checkpoint result for movement "${member.movementId}".`,
            retryable: true,
          },
        }
      }

      params.onMemberStatus?.(i, 'ready')
      movementInputs.push({
        chapterTitle: member.chapterTitle,
        plan: member.plan,
        audioPath:
          member.session.snapshot.recording.audio.kind === 'uploaded'
            ? member.session.audioPath
            : null,
        chunks: workerRes.chunks,
      })
      priorFrames += member.plan.frameCount
    }

    checkCancelled()
    const finalizingProgress: ExportProgress = {
      totalFrames,
      capturedFrames: totalFrames,
      submittedFrames: totalFrames,
      encodedFrames: totalFrames,
      currentMovementIndex: totalMovements,
      totalMovements,
      percentage: 99,
      stageLabel:
        totalMovements > 1
          ? `Synthesizing ${totalMovements}-chapter MP4 & continuous audio…`
          : 'Finalizing chaptered MP4 & muxing audio…',
    }
    onStage('finalizing', finalizingProgress)

    const encSpec = getEncoderSpec(encoder)
    safeUnlink(partPath)

    const synth = await synthesizeChapteredWorkMp4({
      assemblyDir,
      fps,
      title,
      artist,
      album: album ?? title,
      movements: movementInputs,
      outputPartPath: partPath,
      videoTag: encSpec.mp4Tag,
      signal,
    })

    checkCancelled()

    const mp4Check = await ffprobeOutputMp4(
      partPath,
      outputWidth,
      outputHeight,
      synth.totalDurationSec,
      {
        expectedFrameCount: synth.totalFrames,
        expectedFps: fps,
        verifyTimestamps: true,
        expectedCodec: encSpec.codec,
        expectedTag: encSpec.mp4Tag,
        allowChapters: true,
      }
    )
    if (!mp4Check.ok) {
      safeUnlink(partPath)
      return {
        ok: false,
        cancelled: false,
        failure: {
          code: 'OUTPUT_VALIDATION_FAILED',
          message: `Chaptered work validation failed: ${mp4Check.message}`,
          retryable: true,
        },
      }
    }

    const chapterCheck = await verifyChapteredMp4Chapters(partPath, synth.chapters, fps)
    if (!chapterCheck.ok) {
      safeUnlink(partPath)
      return {
        ok: false,
        cancelled: false,
        failure: {
          code: 'OUTPUT_VALIDATION_FAILED',
          message: `Chapter verification failed: ${chapterCheck.message}`,
          retryable: true,
        },
      }
    }

    checkCancelled()
    const partStat = fs.statSync(partPath)
    const stagedSha256 = await sha256FileAsync(partPath, signal)
    checkCancelled()

    const chapterSummaries: ExportChapterSummary[] = synth.chapters.map((c) => ({
      title: c.title,
      startSec: Number(c.startSec.toFixed(3)),
      endSec: Number(c.endSec.toFixed(3)),
      youtubeTimestamp: c.youtubeTimestamp,
    }))
    const chaptersFilename = chaptersFilenameForMp4(filename)
    const durationSec = Number(mp4Check.durationSec.toFixed(3))

    const pending: PendingChapteredWorkArtifact = {
      filename,
      path: finalPath,
      bytes: partStat.size,
      sha256: stagedSha256,
      durationSec,
      totalFrames: synth.totalFrames,
      chapters: chapterSummaries,
      chaptersText: synth.chaptersText,
      chaptersFilename,
      ...(synth.chapterWarnings.length > 0 ? { chapterWarnings: synth.chapterWarnings } : {}),
    }

    const artifact: ExportArtifact = {
      filename,
      bytes: partStat.size,
      durationSec,
      downloadUrl: `/api/export/jobs/${encodeURIComponent(jobId)}/download`,
      chapters: chapterSummaries,
      chaptersText: synth.chaptersText,
      chaptersFilename,
      chaptersDownloadUrl: `/api/export/jobs/${encodeURIComponent(jobId)}/chapters`,
      ...(synth.chapterWarnings.length > 0 ? { chapterWarnings: synth.chapterWarnings } : {}),
    }

    // Persist staged SHA-256 + chapter metadata BEFORE atomic publish so restart can reconcile
    params.onBeforePublish?.(pending, artifact)
    publishMp4Atomically(partPath, finalPath)
    publishedOnDisk = true

    // Authoritative MP4 is published; write UTF-8 chapter sidecar (best-effort & repairable)
    try {
      writeChaptersSidecarAtomic(finalPath, synth.chaptersText)
    } catch (sidecarErr) {
      params.log?.(
        `[fermata-export] Warning: failed to write ${chaptersFilename}: ${sidecarErr instanceof Error ? sidecarErr.message : String(sidecarErr)}`
      )
    }

    try {
      fs.rmSync(assemblyDir, { recursive: true, force: true })
    } catch {
      // best effort
    }

    const completedProgress: ExportProgress = {
      totalFrames,
      capturedFrames: totalFrames,
      submittedFrames: totalFrames,
      encodedFrames: totalFrames,
      currentMovementIndex: totalMovements,
      totalMovements,
      percentage: 100,
      etaSec: 0,
      stageLabel: 'Completed',
    }

    return {
      ok: true,
      artifact,
      sha256: stagedSha256,
      progress: completedProgress,
    }
  } catch (err) {
    if (publishedOnDisk) {
      throw err
    }
    if (signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
      return { ok: false, cancelled: true }
    }
    const code = (err as NodeJS.ErrnoException)?.code
    const isDiskFull =
      code === 'ENOSPC' ||
      code === 'EDQUOT' ||
      /\bENOSPC\b|no space left on device|disk full/i.test(
        err instanceof Error ? err.message : String(err)
      )
    return {
      ok: false,
      cancelled: false,
      failure: {
        code: isDiskFull ? 'DISK_FULL' : 'ENCODER_FAILED',
        message: err instanceof Error ? err.message : String(err),
        retryable: true,
      },
    }
  } finally {
    if (!fs.existsSync(finalPath)) {
      safeUnlink(partPath)
    }
  }
}
