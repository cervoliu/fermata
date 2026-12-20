import { expect, it } from 'vitest'
import { measureRowChange } from '../../bench/rowChange'
import type { OccurrencePassageModel } from '../plugins/score-verovio/occurrencePassageModel'
import { buildDefaultMeasureInkTable, createPlacementSolver, type RigidBlock } from '../plugins/score-verovio/placementSolver'
import { compileShotTransition, type PresentationPlan } from '../plugins/score-verovio/trajectorySampler'

// Before: P1, both piano staves and a resting P4. P4 may fade early.
// At the beat P3 replaces either the piano or P1. One shared anchor remains.
function scene(t: number, leaving: 0 | 1, mode: 'tight' | 'smooth' | 'cut' = 'tight') {
  const staves = ['P1', 'P2#1', 'P2#2', 'P3', 'P4'].map((ref, flatIndex) => ({
    ref, flatIndex, blockId: [0, 1, 1, 2, 3][flatIndex],
  }))
  const blocks: RigidBlock[] = [[0, 0], [1, 2], [3, 3], [4, 4]].map(([startStaff, endStaff], id) => ({
    id, startStaff, endStaff, topology: id === 1 ? 'grand' : 'single', partId: 'P' + (id + 1), canonicalRef: 'P' + (id + 1),
  }))
  const staffGeoms = staves.map(({ ref: label, flatIndex: staffIdx }) => {
    const topY = 1000 + staffIdx * 2200
    return { staffIdx, label, topY, centerY: topY + 360, bottomY: topY + 720, height: 720, lineCount: 5 }
  })
  const measureGeoms = [0, 1].map(i => ({
    mNum: i + 1, printedLabel: String(i + 1), svgId: 'm' + i, left: i * 4000, right: (i + 1) * 4000,
    contentLeft: i * 4000 + 200, inkLeft: i * 4000, inkRight: (i + 1) * 4000,
  }))
  const view = { hostW: 1200, hostH: 560, topPadPx: 8, bottomPadPx: 12, origWorldTopY: 0, origWorldBottomY: 12000 }
  const solver = createPlacementSolver({
    ...view, staffGeoms, blocks, measureGeoms, inkTable: buildDefaultMeasureInkTable(staffGeoms, 2),
    medianStaffHeight: 720, gutterWidth: 160, openingHeaderUnits: 200,
  })
  const left = solver.fit(0, 0, [0, 1, 3])!, right = solver.fit(1, 1, [1 - leaving, 2])!
  const shot = { intent: 'focus', source: 'auto', primaryMask: new Uint8Array(staves.length), omissions: [] } as const
  const prev = { ...shot, id: 'before', placement: left, startSec: 0, endSec: t, perfTickStart: 0, perfTickEnd: 1920,
    seqStart: 0, seqEnd: 0, transition: compileShotTransition(undefined, left, 0, t) }
  const transition = compileShotTransition(prev, right, t, t + 4, mode === 'cut' ? 'cut' : 'auto', {
    releases: new Map([[leaving, t]]), attacks: new Map([[2, t]]),
    earliestOutgoingFadeSec: mode === 'smooth' ? t - 2 : t, latestIncomingReadySec: t - 0.05,
  }, blocks, staffGeoms, () => ({
    top: solver.topPadPx, bottom: solver.topPadPx + solver.availH,
    stack: ids => solver.exchangeStack(ids, left.worldWindow),
  }))
  const next = { ...shot, id: 'after', placement: right, startSec: t, endSec: t + 4, perfTickStart: 1920, perfTickEnd: 3840,
    seqStart: 1, seqEnd: 1, transition }
  const plan: PresentationPlan = {
    ...view, durationSec: t + 4, staffCount: staves.length, staffGeoms, blocks, playheadX: solver.playheadX,
    shots: [prev, next], diagnostics: [], authored: false,
  }
  // P1 ends on the beat, the lower piano staff rests, and P3 was already playing.
  const releases = [1920, 3840, 0, 3840, 0]
  const model = {
    roster: { staves, blocks },
    latestReleaseInInterval: (s: number, lo: number, hi: number) => releases[s] > lo ? Math.min(hi, releases[s]) : null,
    earliestAttackInInterval: (s: number, lo: number) => releases[s] > lo ? lo : null,
  } as unknown as OccurrencePassageModel
  return { plan, solver, model, transition, change: measureRowChange(plan, 1, model, solver) }
}

it('counts physical staves in a legato exchange and excludes the line that already faded', () => {
  const { transition, change } = scene(4, 1)
  expect(transition.kind).toBe('move')
  expect(transition.outgoing).toEqual([1, 3])
  expect(change).toMatchObject({
    frame: 240, atBeat: true, rows: 3, blocks: 2, fraction: 3 / 4, out: ['P2#1', 'P2#2'], in: ['P3'],
    soundingOut: ['P2#1'], soundingIn: ['P3'], silentOut: ['P2#2'],
  })
})

it('counts a one-for-one replacement between frames even when the visible row count is unchanged', () => {
  expect(scene(4.005, 0).change).toMatchObject({
    frame: 241, rows: 2, blocks: 2, out: ['P1'], in: ['P3'], soundingOut: [], silentOut: [],
  })
})

it('keeps a beat exactly on the sampled frame when converting seconds back to a frame number', () => {
  // Multiplying this time by 60 produces 248.00000000000003.
  expect(scene(248 / 60, 1).change).toMatchObject({ frame: 248, atBeat: true })
})

it('does not report normal fading or double-count a declared hard cut', () => {
  const fade = scene(4, 1, 'smooth'), cut = scene(4, 1, 'cut')
  expect(fade.transition.kind).toBe('move')
  expect(fade.transition.exchange).toBeUndefined()
  expect(cut.transition.kind).toBe('cut')
  expect(fade.change).toBeNull()
  expect(cut.change).toBeNull()
})

it('does not charge an adjacent hard cut to a glide starting on the same frame', () => {
  const { plan, model, solver } = scene(4, 1)
  const [a, b] = plan.shots
  const intro = { ...a, placement: b.placement }
  const middle = { ...a, startSec: 4, endSec: 4.2,
    transition: compileShotTransition(intro, a.placement, 4, 4.2, 'cut') }
  const transition = compileShotTransition(middle, b.placement, 4.2, 8, 'auto',
    { latestIncomingReadySec: 4.93 }, plan.blocks, plan.staffGeoms)
  expect(transition).toMatchObject({ kind: 'move', startSec: 4 })
  const next = { ...b, startSec: 4.2, transition }
  expect(measureRowChange({ ...plan, shots: [intro, middle, next] }, 2, model, solver)).toBeNull()
})

it('does not attribute an off-beat frame change to notes sounding at the beat', () => {
  const { plan, model, solver, transition } = scene(4, 1)
  const [a, b] = plan.shots
  const next = { ...b, transition: { ...transition, exchangeSec: 4.1 } }
  expect(measureRowChange({ ...plan, shots: [a, next] }, 1, model, solver)).toMatchObject({
    atBeat: false, rows: 3, soundingIn: null, silentOut: null, unionPx: null,
  })
})
