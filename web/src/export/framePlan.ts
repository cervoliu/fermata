import { barBeatToTick, measureEndTick, minMeasureOf, tickToTime, timeToTick } from '../core/tickMapper'
import {
  buildPerformanceTimeline,
  clipMeasureSpanToSegment,
  type PerformanceTimeline,
} from '../core/performanceTimeline'
import type { AlignmentPoint, MeasureSegment, MeterSpec, ScoreEdition } from '../core/types'
import {
  EXPORT_AUDIO_SAMPLE_RATE,
  EXPORT_MAX_DURATION_SEC,
  EXPORT_MIN_DURATION_SEC,
  EXPORT_PREVIEW_DURATION_SEC,
  type CapturePhase,
  type ExportEditorialSettings,
  type ExportEncoder,
  type ExportFps,
  type ExportResolution,
  type ExportScope,
  type FramePlan,
} from './contracts'
import {
  DEFAULT_OUTRO_CARD_FADEIN_SEC,
  DEFAULT_TITLE_CARD_FADEOUT_SEC,
} from './presets'

export interface ComputeFramePlanInput {
  meter: MeterSpec
  alignment: AlignmentPoint[]
  segments?: readonly MeasureSegment[]
  durationSec: number
  globalDelayMs: number
  resolution: ExportResolution
  /** Optional 2x Retina supersampling for 1080p (captures 3840x2160 and Lanczos-downscales to 1920x1080). */
  supersample?: boolean
  fps: ExportFps
  scope: ExportScope
  editorial?: ExportEditorialSettings
}

export type FramePlanResult =
  | { ok: true; plan: FramePlan }
  | { ok: false; code: 'INVALID_RANGE' | 'INVALID_ALIGNMENT'; message: string }

export interface FrameChunk {
  index: number
  startFrame: number
  endFrame: number
  frameCount: number
  /** Output timeline start time in seconds (`startFrame / fps`). */
  startSec: number
  durationSec: number
}

export interface PartitionFramePlanOptions {
  targetChunkSec?: number
  minFramesPerChunk?: number
  singleChunkMaxSec?: number
}

export interface CanonicalAudioBounds {
  sampleRate: number
  startSample: number
  endSample: number
  sourceSamples: number
  introSamples: number
  outputSamples: number
}

export interface ResolvedOutputFrame {
  outputFrame: number
  phase: CapturePhase
  phaseFrame: number
  phaseTotalFrames: number
  mediaTimeSec: number
  overlayOpacity: number
  /** True when an opaque title/outro card fully covers the stage and is pixel-identical across adjacent plateau frames. */
  isStaticOpaqueHold: boolean
}

function cosineEase(t: number): number {
  const clamped = Math.max(0, Math.min(1, t))
  return 0.5 * (1 - Math.cos(Math.PI * clamped))
}

/**
 * Deterministic score media timestamp for a 0-based score frame index.
 * Applies optional sub-frame `scoreStartOffsetSec` (from cumulative attacca work timing)
 * while clamping to `[startSec, endSec]` so frame 0 never seeks before the movement start.
 */
export function scoreFrameMediaTimeSec(
  plan: Pick<FramePlan, 'startSec' | 'endSec' | 'fps' | 'scoreStartOffsetSec'>,
  scoreFrameIndex: number
): number {
  const raw = plan.startSec + (plan.scoreStartOffsetSec ?? 0) + scoreFrameIndex / plan.fps
  if (raw < plan.startSec) return plan.startSec
  if (Number.isFinite(plan.endSec) && raw > plan.endSec) return plan.endSec
  return raw
}

/**
 * Authoritative pure mapping from global output frame index `k in [0, plan.frameCount)`
 * into `{ phase, phaseFrame, mediaTimeSec, overlayOpacity, isStaticOpaqueHold }`.
 *
 * - Title frames freeze the score underneath at frame 0 (`plan.startSec`) and complete fade-out
 *   right before `outputFrame === introFrames` so music begins with the score 100% visible.
 * - Score frames step deterministically from `0..scoreFrames-1`.
 * - Outro frames freeze the score underneath at the final rendered score frame (`scoreFrames - 1`)
 *   rather than `endSec`, avoiding advancing into the next measure/page during outro fade-in.
 */
