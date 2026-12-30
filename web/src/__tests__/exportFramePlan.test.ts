import { describe, expect, it } from 'vitest'
import { tickToBarBeat, timeToTick } from '../core/tickMapper'
import type { AlignmentPoint, MeterSpec } from '../core/types'
import {
  computeCanonicalAudioBounds,
  computeFramePlan,
  estimateExportRenderTime,
  formatExportEtaRange,
  resolveOutputFrame,
  scoreFrameMediaTimeSec,
} from '../export/framePlan'

const METER_3_8_PICKUP: MeterSpec = {
  numerator: 3,
  denominator: 8,
  totalMeasures: 20,
  irregularBars: [{ m: 0, ticks: 240 }],
}

const METER_4_4_NO_PICKUP: MeterSpec = {
  numerator: 4,
  denominator: 4,
  totalMeasures: 10,
}

// 3/8 pickup=1 -> 240 ticks pickup + 20 * 720 = 14,640 ticks
const ALIGN_PICKUP: AlignmentPoint[] = [
  { tick: 0, m: 0, beat: 1, timeSec: 0 },
  { tick: 240, m: 1, beat: 1, timeSec: 1.0 },
  { tick: 7440, m: 11, beat: 1, timeSec: 31.0 },
  { tick: 14640, m: 20, beat: 3, timeSec: 60.0 },
]

// 4/4 -> 10 * 1920 = 19,200 ticks over 20.0s (2.0s per measure)
const ALIGN_4_4: AlignmentPoint[] = [
  { tick: 0, m: 1, beat: 1, timeSec: 0 },
  { tick: 9600, m: 6, beat: 1, timeSec: 10.0 },
  { tick: 19200, m: 10, beat: 4, timeSec: 20.0 },
]

