import { beforeAll, describe, expect, it, vi } from 'vitest'
import {
  buildPerformanceTimeline,
  perfTickToScorePosition,
  projectBeatmapToPerformance,
  projectFormToPerformance,
  scoreTickToPerfTick,
} from '../core/performanceTimeline'
import { barBeatToTick, measureEndTick } from '../core/tickMapper'
import { PlaybackController } from '../core/playbackController'
import { normalizeAlignmentPoints } from '../core/workLoader'
import { computeFramePlan } from '../export/framePlan'
import { buildDeterministicCondensationPlan, sampleDeterministicCondensation } from '../plugins/score-verovio/staffCondensation'
import { validateRenderSessionSnapshot } from '../../server/export/validation'
import type { BeatMapEvent, FormSection, MeasureSegment, MeterSpec, RecordingSlot } from '../core/types'
import type { StaffActivityIndex } from '../plugins/score-verovio/staffActivity'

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

const TAKEN_SEGMENTS: MeasureSegment[] = [
  [1, 72],
  [1, 70],
  [73, 226],
]

const SKIPPED_SEGMENTS: MeasureSegment[] = [
  [1, 70],
  [73, 226],
]

describe('PerformanceTimeline & repeat/volta support', () => {
  // jsdom has no media loader.
  beforeAll(() => {
    const load = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
    return () => load.mockRestore()
  })

  it('computes exact 480 TPQ totals and round-trips Brahms 3 m1 repeat-taken and repeat-skipped', () => {
    const taken = buildPerformanceTimeline(BRAHMS3_M1_METER, TAKEN_SEGMENTS)
    const skipped = buildPerformanceTimeline(BRAHMS3_M1_METER, SKIPPED_SEGMENTS)

    expect(taken.isIdentity).toBe(false)
    expect(taken.totalScoreTicks).toBe(682_560)
    expect(taken.totalPerfTicks).toBe(902_880)
    expect(skipped.totalPerfTicks).toBe(676_800)

    // Pass 1 end -> Pass 2 start boundary (m.72 -> m.1)
    const seg1Start = taken.segments[1].perfTickStart
    expect(seg1Start).toBe(226_080)
    const pass2M1 = perfTickToScorePosition(seg1Start, BRAHMS3_M1_METER, taken)
    expect(pass2M1.m).toBe(1)
    expect(pass2M1.beat).toBe(1)
    expect(pass2M1.scoreTick).toBe(0)
    expect(pass2M1.segmentIndex).toBe(1)
    expect(pass2M1.passIndex).toBe(2)

    // Preferred segment preserves Pass 2 when seeking inside Pass 2
    const scoreM36 = barBeatToTick(36, 1, BRAHMS3_M1_METER)
    const perfPass1 = scoreTickToPerfTick(scoreM36, BRAHMS3_M1_METER, taken, { preferredSegmentIndex: 0 })
    const perfPass2 = scoreTickToPerfTick(scoreM36, BRAHMS3_M1_METER, taken, { preferredSegmentIndex: 1 })
    expect(perfPass1).toBe(100_800)
    expect(perfPass2).toBe(226_080 + 100_800)

    // Skipped 1st-ending volta m.71 snaps cleanly to m.73 downbeat on repeat-skipped timeline
    const scoreM71 = barBeatToTick(71, 1, BRAHMS3_M1_METER)
    const snappedPerf = scoreTickToPerfTick(scoreM71, BRAHMS3_M1_METER, skipped)
    const snappedPos = perfTickToScorePosition(snappedPerf, BRAHMS3_M1_METER, skipped)
    expect(snappedPos.m).toBe(73)
    expect(snappedPos.beat).toBe(1)
  })

  it('projects FormSections and BeatMapEvents onto monotonic performance ticks', () => {
    const taken = buildPerformanceTimeline(BRAHMS3_M1_METER, TAKEN_SEGMENTS)
    const skipped = buildPerformanceTimeline(BRAHMS3_M1_METER, SKIPPED_SEGMENTS)

    const urtextForm: FormSection[] = [
      {
        id: 'Expo',
        label: 'Exposition',
        shortLabel: 'Expo',
        key: 'F major',
        mStart: 1,
        mEnd: 72,
        tickStart: 0,
        tickEnd: measureEndTick(72, BRAHMS3_M1_METER),
        color: '#2b7a9b',
        subs: [{ id: 'Expo-a', label: 'A', mStart: 1, mEnd: 72, tickStart: 0, tickEnd: measureEndTick(72, BRAHMS3_M1_METER) }],
      },
      {
        id: 'Dev',
        label: 'Development',
        shortLabel: 'Dev',
        key: 'C# minor',
        mStart: 73,
        mEnd: 226,
        tickStart: barBeatToTick(73, 1, BRAHMS3_M1_METER),
        tickEnd: measureEndTick(226, BRAHMS3_M1_METER),
        color: '#8b5a3c',
        subs: [{ id: 'Dev-a', label: 'D', mStart: 73, mEnd: 226, tickStart: barBeatToTick(73, 1, BRAHMS3_M1_METER), tickEnd: measureEndTick(226, BRAHMS3_M1_METER) }],
      },
    ]

    const projTaken = projectFormToPerformance(urtextForm, taken, BRAHMS3_M1_METER)
    expect(projTaken.length).toBe(3)
    expect(projTaken[0].shortLabel).toBe('Expo ①')
    expect(projTaken[1].shortLabel).toBe('Expo ②')
    expect(projTaken[2].shortLabel).toBe('Dev')
    expect(projTaken[0].tickEnd).toBe(projTaken[1].tickStart)
    expect(projTaken[2].tickEnd).toBe(taken.totalPerfTicks)

    // Forward skip coalesces when a single Urtext section spans across skipped m.71-72
    const spanningForm: FormSection[] = [
      {
        ...urtextForm[0],
        mEnd: 100,
        tickEnd: measureEndTick(100, BRAHMS3_M1_METER),
        subs: [],
      },
      {
        ...urtextForm[1],
        mStart: 101,
        tickStart: barBeatToTick(101, 1, BRAHMS3_M1_METER),
        subs: [],
      },
    ]
    const projSkipped = projectFormToPerformance(spanningForm, skipped, BRAHMS3_M1_METER)
    expect(projSkipped.length).toBe(2)
    expect(projSkipped[0].shortLabel).toBe('Expo')
    expect(projSkipped[1].tickEnd).toBe(skipped.totalPerfTicks)

    const beatEvents: BeatMapEvent[] = [
      {
        mStart: 1,
        mEnd: 35,
        tickStart: 0,
        tickEnd: measureEndTick(35, BRAHMS3_M1_METER),
        familyId: 'strings_high',
        intensity: 0.8,
        articulation: 'legato',
      },
    ]
    const projBm = projectBeatmapToPerformance(beatEvents, taken, BRAHMS3_M1_METER)
    expect(projBm.length).toBe(2)
    expect(projBm[0].tickStart).toBe(0)
    expect(projBm[1].tickStart).toBe(226_080)
  })

  it('preserves Urtext measure position when switching between repeat-taken and repeat-skipped recordings', () => {
    const takenSlot: RecordingSlot = {
      id: 'rec-taken',
      label: 'Taken',
      durationSec: 600,
      segments: TAKEN_SEGMENTS,
      alignment: [
        { tick: 0, m: 1, beat: 1, timeSec: 0, isPin: true },
        { tick: 902_880, m: 227, beat: 1, timeSec: 600, isPin: true },
      ],
      globalDelayMs: 0,
      isDemoClock: true,
    }
    const skippedSlot: RecordingSlot = {
      id: 'rec-skipped',
      label: 'Skipped',
      durationSec: 450,
      segments: SKIPPED_SEGMENTS,
      alignment: [
        { tick: 0, m: 1, beat: 1, timeSec: 0, isPin: true },
        { tick: 676_800, m: 227, beat: 1, timeSec: 450, isPin: true },
      ],
      globalDelayMs: 0,
      isDemoClock: true,
    }

    const ctrl = new PlaybackController(BRAHMS3_M1_METER, takenSlot)
    ctrl.seekMeasure(120)
    expect(ctrl.getFrame().m).toBe(120)

    ctrl.setRecording(skippedSlot, true)
    expect(ctrl.getFrame().m).toBe(120)
    ctrl.dispose()
  })

  it('handles measure-range export across repeats and rejects wholly-skipped volta ranges', () => {
    const skippedAlign = [
      { tick: 0, m: 1, beat: 1, timeSec: 0, isPin: true },
      { tick: 676_800, m: 227, beat: 1, timeSec: 450, isPin: true },
    ]
    const badRange = computeFramePlan({
      meter: BRAHMS3_M1_METER,
      alignment: skippedAlign,
      segments: SKIPPED_SEGMENTS,
      durationSec: 450,
      globalDelayMs: 0,
      resolution: '1080p',
      fps: 30,
      scope: { kind: 'measures', firstMeasure: 71, lastMeasure: 72 },
    })
    expect(badRange.ok).toBe(false)

    const goodRange = computeFramePlan({
      meter: BRAHMS3_M1_METER,
      alignment: skippedAlign,
      segments: SKIPPED_SEGMENTS,
      durationSec: 450,
      globalDelayMs: 0,
      resolution: '1080p',
      fps: 30,
      scope: { kind: 'measures', firstMeasure: 65, lastMeasure: 80 },
    })
    expect(goodRange.ok).toBe(true)

    // Snapshot validation accepts valid segments and rejects out-of-range segments
    const baseSnap = {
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
        id: 'rec',
        label: 'Rec',
        durationSec: 450,
        alignment: skippedAlign,
        segments: SKIPPED_SEGMENTS,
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
    expect(validateRenderSessionSnapshot(baseSnap).ok).toBe(true)
    expect(
      validateRenderSessionSnapshot({
        ...baseSnap,
        recording: { ...baseSnap.recording, segments: [[1, 300]] },
      }).ok
    ).toBe(false)
  })

  it('produces identical smooth condensation on Pass 1 and Pass 2 of a repeated region', () => {
    const meter: MeterSpec = { numerator: 4, denominator: 4, totalMeasures: 6 }
    const segs: MeasureSegment[] = [
      [1, 3],
      [1, 3],
      [4, 6],
    ]
    const timeline = buildPerformanceTimeline(meter, segs)
    const staffGeoms = [
      { staffIdx: 0, topY: 0, bottomY: 80, centerY: 40, height: 80, label: 'WW' },
      { staffIdx: 1, topY: 160, bottomY: 240, centerY: 200, height: 80, label: 'Str' },
    ]
    const measureGeoms = Array.from({ length: 9 }, (_, i) => ({
      mNum: i + 1,
      left: i * 100,
      right: (i + 1) * 100,
      contentLeft: i * 100 + 10,
      width: 100,
    }))
    // Unfold m.1–3 twice, followed by m.4–6.
    const measureActivity = [1, 2, 3, 1, 2, 3, 4, 5, 6].map(m =>
      new Uint8Array(m <= 3 ? [1, 0] : [0, 1])
    )
    const activityIndex: StaffActivityIndex = {
      staffCount: 2,
      measureCount: 9,
      staffGroups: [[0], [1]],
      staffToGroupIdx: new Int32Array([0, 1]),
      measureActivity,
    }
    const alignment = [
      { tick: 0, m: 1, beat: 1, timeSec: 0, isPin: true },
      { tick: timeline.totalPerfTicks, m: 7, beat: 1, timeSec: 18, isPin: true },
    ]
    const plan = buildDeterministicCondensationPlan({
      staffGeoms,
      measureGeoms,
      activityIndex,
      alignment,
      durationSec: 18,
      globalDelayMs: 0,
      worldXAtTick: (perfTick) => (perfTick / 1920) * 100,
      leftMarginWorld: 40,
      rightMarginWorld: 40,
      origWorldTopY: -40,
      origWorldBottomY: 280,
    })

    // m.1 (index 0) is visible twice: around t=0..2 (Pass 1) and t=6..8 (Pass 2)
    expect(plan.measureVisibleIntervals[0]).toHaveLength(1)
    expect(plan.measureVisibleIntervals[3]).toHaveLength(1)
    expect(plan.measureVisibleIntervals[0][0].endSec).toBeCloseTo(2.8)
    expect(plan.measureVisibleIntervals[3][0].startSec).toBeCloseTo(5.2)
    const wPass1 = sampleDeterministicCondensation(plan, 1.0)
    const wPass2 = sampleDeterministicCondensation(plan, 7.0)
    expect(wPass1[0]).toBeCloseTo(1, 3)
    expect(wPass2[0]).toBeCloseTo(1, 3)

    // Non-exact duration ratio (11,520 ticks over 25s on [[1,2],[1,4]]) must never drop Pass 2 m.1
    const m4: MeterSpec = { numerator: 4, denominator: 4, totalMeasures: 4 }
    const tl25 = buildPerformanceTimeline(m4, [
      [1, 2],
      [1, 4],
    ])
    const plan25 = buildDeterministicCondensationPlan({
      staffGeoms,
      measureGeoms: measureGeoms.slice(0, 6),
      activityIndex: {
        ...activityIndex,
        measureCount: 6,
        measureActivity: [1, 2, 1, 2, 3, 4].map(m => new Uint8Array(m === 1 ? [1, 0] : [0, 1])),
      },
      alignment: [
        { tick: 0, m: 1, beat: 1, timeSec: 0, isPin: true },
        { tick: tl25.totalPerfTicks, m: 5, beat: 1, timeSec: 25, isPin: true },
      ],
      durationSec: 25,
      globalDelayMs: 0,
      worldXAtTick: (perfTick) => (perfTick / 1920) * 100,
      leftMarginWorld: 10,
      rightMarginWorld: 10,
      origWorldTopY: -40,
      origWorldBottomY: 280,
    })
    expect(plan25.measureVisibleIntervals[0]).toHaveLength(1)
    expect(plan25.measureVisibleIntervals[2]).toHaveLength(1)
    expect(plan25.measureVisibleIntervals[2][0].startSec).toBeCloseTo(1.9 * 25 / 6)
    expect(sampleDeterministicCondensation(plan25, 25 / 3 + 0.1)[0]).toBeCloseTo(1, 3)

    // Non-zero globalDelayMs keeps opening/closing staves pinned at weight 1 at t=0 and t=durationSec
    const planNegDelay = buildDeterministicCondensationPlan({
      staffGeoms,
      measureGeoms,
      activityIndex,
      alignment,
      durationSec: 18,
      globalDelayMs: -500,
      worldXAtTick: (perfTick) => (perfTick / 1920) * 100,
      leftMarginWorld: 40,
      rightMarginWorld: 40,
      origWorldTopY: -40,
      origWorldBottomY: 280,
    })
    expect(sampleDeterministicCondensation(planNegDelay, 0)[0]).toBeCloseTo(1, 3)
    expect(sampleDeterministicCondensation(planNegDelay, 18)[1]).toBeCloseTo(1, 3)
  })

  it('resolves missing ticks via perfTick & pass in normalizeAlignmentPoints and guards malformed segments in computeFramePlan', () => {
    // Repeat-skipped recording with missing ticks (NaN) should map m.73 and m.226 into perfTick space without throwing
    const normalized = normalizeAlignmentPoints(
      [
        { tick: Number.NaN, m: 1, beat: 1, timeSec: 0 },
        { tick: Number.NaN, m: 73, beat: 1, timeSec: 150 },
        { tick: Number.NaN, m: 227, beat: 1, timeSec: 450 },
      ],
      BRAHMS3_M1_METER,
      450,
      undefined,
      SKIPPED_SEGMENTS
    )
    expect(normalized[0].tick).toBe(0)
    expect(normalized[1].tick).toBe(220_320)
    expect(normalized[2].tick).toBe(676_800)

    // Repeat-taken pass 2 pin without tick must not collide with pass 1
    const passPins = normalizeAlignmentPoints(
      [
        { tick: Number.NaN, m: 36, beat: 1, pass: 1, timeSec: 60 },
        { tick: Number.NaN, m: 36, beat: 1, pass: 2, timeSec: 210 },
      ],
      BRAHMS3_M1_METER,
      600,
      true,
      TAKEN_SEGMENTS
    )
    expect(passPins.length).toBe(2)
    expect(passPins[0].tick).toBe(100_800)
    expect(passPins[1].tick).toBe(226_080 + 100_800)

    // Malformed segments return INVALID_ALIGNMENT instead of throwing
    const badSegRes = computeFramePlan({
      meter: BRAHMS3_M1_METER,
      alignment: normalized,
      segments: [[1, 999]],
      durationSec: 450,
      globalDelayMs: 0,
      resolution: '1080p',
      fps: 30,
      scope: { kind: 'measures', firstMeasure: 1, lastMeasure: 10 },
    })
    expect(badSegRes.ok).toBe(false)

    // D.C. segments [[1,8],[1,4]]: missing-tick pin at m.6 resolves into segment 0 (not terminal!)
    // and omitted isPin stays false when markAsPin is undefined
    const dcMeter: MeterSpec = { numerator: 4, denominator: 4, totalMeasures: 8 }
    const dcNorm = normalizeAlignmentPoints(
      [
        { tick: 0, m: 1, beat: 1, timeSec: 0 },
        { tick: Number.NaN, m: 6, beat: 1, timeSec: 10 },
        { tick: 12 * 1920, m: 9, beat: 1, timeSec: 24 },
      ],
      dcMeter,
      24,
      undefined,
      [
        [1, 8],
        [1, 4],
      ]
    )
    expect(dcNorm.length).toBe(3)
    expect(dcNorm[1].tick).toBe(5 * 1920)
    expect(dcNorm[1].isPin).toBe(false)

    // PlaybackController.updateAlignment(..., null) clears repeat segments back to linear identity
    const ctrl = new PlaybackController(dcMeter, {
      id: 'dc',
      label: 'DC',
      durationSec: 24,
      alignment: dcNorm,
      segments: [
        [1, 8],
        [1, 4],
      ],
      globalDelayMs: 0,
      isDemoClock: true,
    })
    expect(ctrl.getTimeline().isIdentity).toBe(false)
    ctrl.updateAlignment(
      [
        { tick: 0, m: 1, beat: 1, timeSec: 0 },
        { tick: 8 * 1920, m: 8, beat: 4, timeSec: 16 },
      ],
      0,
      null
    )
    expect(ctrl.getTimeline().isIdentity).toBe(true)
    ctrl.dispose()

    // D.C. [[1,8],[1,4]]: targeting m.5 from segment 1 resolves to segment 0 (7680), never EOF (23040)
    const dcTimeline = buildPerformanceTimeline(dcMeter, [
      [1, 8],
      [1, 4],
    ])
    expect(
      scoreTickToPerfTick(barBeatToTick(5, 1, dcMeter), dcMeter, dcTimeline, {
        preferredSegmentIndex: 1,
      })
    ).toBe(4 * 1920)

    // Merged forward-skip section preserves each subsection's exact segmentIndex
    const mergedTimeline = buildPerformanceTimeline(dcMeter, [
      [1, 8],
      [1, 4],
      [6, 8],
    ])
    const mergedForm = projectFormToPerformance(
      [
        {
          id: 'S',
          label: 'S',
          shortLabel: 'S',
          key: 'C',
          mStart: 1,
          mEnd: 8,
          tickStart: 0,
          tickEnd: 8 * 1920,
          color: '#2b7a9b',
          subs: [
            { id: 's1', label: 'A', mStart: 1, mEnd: 4, tickStart: 0, tickEnd: 4 * 1920 },
            { id: 's2', label: 'B', mStart: 6, mEnd: 8, tickStart: 5 * 1920, tickEnd: 8 * 1920 },
          ],
        },
      ],
      mergedTimeline,
      dcMeter
    )
    expect(mergedForm[1].subs[0].segmentIndex).toBe(1)
    expect(mergedForm[1].subs[1].segmentIndex).toBe(2)

    // setMeter to a shorter score clears stale segments instead of throwing
    const shortCtrl = new PlaybackController(dcMeter, {
      id: 'dc2',
      label: 'DC2',
      durationSec: 24,
      alignment: dcNorm,
      segments: [
        [1, 8],
        [1, 4],
      ],
      globalDelayMs: 0,
      isDemoClock: true,
    })
    expect(() =>
      shortCtrl.setMeter({ numerator: 4, denominator: 4, totalMeasures: 4 })
    ).not.toThrow()
    expect(shortCtrl.getTimeline().isIdentity).toBe(true)
    shortCtrl.dispose()
  })

  it('preserves exact 480-TPQ audio-to-score positions inside a shortened closing bar (including D.C. after short bar)', () => {
    // 4/4 score with 1-beat pickup (m.0 = 480), full m.1 (1920), and 3-beat closing m.2 (1440 -> end 3840)
    const meter: MeterSpec = {
      numerator: 4,
      denominator: 4,
      totalMeasures: 2,
      irregularBars: [
        { m: 0, ticks: 480 },
        { m: 2, ticks: 1440 },
      ],
    }
    const linearPts = normalizeAlignmentPoints(
      [
        { tick: 0, m: 0, beat: 1, timeSec: 0.0 },
        { tick: 480, m: 1, beat: 1, timeSec: 0.5 },
        { tick: 2400, m: 2, beat: 1, timeSec: 2.5 },
        { tick: 3840, m: 3, beat: 1, timeSec: 4.0 },
      ],
      meter,
      4.0
    )
    expect(linearPts[linearPts.length - 1].tick).toBe(3840)

    const ctrl = new PlaybackController(meter, {
      id: 'short-close-linear',
      label: 'Linear',
      durationSec: 4.0,
      alignment: linearPts,
      globalDelayMs: 0,
      isDemoClock: true,
    })
    try {
      // At 120 BPM (0.5s/beat), m.2 beats 1, 2, 3 land at 2.5s, 3.0s, 3.5s and score ends at 4.0s (not early!)
      const atBeat1 = ctrl.renderAtDeterministic(2.5)
      expect(atBeat1.scoreTick).toBeCloseTo(2400, 6)
      expect(atBeat1.m).toBe(2)
      expect(atBeat1.beat).toBe(1)

      const atBeat2 = ctrl.renderAtDeterministic(3.0)
      expect(atBeat2.scoreTick).toBeCloseTo(2880, 6)
      expect(atBeat2.m).toBe(2)
      expect(atBeat2.beat).toBe(2)

      const atBeat3 = ctrl.renderAtDeterministic(3.5)
      expect(atBeat3.scoreTick).toBeCloseTo(3360, 6)
      expect(atBeat3.m).toBe(2)
      expect(atBeat3.beat + atBeat3.beatProgress).toBeCloseTo(3, 6)

      const insideBeat3 = ctrl.renderAtDeterministic(3.75)
      expect(insideBeat3.scoreTick).toBeCloseTo(3600, 6)
      expect(insideBeat3.m).toBe(2)
      expect(insideBeat3.beat).toBe(3)
      expect(insideBeat3.scoreTick).toBeLessThan(3840)

      const atEnd = ctrl.renderAtDeterministic(4.0)
      expect(atEnd.scoreTick).toBeCloseTo(3840, 6)
    } finally {
      ctrl.dispose()
    }

    // Same score with a repeat ending on the short closing bar: [[0, 1], [0, 2]] -> 6240 ticks
    const repSegs: MeasureSegment[] = [
      [0, 1],
      [0, 2],
    ]
    const repPts = normalizeAlignmentPoints(
      [
        { tick: 0, m: 0, beat: 1, pass: 1, timeSec: 0.0 },
        { tick: 480, m: 1, beat: 1, pass: 1, timeSec: 0.5 },
        { tick: 2400, m: 0, beat: 1, pass: 2, timeSec: 2.5 },
        { tick: 2880, m: 1, beat: 1, pass: 2, timeSec: 3.0 },
        { tick: 4800, m: 2, beat: 1, pass: 1, timeSec: 5.0 },
        { tick: 6240, m: 3, beat: 1, timeSec: 6.5 },
      ],
      meter,
      6.5,
      undefined,
      repSegs
    )
    const repCtrl = new PlaybackController(meter, {
      id: 'short-close-rep',
      label: 'Repeated',
      durationSec: 6.5,
      alignment: repPts,
      segments: repSegs,
      globalDelayMs: 0,
      isDemoClock: true,
    })
    try {
      const repBeat2 = repCtrl.renderAtDeterministic(5.5)
      expect(repBeat2.perfTick).toBeCloseTo(5280, 6)
      expect(repBeat2.scoreTick).toBeCloseTo(2880, 6)
      expect(repBeat2.m).toBe(2)
      expect(repBeat2.beat + repBeat2.beatProgress).toBeCloseTo(2, 6)
      expect(repBeat2.passIndex).toBe(1)

      const repMidBeat2 = repCtrl.renderAtDeterministic(5.75)
      expect(repMidBeat2.scoreTick).toBeCloseTo(3120, 6)
      expect(repMidBeat2.m).toBe(2)
      expect(repMidBeat2.beat).toBe(2)
      expect(repMidBeat2.beatProgress).toBeCloseTo(0.5, 6)

      const repEnd = repCtrl.renderAtDeterministic(6.5)
      expect(repEnd.perfTick).toBeCloseTo(6240, 6)
      expect(repEnd.scoreTick).toBeCloseTo(3840, 6)
    } finally {
      repCtrl.dispose()
    }

    // D.C. al Fine jumping AFTER the short closing bar: [[0, 2], [1, 1]] -> 3840 + 1920 = 5760 ticks!
    const dcShortSegs: MeasureSegment[] = [
      [0, 2],
      [1, 1],
    ]
    const dcTimeline = buildPerformanceTimeline(meter, dcShortSegs)
    expect(dcTimeline.totalPerfTicks).toBe(5760)
    expect(dcTimeline.segments[0].perfTickEnd).toBe(3840)
    expect(dcTimeline.segments[1].perfTickStart).toBe(3840)
    const dcPass2 = perfTickToScorePosition(3840, meter, dcTimeline)
    expect(dcPass2.m).toBe(1)
    expect(dcPass2.beat).toBe(1)
    expect(dcPass2.passIndex).toBe(2)
    expect(dcPass2.isTerminal).toBe(false)
    // Terminal D.C. boundary explicitly marks isTerminal=true so views clear unplayed next-bar highlights
    const dcEnd = perfTickToScorePosition(5760, meter, dcTimeline)
    expect(dcEnd.isTerminal).toBe(true)
    expect(dcEnd.m).toBe(1)
  })

  it('preserves short (<10 tick) anchors, lands repeat-boundary seeks on pass 2, and coalesces equivalent segments', () => {
    // Finding #8: 8-tick pickup anchor at tick 0 is NOT eaten by 10-tick manual pin snap
    const tinyPickupMeter: MeterSpec = {
      numerator: 4,
      denominator: 4,
      totalMeasures: 1,
      irregularBars: [{ m: 0, ticks: 8 }],
    }
    const normTiny = normalizeAlignmentPoints(
      [
        { tick: 0, m: 0, beat: 1, timeSec: 0.0 },
        { tick: 8, m: 1, beat: 1, timeSec: 0.1 },
        { tick: 1928, m: 2, beat: 1, timeSec: 2.0 },
      ],
      tinyPickupMeter,
      2.0
    )
    expect(normTiny.map((p) => p.tick)).toEqual([0, 8, 1928])

    // Finding #9: Seeking to exact pass-2 boundary (7680) lands on m.1 pass 2, not m.4 pass 1
    const seekMeter: MeterSpec = { numerator: 4, denominator: 4, totalMeasures: 5 }
    const seekSegs: MeasureSegment[] = [
      [1, 4],
      [1, 5],
    ]
    const seekCtrl = new PlaybackController(seekMeter, {
      id: 'seek-boundary',
      label: 'Seek',
      durationSec: 14,
      alignment: [
        { tick: 0, m: 1, beat: 1, timeSec: 0 },
        { tick: 17280, m: 6, beat: 1, timeSec: 14 },
      ],
      segments: seekSegs,
      globalDelayMs: 0,
      isDemoClock: true,
    })
    try {
      seekCtrl.seekPerfTick(7680)
      const f = seekCtrl.getFrame()
      expect(f.m).toBe(1)
      expect(f.passIndex).toBe(2)
      expect(f.segmentIndex).toBe(1)
    } finally {
      seekCtrl.dispose()
    }

    // Finding #10: Equivalent partitioned segments produce identical export frame plans
    const m4: MeterSpec = { numerator: 4, denominator: 4, totalMeasures: 4 }
    const align4 = [
      { tick: 0, m: 1, beat: 1, timeSec: 0 },
      { tick: 15360, m: 5, beat: 1, timeSec: 8 },
    ]
    const pA = computeFramePlan({
      durationSec: 8,
      globalDelayMs: 0,
      resolution: '1080p',
      fps: 30,
      alignment: align4,
      meter: m4,
      segments: [
        [1, 4],
        [1, 4],
      ],
      scope: { kind: 'measures', firstMeasure: 2, lastMeasure: 3 },
    })
    const pB = computeFramePlan({
      durationSec: 8,
      globalDelayMs: 0,
      resolution: '1080p',
      fps: 30,
      alignment: align4,
      meter: m4,
      segments: [
        [1, 2],
        [3, 4],
        [1, 2],
        [3, 4],
      ],
      scope: { kind: 'measures', firstMeasure: 2, lastMeasure: 3 },
    })
    expect(pA.ok).toBe(true)
    expect(pB.ok).toBe(true)
    if (pA.ok && pB.ok) {
      expect(pB.plan.startSec).toBeCloseTo(pA.plan.startSec, 6)
      expect(pB.plan.endSec).toBeCloseTo(pA.plan.endSec, 6)
      expect(pB.plan.frameCount).toBe(pA.plan.frameCount)
    }
  })
})