export function resolveOutputFrame(
  plan: Pick<
    FramePlan,
    | 'startSec'
    | 'endSec'
    | 'scoreStartOffsetSec'
    | 'fps'
    | 'introFrames'
    | 'scoreFrames'
    | 'outroFrames'
    | 'introFadeOutFrames'
    | 'outroFadeInFrames'
  >,
  outputFrameIndex: number
): ResolvedOutputFrame {
  const introFrames = plan.introFrames
  const scoreFrames = plan.scoreFrames
  const outroFrames = plan.outroFrames

  if (outputFrameIndex < introFrames) {
    const phaseFrame = outputFrameIndex
    const fadeFrames = Math.min(introFrames, Math.max(0, plan.introFadeOutFrames))
    const holdFrames = introFrames - fadeFrames
    let overlayOpacity = 1
    let isStaticOpaqueHold = true
    if (fadeFrames > 0 && phaseFrame >= holdFrames) {
      // Fade strictly from <1 toward >0 across [holdFrames .. introFrames-1], reaching 0 at score frame 0
      const progress = (phaseFrame - holdFrames + 1) / (fadeFrames + 1)
      overlayOpacity = Number((1 - cosineEase(progress)).toFixed(6))
      isStaticOpaqueHold = false
    }
    return {
      outputFrame: outputFrameIndex,
      phase: 'title',
      phaseFrame,
      phaseTotalFrames: introFrames,
      mediaTimeSec: scoreFrameMediaTimeSec(plan, 0),
      overlayOpacity,
      isStaticOpaqueHold,
    }
  }

  const scoreFrame = outputFrameIndex - introFrames
  if (scoreFrame < scoreFrames) {
    return {
      outputFrame: outputFrameIndex,
      phase: 'score',
      phaseFrame: scoreFrame,
      phaseTotalFrames: scoreFrames,
      mediaTimeSec: scoreFrameMediaTimeSec(plan, scoreFrame),
      overlayOpacity: 0,
      isStaticOpaqueHold: false,
    }
  }

  const phaseFrame = scoreFrame - scoreFrames
  const fadeFrames = Math.min(outroFrames, Math.max(0, plan.outroFadeInFrames))
  const finalScoreFrame = Math.max(0, scoreFrames - 1)
  let overlayOpacity = 1
  let isStaticOpaqueHold = true
  if (fadeFrames > 0 && phaseFrame < fadeFrames) {
    const progress = (phaseFrame + 1) / (fadeFrames + 1)
    overlayOpacity = Number(cosineEase(progress).toFixed(6))
    isStaticOpaqueHold = false
  }
  return {
    outputFrame: outputFrameIndex,
    phase: 'outro',
    phaseFrame,
    phaseTotalFrames: outroFrames,
    mediaTimeSec: scoreFrameMediaTimeSec(plan, finalScoreFrame),
    overlayOpacity,
    isStaticOpaqueHold,
  }
}

/**
 * Canonical 48 kHz sample bounds computed directly on the resampled timeline so
 * non-48 kHz inputs (e.g. 44.1 kHz MP3/FLAC) never suffer pre-resample -ss/-t truncation
 * and title/outro cards stay sample-exact.
 */
export function computeCanonicalAudioBounds(
  plan: Pick<FramePlan, 'startSec' | 'introAudioSamples' | 'sourceAudioSamples' | 'outputAudioSamples'>
): CanonicalAudioBounds {
  const startSample = Math.max(0, Math.round(plan.startSec * EXPORT_AUDIO_SAMPLE_RATE))
  const introSamples = Math.max(0, Math.round(plan.introAudioSamples))
  const sourceSamples = Math.max(1, Math.round(plan.sourceAudioSamples))
  const outputSamples = Math.max(introSamples + sourceSamples, Math.round(plan.outputAudioSamples))
  return {
    sampleRate: EXPORT_AUDIO_SAMPLE_RATE,
    startSample,
    endSample: startSample + sourceSamples,
    sourceSamples,
    introSamples,
    outputSamples,
  }
}

/**
 * Partition an immutable FramePlan into contiguous, non-overlapping output-frame chunks.
 * Clips <= singleChunkMaxSec (default 15s) stay single-chunk to avoid unnecessary overhead.
 */
