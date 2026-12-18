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
import { parseMusicXmlMetadata } from '../core/musicXmlParser'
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

  it('extracts mid-movement meter changes in parseMusicXmlMetadata', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <work><work-title>Meter Test</work-title></work>
  <part-list><score-part id="P1"><part-name>Violin 1</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>1</divisions><key><fifths>-1</fifths></key><time><beats>6</beats><beat-type>4</beat-type></time></attributes>
      <note><pitch><step>F</step><octave>4</octave></pitch><duration>6</duration></note>
    </measure>
    <measure number="2">
      <attributes><time><beats>9</beats><beat-type>4</beat-type></time></attributes>
      <note><pitch><step>A</step><octave>4</octave></pitch><duration>9</duration></note>
    </measure>
    <measure number="3">
      <attributes><time><beats>6</beats><beat-type>4</beat-type></time></attributes>
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>6</duration></note>
    </measure>
  </part>
</score-partwise>`
    const parsed = parseMusicXmlMetadata(xml, 'test.musicxml')
    expect(parsed.timeSignature).toBe('6/4 · 9/4')
    expect(parsed.meter).toEqual({
      numerator: 6,
      denominator: 4,
      totalMeasures: 3,
      changes: [
        { m: 2, numerator: 9, denominator: 4 },
        { m: 3, numerator: 6, denominator: 4 },
      ],
    })

    // 6/8 with divisions=1 and quarter-note pickup (dur=1 -> 480 ticks) + short closing bar (dur=2 -> 960 ticks)
    const pickupXml = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <part-list><score-part id="P1"><part-name>Violin 1</part-name></score-part></part-list>
  <part id="P1">
    <measure number="0" implicit="yes">
      <attributes><divisions>1</divisions><time><beats>6</beats><beat-type>8</beat-type></time></attributes>
      <note><pitch><step>G</step><octave>4</octave></pitch><duration>1</duration></note>
    </measure>
    <measure number="1">
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>2</duration></note>
    </measure>
  </part>
</score-partwise>`
    expect(parseMusicXmlMetadata(pickupXml, 'pickup.musicxml').meter).toEqual({
      numerator: 6,
      denominator: 8,
      totalMeasures: 1,
      irregularBars: [
        { m: 0, ticks: 480 },
        { m: 1, ticks: 960 },
      ],
    })

    // Additive numerators (`3+2` -> 5) work for both opening and mid-movement meter changes
    const additiveXml = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <part-list><score-part id="P1"><part-name>Violin 1</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>2</divisions><time><beats>3+2</beats><beat-type>8</beat-type></time></attributes>
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>5</duration></note>
    </measure>
    <measure number="2">
      <attributes><time><beats>2+3+2</beats><beat-type>8</beat-type></time></attributes>
      <note><pitch><step>D</step><octave>5</octave></pitch><duration>7</duration></note>
    </measure>
  </part>
</score-partwise>`
    expect(parseMusicXmlMetadata(additiveXml, 'additive.musicxml').meter).toEqual({
      numerator: 5,
      denominator: 8,
      totalMeasures: 2,
      changes: [{ m: 2, numerator: 7, denominator: 8 }],
    })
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
      schemaVersion: 3,
      locale: 'en',
      movement: {
        work: { workId: 'brahms-sym3', title: 'Sym 3', composer: 'Brahms', movements: [] },
        meter: BRAHMS3_M1_METER,
      },
      score: {
        edition: 'study',
        mode: 'scroll',
        source: 'catalog',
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
        commentaryLevel: 'beginner',
        sidebarWidth: 360,
        beatmapHeight: 80,
        commentaryFontScale: 1,
        condensationTransition: 'smooth',
        scrollFraming: 'fit-peak',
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

  it('handles mid-bar <divisions>, exact rational half-tick parity, and upper bounds', () => {
    const midDivXml = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <part-list><score-part id="P1"><part-name>Violin 1</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>2</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration></note>
      <attributes><divisions>4</divisions></attributes>
      <note><pitch><step>D</step><octave>4</octave></pitch><duration>8</duration></note>
    </measure>
    <measure number="2">
      <note><pitch><step>E</step><octave>4</octave></pitch><duration>16</duration></note>
    </measure>
  </part>
</score-partwise>`
    expect(parseMusicXmlMetadata(midDivXml, 'mid-div.xml').meter).toEqual({
      numerator: 4,
      denominator: 4,
      totalMeasures: 2,
    })

    // Exact rational half-up parity with Python: 715 / 704 * 480 = 487.5 -> 488
    const halfTickXml = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <part-list><score-part id="P1"><part-name>Violin 1</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>704</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <note><pitch><step>C</step><octave>4</octave></pitch><duration>715</duration></note>
    </measure>
    <measure number="2">
      <note><pitch><step>D</step><octave>4</octave></pitch><duration>2816</duration></note>
    </measure>
  </part>
</score-partwise>`
    expect(parseMusicXmlMetadata(halfTickXml, 'half-tick.xml').meter).toEqual({
      numerator: 4,
      denominator: 4,
      totalMeasures: 1,
      irregularBars: [{ m: 0, ticks: 488 }],
    })

    // Bounds prevent Int32 overflow and DoS dense allocation
    expect(
      validateMeterSpec({ numerator: 4, denominator: 4, totalMeasures: 100_001 })
    ).toBeTruthy()
    expect(
      validateMeterSpec({
        numerator: 4,
        denominator: 4,
        totalMeasures: 4,
        irregularBars: [{ m: 0, ticks: 2_147_483_648 }],
      })
    ).toBeTruthy()
  })
})
