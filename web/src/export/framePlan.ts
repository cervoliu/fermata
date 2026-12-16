import { barBeatToTick, measureEndTick, tickToTime, timeToTick } from '../core/tickMapper'
import type { AlignmentPoint, MeterSpec } from '../core/types'
import {
  EXPORT_AUDIO_SAMPLE_RATE,
  EXPORT_MAX_DURATION_SEC,
  EXPORT_MIN_DURATION_SEC,
  EXPORT_PREVIEW_DURATION_SEC,
  type ExportFps,
  type ExportResolution,
  type ExportScope,
  type FramePlan,
} from './contracts'

export interface ComputeFramePlanInput {
  meter: MeterSpec
  alignment: AlignmentPoint[]
  durationSec: number
  globalDelayMs: number
  resolution: ExportResolution
  fps: ExportFps
  scope: ExportScope
}

export type FramePlanResult =
  | { ok: true; plan: FramePlan }
  | { ok: false; code: 'INVALID_RANGE' | 'INVALID_ALIGNMENT'; message: string }

/**
 * Deterministic frame timestamp without cumulative floating-point drift.
 */
export function frameTimestampSec(plan: Pick<FramePlan, 'startSec' | 'fps'>, frameIndex: number): number {
  return plan.startSec + frameIndex / plan.fps
}

/**
 * Compute authoritative FramePlan for full movement, measure range, or 15s preview clip.
 * Shared between server validation and client UI estimation.
 */
export function computeFramePlan(input: ComputeFramePlanInput): FramePlanResult {
  const { meter, alignment, durationSec, globalDelayMs, resolution, fps, scope } = input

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
    const minMeasure = meter.pickupBeats > 0 ? 0 : 1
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

    const startTick = barBeatToTick(firstMeasure, 1, meter)
    const endTick = measureEndTick(lastMeasure, meter)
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

    // Preserve tickToTime()'s upper-bound invariant so frame 0 never lands in (firstMeasure - 1)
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

  // Numerical tolerance avoids spilling an exact integer frame count (e.g. 4/3 * 30 = 40.000000) to 41
  const frameCount = Math.max(1, Math.ceil(spanSec * fps - 1e-6))

  const samplesPerFrame = EXPORT_AUDIO_SAMPLE_RATE / fps // 1600 @ 30fps, 800 @ 60fps
  const sourceAudioSamples = Math.max(1, Math.round(spanSec * EXPORT_AUDIO_SAMPLE_RATE))
  const outputAudioSamples = frameCount * samplesPerFrame
  const clampedSourceSamples = Math.min(sourceAudioSamples, outputAudioSamples)

  const deviceScaleFactor: 1 | 2 = resolution === '4k' ? 2 : 1
  const outputWidth: 1920 | 3840 = resolution === '4k' ? 3840 : 1920
  const outputHeight: 1080 | 2160 = resolution === '4k' ? 2160 : 1080

  return {
    ok: true,
    plan: {
      startSec,
      endSec,
      fps,
      frameCount,
      viewportWidth: 1920,
      viewportHeight: 1080,
      deviceScaleFactor,
      outputWidth,
      outputHeight,
      sourceAudioSamples: clampedSourceSamples,
      outputAudioSamples,
      outputDurationSec: frameCount / fps,
    },
  }
}
