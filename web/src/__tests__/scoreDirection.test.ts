import { describe, expect, it } from 'vitest'
import type { AlignmentPoint, DirectionFile, MeasureSegment, MeterSpec } from '../core/types'
import { barBeatToTick } from '../core/tickMapper'
import { buildPerformanceTimeline } from '../core/performanceTimeline'
import { buildStaffActivityIndex } from '../plugins/score-verovio/staffActivity'
import { buildDefaultInkEnvelopes } from '../plugins/score-verovio/staffSceneBindings'
import type { StaffGeom } from '../plugins/score-verovio/staffGutter'
import type { MeasureGeom } from '../plugins/score-verovio/scrollCamera'
import {
  buildDirectedPresentationPlan,
  DIRECTED_MAX_FOCUS_STAFF_PX,
  DIRECTED_MIN_FOCUS_STAFF_PX,
  sampleDirectedPresentation,
} from '../plugins/score-verovio/scoreDirection'
import { computeLayoutRequiredWorldH } from '../plugins/score-verovio/staffCondensation'

const LABELS = [
  'Flute 1',
  'Flute 2',
  'Oboe 1',
  'Oboe 2',
  'Bb Clarinet 1',
  'Bb Clarinet 2',
  'Bassoon 1',
  'Bassoon 2',
  'C Horn 1',
  'C Horn 2',
  'Violin 1',
  'Violin 2',
  'Viola',
  'Violoncello',
  'Contrabass',
]

function makeStaffGeoms(): StaffGeom[] {
  return LABELS.map((label, idx) => {
    const topY = 1000 + idx * 1720
    return {
      staffIdx: idx,
      label,
      topY,
      bottomY: topY + 720,
      centerY: topY + 360,
      height: 720,
      lineCount: 5,
    }
  })
}

function makeMeter(totalMeasures = 20): MeterSpec {
  return { numerator: 3, denominator: 8, totalMeasures }
}

function makeMeasures(totalMeasures: number): MeasureGeom[] {
  return Array.from({ length: totalMeasures }, (_, i) => ({
    mNum: i + 1,
    printedLabel: String(i + 1),
    svgId: `m-${i + 1}`,
    left: i * 1600,
    contentLeft: i * 1600 + 80,
    right: (i + 1) * 1600,
    inkLeft: i * 1600,
    inkRight: (i + 1) * 1600,
  }))
}

function makeAlignment(meter: MeterSpec, secPerBar = 2.0): AlignmentPoint[] {
  const pts: AlignmentPoint[] = []
  for (let m = 1; m <= meter.totalMeasures + 1; m++) {
    pts.push({
      m,
      beat: 1,
      tick: barBeatToTick(m, 1, meter),
      timeSec: (m - 1) * secPerBar,
    })
  }
  return pts
}