export function partitionFramePlan(
  plan: Pick<FramePlan, 'fps' | 'frameCount' | 'outputDurationSec'>,
  opts: PartitionFramePlanOptions = {}
): FrameChunk[] {
  const targetChunkSec = opts.targetChunkSec ?? 10
  const minFramesPerChunk = Math.max(1, Math.round(opts.minFramesPerChunk ?? 180))
  const singleChunkMaxSec = opts.singleChunkMaxSec ?? 15

  if (
    plan.frameCount <= 0 ||
    plan.outputDurationSec <= singleChunkMaxSec + 1e-6 ||
    plan.frameCount < minFramesPerChunk * 2
  ) {
    return [
      {
        index: 0,
        startFrame: 0,
        endFrame: plan.frameCount,
        frameCount: plan.frameCount,
        startSec: 0,
        durationSec: plan.frameCount / plan.fps,
      },
    ]
  }

  const targetFrames = Math.max(minFramesPerChunk, Math.round(targetChunkSec * plan.fps))
  const chunks: FrameChunk[] = []
  let cursor = 0
  while (cursor < plan.frameCount) {
    const remaining = plan.frameCount - cursor
    let take = Math.min(targetFrames, remaining)
    if (remaining > take && remaining - take < minFramesPerChunk) {
      take = remaining
    }
    const startFrame = cursor
    const endFrame = cursor + take
    chunks.push({
      index: chunks.length,
      startFrame,
      endFrame,
      frameCount: take,
      startSec: startFrame / plan.fps,
      durationSec: take / plan.fps,
    })
    cursor = endFrame
  }

  return chunks
}

/**
 * Compute authoritative FramePlan for full movement, measure range, or 15s preview clip,
 * including optional integer-frame title/outro editorial phases and sample-exact 48 kHz bounds.
 */
