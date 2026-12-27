import { describe, expect, it } from 'vitest'
import { buildContinuousScoreProjection } from '../plugins/score-verovio/continuousScoreProjection'
import { planDirectedPresentation } from '../plugins/score-verovio/directorPlanner'
import {
  buildOccurrencePassageModel, rebindPassageModelTiming, type OccurrencePassageModel,
} from '../plugins/score-verovio/occurrencePassageModel'
import { buildDefaultMeasureInkTable, createPlacementSolver } from '../plugins/score-verovio/placementSolver'
import { samplePresentationPlan } from '../plugins/score-verovio/trajectorySampler'

// Two disjoint voices rest for one sixteenth each side of the barline.
// At 3.2 s/bar this gives 200 ms, at 6.4 s/bar 400 ms.
const meter = { numerator: 4, denominator: 4, totalMeasures: 2 }
const attrs = '<attributes><divisions>4</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>'
const note = '<note><pitch><step>C</step><octave>5</octave></pitch><duration>15</duration></note>'
const rest = (n: number) => `<note><rest/><duration>${n}</duration></note>`
const musicXml = `<score-partwise version="3.1">
  <part-list>
    <score-part id="P1"><part-name>Flute</part-name></score-part>
    <score-part id="P2"><part-name>Violin</part-name></score-part>
  </part-list>
  <part id="P1"><measure number="1">${attrs}${note}${rest(1)}</measure><measure number="2">${rest(16)}</measure></part>
  <part id="P2"><measure number="1">${attrs}${rest(16)}</measure><measure number="2">${rest(1)}${note}</measure></part>
</score-partwise>`
const projection = buildContinuousScoreProjection({ musicXml, meter })
const staffGeoms = ['Flute', 'Violin'].map((label, staffIdx) => {
  const topY = 1000 + staffIdx * 2220
  return { label, staffIdx, topY, centerY: topY + 360, bottomY: topY + 720, height: 720, lineCount: 5 }
})
const measureGeoms = [1, 2].map(mNum => ({
  mNum, printedLabel: String(mNum), svgId: `m${mNum}`,
  left: 4000 * (mNum - 1), contentLeft: 4000 * (mNum - 1) + 200, right: 4000 * mNum,
  inkLeft: 4000 * (mNum - 1), inkRight: 4000 * mNum,
}))
const inkTable = buildDefaultMeasureInkTable(staffGeoms, 2)
const rosterHash = 'aaaaaaaabbbbbbbb'
const barTicks = 1920
const alignment = (seconds: number) => [0, 1, 2].map(i => ({
  tick: i * barTicks, m: i + 1, beat: 1, timeSec: i * seconds,
}))
const fresh = (seconds: number) => buildOccurrencePassageModel({
  projection, meter, staffGeoms, measureGeoms, inkTable, rosterHash,
  alignment: alignment(seconds), durationSec: seconds * 2, globalDelayMs: 0,
})

function observe(model: OccurrencePassageModel) {
  const viewport = {
    hostH: 700, topPadPx: 8, bottomPadPx: 12, origWorldTopY: 400, origWorldBottomY: 4740,
  }
  const solver = createPlacementSolver({
    ...viewport, staffGeoms, measureGeoms, inkTable, blocks: model.roster.blocks,
    medianStaffHeight: 720, openingHeaderUnits: 200,
  })
  const plan = planDirectedPresentation({
    ...viewport, model, meter, solver,
    direction: {
      schemaVersion: 2, staffRosterHash: rosterHash,
      shots: [
        { id: 'flute', start: { m: 1 }, end: { m: 2 }, primary: ['P1'], fill: 'none' },
        { id: 'violin', start: { m: 2 }, end: { m: 3 }, primary: ['P2'], fill: 'none' },
      ],
    },
  })
  const boundary = model.secAtPerfTick(barTicks)
  return {
    before: boundary - model.secAtPerfTick(model.soundingIntervals[0][0][1]),
    after: model.secAtPerfTick(model.soundingIntervals[model.staffCount + 1][0][0]) - boundary,
    transition: plan.shots[1].transition.kind,
    flutePreFadeOpacity: samplePresentationPlan(plan, boundary - 1.3).layout.opacity[0],
    violinArrivalOpacity: samplePresentationPlan(plan, boundary).layout.opacity[1],
  }
}

describe.each([[6.4, 3.2], [3.2, 6.4]])('switch recordings from %s to %s s/bar', (from, to) => {
  const direct = observe(fresh(to))
  const original = fresh(from)
  const rebound = rebindPassageModelTiming(original, alignment(to), to * 2, 0)
  const switched = observe(rebound)

  it('checks the target clock and the fresh-plan control', () => {
    expect(rebound.secAtPerfTick(barTicks)).toBeCloseTo(to)
    expect(rebound.soundingIntervals).toBe(original.soundingIntervals)
    expect(switched.before).toBeCloseTo(to / 16)
    expect(switched.after).toBeCloseTo(to / 16)
    expect(direct.transition).toBe('move')
    expect(direct.flutePreFadeOpacity).toBe(1)
    expect(direct.violinArrivalOpacity).toBe(1)
  })

  it('uses the same rest durations, transition and opacity as a fresh load', () => {
    expect(switched).toEqual(direct)
  })
})
