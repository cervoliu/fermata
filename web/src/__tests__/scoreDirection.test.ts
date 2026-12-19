import { describe, expect, it } from 'vitest'
import type { AlignmentPoint, DirectionFile, MeterSpec } from '../core/types'
import { barBeatToTick } from '../core/tickMapper'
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
import { computeLayoutRequiredWorldH } from '../plugins/score-verovio/scrollFraming'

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
})