describe('export/framePlan', () => {
  it('computes exact rational frame counts and 48kHz audio samples without float boundary drift', () => {
    const r30 = computeFramePlan({
      meter: METER_4_4_NO_PICKUP,
      alignment: ALIGN_4_4,
      durationSec: 20.0,
      globalDelayMs: 0,
      resolution: '1080p',
      fps: 30,
      scope: { kind: 'full' },
    })
    expect(r30.ok).toBe(true)
    if (!r30.ok) return
    expect(r30.plan.frameCount).toBe(600)
    expect(r30.plan.viewportWidth).toBe(1920)
    expect(r30.plan.viewportHeight).toBe(1080)
    expect(r30.plan.deviceScaleFactor).toBe(1)
    expect(r30.plan.outputWidth).toBe(1920)
    expect(r30.plan.outputHeight).toBe(1080)
    expect(r30.plan.outputAudioSamples).toBe(600 * 1600)
    expect(r30.plan.sourceAudioSamples).toBe(20 * 48_000)

    const r1080Ss = computeFramePlan({
      meter: METER_4_4_NO_PICKUP,
      alignment: ALIGN_4_4,
      durationSec: 20.0,
      globalDelayMs: 0,
      resolution: '1080p',
      supersample: true,
      fps: 60,
      scope: { kind: 'full' },
    })
    expect(r1080Ss.ok).toBe(true)
    if (!r1080Ss.ok) return
    expect(r1080Ss.plan.deviceScaleFactor).toBe(2)
    expect(r1080Ss.plan.outputWidth).toBe(1920)
    expect(r1080Ss.plan.outputHeight).toBe(1080)

    const r4k60 = computeFramePlan({
      meter: METER_4_4_NO_PICKUP,
      alignment: ALIGN_4_4,
      durationSec: 20.0,
      globalDelayMs: 0,
      resolution: '4k',
      fps: 60,
      scope: { kind: 'full' },
    })
    expect(r4k60.ok).toBe(true)
    if (!r4k60.ok) return
    expect(r4k60.plan.frameCount).toBe(1200)
    expect(r4k60.plan.viewportWidth).toBe(1920)
    expect(r4k60.plan.viewportHeight).toBe(1080)
    expect(r4k60.plan.deviceScaleFactor).toBe(2)
    expect(r4k60.plan.outputWidth).toBe(3840)
    expect(r4k60.plan.outputHeight).toBe(2160)
    expect(r4k60.plan.outputAudioSamples).toBe(1200 * 800)
  })

  it('supports pickup measure 0 only when meter has pickup m=0 in irregularBars', () => {
    const withPickup = computeFramePlan({
      meter: METER_3_8_PICKUP,
      alignment: ALIGN_PICKUP,
      durationSec: 60,
      globalDelayMs: 0,
      resolution: '1080p',
      fps: 30,
      scope: { kind: 'measures', firstMeasure: 0, lastMeasure: 2 },
    })
    expect(withPickup.ok).toBe(true)
    if (withPickup.ok) {
      expect(withPickup.plan.startSec).toBe(0)
      expect(withPickup.plan.endSec).toBeGreaterThan(1)
    }

    const withoutPickup = computeFramePlan({
      meter: METER_4_4_NO_PICKUP,
      alignment: ALIGN_4_4,
      durationSec: 20,
      globalDelayMs: 0,
      resolution: '1080p',
      fps: 30,
      scope: { kind: 'measures', firstMeasure: 0, lastMeasure: 2 },
    })
    expect(withoutPickup.ok).toBe(false)
  })

  it('shifts measure range timestamps correctly for positive and negative globalDelayMs', () => {
    const zeroDelay = computeFramePlan({
      meter: METER_4_4_NO_PICKUP,
      alignment: ALIGN_4_4,
      durationSec: 20,
      globalDelayMs: 0,
      resolution: '1080p',
      fps: 30,
      scope: { kind: 'measures', firstMeasure: 4, lastMeasure: 6 },
    })
    const posDelay = computeFramePlan({
      meter: METER_4_4_NO_PICKUP,
      alignment: ALIGN_4_4,
      durationSec: 20,
      globalDelayMs: 500,
      resolution: '1080p',
      fps: 30,
      scope: { kind: 'measures', firstMeasure: 4, lastMeasure: 6 },
    })
    const negDelay = computeFramePlan({
      meter: METER_4_4_NO_PICKUP,
      alignment: ALIGN_4_4,
      durationSec: 20,
      globalDelayMs: -500,
      resolution: '1080p',
      fps: 30,
      scope: { kind: 'measures', firstMeasure: 4, lastMeasure: 6 },
    })

    expect(zeroDelay.ok && posDelay.ok && negDelay.ok).toBe(true)
    if (!zeroDelay.ok || !posDelay.ok || !negDelay.ok) return
    expect(posDelay.plan.startSec).toBeCloseTo(zeroDelay.plan.startSec - 0.5, 3)
    expect(negDelay.plan.startSec).toBeCloseTo(zeroDelay.plan.startSec + 0.5, 3)
  })

  it('clamps 15s preview clip cleanly near end of recording and computes drift-free frame timestamps', () => {
    const preview = computeFramePlan({
      meter: METER_4_4_NO_PICKUP,
      alignment: ALIGN_4_4,
      durationSec: 20,
      globalDelayMs: 0,
      resolution: '1080p',
      fps: 60,
      scope: { kind: 'preview', startSec: 12 },
    })
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(preview.plan.startSec).toBe(12)
    expect(preview.plan.endSec).toBe(20)
    expect(preview.plan.frameCount).toBe(480)
    expect(scoreFrameMediaTimeSec(preview.plan, 0)).toBe(12)
    expect(scoreFrameMediaTimeSec(preview.plan, 60)).toBe(13)
  })

  it('rejects measure range outside alignment coverage', () => {
    const partialAlign: AlignmentPoint[] = [
      { tick: 1920, m: 2, beat: 1, timeSec: 2 },
      { tick: 9600, m: 6, beat: 1, timeSec: 10 },
    ]
    const res = computeFramePlan({
      meter: METER_4_4_NO_PICKUP,
      alignment: partialAlign,
      durationSec: 20,
      globalDelayMs: 0,
      resolution: '1080p',
      fps: 30,
      scope: { kind: 'measures', firstMeasure: 1, lastMeasure: 4 },
    })
    expect(res.ok).toBe(false)
  })

  it('preserves exact measure-2 start tick and exact 40 frames without preceding-bar rounding or extra frame', () => {
    const meter3: MeterSpec = { numerator: 4, denominator: 4, totalMeasures: 3 }
    const align3: AlignmentPoint[] = [
      { tick: 0, m: 1, beat: 1, timeSec: 0 },
      { tick: 5760, m: 3, beat: 4, timeSec: 4 },
    ]
    const res = computeFramePlan({
      meter: meter3,
      alignment: align3,
      durationSec: 4,
      globalDelayMs: 0,
      resolution: '1080p',
      fps: 30,
      scope: { kind: 'measures', firstMeasure: 2, lastMeasure: 2 },
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.plan.frameCount).toBe(40)
    expect(res.plan.outputAudioSamples).toBe(64_000)
    const firstTick = timeToTick(scoreFrameMediaTimeSec(res.plan, 0), align3)
    expect(firstTick).toBeGreaterThanOrEqual(1920)
    expect(tickToBarBeat(firstTick, meter3).m).toBe(2)
  })

  it('computes dual-time-domain title/score/outro phases, clamps source audio to score capacity, and freezes outro on last score frame', () => {
    const res = computeFramePlan({
      meter: METER_4_4_NO_PICKUP,
      alignment: ALIGN_4_4,
      durationSec: 20,
      globalDelayMs: 0,
      resolution: '1080p',
      fps: 30,
      scope: { kind: 'measures', firstMeasure: 2, lastMeasure: 3 },
      editorial: {
        titleCard: { durationSec: 2.0, fadeOutSec: 0.5 },
        outroCard: { durationSec: 1.5, fadeInSec: 0.5 },
      },
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    const { plan } = res
    expect(plan.introFrames).toBe(60)
    expect(plan.introFadeOutFrames).toBe(15)
    expect(plan.scoreFrames).toBe(120)
    expect(plan.outroFrames).toBe(45)
    expect(plan.outroFadeInFrames).toBe(15)
    expect(plan.frameCount).toBe(225)
    expect(plan.introAudioSamples).toBe(60 * 1600)
    expect(plan.sourceAudioSamples).toBeLessThanOrEqual(plan.scoreFrames * 1600)
    expect(plan.outputAudioSamples).toBe(225 * 1600)

    const bounds = computeCanonicalAudioBounds(plan)
    expect(bounds.introSamples).toBe(96_000)
    expect(bounds.outputSamples).toBe(360_000)

    // Title hold frames -> opaque & static
    const titleHold = resolveOutputFrame(plan, 0)
    expect(titleHold.phase).toBe('title')
    expect(titleHold.overlayOpacity).toBe(1)
    expect(titleHold.isStaticOpaqueHold).toBe(true)
    expect(titleHold.mediaTimeSec).toBe(plan.startSec)

    // Title fade-out ends strictly before score frame 0
    const titleLastFade = resolveOutputFrame(plan, 59)
    expect(titleLastFade.phase).toBe('title')
    expect(titleLastFade.overlayOpacity).toBeGreaterThan(0)
    expect(titleLastFade.overlayOpacity).toBeLessThan(1)
    expect(titleLastFade.isStaticOpaqueHold).toBe(false)

    // Score frame 0 -> mediaTimeSec === startSec, overlay 0
    const scoreFirst = resolveOutputFrame(plan, 60)
    expect(scoreFirst.phase).toBe('score')
    expect(scoreFirst.overlayOpacity).toBe(0)
    expect(scoreFirst.mediaTimeSec).toBe(plan.startSec)

    // Outro freezes score on final rendered score frame (scoreFrames - 1), NOT endSec
    const outroFirst = resolveOutputFrame(plan, 180)
    expect(outroFirst.phase).toBe('outro')
    expect(outroFirst.overlayOpacity).toBeGreaterThan(0)
    expect(outroFirst.overlayOpacity).toBeLessThan(1)
    expect(outroFirst.mediaTimeSec).toBe(scoreFrameMediaTimeSec(plan, plan.scoreFrames - 1))
    expect(outroFirst.mediaTimeSec).toBeLessThan(plan.endSec)

    const outroHold = resolveOutputFrame(plan, 224)
    expect(outroHold.phase).toBe('outro')
    expect(outroHold.overlayOpacity).toBe(1)
    expect(outroHold.isStaticOpaqueHold).toBe(true)
  })

  it('estimates pre-export render ETA sensibly across 1x 1080p, 2x supersampled/4K, encoder caps, and locales', () => {
    const basePlan = {
      frameCount: 104_177,
      scoreFrames: 103_847,
      introFrames: 180,
      outroFrames: 150,
      introFadeOutFrames: 24,
      outroFadeInFrames: 24,
      fps: 60 as const,
      outputWidth: 1920 as const,
      deviceScaleFactor: 1 as const,
    }
    const eta1x = estimateExportRenderTime({
      plan: basePlan,
      encoder: 'libx264',
      workers: 4,
      edition: 'expanded',
      mode: 'scroll',
    })
    const eta2x = estimateExportRenderTime({
      plan: { ...basePlan, deviceScaleFactor: 2 },
      encoder: 'libx264',
      workers: 4,
      edition: 'expanded',
      mode: 'scroll',
    })
    const etaX265 = estimateExportRenderTime({
      plan: basePlan,
      encoder: 'libx265',
      workers: 4,
      edition: 'expanded',
      mode: 'scroll',
    })

    expect(eta1x.effectiveWorkers).toBe(4)
    expect(eta1x.minSec).toBeLessThan(eta1x.maxSec)
    // Calibrated against ~15m47s real 1x 1080p60 run
    expect(eta1x.minSec).toBeGreaterThanOrEqual(600)
    expect(eta1x.maxSec).toBeLessThanOrEqual(1800)
    // 2x Retina / 4K capture takes roughly ~2.4x longer than 1x
    expect(eta2x.minSec).toBeGreaterThan(eta1x.maxSec * 1.2)
    // libx265 caps workers at 2 and runs slower than libx264
    expect(etaX265.effectiveWorkers).toBe(2)
    expect(etaX265.minSec).toBeGreaterThan(eta1x.maxSec)

    // Short 1-chunk clip clamps effectiveWorkers to 1
    const etaShort = estimateExportRenderTime({
      plan: {
        frameCount: 450,
        scoreFrames: 450,
        introFrames: 0,
        outroFrames: 0,
        introFadeOutFrames: 0,
        outroFadeInFrames: 0,
        fps: 30,
        outputWidth: 1920,
        deviceScaleFactor: 1,
      },
      encoder: 'libx264',
      workers: 4,
      edition: 'condensed',
    })
    expect(etaShort.effectiveWorkers).toBe(1)

    expect(formatExportEtaRange(25, 45, 'en')).toBe('~25–45s')
    expect(formatExportEtaRange(25, 45, 'zh-CN')).toBe('约 25–45 秒')
    expect(formatExportEtaRange(900, 1440, 'en')).toBe('~15–24 min')
    expect(formatExportEtaRange(900, 1440, 'zh-CN')).toBe('约 15–24 分钟')
    expect(formatExportEtaRange(3600, 5400, 'zh-CN')).toBe('约 1.0–1.5 小时')
  })
})