export function computeFramePlan(input: ComputeFramePlanInput): FramePlanResult {
  const {
    meter,
    alignment,
    segments,
    durationSec,
    globalDelayMs,
    resolution,
    supersample,
    fps,
    scope,
    editorial,
  } = input

  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    return {
      ok: false,
      code: 'INVALID_RANGE',
      message: 'Recording duration must be a positive finite number.',
    }
  }

  if (!Array.isArray(alignment) || alignment.length < 2) {
    return {
      ok: false,
      code: 'INVALID_ALIGNMENT',
      message: 'Alignment must contain at least 2 anchor points.',
    }
  }

  if (!Number.isFinite(globalDelayMs) || globalDelayMs < -5000 || globalDelayMs > 5000) {
    return {
      ok: false,
      code: 'INVALID_ALIGNMENT',
      message: 'globalDelayMs must be within [-5000, 5000].',
    }
  }

  const delaySec = globalDelayMs / 1000
  let startSec: number
  let endSec: number

  if (scope.kind === 'full') {
    startSec = 0
    endSec = durationSec
  } else if (scope.kind === 'preview') {
    if (!Number.isFinite(scope.startSec) || scope.startSec < 0) {
      return {
        ok: false,
        code: 'INVALID_RANGE',
        message: 'Preview start time must be a non-negative finite number.',
      }
    }
    const maxStart = Math.max(0, durationSec - EXPORT_MIN_DURATION_SEC)
    startSec = Math.min(scope.startSec, maxStart)
    endSec = Math.min(durationSec, startSec + EXPORT_PREVIEW_DURATION_SEC)
  } else if (scope.kind === 'measures') {
    const minMeasure = minMeasureOf(meter)
    const maxMeasure = meter.totalMeasures
    const { firstMeasure, lastMeasure } = scope

    if (
      !Number.isInteger(firstMeasure) ||
      !Number.isInteger(lastMeasure) ||
      firstMeasure < minMeasure ||
      lastMeasure > maxMeasure ||
      firstMeasure > lastMeasure
    ) {
      return {
        ok: false,
        code: 'INVALID_RANGE',
        message: `Measure range must be integers within [${minMeasure}, ${maxMeasure}] with first <= last.`,
      }
    }

    let timeline: PerformanceTimeline
    try {
      timeline = buildPerformanceTimeline(meter, segments)
    } catch {
      return {
        ok: false,
        code: 'INVALID_ALIGNMENT',
        message: 'Recording repeat segments are out of range or malformed.',
      }
    }
    let startTick: number
    let endTick: number

    if (timeline.isIdentity) {
      startTick = barBeatToTick(firstMeasure, 1, meter)
      endTick = measureEndTick(lastMeasure, meter)
    } else {
      const containing = timeline.segments.find(
        (s) => s.startM <= firstMeasure && s.endM >= lastMeasure
      )
      if (containing) {
        const clipped = clipMeasureSpanToSegment(firstMeasure, lastMeasure, containing, meter)!
        startTick = clipped.tickStart
        endTick = clipped.tickEnd
      } else {
        // Span from first played measure >= firstMeasure to last played measure <= lastMeasure
        let firstPerf: number | null = null
        let lastPerf: number | null = null
        for (const seg of timeline.segments) {
          const clipped = clipMeasureSpanToSegment(firstMeasure, lastMeasure, seg, meter)
          if (!clipped) continue
          if (firstPerf === null) firstPerf = clipped.tickStart
          lastPerf = clipped.tickEnd
        }
        if (firstPerf === null || lastPerf === null || lastPerf <= firstPerf) {
          return {
            ok: false,
            code: 'INVALID_RANGE',
            message: `Measure range m.${firstMeasure}–${lastMeasure} is skipped by this recording's repeat structure.`,
          }
        }
        startTick = firstPerf
        endTick = lastPerf
      }
    }
    const alignFirstTick = alignment[0].tick
    const alignLastTick = alignment[alignment.length - 1].tick

    if (startTick < alignFirstTick || endTick > alignLastTick) {
      return {
        ok: false,
        code: 'INVALID_RANGE',
        message: `Selected measure range m.${firstMeasure}–${lastMeasure} falls outside alignment coverage.`,
      }
    }

    const rawStart = tickToTime(startTick, alignment) - delaySec
    const rawEnd = tickToTime(endTick, alignment) - delaySec
    startSec = Math.max(0, Math.min(durationSec, rawStart))
    endSec = Math.max(0, Math.min(durationSec, rawEnd))

    if (startSec < durationSec && timeToTick(Math.max(0, startSec + delaySec), alignment) < startTick) {
      startSec = Math.min(durationSec, startSec + 1e-6)
    }
  } else {
    return {
      ok: false,
      code: 'INVALID_RANGE',
      message: 'Unsupported export scope kind.',
    }
  }

  const spanSec = endSec - startSec

  if (spanSec < EXPORT_MIN_DURATION_SEC - 1e-6) {
    return {
      ok: false,
      code: 'INVALID_RANGE',
      message: `Export range duration (${spanSec.toFixed(3)}s) is shorter than minimum ${EXPORT_MIN_DURATION_SEC}s.`,
    }
  }

  if (spanSec > EXPORT_MAX_DURATION_SEC) {
    return {
      ok: false,
      code: 'INVALID_RANGE',
      message: `Export duration exceeds maximum limit of ${EXPORT_MAX_DURATION_SEC}s.`,
    }
  }

  const introFrames = editorial?.titleCard
    ? Math.max(1, Math.round(editorial.titleCard.durationSec * fps))
    : 0
  const introFadeOutFrames =
    introFrames > 0
      ? Math.min(
          Math.floor(introFrames / 2),
          Math.max(
            0,
            Math.round((editorial?.titleCard?.fadeOutSec ?? DEFAULT_TITLE_CARD_FADEOUT_SEC) * fps)
          )
        )
      : 0

  const outroFrames = editorial?.outroCard
    ? Math.max(1, Math.round(editorial.outroCard.durationSec * fps))
    : 0
  const outroFadeInFrames =
    outroFrames > 0
      ? Math.min(
          Math.floor(outroFrames / 2),
          Math.max(
            0,
            Math.round((editorial?.outroCard?.fadeInSec ?? DEFAULT_OUTRO_CARD_FADEIN_SEC) * fps)
          )
        )
      : 0

  // Numerical tolerance avoids spilling an exact integer frame count (e.g. 4/3 * 30 = 40.000000) to 41
  const scoreFrames = Math.max(1, Math.ceil(spanSec * fps - 1e-6))
  const frameCount = introFrames + scoreFrames + outroFrames

  const samplesPerFrame = EXPORT_AUDIO_SAMPLE_RATE / fps // 1600 @ 30fps, 800 @ 60fps
  const introAudioSamples = introFrames * samplesPerFrame
  const scoreAudioCapacitySamples = scoreFrames * samplesPerFrame
  const rawSourceAudioSamples = Math.max(1, Math.round(spanSec * EXPORT_AUDIO_SAMPLE_RATE))
  // Clamp strictly against score capacity so source audio can never bleed into an outro card
  const sourceAudioSamples = Math.min(rawSourceAudioSamples, scoreAudioCapacitySamples)
  const outputAudioSamples = frameCount * samplesPerFrame

  // Capture at 2x Retina DPR for native 4K or explicit 1080p supersampling; keep default 1080p at 1x for fast exports.
  const deviceScaleFactor: 1 | 2 = resolution === '4k' || supersample === true ? 2 : 1
  const outputWidth: 1920 | 3840 = resolution === '4k' ? 3840 : 1920
  const outputHeight: 1080 | 2160 = resolution === '4k' ? 2160 : 1080

  return {
    ok: true,
    plan: {
      startSec,
      endSec,
      fps,
      introFrames,
      scoreFrames,
      outroFrames,
      introFadeOutFrames,
      outroFadeInFrames,
      frameCount,
      viewportWidth: 1920,
      viewportHeight: 1080,
      deviceScaleFactor,
      outputWidth,
      outputHeight,
      introAudioSamples,
      sourceAudioSamples,
      outputAudioSamples,
      outputDurationSec: frameCount / fps,
    },
  }
}

