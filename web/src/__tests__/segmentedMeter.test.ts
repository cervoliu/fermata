import { describe, expect, it } from 'vitest'
import {
  barBeatToTick,
  measureEndTick,
  measureRangeTicks,
  measureTicks,
  meterAtMeasure,
  meterSpecKey,
  tickToBarBeat,
  ticksPerBeat,
  totalMovementTicks,
} from '../core/tickMapper'
import { assertMeterSpecValid, FermataInvariantError, validateMeterSpec } from '../core/invariants'
import { computeFramePlan } from '../export/framePlan'
import { validateRenderSessionSnapshot } from '../../server/export/validation'
import type { MeterSpec } from '../core/types'

const BRAHMS3_M1_METER: MeterSpec = {
  numerator: 6,
  denominator: 4,
  totalMeasures: 226,
  changes: [
    { m: 36, numerator: 9, denominator: 4 },
    { m: 49, numerator: 6, denominator: 4 },
    { m: 151, numerator: 9, denominator: 4 },
    { m: 160, numerator: 6, denominator: 4 },
  ],
}

describe('segmented MeterSpec & tickMapper', () => {
  it('computes exact 480 TPQ checkpoints for Brahms 3 m1 (6/4 <-> 9/4)', () => {
    expect(() => assertMeterSpecValid(BRAHMS3_M1_METER)).not.toThrow()
    expect(barBeatToTick(1, 1, BRAHMS3_M1_METER)).toBe(0)
    expect(barBeatToTick(36, 1, BRAHMS3_M1_METER)).toBe(100_800)
    expect(barBeatToTick(36, 9, BRAHMS3_M1_METER)).toBe(104_640)
    expect(measureEndTick(36, BRAHMS3_M1_METER)).toBe(105_120)
    expect(barBeatToTick(49, 1, BRAHMS3_M1_METER)).toBe(156_960)
    expect(barBeatToTick(151, 1, BRAHMS3_M1_METER)).toBe(450_720)
    expect(barBeatToTick(160, 1, BRAHMS3_M1_METER)).toBe(489_600)
    expect(totalMovementTicks(BRAHMS3_M1_METER)).toBe(682_560)

    expect(measureTicks(35, BRAHMS3_M1_METER)).toBe(2880)
    expect(measureTicks(36, BRAHMS3_M1_METER)).toBe(4320)
    expect(meterAtMeasure(35, BRAHMS3_M1_METER)).toEqual({ numerator: 6, denominator: 4 })
    expect(meterAtMeasure(36, BRAHMS3_M1_METER)).toEqual({ numerator: 9, denominator: 4 })
    expect(meterSpecKey(BRAHMS3_M1_METER)).toBe('6/4|226|c:36:9/4,49:6/4,151:9/4,160:6/4')

    // Composable primitives for repeat/volta timeline
    const repeatTaken =
      measureRangeTicks(1, 72, BRAHMS3_M1_METER) +
      measureRangeTicks(1, 70, BRAHMS3_M1_METER) +
      measureRangeTicks(73, 226, BRAHMS3_M1_METER)
    const repeatSkipped =
      measureRangeTicks(1, 70, BRAHMS3_M1_METER) + measureRangeTicks(73, 226, BRAHMS3_M1_METER)
    expect(repeatTaken).toBe(902_880)
    expect(repeatSkipped).toBe(676_800)
  })

  it('round-trips pickup + multi-meter transitions, m.0->m.1 change, and irregularBars cleanly', () => {
    const meter: MeterSpec = {
      numerator: 3,
      denominator: 8,
      totalMeasures: 12,
      changes: [
        { m: 3, numerator: 4, denominator: 4 },
        { m: 6, numerator: 6, denominator: 8 },
        { m: 10, numerator: 9, denominator: 4 },
      ],
      irregularBars: [{ m: 0, ticks: 240 }],
    }
    expect(() => assertMeterSpecValid(meter)).not.toThrow()
    expect(measureTicks(0, meter)).toBe(240)
    expect(ticksPerBeat(meter, 1)).toBe(240)
    expect(ticksPerBeat(meter, 3)).toBe(480)
    expect(ticksPerBeat(meter, 6)).toBe(240)

    for (let m = 0; m <= meter.totalMeasures; m++) {
      const maxBeat = Math.max(1, Math.ceil(measureTicks(m, meter) / ticksPerBeat(meter, m)))
      for (let b = 1; b <= maxBeat; b++) {
        const tick = barBeatToTick(m, b, meter)
        const back = tickToBarBeat(tick, meter)
        expect(back.m).toBe(m)
        expect(back.beat).toBe(b)
        expect(back.beatProgress).toBeCloseTo(0, 6)
      }
    }

    // Float boundary right before segment transition m.3 and at terminal end (which ends in 9/4!)
    const m3Start = barBeatToTick(3, 1, meter)
    const nearBefore = tickToBarBeat(m3Start - 1e-12, meter)
    expect([2, 3]).toContain(nearBefore.m)
    const endRes = tickToBarBeat(totalMovementTicks(meter), meter)
    expect(endRes).toEqual({ m: 12, beat: 9, beatProgress: 1 })

    // Meter change from pickup m.0 (3/8, 240 ticks) -> m.1 (4/4) + short closing bar m.2 (1440 ticks)
    const m0ToM1: MeterSpec = {
      numerator: 3,
      denominator: 8,
      totalMeasures: 2,
      changes: [{ m: 1, numerator: 4, denominator: 4 }],
      irregularBars: [
        { m: 0, ticks: 240 },
        { m: 2, ticks: 1440 },
      ],
    }
    expect(() => assertMeterSpecValid(m0ToM1)).not.toThrow()
    expect(meterAtMeasure(0, m0ToM1)).toEqual({ numerator: 3, denominator: 8 })
    expect(meterAtMeasure(1, m0ToM1)).toEqual({ numerator: 4, denominator: 4 })
    expect(totalMovementTicks(m0ToM1)).toBe(240 + 1920 + 1440)
    expect(tickToBarBeat(totalMovementTicks(m0ToM1), m0ToM1)).toEqual({ m: 2, beat: 3, beatProgress: 1 })
  })

  it('rejects malformed MeterSpec changes and irregularBars in assertMeterSpecValid', () => {
    const badCases: MeterSpec[] = [
      { ...BRAHMS3_M1_METER, changes: [{ m: 1, numerator: 9, denominator: 4 }] }, // m=1 invalid without pickup
      { ...BRAHMS3_M1_METER, changes: [{ m: 227, numerator: 9, denominator: 4 }] },
      {
        ...BRAHMS3_M1_METER,
        changes: [
          { m: 49, numerator: 9, denominator: 4 },
          { m: 36, numerator: 6, denominator: 4 },
        ],
      },
      { ...BRAHMS3_M1_METER, changes: [{ m: 36, numerator: 6, denominator: 4 }] }, // redundant
      { numerator: 4, denominator: 3, totalMeasures: 10 },
      { numerator: 4, denominator: 4, totalMeasures: 2, irregularBars: [{ m: 0, ticks: 0 }] },
      { numerator: 4, denominator: 4, totalMeasures: 2, irregularBars: [{ m: 2, ticks: 1920 }] }, // redundant nominal
      {
        numerator: 4,
        denominator: 4,
        totalMeasures: 2,
        irregularBars: [
          { m: 2, ticks: 1440 },
          { m: 1, ticks: 960 },
        ],
      },
    ]
    for (const c of badCases) {
      expect(() => assertMeterSpecValid(c)).toThrow(FermataInvariantError)
    }
    expect(
      validateMeterSpec({
        numerator: 4,
        denominator: 4,
        totalMeasures: Number.MAX_SAFE_INTEGER + 1,
      })
    ).toBeTruthy()
    expect(
      validateMeterSpec({
        numerator: Object.assign(Object.create(null), { toString: null }),
        denominator: 4,
        totalMeasures: 10,
      })
    ).toBeTruthy()
  })

  it('validates meter.changes in export snapshot validation and frames across 6/4 -> 9/4 -> 6/4', () => {
    const totalTicks = totalMovementTicks(BRAHMS3_M1_METER)
    const alignment = [
      { tick: 0, m: 1, beat: 1, timeSec: 0, isPin: true },
      { tick: totalTicks, m: 226, beat: 6, timeSec: 400, isPin: true },
    ]
    const res = computeFramePlan({
      durationSec: 400,
      globalDelayMs: 0,
      resolution: '1080p',
      fps: 30,
      alignment,
      meter: BRAHMS3_M1_METER,
      scope: { kind: 'measures', firstMeasure: 35, lastMeasure: 50 },
    })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.plan.startSec).toBeGreaterThan(50)
      expect(res.plan.endSec).toBeGreaterThan(res.plan.startSec)
      expect(res.plan.frameCount).toBeGreaterThan(100)
    }

    const validSnap = {
      schemaVersion: 4,
      locale: 'en',
      movement: {
        work: { workId: 'brahms-sym3', title: 'Sym 3', composer: 'Brahms', movements: [] },
        meter: BRAHMS3_M1_METER,
      },
      score: {
        edition: 'condensed',
        mode: 'scroll',
        xmlSha256: 'a'.repeat(64),
        xmlBytes: 1000,
        normalizedForDisplay: true,
      },
      recording: {
        id: 'demo',
        label: 'Demo',
        durationSec: 400,
        alignment,
        globalDelayMs: 0,
        audio: { kind: 'silence' },
      },
      settings: {
        overviewStaffPx: null,
        commentaryLevel: 'beginner',
        sidebarWidth: 360,
        beatmapHeight: 80,
        commentaryFontScale: 1,
        scrollFraming: 'directed',
      },
      createdAt: new Date().toISOString(),
    }
    expect(validateRenderSessionSnapshot(validSnap).ok).toBe(true)

    const badSnap = {
      ...validSnap,
      movement: {
        ...validSnap.movement,
        meter: { ...BRAHMS3_M1_METER, changes: [{ m: 36, numerator: 6, denominator: 4 }] },
      },
    }
    expect(validateRenderSessionSnapshot(badSnap).ok).toBe(false)
  })

})