describe('scoreDirection prototype planner & stateless sampler', () => {
  it('holds constant weights, scale, and offsetY throughout a shot body and reports sounding omissions', () => {
    const meter = makeMeter(20)
    const staffGeoms = makeStaffGeoms()
    const measureGeoms = makeMeasures(20)
    // All 15 parts sound across all 20 bars so omitted middle staves count as sounding omissions
    const allActive = Array.from({ length: 20 }, () => new Array<boolean>(15).fill(true))
    const activityIndex = buildStaffActivityIndex(15, 20, undefined, allActive)
    const inkEnvelopes = buildDefaultInkEnvelopes(staffGeoms)
    const alignment = makeAlignment(meter, 2.0)

    const direction: DirectionFile = {
      schemaVersion: 1,
      shots: [
        {
          id: 'non-contiguous-dialogue',
          start: { m: 1, beat: 1 },
          end: { m: 11, beat: 1 },
          primary: ['Flute 1', 'Flute 2', 'Violin 1', 'Violin 2', 'Viola', 'Violoncello'],
          intent: 'focus',
        },
        {
          id: 'horn-solo',
          start: { m: 11, beat: 1 },
          end: { m: 21, beat: 1 },
          primary: ['Flute 1', 'Flute 2', 'C Horn 1', 'Violin 1', 'Violin 2', 'Viola', 'Violoncello', 'Contrabass'],
          intent: 'focus',
        },
      ],
    }

    const plan = buildDirectedPresentationPlan({
      staffGeoms,
      measureGeoms,
      activityIndex,
      alignment,
      durationSec: 40,
      globalDelayMs: 0,
      hostW: 1920,
      hostH: 950,
      gutterWidth: 192,
      topPadPx: 8,
      bottomPadPx: 12,
      openingHeaderUnits: 1200,
      medianStaffHeight: 720,
      origWorldTopY: 400,
      origWorldBottomY: staffGeoms[14].bottomY + 600,
      inkEnvelopes,
      meter,
      direction,
    })

    expect(plan.authored).toBe(true)
    expect(plan.shots).toHaveLength(2)

    // Shot 1 body: strictly stationary across t = 1s..18s
    const sA = sampleDirectedPresentation(plan, 2.0)
    const sB = sampleDirectedPresentation(plan, 15.0)
    expect(sA.activeShotId).toBe('non-contiguous-dialogue')
    expect(sA.inTransition).toBe(false)
    expect(sA.scale).toBe(sB.scale)
    expect(sA.offsetY).toBe(sB.offsetY)
    expect(Array.from(sA.weights)).toEqual(Array.from(sB.weights))

    // Readability budget respected (25..44px per 5-line staff)
    const staffPx = sA.scale * 720
    expect(staffPx).toBeGreaterThanOrEqual(DIRECTED_MIN_FOCUS_STAFF_PX - 0.1)
    expect(staffPx).toBeLessThanOrEqual(DIRECTED_MAX_FOCUS_STAFF_PX + 0.1)

    // Omission markers disclose BOTH the middle gap (8 sounding staves: Ob1..Hn2) and Contrabass below (1)
    expect(sA.omissions.length).toBe(2)
    const midGap = sA.omissions.find((g) => g.position === 'between')
    expect(midGap?.soundingCount).toBe(8)
    expect(midGap?.prevVisibleStaffIdx).toBe(1) // Flute 2
    expect(midGap?.nextVisibleStaffIdx).toBe(10) // Violin 1
    const botGap = sA.omissions.find((g) => g.position === 'below')
    expect(botGap?.soundingCount).toBe(1)

    // Transition into shot 2 completes BEFORE m.11 (t=20.0s) and never clips ink on any intermediate frame
    const availH = 950 - 20
    for (let t = 19.0; t <= 20.5; t += 0.05) {
      const fr = sampleDirectedPresentation(plan, t)
      const reqH = computeLayoutRequiredWorldH(fr.layout)
      expect(reqH * fr.scale).toBeLessThanOrEqual(availH + 1)
    }

    // Random-access determinism: sampling out of order produces bit-identical output
    const firstRead = sampleDirectedPresentation(plan, 19.62)
    sampleDirectedPresentation(plan, 3.0)
    sampleDirectedPresentation(plan, 35.0)
    const secondRead = sampleDirectedPresentation(plan, 19.62)
    expect(secondRead.scale).toBe(firstRead.scale)
    expect(secondRead.offsetY).toBe(firstRead.offsetY)
    expect(Array.from(secondRead.weights)).toEqual(Array.from(firstRead.weights))
  })

  it('produces a valid automatic fallback plan when no authored direction file is provided', () => {
    const meter = makeMeter(16)
    const staffGeoms = makeStaffGeoms()
    const measureGeoms = makeMeasures(16)
    const activity = Array.from({ length: 16 }, (_, m) =>
      LABELS.map((_, s) => (m < 8 ? s >= 10 : s <= 7))
    )
    const activityIndex = buildStaffActivityIndex(15, 16, undefined, activity)
    const alignment = makeAlignment(meter, 2.0)

    const plan = buildDirectedPresentationPlan({
      staffGeoms,
      measureGeoms,
      activityIndex,
      alignment,
      durationSec: 32,
      globalDelayMs: 0,
      hostW: 1920,
      hostH: 950,
      gutterWidth: 192,
      topPadPx: 8,
      bottomPadPx: 12,
      openingHeaderUnits: 1200,
      medianStaffHeight: 720,
      origWorldTopY: 400,
      origWorldBottomY: staffGeoms[14].bottomY + 600,
      meter,
    })

    expect(plan.authored).toBe(false)
    expect(plan.shots.length).toBeGreaterThanOrEqual(2)
    const fr = sampleDirectedPresentation(plan, 4.0)
    expect(fr.weights[10]).toBe(1) // Violin 1 active in bars 1-8
    expect(fr.weights[0]).toBe(0) // Flute 1 silent in bars 1-8
  })

  it('protects readability on a 31-staff Mahler-scale tutti without collapsing to microscopic overview', () => {
    const labels31 = [
      'Piccolo', 'Flute 1', 'Flute 2', 'Oboe 1', 'Oboe 2', 'English Horn',
      'Eb Clarinet', 'Bb Clarinet 1', 'Bb Clarinet 2', 'Bass Clarinet',
      'Bassoon 1', 'Bassoon 2', 'Contrabassoon',
      'Horn 1', 'Horn 2', 'Horn 3', 'Horn 4',
      'Trumpet 1', 'Trumpet 2', 'Trumpet 3',
      'Trombone 1', 'Trombone 2', 'Trombone 3', 'Tuba',
      'Timpani', 'Harp',
      'Violin 1', 'Violin 2', 'Viola', 'Violoncello', 'Contrabass',
    ]
    const staffGeoms: StaffGeom[] = labels31.map((label, idx) => {
      const topY = 1000 + idx * 1720
      return { staffIdx: idx, label, topY, bottomY: topY + 720, centerY: topY + 360, height: 720, lineCount: 5 }
    })
    const meter = makeMeter(24)
    const measureGeoms = makeMeasures(24)
    // Full 31-staff tutti across all 24 measures
    const allTutti = Array.from({ length: 24 }, () => new Array<boolean>(31).fill(true))
    const activityIndex = buildStaffActivityIndex(31, 24, undefined, allTutti)
    const alignment = makeAlignment(meter, 2.0)

    const plan = buildDirectedPresentationPlan({
      staffGeoms,
      measureGeoms,
      activityIndex,
      alignment,
      durationSec: 48,
      globalDelayMs: 0,
      hostW: 1920,
      hostH: 950,
      gutterWidth: 192,
      topPadPx: 8,
      bottomPadPx: 12,
      openingHeaderUnits: 1200,
      medianStaffHeight: 720,
      origWorldTopY: 400,
      origWorldBottomY: staffGeoms[30].bottomY + 600,
      inkEnvelopes: buildDefaultInkEnvelopes(staffGeoms),
      meter,
    })

    expect(plan.authored).toBe(false)
    // Identical orchestration merges into a single calm shot
    expect(plan.shots).toHaveLength(1)
    const fr = sampleDirectedPresentation(plan, 12.0)
    expect(fr.intent).toBe('focus')
    // Staves stay crisply legible (>= 25px) instead of shrinking to ~12px
    expect(fr.scale * 720).toBeGreaterThanOrEqual(DIRECTED_MIN_FOCUS_STAFF_PX - 0.5)
    // Principal lead chairs (e.g. Violin 1, Flute 1) are prioritized over 2nd/3rd doubled chairs
    expect(fr.weights[26]).toBe(1) // Violin 1
    expect(fr.weights[1]).toBe(1) // Flute 1
    // Omitted sounding staves are explicitly disclosed
    expect(fr.omissions.length).toBeGreaterThan(0)
  })

  it('decouples opacity from layout compaction during transitions so exiting staves dissolve in place before space collapses', () => {
    const meter = makeMeter(16)
    const staffGeoms = makeStaffGeoms()
    const measureGeoms = makeMeasures(16)
    const allActive = Array.from({ length: 16 }, () => new Array<boolean>(15).fill(true))
    const activityIndex = buildStaffActivityIndex(15, 16, undefined, allActive)
    const alignment = makeAlignment(meter, 2.0)

    const direction: DirectionFile = {
      schemaVersion: 1,
      shots: [
        {
          id: 'shot-a',
          start: { m: 1, beat: 1 },
          end: { m: 9, beat: 1 },
          primary: ['Oboe 1', 'C Horn 1', 'Violin 1', 'Violoncello'],
          intent: 'focus',
        },
        {
          id: 'shot-b',
          start: { m: 9, beat: 1 },
          end: { m: 17, beat: 1 },
          primary: ['Flute 1', 'Violin 1', 'Viola', 'Violoncello'],
          intent: 'focus',
        },
      ],
    }

    const plan = buildDirectedPresentationPlan({
      staffGeoms,
      measureGeoms,
      activityIndex,
      alignment,
      durationSec: 32,
      globalDelayMs: 0,
      hostW: 1920,
      hostH: 950,
      gutterWidth: 192,
      topPadPx: 8,
      bottomPadPx: 12,
      openingHeaderUnits: 1200,
      medianStaffHeight: 720,
      origWorldTopY: 400,
      origWorldBottomY: staffGeoms[14].bottomY + 600,
      inkEnvelopes: buildDefaultInkEnvelopes(staffGeoms),
      meter,
      direction,
    })

    const sh2 = plan.shots[1]
    const span = sh2.transitionEndSec - sh2.transitionStartSec
    expect(span).toBeGreaterThan(0.5)

    // Phase 1 (u = 0.25): exiting Horn (staff 8) is mostly faded out while its layout space hasn't collapsed yet;
    // entering Flute 1 (staff 0) remains completely invisible (opacity = 0) so zero overlapping ghosts occur!
    const early = sampleDirectedPresentation(plan, sh2.transitionStartSec + span * 0.25)
    expect(early.layout.opacities[8]).toBeLessThan(0.25)
    expect(early.layout.weights[8]).toBeGreaterThan(0.9)
    expect(early.layout.opacities[0]).toBe(0)

    // Phase 2 (u = 0.50): both exiting Horn and entering Flute are invisible while retained Violin 1 glides smoothly
    const mid = sampleDirectedPresentation(plan, sh2.transitionStartSec + span * 0.5)
    expect(mid.layout.opacities[8]).toBe(0)
    expect(mid.layout.opacities[0]).toBe(0)
    expect(mid.layout.opacities[10]).toBe(1) // retained Violin 1 stays crisp at full opacity

    // Phase 3 (u = 0.85): layout space is already ~100% open while entering Flute 1 gently materializes in place
    const late = sampleDirectedPresentation(plan, sh2.transitionStartSec + span * 0.85)
    expect(late.layout.weights[0]).toBeGreaterThan(0.98)
    expect(late.layout.opacities[0]).toBeGreaterThan(0.5)
    expect(late.layout.opacities[8]).toBe(0)
  })

  it('never isolates 1-bar micro-shots on slow Adagios where a single measure exceeds MIN_AUTO_SHOT_SEC', () => {
    const meter = makeMeter(12)
    const staffGeoms = makeStaffGeoms()
    const measureGeoms = makeMeasures(12)
    // Slow Adagio: 10 seconds per measure! Strings play every bar except a 1-bar brass interruption at m.6
    const slowActivity = Array.from({ length: 12 }, (_, m) =>
      LABELS.map((_, s) => (m === 5 ? s === 8 || s === 9 || s === 11 : s >= 10))
    )
    const activityIndex = buildStaffActivityIndex(15, 12, undefined, slowActivity)
    const alignment = makeAlignment(meter, 10.0)

    const plan = buildDirectedPresentationPlan({
      staffGeoms,
      measureGeoms,
      activityIndex,
      alignment,
      durationSec: 120,
      globalDelayMs: 0,
      hostW: 1920,
      hostH: 950,
      gutterWidth: 192,
      topPadPx: 8,
      bottomPadPx: 12,
      openingHeaderUnits: 1200,
      medianStaffHeight: 720,
      origWorldTopY: 400,
      origWorldBottomY: staffGeoms[14].bottomY + 600,
      inkEnvelopes: buildDefaultInkEnvelopes(staffGeoms),
      meter,
    })

    // No shot should be a single 1-bar micro-shot
    for (const sh of plan.shots) {
      expect(sh.mEnd - sh.mStart + 1).toBeGreaterThanOrEqual(3)
    }
  })

  it('unfolds shots identically across Pass 1 and Pass 2 of a repeated exposition and resolves post-repeat measures accurately', () => {
    const meter: MeterSpec = { numerator: 4, denominator: 4, totalMeasures: 12 }
    const segments: MeasureSegment[] = [
      [1, 6],
      [1, 6],
      [7, 12],
    ]
    const timeline = buildPerformanceTimeline(meter, segments)
    const staffGeoms = makeStaffGeoms()
    // 18 unfolded measures: [m1..6 (Pass 1), m1..6 (Pass 2), m7..12 (Dev)]
    const measureGeoms = makeMeasures(18)
    // m1..3: Flutes (0,1); m4..6: Strings (10..13); m7..12: Horns (8,9)
    const barRow = (m: number) =>
      LABELS.map((_, s) => (m <= 3 ? s <= 1 : m <= 6 ? s >= 10 && s <= 13 : s === 8 || s === 9))
    const unfoldedNotes = [1, 2, 3, 4, 5, 6, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(barRow)
    const activityIndex = buildStaffActivityIndex(15, 18, undefined, unfoldedNotes)

    // 2s per bar across 18 unfolded bars -> 36s total
    const alignment: AlignmentPoint[] = [
      { m: 1, beat: 1, tick: 0, timeSec: 0 },
      { m: 13, beat: 1, tick: timeline.totalPerfTicks, timeSec: 36 },
    ]

    const direction: DirectionFile = {
      schemaVersion: 1,
      shots: [
        { id: 'expo-a', start: { m: 1, beat: 1 }, end: { m: 4, beat: 1 }, primary: ['Flute 1', 'Flute 2'], intent: 'focus' },
        { id: 'expo-b', start: { m: 4, beat: 1 }, end: { m: 7, beat: 1 }, primary: ['Violin 1', 'Violin 2', 'Viola', 'Violoncello'], intent: 'focus' },
        { id: 'dev', start: { m: 7, beat: 1 }, end: { m: 13, beat: 1 }, primary: ['C Horn 1', 'C Horn 2'], intent: 'focus' },
      ],
    }

    const plan = buildDirectedPresentationPlan({
      staffGeoms,
      measureGeoms,
      activityIndex,
      alignment,
      durationSec: 36,
      globalDelayMs: 0,
      hostW: 1920,
      hostH: 950,
      gutterWidth: 192,
      topPadPx: 8,
      bottomPadPx: 12,
      openingHeaderUnits: 1200,
      medianStaffHeight: 720,
      origWorldTopY: 400,
      origWorldBottomY: staffGeoms[14].bottomY + 600,
      inkEnvelopes: buildDefaultInkEnvelopes(staffGeoms),
      meter,
      timeline,
      direction,
    })

    // Expect 5 unfolded shots: expo-a (Pass 1), expo-b (Pass 1), expo-a (Pass 2), expo-b (Pass 2), dev
    expect(plan.shots).toHaveLength(5)
    // Pass 1 expo-a (t=2s) and Pass 2 expo-a (t=14s) must show identical Flutes
    const p1a = sampleDirectedPresentation(plan, 2.0)
    const p2a = sampleDirectedPresentation(plan, 14.0)
    expect(Array.from(p1a.weights)).toEqual(Array.from(p2a.weights))
    expect(p2a.weights[0]).toBe(1)
    expect(p2a.weights[10]).toBe(0)

    // Pass 1 expo-b (t=8s) and Pass 2 expo-b (t=20s) must show identical Strings
    const p1b = sampleDirectedPresentation(plan, 8.0)
    const p2b = sampleDirectedPresentation(plan, 20.0)
    expect(Array.from(p1b.weights)).toEqual(Array.from(p2b.weights))
    expect(p2b.weights[10]).toBe(1)
    expect(p2b.weights[0]).toBe(0)

    // Development after repeat (t=30s) shows Horns cleanly
    const dev = sampleDirectedPresentation(plan, 30.0)
    expect(dev.weights[8]).toBe(1)
    expect(dev.weights[10]).toBe(0)

    // Also verify automatic planner (no direction.json) unfolds Pass 2 & reads post-repeat activity cleanly
    const autoPlan = buildDirectedPresentationPlan({
      staffGeoms,
      measureGeoms,
      activityIndex,
      alignment,
      durationSec: 36,
      globalDelayMs: 0,
      hostW: 1920,
      hostH: 950,
      gutterWidth: 192,
      topPadPx: 8,
      bottomPadPx: 12,
      openingHeaderUnits: 1200,
      medianStaffHeight: 720,
      origWorldTopY: 400,
      origWorldBottomY: staffGeoms[14].bottomY + 600,
      inkEnvelopes: buildDefaultInkEnvelopes(staffGeoms),
      meter,
      timeline,
    })
    expect(sampleDirectedPresentation(autoPlan, 30.0).weights[8]).toBe(1) // post-repeat Horns!
    expect(sampleDirectedPresentation(autoPlan, 30.0).weights[10]).toBe(0)
  })
})