export type WorkChapterFramePlansResult =
  | {
      ok: true
      plans: FramePlan[]
      totalFrames: number
      totalDurationSec: number
      totalOutputAudioSamples: number
    }
  | {
      ok: false
      code: 'INVALID_RANGE' | 'INVALID_ALIGNMENT'
      message: string
      movementIndex: number
    }

/**
 * Compute cumulative 48 kHz sample-exact FramePlans for a single chaptered full-work MP4.
 *
 * Unlike independent per-movement plans (which round each movement up to an integer frame
 * and pad up to ~16.7–33.3 ms of silence at every boundary), this planner concatenates raw
 * unpadded 48 kHz PCM spans across all movements, rounds interior video boundaries to the
 * nearest cumulative frame, carries sub-frame timing residuals into `scoreStartOffsetSec`,
 * and pads residual frame alignment strictly ONCE at the very end of the work.
 *
 * Also enforces the single-work editorial invariant: title card may exist only on movement 0
 * and outro card may exist only on the final movement.
 */
export function computeWorkChapterFramePlans(
  inputs: readonly ComputeFramePlanInput[]
): WorkChapterFramePlansResult {
  if (inputs.length === 0) {
    return {
      ok: false,
      code: 'INVALID_RANGE',
      message: 'Chaptered work export requires at least 1 movement.',
      movementIndex: 0,
    }
  }

  const fps = inputs[0].fps
  const resolution = inputs[0].resolution
  const supersample = Boolean(inputs[0].supersample)
  const samplesPerFrame = EXPORT_AUDIO_SAMPLE_RATE / fps

  const basePlans: FramePlan[] = []
  const rawSourceSamples: number[] = []
  let totalSpanSec = 0

  for (let i = 0; i < inputs.length; i++) {
    const inp = inputs[i]
    if (inp.fps !== fps || inp.resolution !== resolution || Boolean(inp.supersample) !== supersample) {
      return {
        ok: false,
        code: 'INVALID_RANGE',
        message: `Movement ${i + 1} output settings do not match work settings.`,
        movementIndex: i,
      }
    }
    const single = computeFramePlan(inp)
    if (!single.ok) {
      return {
        ok: false,
        code: single.code,
        message: single.message,
        movementIndex: i,
      }
    }
    const plan = single.plan
    if (i > 0 && plan.introFrames > 0) {
      return {
        ok: false,
        code: 'INVALID_RANGE',
        message: `Chaptered work movement ${i + 1} must not have a per-movement title card.`,
        movementIndex: i,
      }
    }
    if (i < inputs.length - 1 && plan.outroFrames > 0) {
      return {
        ok: false,
        code: 'INVALID_RANGE',
        message: `Chaptered work movement ${i + 1} must not have a per-movement outro card.`,
        movementIndex: i,
      }
    }

    const spanSec = plan.endSec - plan.startSec
    totalSpanSec += spanSec
    basePlans.push(plan)
    rawSourceSamples.push(Math.max(1, Math.round(spanSec * EXPORT_AUDIO_SAMPLE_RATE)))
  }

  if (totalSpanSec > EXPORT_MAX_DURATION_SEC) {
    return {
      ok: false,
      code: 'INVALID_RANGE',
      message: `Combined work duration (${totalSpanSec.toFixed(1)}s) exceeds maximum limit of ${EXPORT_MAX_DURATION_SEC}s.`,
      movementIndex: inputs.length - 1,
    }
  }

  // Cumulative raw 48 kHz sample boundaries across movements (zero interior padding)
  const cumSamples: number[] = [0]
  for (let i = 0; i < rawSourceSamples.length; i++) {
    cumSamples.push(cumSamples[i] + rawSourceSamples[i])
  }

  const totalSourceSamples = cumSamples[cumSamples.length - 1]
  // Final video boundary rounds UP so trailing audio samples are never truncated
  const totalScoreFrames = Math.max(
    inputs.length,
    Math.ceil(totalSourceSamples / samplesPerFrame - 1e-6)
  )

  const boundaryFrames: number[] = [0]
  for (let i = 1; i < inputs.length; i++) {
    const remainingMovements = inputs.length - i
    const minFrame = boundaryFrames[i - 1] + 1
    const maxFrame = totalScoreFrames - remainingMovements
    const ideal = Math.round(cumSamples[i] / samplesPerFrame)
    boundaryFrames.push(Math.max(minFrame, Math.min(maxFrame, ideal)))
  }
  boundaryFrames.push(totalScoreFrames)

  const plans: FramePlan[] = basePlans.map((base, i) => {
    const introFrames = i === 0 ? base.introFrames : 0
    const outroFrames = i === inputs.length - 1 ? base.outroFrames : 0
    const introFadeOutFrames = i === 0 ? base.introFadeOutFrames : 0
    const outroFadeInFrames = i === inputs.length - 1 ? base.outroFadeInFrames : 0
    const scoreFrames = boundaryFrames[i + 1] - boundaryFrames[i]
    const frameCount = introFrames + scoreFrames + outroFrames
    const scoreStartOffsetSec = Number(
      ((boundaryFrames[i] * samplesPerFrame - cumSamples[i]) / EXPORT_AUDIO_SAMPLE_RATE).toFixed(9)
    )
    const introAudioSamples = introFrames * samplesPerFrame
    const sourceAudioSamples = rawSourceSamples[i]
    const outputAudioSamples = frameCount * samplesPerFrame

    return {
      ...base,
      ...(Math.abs(scoreStartOffsetSec) > 1e-9 ? { scoreStartOffsetSec } : {}),
      introFrames,
      scoreFrames,
      outroFrames,
      introFadeOutFrames,
      outroFadeInFrames,
      frameCount,
      introAudioSamples,
      sourceAudioSamples,
      outputAudioSamples,
      outputDurationSec: frameCount / fps,
    }
  })

  const totalFrames = plans.reduce((acc, p) => acc + p.frameCount, 0)
  return {
    ok: true,
    plans,
    totalFrames,
    totalDurationSec: totalFrames / fps,
    totalOutputAudioSamples: totalFrames * samplesPerFrame,
  }
}

