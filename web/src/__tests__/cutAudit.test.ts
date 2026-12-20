// @vitest-environment node
import { readFileSync } from 'node:fs'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'
import { expect, it, vi } from 'vitest'
import type { PlannedTransition, PresentationPlan } from '../plugins/score-verovio/trajectorySampler'
import { instantExchangeRows, transform } from '../../bench/cutAudit'
import { buildContinuousScoreProjection } from '../plugins/score-verovio/continuousScoreProjection'
import { buildOccurrencePassageModel } from '../plugins/score-verovio/occurrencePassageModel'
import { planDirectedPresentation } from '../plugins/score-verovio/directorPlanner'
import { buildDefaultMeasureInkTable, createPlacementSolver } from '../plugins/score-verovio/placementSolver'

// Three consecutive sections. The middle staff and optional neighbours play on both sides.
// At this height the optimizer favours two clear lines, leaving a costlier shared option.
function fixture(hostH: number, voices = 14, neighbours = 0) {
  const meter = { numerator: 4, denominator: 4, totalMeasures: 12 }
  const staffGeoms = Array.from({ length: voices }, (_, staffIdx) => {
    const topY = 1000 + staffIdx * 2220
    return { label: 'Voice ' + staffIdx, staffIdx, topY, centerY: topY + 360, bottomY: topY + 720, height: 720, lineCount: 5 }
  })
  const measureGeoms = Array.from({ length: 12 }, (_, i) => ({
    mNum: i + 1, printedLabel: String(i + 1), svgId: 'm' + i, left: i * 4000, right: (i + 1) * 4000,
    contentLeft: i * 4000 + 200, inkLeft: i * 4000 - 200, inkRight: (i + 1) * 4000 + 200,
  }))
  const roster = staffGeoms.map(({ label }, j) => `<score-part id="P${j + 1}"><part-name>${label}</part-name></score-part>`)
  const parts = staffGeoms.map((_, j) => {
    const bars = measureGeoms.map(({ mNum }) => {
      const active = mNum <= 4 || mNum >= 9 ? j <= voices / 2 + neighbours : j >= voices / 2 - neighbours
      const pitch = `<pitch><step>${'CDEFGAB'[j % 7]}</step><octave>${3 + Math.floor(j / 7)}</octave></pitch>`
      return `<measure number="${mNum}"><attributes><divisions>4</divisions></attributes>
        <note>${active ? pitch : '<rest/>'}<duration>16</duration></note></measure>`
    })
    return `<part id="P${j + 1}">${bars.join('')}</part>`
  })
  const musicXml = `<score-partwise version="3.1"><part-list>${roster.join('')}</part-list>${parts.join('')}</score-partwise>`
  const inkTable = buildDefaultMeasureInkTable(staffGeoms, 12)
  const model = buildOccurrencePassageModel({
    meter, staffGeoms, measureGeoms, inkTable, rosterHash: '1234567890abcdef',
    projection: buildContinuousScoreProjection({ musicXml, meter }),
    alignment: [0, 12].map(i => ({ m: i + 1, beat: 1, tick: i * 1920, timeSec: i * 3 })),
    durationSec: 36, globalDelayMs: 0,
  })
  const viewport = { hostW: 1600, hostH, topPadPx: 8, bottomPadPx: 12, origWorldTopY: 400, origWorldBottomY: staffGeoms[voices - 1].bottomY + 800 }
  const solver = createPlacementSolver({
    ...viewport, staffGeoms, measureGeoms, inkTable, blocks: model.roster.blocks,
    medianStaffHeight: 720, gutterWidth: 180, openingHeaderUnits: 200,
  })
  return { ...viewport, model, solver, meter }
}

type Probes = typeof import('../../bench/cutAudit') & { planDirectedPresentation: typeof planDirectedPresentation }

async function withAudit(check: (audit: Probes) => void) {
  const bundle = await build({
    stdin: {
      contents: 'export * from "./src/plugins/score-verovio/directorPlanner"; export * from "./bench/cutAudit"',
      resolveDir: process.cwd(),
    },
    bundle: true, write: false, format: 'cjs',
    plugins: [{ name: 'audit', setup(build) {
      build.onLoad({ filter: /\/directorPlanner\.ts$/ }, ({ path }) => ({
        contents: transform(readFileSync(path, 'utf8')), loader: 'ts',
      }))
    } }],
  })
  const api = { exports: {} }
  new Function('module', bundle.outputFiles[0].text)(api)
  const dom = new JSDOM()
  try {
    for (const k of ['DOMParser', 'XMLSerializer', 'Node', 'Element', 'document', 'NodeFilter'] as const) {
      vi.stubGlobal(k, dom.window[k])
    }
    check(api.exports as Probes)
  } finally {
    vi.unstubAllGlobals()
    dom.window.close()
  }
}