export interface EstimateExportRenderInput {
  plan: Pick<
    FramePlan,
    | 'frameCount'
    | 'scoreFrames'
    | 'introFrames'
    | 'outroFrames'
    | 'introFadeOutFrames'
    | 'outroFadeInFrames'
    | 'fps'
    | 'deviceScaleFactor'
    | 'outputWidth'
  >
  encoder: ExportEncoder
  workers: number
  edition?: ScoreEdition
  mode?: 'scroll' | 'paged'
}

export interface ExportRenderEtaEstimate {
  minSec: number
  maxSec: number
  effectiveWorkers: number
  renderedFrames: number
}

function encoderWorkerCap(encoder: ExportEncoder): number | undefined {
  switch (encoder) {
    case 'libx265':
      return 2
    case 'h264_nvenc':
    case 'h264_qsv':
    case 'h264_vaapi':
    case 'hevc_nvenc':
      return 1
    default:
      return undefined
  }
}

function encoderSpeedMultiplier(encoder: ExportEncoder): number {
  switch (encoder) {
    case 'libx264':
      return 1.0
    case 'libx265':
      return 0.55
    default:
      // Hardware H.264/HEVC encoders speed up the FFmpeg stage while Chromium capture remains dominant
      return 1.15
  }
}

/**
 * Estimate a conservative wall-clock render time range (in seconds) before launching an export.
 * Calibrated against real multi-worker Chromium + FFmpeg runs (1× 1080p vs 2× Retina/4K capture),
 * accounting for cached static title/outro hold frames, chunk parallelism caps, encoder caps,
 * and startup/mux overhead.
 */
export function estimateExportRenderTime(
  input: EstimateExportRenderInput
): ExportRenderEtaEstimate {
  const { plan, encoder, edition = 'expanded', mode = 'scroll' } = input
  const chunkCount = Math.max(
    1,
    partitionFramePlan({
      frameCount: plan.frameCount,
      fps: plan.fps,
      outputDurationSec: plan.frameCount / plan.fps,
    }).length
  )
  const requestedWorkers = Math.max(1, Math.floor(Number.isFinite(input.workers) ? input.workers : 1))
  const encCap = encoderWorkerCap(encoder)
  const cappedWorkers = encCap !== undefined ? Math.min(requestedWorkers, encCap) : requestedWorkers
  const effectiveWorkers = Math.max(1, Math.min(cappedWorkers, chunkCount))

  // Static opaque title/outro holds are cached after 1 capture in exportWorker.ts
  const renderedFrames = Math.max(
    1,
    plan.scoreFrames +
      plan.introFadeOutFrames +
      plan.outroFadeInFrames +
      (plan.introFrames > 0 ? 1 : 0) +
      (plan.outroFrames > 0 ? 1 : 0)
  )

  const isHighRes = plan.deviceScaleFactor === 2 || plan.outputWidth >= 3840
  const baseFpsPerWorker = isHighRes
    ? edition === 'condensed'
      ? 14
      : 10.5
    : edition === 'condensed'
      ? 34
      : 26
  const modeMult = mode === 'paged' ? 1.15 : 1.0
  const encMult = encoderSpeedMultiplier(encoder)
  const parallelScale = Math.pow(effectiveWorkers, 0.92)
  const aggregateFps = Math.max(1, baseFpsPerWorker * modeMult * encMult * parallelScale)

  // The expanded edition fetches and engraves the canonical score.
  const warmupSec = (edition === 'expanded' ? 14 : 9) + effectiveWorkers * 1.5
  const muxSec = Math.max(2, plan.frameCount / 15_000)
  const baseSec = warmupSec + muxSec + renderedFrames / aggregateFps

  const minSec = Math.max(5, Math.round(baseSec * 0.78))
  const maxSec = Math.max(minSec + 5, Math.round(baseSec * 1.28))

  return {
    minSec,
    maxSec,
    effectiveWorkers,
    renderedFrames,
  }
}

export function formatExportEtaRange(minSec: number, maxSec: number, locale = 'en'): string {
  const isZh = locale.toLowerCase().startsWith('zh')
  const lo = Math.max(1, Math.round(minSec))
  const hi = Math.max(lo, Math.round(maxSec))

  if (hi < 90) {
    const rLo = Math.max(5, Math.round(lo / 5) * 5)
    const rHi = Math.max(rLo + 5, Math.round(hi / 5) * 5)
    return isZh ? `约 ${rLo}–${rHi} 秒` : `~${rLo}–${rHi}s`
  }

  if (hi < 3600) {
    const loMin = Math.max(1, Math.round(lo / 60))
    const hiMin = Math.max(loMin + (loMin === 1 && hi >= 90 ? 1 : 0), Math.round(hi / 60))
    if (loMin === hiMin) {
      return isZh ? `约 ${loMin} 分钟` : `~${loMin} min`
    }
    return isZh ? `约 ${loMin}–${hiMin} 分钟` : `~${loMin}–${hiMin} min`
  }

  const loHr = (lo / 3600).toFixed(1)
  const hiHr = (hi / 3600).toFixed(1)
  if (loHr === hiHr) {
    return isZh ? `约 ${loHr} 小时` : `~${loHr} h`
  }
  return isZh ? `约 ${loHr}–${hiHr} 小时` : `~${loHr}–${hiHr} h`
}