it('replays one constrained DP edge without changing the baseline or forcing another edge', () =>
  withAudit(audit => {
    const input = fixture(190)
    const baseline = planDirectedPresentation(input)
    const observed = audit.planDirectedPresentation(input)
    expect(observed.shots).toEqual(baseline.shots)
    const cuts = audit.readCutAudit(observed)
    expect(cuts).toHaveLength(2)
    expect(cuts[0]).toMatchObject({ reason: 'disjoint', shared: [], activeShared: [7], bestAlt: { shared: [7] } })
    expect(cuts[0].bestAlt!.deltaCost).toBeGreaterThan(0)
    expect(cuts[0].bestAlt!.changedSpans).toBe(3)
    audit.chooseAlternative(cuts[0].tick)
    const replay = audit.planDirectedPresentation(input)
    expect(replay.shots.map(s => s.transition.kind)).toEqual(['none', 'move', 'cut'])
    audit.chooseAlternative(null)
    expect(audit.planDirectedPresentation(input).shots).toEqual(baseline.shots)

    // At 140px none of the ordinary pairs shares a line. The forced
    // generator must not add its witness to the baseline candidate set.
    const small = fixture(140)
    const original = audit.planDirectedPresentation(small)
    const [gap] = audit.readCutAudit(original)
    expect(gap).toMatchObject({
      sharedPairs: 0, bestAlt: null,
      missingCandidate: { forcedBlock: 7, changedSpans: 1, changedRosters: 1 },
    })
    audit.chooseAlternative(gap.tick)
    expect(audit.planDirectedPresentation(small).shots.map(s => s.transition.kind)).toEqual(['none', 'move', 'cut'])
    audit.chooseAlternative(null)
    expect(audit.planDirectedPresentation(small).shots).toEqual(original.shots)

    // Equal-cost paths can differ in scale only. Preserve the original
    // first-optimum backtrace and count actual roster changes separately.
    const tie = fixture(260, 6)
    const tiedPlan = audit.planDirectedPresentation(tie)
    const [row] = audit.readCutAudit(tiedPlan, [tiedPlan.shots[1].perfTickStart])
    expect(row.bestAlt).toMatchObject({ deltaCost: 0, changedSpans: 1, changedRosters: 0 })
    expect(row.bestAlt!.staffPx).not.toEqual(row.selected!.staffPx)
  }))

it('constrains the original DP to fewer physical switches than the observed handoff', () =>
  withAudit(audit => {
    const input = fixture(260, 6, 1)
    const plan = audit.planDirectedPresentation(input)
    const shot = plan.shots[1]
    const tick = shot.perfTickStart
    expect(instantExchangeRows(plan.blocks, shot.transition)).toBe(5)
    const [row] = audit.readCutAudit(plan, [], new Map([[tick, 5]]))
    expect(row.instant).toEqual({ selectedRows: 5, minRows: 4, eligiblePairs: 8, lowerPairs: 2 })
    expect(row.bestAlt?.instantRows).toBe(4)
    audit.chooseAlternative(tick)
    const replay = audit.planDirectedPresentation(input)
    audit.chooseAlternative(null)
    expect(instantExchangeRows(replay.blocks, replay.shots[1].transition)).toBe(4)

    // A refit can change the sampled count relative to the winning DP edge.
    // Equal-turnover candidates must not be counted as improvements.
    const [strict] = audit.readCutAudit(plan, [], new Map([[tick, 4]]))
    expect(strict).toMatchObject({ instant: { lowerPairs: 0 }, bestAlt: null, missingCandidate: null })
    expect(() => audit.chooseAlternative(tick)).toThrow(/No eligible DP alternative/)

    const authored = audit.planDirectedPresentation({
      ...input, direction: {
        schemaVersion: 2, staffRosterHash: input.model.rosterHash,
        shots: [
          { id: 'a', start: { m: 1 }, end: { m: 5 }, primary: ['P1', 'P4'], fill: 'none' },
          { id: 'b', start: { m: 5 }, end: { m: 9 }, primary: ['P4', 'P6'], fill: 'none' },
        ],
      },
    })
    expect(authored.authored).toBe(true)
    expect(audit.readCutAudit(authored, [], new Map([[tick, 2]]))[0])
      .toMatchObject({ tick, instant: null, bestAlt: null })
  }))

it('counts physical rows on the two handoff stacks, ignoring staves that can fade', () => {
  const blocks = [{ startStaff: 0, endStaff: 1 }, { startStaff: 2, endStaff: 2 },
    { startStaff: 3, endStaff: 3 }, { startStaff: 4, endStaff: 4 }] as unknown as PresentationPlan['blocks']
  const move = { kind: 'move', outgoing: [0, 3], retained: [1], incoming: [2] } as unknown as PlannedTransition
  const exchange = {
    ...move, exchange: { before: { resolvedBlocks: [0, 1] }, after: { resolvedBlocks: [1, 2] } },
  } as PlannedTransition
  expect(instantExchangeRows(blocks, exchange)).toBe(3)
  expect(instantExchangeRows(blocks, move)).toBe(0)
  expect(instantExchangeRows(blocks, { ...move, kind: 'fade-cut' })).toBe(0)
  expect(instantExchangeRows(blocks, { ...move, kind: 'cut' })).toBeNull()
})
