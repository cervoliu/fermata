// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import type { AlignmentPoint, DirectionFile, MeterSpec } from '../core/types'
import { buildContinuousScoreProjection } from '../plugins/score-verovio/continuousScoreProjection'
import {
  buildDefaultMeasureInkTable,
  createPlacementSolver,
  DIRECTED_MAX_STAFF_PX,
  type MeasureInkTable,
} from '../plugins/score-verovio/placementSolver'
import {
  allocateBlockInkProfiles,
  buildCoarseBlockProjections,
  buildSyntheticSceneInkGeometry,
  stampBlockInkRange,
  type SceneInkGeometry,
} from '../plugins/score-verovio/staffInkProfiles'
import {
  buildOccurrencePassageModel,
  extractScoreRosterFromXml,
} from '../plugins/score-verovio/occurrencePassageModel'
import { planDirectedPresentation } from '../plugins/score-verovio/directorPlanner'
import {
  compileShotTransition,
  samplePresentationPlan,
  TRANSITION_MOVE_MIN_SEC,
} from '../plugins/score-verovio/trajectorySampler'
import {
  applyCondensationToMeasure,
  attachCrossMeasureBarlineTextGaps,
  indexMeasureCondenseBinding,
} from '../plugins/score-verovio/staffSceneBindings'
import { createStaffGutterController, type StaffGeom } from '../plugins/score-verovio/staffGutter'
import type { MeasureGeom } from '../plugins/score-verovio/scrollCamera'

interface PartDef {
  id: string
  name: string
  sounds?: string[]
  barBuilder: (m: number) => string
}

function buildXml(totalBars: number, parts: readonly PartDef[]): string {
  const partList = parts
    .map((p) => {
      const insts = (p.sounds ?? [])
        .map(
          (snd, idx) =>
            `<score-instrument id="${p.id}-I${idx + 1}"><instrument-name>${p.name}</instrument-name><instrument-sound>${snd}</instrument-sound></score-instrument>`
        )
        .join('')
      return `    <score-part id="${p.id}"><part-name>${p.name}</part-name>${insts}</score-part>`
    })
    .join('\n')

  const partsXml = parts
    .map((p) => {
      const measures: string[] = []
      for (let m = 1; m <= totalBars; m++) {
        const attrs =
          m === 1
            ? '<attributes><divisions>4</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>'
            : ''
        measures.push(`    <measure number="${m}">${attrs}${p.barBuilder(m)}</measure>`)
      }
      return `  <part id="${p.id}">\n${measures.join('\n')}\n  </part>`
    })
    .join('\n')

  return `<?xml version="1.0" encoding="UTF-8"?>\n<score-partwise version="3.1">\n  <part-list>\n${partList}\n  </part-list>\n${partsXml}\n</score-partwise>`
}

const note = (step: string, oct: number, dur = 16) =>
  `<note><pitch><step>${step}</step><octave>${oct}</octave></pitch><duration>${dur}</duration></note>`
const rest = (dur = 16) => `<note><rest/><duration>${dur}</duration></note>`

function makeStaves(labels: readonly string[], gap = 1500): StaffGeom[] {
  return labels.map((label, idx) => {
    const topY = 1000 + idx * (720 + gap)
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

function makeMeasures(count: number, barW = 4000): MeasureGeom[] {
  return Array.from({ length: count }, (_, seq) => ({
    mNum: seq + 1,
    printedLabel: String(seq + 1),
    svgId: `m-${seq + 1}`,
    left: seq * barW,
    contentLeft: seq * barW + 200,
    right: (seq + 1) * barW,
    inkLeft: seq * barW - 200,
    inkRight: (seq + 1) * barW + 200,
  }))
}

function linearAlign(totalBars: number, secPerBar: number): AlignmentPoint[] {
  return Array.from({ length: totalBars + 1 }, (_, m) => ({
    tick: m * 1920,
    timeSec: m * secPerBar,
  }))
}

describe('Adaptive condensation v4 (tofucurd + Fermata synthesis)', () => {
  it('Matching-X horizontal profiles avoid false collision charges for horizontally disjoint extremes', () => {
    const staffGeoms = makeStaves(['Violin 1', 'Viola'])
    const measureGeoms = makeMeasures(4, 4000)
    const roster = extractScoreRosterFromXml('', staffGeoms)
    const coarse: MeasureInkTable = {
      measureCount: 4,
      staffCount: 2,
      topPad: new Float32Array(8),
      bottomPad: new Float32Array(8),
      topPinnedHeight: new Float32Array(4),
    }
    // Coarse table sees 700-unit excursions in bar 1 for both staves
    coarse.bottomPad[0 * 2 + 0] = 700
    coarse.topPad[0 * 2 + 1] = 700

    const buildFineGeo = (sameX: boolean): SceneInkGeometry => {
      const { blockTopPad, blockBotPad, blockSpanH } = buildCoarseBlockProjections(
        staffGeoms,
        roster.blocks,
        coarse
      )
      const { xOrigin, binWidth, binCount, profiles } = allocateBlockInkProfiles(
        roster.blocks,
        measureGeoms,
        720
      )
      // Upper staff low note near left of bar 1 (x = 400..700)
      stampBlockInkRange(
        profiles[0],
        staffGeoms[0].topY,
        staffGeoms[0].bottomY,
        staffGeoms[0].topY,
        staffGeoms[0].bottomY + 700,
        400,
        700
      )
      // Lower staff high note either at SAME X (400..700) or DISJOINT X (3200..3500)
      const loX = sameX ? 400 : 3200
      const hiX = sameX ? 700 : 3500
      stampBlockInkRange(
        profiles[1],
        staffGeoms[1].topY,
        staffGeoms[1].bottomY,
        staffGeoms[1].topY - 700,
        staffGeoms[1].bottomY,
        loX,
        hiX
      )
      return {
        generation: 1,
        staffCount: 2,
        blockCount: 2,
        measureCount: 4,
        coarse,
        xOrigin,
        binWidth,
        binCount,
        profiles,
        dependencies: [],
        familyByBlock: [null, null],
        blockTopPad,
        blockBotPad,
        blockSpanH,
      }
    }

    const common = {
      staffGeoms,
      blocks: roster.blocks,
      measureGeoms,
      inkTable: coarse,
      medianStaffHeight: 720,
      origWorldTopY: 400,
      origWorldBottomY: staffGeoms[1].bottomY + 800,
      hostW: 1920,
      hostH: 700,
      gutterWidth: 180,
      topPadPx: 8,
      bottomPadPx: 12,
      openingHeaderUnits: 200,
    }

    const disjointSolver = createPlacementSolver({ ...common, inkGeometry: buildFineGeo(false) })
    const sameXSolver = createPlacementSolver({ ...common, inkGeometry: buildFineGeo(true) })

    const disjointGap = disjointSolver.measurePairGapForWorldWindow(0, 1, [0, 4000])
    const sameXGap = sameXSolver.measurePairGapForWorldWindow(0, 1, [0, 4000])

    // Same-X requires 700 + 700 + 160 = 1560; Disjoint-X requires only 700 + 0 + 160 = 860!
    expect(sameXGap).toBe(1560)
    expect(disjointGap).toBe(860)
    expect(disjointSolver.measureBlocksHeight(0, 1, [0, 1])).toBeLessThan(
      sameXSolver.measureBlocksHeight(0, 1, [0, 1])
    )
  })

  it('Local cross-staff dependency closure spans affected bars without locking distant passages', () => {
    const staffGeoms = makeStaves(['Flute', 'Oboe', 'Violin 1'], 1800)
    const measureGeoms = makeMeasures(12, 4000)
    const roster = extractScoreRosterFromXml('', staffGeoms)
    const coarse = buildDefaultMeasureInkTable(staffGeoms, 12)
    // Cross-staff slur connects block 0 (Flute) and block 1 (Oboe) ONLY in measure 2 (x = 4000..8000)
    const inkGeometry = buildSyntheticSceneInkGeometry({
      staffGeoms,
      blocks: roster.blocks,
      measureGeoms,
      coarse,
      medianStaffHeight: 720,
      dependencies: [{ firstBlock: 0, lastBlock: 1, xLeft: 4200, xRight: 7600, kind: 'slur' }],
    })

    const solver = createPlacementSolver({
      staffGeoms,
      blocks: roster.blocks,
      measureGeoms,
      inkTable: coarse,
      inkGeometry,
      medianStaffHeight: 720,
      origWorldTopY: 400,
      origWorldBottomY: staffGeoms[2].bottomY + 800,
      hostW: 1920,
      hostH: 700,
      gutterWidth: 180,
      topPadPx: 8,
      bottomPadPx: 12,
      openingHeaderUnits: 200,
    })

    // Selecting only block 0 near measure 2 MUST pull in block 1 and preserve native Y displacement
    const nearFit = solver.fit(1, 1, [0], { targetStaffPx: 34 })
    expect(nearFit).not.toBeNull()
    expect(nearFit!.blocks).toEqual([0, 1])
    const nativeDelta = staffGeoms[1].topY - staffGeoms[0].topY
    const placedDelta =
      staffGeoms[1].topY + nearFit!.layout.deltaY[1] - (staffGeoms[0].topY + nearFit!.layout.deltaY[0])
    expect(Math.abs(placedDelta - nativeDelta)).toBeLessThan(1)

    // Distant passage (measures 9..11) selecting only block 0 stays completely unconstrained!
    const farFit = solver.fit(9, 11, [0], { targetStaffPx: 34 })
    expect(farFit).not.toBeNull()
    expect(farFit!.blocks).toEqual([0])
  })

  it('Extracts unambiguous instrument-sound families, adds subtle family breaks, and returns sparse breathing room', () => {
    const xml = buildXml(4, [
      { id: 'P1', name: 'Flute', sounds: ['wind.flutes.flute'], barBuilder: () => note('C', 5) },
      { id: 'P2', name: 'Oboe', sounds: ['wind.reed.oboe'], barBuilder: () => note('A', 4) },
      { id: 'P3', name: 'Violin 1', sounds: ['strings.violin'], barBuilder: () => note('E', 5) },
      {
        id: 'P4',
        name: 'Doubling Player',
        sounds: ['wind.reed.clarinet', 'brass.trumpet'],
        barBuilder: () => note('G', 4),
      },
    ])
    const staffGeoms = makeStaves(['Flute', 'Oboe', 'Violin 1', 'Doubling Player'])
    const roster = extractScoreRosterFromXml(xml, staffGeoms)

    expect(roster.familyByBlock).toEqual(['wind', 'wind', 'strings', null])

    const measureGeoms = makeMeasures(4)
    const coarse = buildDefaultMeasureInkTable(staffGeoms, 4)
    const solver = createPlacementSolver({
      staffGeoms,
      blocks: roster.blocks,
      measureGeoms,
      inkTable: coarse,
      familyByBlock: roster.familyByBlock,
      medianStaffHeight: 720,
      origWorldTopY: 400,
      origWorldBottomY: staffGeoms[3].bottomY + 800,
      hostW: 1920,
      hostH: 760,
      gutterWidth: 180,
      topPadPx: 8,
      bottomPadPx: 12,
      openingHeaderUnits: 200,
    })

    // 3 staves (Flute [wind], Oboe [wind], Violin 1 [strings]): gap(Oboe, Violin) > gap(Flute, Oboe)
    const p3 = solver.fit(0, 3, [0, 1, 2], { targetStaffPx: DIRECTED_MAX_STAFF_PX })
    expect(p3).not.toBeNull()
    expect(p3!.staffPx).toBeCloseTo(DIRECTED_MAX_STAFF_PX, 1)
    const gapSameFamily =
      staffGeoms[1].topY + p3!.layout.deltaY[1] - (staffGeoms[0].bottomY + p3!.layout.deltaY[0])
    const gapDiffFamily =
      staffGeoms[2].topY + p3!.layout.deltaY[2] - (staffGeoms[1].bottomY + p3!.layout.deltaY[1])
    expect(gapDiffFamily).toBeGreaterThan(gapSameFamily + 50)

    // Sparse 2-staff shot hitting 44px cap opens inter-staff gap generously beyond bare minimum
    const p2 = solver.fit(0, 3, [0, 2], { targetStaffPx: DIRECTED_MAX_STAFF_PX })
    expect(p2).not.toBeNull()
    expect(p2!.staffPx).toBeCloseTo(DIRECTED_MAX_STAFF_PX, 1)
    const sparseGap =
      staffGeoms[2].topY + p2!.layout.deltaY[2] - (staffGeoms[0].bottomY + p2!.layout.deltaY[0])
    const hardMinGap = solver.measurePairGapForWorldWindow(0, 2, p2!.worldWindow)
    expect(sparseGap).toBeGreaterThan(hardMinGap + 200)
  })

  it('Short-solo retention keeps a brief solo inside surrounding ensemble while preserving long solos', () => {
    const totalBars = 24
    const meter: MeterSpec = { numerator: 4, denominator: 4, totalMeasures: totalBars }
    // Bars 1..6: Tutti (4 parts); Bars 7..9 (6s @ 2s/bar): brief Flute solo; Bars 10..15: Tutti;
    // Bars 16..24 (18s): long Flute solo
    const xml = buildXml(totalBars, [
      { id: 'P1', name: 'Flute', barBuilder: () => note('G', 5) },
      { id: 'P2', name: 'Oboe', barBuilder: (m) => (m <= 6 || (m >= 10 && m <= 15) ? note('E', 5) : rest()) },
      { id: 'P3', name: 'Violin 1', barBuilder: (m) => (m <= 6 || (m >= 10 && m <= 15) ? note('C', 5) : rest()) },
      { id: 'P4', name: 'Violoncello', barBuilder: (m) => (m <= 6 || (m >= 10 && m <= 15) ? note('C', 3) : rest()) },
    ])
    const staffGeoms = makeStaves(['Flute', 'Oboe', 'Violin 1', 'Violoncello'])
    const measureGeoms = makeMeasures(totalBars)
    const inkTable = buildDefaultMeasureInkTable(staffGeoms, totalBars)
    const projection = buildContinuousScoreProjection({ musicXml: xml, meter })
    const model = buildOccurrencePassageModel({
      projection,
      staffGeoms,
      measureGeoms,
      inkTable,
      alignment: linearAlign(totalBars, 2), // 2s/bar -> bars 7..9 = 6s (< 3.2 + 4.5 = 7.7s)
      durationSec: totalBars * 2,
      globalDelayMs: 0,
      meter,
    })
    const solver = createPlacementSolver({
      staffGeoms,
      blocks: model.roster.blocks,
      measureGeoms,
      inkTable,
      medianStaffHeight: 720,
      origWorldTopY: 400,
      origWorldBottomY: staffGeoms[3].bottomY + 800,
      hostW: 1920,
      hostH: 700,
      gutterWidth: 180,
      topPadPx: 8,
      bottomPadPx: 12,
      openingHeaderUnits: 200,
    })

    const plan = planDirectedPresentation({
      model,
      solver,
      meter,
      hostW: 1920,
      hostH: 700,
      topPadPx: 8,
      bottomPadPx: 12,
      origWorldTopY: 400,
      origWorldBottomY: staffGeoms[3].bottomY + 800,
      form: [
        { id: 'f1', label: 'A', mStart: 1, mEnd: 6, color: '#287D9F' },
        { id: 'f2', label: 'Brief Solo', mStart: 7, mEnd: 9, color: '#C94732' },
        { id: 'f3', label: 'Return', mStart: 10, mEnd: 15, color: '#287D9F' },
        { id: 'f4', label: 'Long Solo', mStart: 16, mEnd: 24, color: '#27835D' },
      ],
    })

    // During brief solo (m.8 -> t = 15s), surrounding ensemble is retained (> 1 visible staff)
    const briefSoloFrame = samplePresentationPlan(plan, 15)
    const briefVisibleCount = Array.from(briefSoloFrame.layout.visible).reduce((a, b) => a + b, 0)
    expect(briefVisibleCount).toBeGreaterThan(1)

    // During long solo (m.20 -> t = 39s), Flute gets its own focused 1-staff closeup
    const longSoloFrame = samplePresentationPlan(plan, 39)
    expect(Array.from(longSoloFrame.layout.visible)).toEqual([1, 0, 0, 0])
  })

  it('Pure condensation protects outgoing release and perspective-weighted Phase 2 stays collision-free at 60fps', () => {
    const totalBars = 8
    const meter: MeterSpec = { numerator: 4, denominator: 4, totalMeasures: totalBars }
    // Bars 1..4: all 4 staves sustain right to barline (t = 12s); Bars 5..8: only Violin 1 + Cello play
    const xml = buildXml(totalBars, [
      { id: 'P1', name: 'Flute', barBuilder: (m) => (m <= 4 ? note('G', 5, 16) : rest()) },
      { id: 'P2', name: 'Oboe', barBuilder: (m) => (m <= 4 ? note('E', 5, 16) : rest()) },
      { id: 'P3', name: 'Violin 1', barBuilder: () => note('C', 5, 16) },
      { id: 'P4', name: 'Violoncello', barBuilder: () => note('C', 3, 16) },
    ])
    const staffGeoms = makeStaves(['Flute', 'Oboe', 'Violin 1', 'Violoncello'])
    const measureGeoms = makeMeasures(totalBars)
    const inkTable = buildDefaultMeasureInkTable(staffGeoms, totalBars)
    const projection = buildContinuousScoreProjection({ musicXml: xml, meter })
    const model = buildOccurrencePassageModel({
      projection,
      staffGeoms,
      measureGeoms,
      inkTable,
      alignment: linearAlign(totalBars, 3), // 3s/bar -> bar 5 starts at 12s
      durationSec: 24,
      globalDelayMs: 0,
      meter,
      rosterHash: 'aaaa1111bbbb2222',
    })
    const solver = createPlacementSolver({
      staffGeoms,
      blocks: model.roster.blocks,
      measureGeoms,
      inkTable,
      medianStaffHeight: 720,
      origWorldTopY: 400,
      origWorldBottomY: staffGeoms[3].bottomY + 800,
      hostW: 1920,
      hostH: 700,
      gutterWidth: 180,
      topPadPx: 8,
      bottomPadPx: 12,
      openingHeaderUnits: 200,
    })

    const dir: DirectionFile = {
      schemaVersion: 2,
      staffRosterHash: 'aaaa1111bbbb2222',
      shots: [
        { id: 'tutti', start: { m: 1 }, end: { m: 5 }, primary: ['P1', 'P2', 'P3', 'P4'], fill: 'none' },
        { id: 'strings', start: { m: 5 }, end: { m: 9 }, primary: ['P3', 'P4'], fill: 'none' },
      ],
    }
    const plan = planDirectedPresentation({
      model,
      solver,
      meter,
      hostW: 1920,
      hostH: 700,
      topPadPx: 8,
      bottomPadPx: 12,
      origWorldTopY: 400,
      origWorldBottomY: staffGeoms[3].bottomY + 800,
      direction: dir,
    })

    const tr = plan.shots[1].transition
    expect(tr.kind).toBe('move')
    expect(tr.endSec - tr.startSec).toBeGreaterThanOrEqual(TRANSITION_MOVE_MIN_SEC - 0.01)
    // Pure condensation MUST NOT fade out departing Flute/Oboe before their release at t = 12s!
    expect(tr.startSec).toBeGreaterThanOrEqual(11.99)
    const beforeBarline = samplePresentationPlan(plan, 11.8)
    expect(beforeBarline.layout.opacity[0]).toBe(1)
    expect(beforeBarline.layout.opacity[1]).toBe(1)

    // Verify 60fps collision-free separation between retained Violin 1 (2) & Cello (3) across entire glide
    const minReqGap = solver.measurePairGapForWorldWindow(2, 3, plan.shots[1].placement.worldWindow)
    for (let t = tr.startSec; t <= tr.endSec; t += 1 / 60) {
      const f = samplePresentationPlan(plan, t)
      const bot2 = (staffGeoms[2].bottomY + f.layout.deltaY[2]) * f.scale + f.offsetY
      const top3 = (staffGeoms[3].topY + f.layout.deltaY[3]) * f.scale + f.offsetY
      expect(top3 - bot2).toBeGreaterThanOrEqual(minReqGap * f.scale - 0.5)
    }
  })

  it('Disjoint shots use soft fade-cut ONLY at genuine silent boundaries', () => {
    const totalBars = 8
    const meter: MeterSpec = { numerator: 4, denominator: 4, totalMeasures: totalBars }
    // Bar 4 is a full rest, bar 5 begins with half-bar rest -> genuine silent boundary at t = 12s
    const xml = buildXml(totalBars, [
      { id: 'P1', name: 'Flute', barBuilder: (m) => (m <= 3 ? note('C', 5, 16) : rest()) },
      { id: 'P2', name: 'Violin 1', barBuilder: (m) => (m === 5 ? rest(8) + note('E', 5, 8) : m >= 6 ? note('E', 5, 16) : rest()) },
    ])
    const staffGeoms = makeStaves(['Flute', 'Violin 1'])
    const measureGeoms = makeMeasures(totalBars)
    const inkTable = buildDefaultMeasureInkTable(staffGeoms, totalBars)
    const projection = buildContinuousScoreProjection({ musicXml: xml, meter })
    const model = buildOccurrencePassageModel({
      projection,
      staffGeoms,
      measureGeoms,
      inkTable,
      alignment: linearAlign(totalBars, 3),
      durationSec: 24,
      globalDelayMs: 0,
      meter,
      rosterHash: 'cccc3333dddd4444',
    })
    const solver = createPlacementSolver({
      staffGeoms,
      blocks: model.roster.blocks,
      measureGeoms,
      inkTable,
      medianStaffHeight: 720,
      origWorldTopY: 400,
      origWorldBottomY: staffGeoms[1].bottomY + 800,
      hostW: 1920,
      hostH: 700,
      gutterWidth: 180,
      topPadPx: 8,
      bottomPadPx: 12,
      openingHeaderUnits: 200,
    })

    const dir: DirectionFile = {
      schemaVersion: 2,
      staffRosterHash: 'cccc3333dddd4444',
      shots: [
        { id: 'flute', start: { m: 1 }, end: { m: 5 }, primary: ['P1'], fill: 'none' },
        { id: 'violin', start: { m: 5 }, end: { m: 9 }, primary: ['P2'], fill: 'none' },
      ],
    }
    const plan = planDirectedPresentation({
      model,
      solver,
      meter,
      hostW: 1920,
      hostH: 700,
      topPadPx: 8,
      bottomPadPx: 12,
      origWorldTopY: 400,
      origWorldBottomY: staffGeoms[1].bottomY + 800,
      direction: dir,
    })
    expect(plan.shots[1].transition.kind).toBe('fade-cut')
  })

  it('softens only the bridges between staves, including fragments around text', () => {
    const staves = makeStaves(['Violin 1', 'Violin 2'], 1600)
    const measure = document.createElementNS('http://www.w3.org/2000/svg', 'g')
    measure.innerHTML = `<g class="barLine">
      <path d="M2000 1000 L2000 1720"/>
      <path d="M2000 1720 L2000 3320"/>
      <path d="M2000 3320 L2000 4040"/>
      <path d="M4000 1720 L4000 2100"/>
      <path d="M4000 3000 L4000 3320"/>
    </g>`
    const binding = indexMeasureCondenseBinding(
      measure, staves, new Map(), new Map(), (_, x, y) => ({ x, y }), () => null
    )
    const paths = Array.from(measure.querySelectorAll('path'))
    expect(paths.map(p => p.getAttribute('stroke-opacity'))).toEqual([null, '0.3', null, '0.3', '0.3'])
    applyCondensationToMeasure(binding, {
      deltaY: new Float32Array([0, -200]),
      opacity: new Float32Array([0.5, 0.5]),
      visible: new Uint8Array([1, 1]),
      topAnchorDeltaY: 0,
      worldTopY: 400,
      worldBottomY: 4240,
      inkWorldTopY: 400,
      inkWorldBottomY: 4240,
      isIdentity: false,
    }, 1)
    expect(Number(paths[1].style.opacity)).toBe(0.5)
    expect(paths[1].getAttribute('stroke-opacity')).toBe('0.3')
    expect(paths[1].getAttribute('d')).toBe('M2000.0 1720.0 L2000.0 3120.0')
  })

  it('Splits inter-staff vertical barline cleanly around intersecting expression text without cutting staff lines', () => {
    const svgNs = 'http://www.w3.org/2000/svg'
    const staffGeoms = makeStaves(['Violin 1', 'Violin 2'], 1600)
    const mEl = document.createElementNS(svgNs, 'g')
    for (let s = 0; s < 2; s++) {
      const st = document.createElementNS(svgNs, 'g')
      st.setAttribute('class', 'staff')
      st.setAttribute('data-n', String(s + 1))
      mEl.appendChild(st)
    }

    // Expression text "p dolce" sitting right in the gap between staff 0 and staff 1, crossing barline x = 2000
    const dirEl = document.createElementNS(svgNs, 'g')
    dirEl.setAttribute('class', 'dir')
    dirEl.setAttribute('data-staff', '1')
    const txt = document.createElementNS(svgNs, 'text')
    txt.textContent = 'p dolce'
    dirEl.appendChild(txt)
    mEl.appendChild(dirEl)

    const blG = document.createElementNS(svgNs, 'g')
    blG.setAttribute('class', 'barLine')
    const blPath = document.createElementNS(svgNs, 'path')
    blPath.setAttribute('d', `M2000 ${staffGeoms[0].topY} L2000 ${staffGeoms[1].bottomY}`)
    blG.appendChild(blPath)
    mEl.appendChild(blG)

    const gapMidY = (staffGeoms[0].bottomY + staffGeoms[1].topY) * 0.5
    const idPt = (_el: Element, x: number, y: number) => ({ x, y })
    const bbox = (el: SVGGraphicsElement) =>
      el === dirEl
        ? { left: 1800, right: 2400, top: gapMidY - 120, bottom: gapMidY + 120, centerY: gapMidY }
        : null

    const binding = indexMeasureCondenseBinding(mEl, staffGeoms, new Map(), new Map(), idPt, bbox)
    expect(binding.barLineSegments[0].textGaps?.length).toBe(1)

    applyCondensationToMeasure(
      binding,
      {
        deltaY: new Float32Array([0, 0]),
        opacity: new Float32Array([1, 1]),
        visible: new Uint8Array([1, 1]),
        topAnchorDeltaY: 0,
        worldTopY: 400,
        worldBottomY: staffGeoms[1].bottomY + 400,
        inkWorldTopY: 400,
        inkWorldBottomY: staffGeoms[1].bottomY + 400,
        isIdentity: false,
      },
      1
    )

    const d = blPath.getAttribute('d') ?? ''
    const segments = d.match(/M[\d.]+ [\d.]+ L[\d.]+ [\d.]+/g) ?? []
    // Must split into 2 vertical subpaths leaving an unobstructed gap around "p dolce"!
    expect(segments.length).toBe(2)
    const seg1Bot = Number.parseFloat(segments[0].split(' ').at(-1)!)
    const seg2Top = Number.parseFloat(segments[1].split(' ')[1])
    expect(seg1Bot).toBeLessThan(gapMidY - 100)
    expect(seg2Top).toBeGreaterThan(gapMidY + 100)
  })

  describe('cross-staff slurs during legato exchanges', () => {
    const meter: MeterSpec = { numerator: 4, denominator: 4, totalMeasures: 12 }
    const names = ['Flute', 'Oboe', 'Horn', 'Violin', 'Viola', 'Cello']
    const staffGeoms = makeStaves(names, 400)
    const measureGeoms = makeMeasures(12)
    const inkTable = buildDefaultMeasureInkTable(staffGeoms, 12)
    const musicXml = buildXml(12, names.map((name, i) => ({
      id: 'P' + (i + 1), name, barBuilder: () => note('C', 5),
    })))
    const rosterHash = 'eeee5555ffff6666'
    const model = buildOccurrencePassageModel({
      projection: buildContinuousScoreProjection({ musicXml, meter }),
      staffGeoms, measureGeoms, inkTable, meter, rosterHash,
      alignment: linearAlign(12, 3), durationSec: 36, globalDelayMs: 0,
    })
    const viewport = {
      hostW: 1920, hostH: 390, topPadPx: 8, bottomPadPx: 12,
      origWorldTopY: 400, origWorldBottomY: staffGeoms[5].bottomY + 800,
    }
    const geometry = { staffGeoms, measureGeoms, blocks: model.roster.blocks, medianStaffHeight: 720 }
    const withSlurs = (...links: [number, number][]) => createPlacementSolver({
      ...viewport, ...geometry, inkTable, gutterWidth: 180, openingHeaderUnits: 200,
      inkGeometry: buildSyntheticSceneInkGeometry({
        ...geometry, coarse: inkTable,
        dependencies: links.map(([firstBlock, lastBlock]) => ({
          firstBlock, lastBlock, xLeft: 0, xRight: 48000, kind: 'slur',
        })),
      }),
    })
    const solver = withSlurs([0, 1])
    const plan = planDirectedPresentation({
      ...viewport, model, solver, meter,
      direction: {
        schemaVersion: 2, staffRosterHash: rosterHash,
        shots: [
          { id: 'a', start: { m: 1 }, end: { m: 5 }, primary: ['P1', 'P2', 'P3'] },
          { id: 'b', start: { m: 5 }, end: { m: 9 }, primary: ['P1', 'P2', 'P4', 'P5', 'P6'] },
          { id: 'c', start: { m: 9 }, end: { m: 13 }, primary: ['P1', 'P2', 'P3', 'P4'] },
        ],
      },
    })

    function checkSlur(frame: ReturnType<typeof samplePresentationPlan>, i: number) {
      const { layout, scale, offsetY } = frame
      const y = (j: number) => (staffGeoms[j].topY + layout.deltaY[j]) * scale + offsetY
      expect(layout.opacity[i]).toBe(1)
      expect(layout.opacity[i + 1]).toBe(1)
      expect(y(i + 1) - y(i)).toBeCloseTo((staffGeoms[i + 1].topY - staffGeoms[i].topY) * scale, 3)
    }

    it('keeps exact native spacing at 60fps across expansion and contraction', () => {
      expect(plan.shots).toHaveLength(3)
      for (const shot of plan.shots.slice(1)) {
        const tr = shot.transition
        expect(tr.kind).toBe('move')
        expect(tr.exchangeSec).toBe(shot.startSec)
        expect(tr.exchange?.before.rigidGapFlags[0]).toBe(true)
        expect(tr.exchange?.after.rigidGapFlags[0]).toBe(true)
        for (let k = -90; k <= 90; k++) checkSlur(samplePresentationPlan(plan, shot.startSec + k / 60), 0)
      }
    })

    // Exercise the transition compiler with different dependency closures
    // on the two sides. Both layouts are real placement-solver outputs.
    function exchange(left: typeof solver, before: number[], right: typeof solver, after: number[]) {
      const first = { ...plan.shots[0], placement: left.fit(0, 3, before)! }
      const second = right.fit(4, 7, after)!
      const outgoing = before.find(id => !after.includes(id))!
      const transition = compileShotTransition(
        first, second, 12, 24, 'auto', { earliestOutgoingFadeSec: 12 },
        plan.blocks, staffGeoms, () => ({
          top: viewport.topPadPx, bottom: viewport.hostH - viewport.bottomPadPx,
          stack: ids => (ids.includes(outgoing) ? left : right).exchangeStack(ids, [0, 48000]),
        })
      )
      return { ...plan, shots: [first, { ...plan.shots[1], placement: second, transition }] }
    }

    it.each([
      { at: 'first', freeIds: [0, 3, 4, 5] },
      { at: 'last', freeIds: [2, 3, 4, 5] },
      { at: 'none', freeIds: [3, 4, 5] },
    ])('moves a chain as a unit in both directions (shared member: $at)', ({ freeIds }) => {
      const chain = withSlurs([0, 1], [1, 2])
      const free = withSlurs()
      const a = [0, 1, 2, 5]
      const b = freeIds
      for (const [i, p] of [exchange(chain, a, free, b), exchange(free, b, chain, a)].entries()) {
        const tr = p.shots[1].transition
        expect(tr.kind).toBe('move')
        expect(tr.exchangeSec).toBe(12)
        expect(tr.retained).toEqual(a.filter(id => b.includes(id)))
        for (const id of tr.retained) {
          expect(tr.exchange!.before.positions[id]).toBeCloseTo(tr.exchange!.after.positions[id], 4)
        }
        for (let k = 0; k <= 90; k++) {
          const frame = samplePresentationPlan(p, i === 0 ? 12 - k / 60 - 1e-6 : 12 + k / 60)
          checkSlur(frame, 0)
          checkSlur(frame, 1)
        }
      }
    })

    it('cuts exactly at the beat when a hard gap cannot fit the opposite rigid distance', () => {
      const free = withSlurs()
      const gap = staffGeoms[1].topY - staffGeoms[0].bottomY
      expect(free.measurePairGapForWorldWindow(0, 1, [0, 48000])).toBeGreaterThan(gap)
      const p = exchange(solver, [0, 1, 2], free, [0, 1, 3])
      const tr = p.shots[1].transition
      expect(tr.kind).toBe('cut')
      expect(tr.startSec).toBe(12)
      const before = samplePresentationPlan(p, 12 - 1e-6)
      checkSlur(before, 0)
      expect(Array.from(before.layout.visible)).toEqual([1, 1, 1, 0, 0, 0])
      expect(Array.from(samplePresentationPlan(p, 12).layout.visible)).toEqual([1, 1, 0, 1, 0, 0])
    })
  })

  it.each([210, 700])('keeps sounding inner staves readable through a tight exchange at %ipx', (hostH) => {
    const meter: MeterSpec = { numerator: 4, denominator: 4, totalMeasures: 8 }
    const names = ['Horn', 'Flute', 'Oboe', 'Violin 1', 'Viola', 'Cello']
    const staffGeoms = makeStaves(names)
    const measureGeoms = makeMeasures(8)
    const inkTable = buildDefaultMeasureInkTable(staffGeoms, 8)
    const musicXml = buildXml(8, names.map((name, i) => ({
      id: 'P' + (i + 1), name,
      barBuilder: (m: number) => {
        // Viola releases a bar early. Cello enters a bar late.
        if ((i === 0 && m < 5) || (i === 2 && m >= 5) || (i === 4 && m >= 4) || (i === 5 && m <= 5)) return rest()
        return note('C', 5, 16)
      },
    })))
    const rosterHash = 'eeee5555ffff6666'
    const model = buildOccurrencePassageModel({
      projection: buildContinuousScoreProjection({ musicXml, meter }),
      staffGeoms, measureGeoms, inkTable, meter, rosterHash,
      alignment: linearAlign(8, 3), durationSec: 24, globalDelayMs: 0,
    })
    const viewport = {
      hostW: 1920, hostH, topPadPx: 8, bottomPadPx: 12,
      origWorldTopY: 400, origWorldBottomY: staffGeoms[5].bottomY + 800,
    }
    const solver = createPlacementSolver({
      ...viewport, staffGeoms, measureGeoms, inkTable, blocks: model.roster.blocks,
      medianStaffHeight: 720, gutterWidth: 180, openingHeaderUnits: 200,
    })
    const plan = planDirectedPresentation({
      ...viewport, model, solver, meter,
      direction: {
        schemaVersion: 2, staffRosterHash: rosterHash,
        shots: [
          { id: 'oboe', start: { m: 1 }, end: { m: 5 }, primary: ['P2', 'P3', 'P4', 'P5'], fill: 'none' },
          { id: 'horn', start: { m: 5 }, end: { m: 9 }, primary: ['P1', 'P2', 'P4', 'P6'], fill: 'none' },
        ],
      },
    })
    expect(plan.shots).toHaveLength(2)
    const exchange = plan.shots[1].transition
    expect(exchange.exchangeSec).toBe(12)
    expect(exchange.exchange?.before.resolvedBlocks).toEqual([1, 2, 3])
    expect(exchange.exchange?.after.resolvedBlocks).toEqual([0, 1, 3])
    expect(samplePresentationPlan(plan, 11.99).layout.opacity[4]).toBe(0)
    expect(samplePresentationPlan(plan, 12).layout.opacity[5]).toBe(0)
    expect(samplePresentationPlan(plan, 13.5).layout.opacity[5]).toBe(1)
    const minScale = Math.min(...plan.shots.map(s => s.placement.scale))
    for (let k = -90; k <= 90; k++) {
      const frame = samplePresentationPlan(plan, 12 + k / 60)
      expect(frame.scale).toBeGreaterThanOrEqual(minScale - 1e-6)
      expect(Array.from(frame.layout.opacity.slice(0, 4))).toEqual(k < 0 ? [0, 1, 1, 1] : [1, 1, 0, 1])
      let bottom = 0
      for (const j of plan.shots[k < 0 ? 0 : 1].placement.blocks) {
        if (!frame.layout.visible[j]) continue
        const y = (staffGeoms[j].topY + frame.layout.deltaY[j]) * frame.scale + frame.offsetY
        expect(y).toBeGreaterThanOrEqual(bottom)
        bottom = y + staffGeoms[j].height * frame.scale
      }
      expect(bottom).toBeLessThanOrEqual(hostH)
    }
  })

  it('Codex regression guards: legato mixed exchange, mid-measure beats, exact rigid native gap, cross-measure & grazing barline text, and gutter reveal/overlap', () => {
    const totalBars = 8
    const meter: MeterSpec = { numerator: 4, denominator: 4, totalMeasures: totalBars }
    // Tight legato mixed exchange [0,2] -> [0,1] at bar 5 (t = 12s): outgoing P3 sustains to t=12s, incoming P2 attacks at t=12s
    const xmlLegato = buildXml(totalBars, [
      { id: 'P1', name: 'Flute', barBuilder: () => note('G', 5, 16) },
      { id: 'P2', name: 'Oboe', barBuilder: (m) => (m >= 5 ? note('E', 5, 16) : rest()) },
      { id: 'P3', name: 'Violin 1', barBuilder: (m) => (m <= 4 ? note('C', 5, 16) : rest()) },
    ])
    const staves3 = makeStaves(['Flute', 'Oboe', 'Violin 1'], 400) // narrow native gap 400 < minBlockGap 540
    const measures8 = makeMeasures(totalBars)
    const ink3 = buildDefaultMeasureInkTable(staves3, totalBars)
    const projLegato = buildContinuousScoreProjection({ musicXml: xmlLegato, meter })
    const modelLegato = buildOccurrencePassageModel({
      projection: projLegato,
      staffGeoms: staves3,
      measureGeoms: measures8,
      inkTable: ink3,
      alignment: linearAlign(totalBars, 3),
      durationSec: 24,
      globalDelayMs: 0,
      meter,
      rosterHash: 'eeee5555ffff6666',
    })
    const solverNarrow = createPlacementSolver({
      staffGeoms: staves3,
      blocks: modelLegato.roster.blocks,
      measureGeoms: measures8,
      inkTable: ink3,
      inkGeometry: buildSyntheticSceneInkGeometry({
        staffGeoms: staves3,
        blocks: modelLegato.roster.blocks,
        measureGeoms: measures8,
        coarse: ink3,
        medianStaffHeight: 720,
        dependencies: [{ firstBlock: 0, lastBlock: 1, xLeft: 0, xRight: 4000, kind: 'slur' }],
      }),
      medianStaffHeight: 720,
      origWorldTopY: 400,
      origWorldBottomY: staves3[2].bottomY + 800,
      hostW: 1920,
      hostH: 700,
      gutterWidth: 180,
      topPadPx: 8,
      bottomPadPx: 12,
      openingHeaderUnits: 200,
    })

    // Exact rigid native separation (400, NOT inflated to minBlockGap 540)
    const depFit = solverNarrow.fit(0, 0, [0], { targetStaffPx: 34 })
    expect(depFit).not.toBeNull()
    expect(depFit!.blocks).toEqual([0, 1])
    expect(Math.abs(depFit!.layout.deltaY[1] - depFit!.layout.deltaY[0])).toBeLessThan(0.5)

    // Tight legato mixed exchange [0,2] -> [0,1] (on a clean solver without bar-1 dependency)
    const solverClean3 = createPlacementSolver({
      staffGeoms: staves3,
      blocks: modelLegato.roster.blocks,
      measureGeoms: measures8,
      inkTable: ink3,
      medianStaffHeight: 720,
      origWorldTopY: 400,
      origWorldBottomY: staves3[2].bottomY + 800,
      hostW: 1920,
      hostH: 700,
      gutterWidth: 180,
      topPadPx: 8,
      bottomPadPx: 12,
      openingHeaderUnits: 200,
    })
    const legatoPlan = planDirectedPresentation({
      model: modelLegato,
      solver: solverClean3,
      meter,
      hostW: 1920,
      hostH: 700,
      topPadPx: 8,
      bottomPadPx: 12,
      origWorldTopY: 400,
      origWorldBottomY: staves3[2].bottomY + 800,
      direction: {
        schemaVersion: 2,
        staffRosterHash: 'eeee5555ffff6666',
        shots: [
          { id: 's1', start: { m: 1 }, end: { m: 5 }, primary: ['P1', 'P3'], fill: 'none' },
          { id: 's2', start: { m: 5 }, end: { m: 9 }, primary: ['P1', 'P2'], fill: 'none' },
        ],
      },
    })
    // With no gap between release and attack, switch once without exposing a larger ensemble.
    expect(legatoPlan.shots.map(shot => shot.id)).toEqual(['s1', 's2'])
    const exchange = legatoPlan.shots[1].transition
    expect(exchange.kind).toBe('move')
    expect(exchange.exchangeSec).toBe(12)
    expect(exchange.startSec).toBeLessThan(12)
    expect(exchange.endSec).toBeGreaterThan(12)
    for (const t of [11, 11.98, 12, 12.02, 13]) {
      const frame = samplePresentationPlan(legatoPlan, t)
      const target = legatoPlan.shots[t < 12 ? 0 : 1].placement
      expect(frame.scale).toBe(target.scale)
      expect(frame.inTransition).toBe(Math.abs(t - 12) < 0.3)
      expect(Array.from(frame.layout.opacity)).toEqual(t < 12 ? [1, 0, 1] : [1, 1, 0])
    }

    // Reproduce a large focus change even when the solver anchors the only shared staff.
    const [first, second] = legatoPlan.shots
    const destination = { ...second.placement, offsetY: second.placement.offsetY + 120 }
    const transition = compileShotTransition(
      first, destination, 12, 24, 'auto', { earliestOutgoingFadeSec: 12 },
      legatoPlan.blocks, staves3, () => ({ top: 8, bottom: 688, stack: ids => solverClean3.exchangeStack(ids, first.placement.worldWindow) })
    )
    const shifted = {
      ...legatoPlan,
      shots: [first, { ...second, placement: destination, transition }],
    }
    const sharedY = (t: number) => {
      const frame = samplePresentationPlan(shifted, t)
      expect(frame.layout.opacity[0]).toBe(1)
      return (staves3[0].topY + frame.layout.deltaY[0]) * frame.scale + frame.offsetY
    }
    const from = sharedY(transition.startSec)
    const to = sharedY(transition.endSec)
    expect(to - from).toBeGreaterThan(100)
    let previous = from
    for (let i = 1; i <= 60; i++) {
      const y = sharedY(transition.startSec + (transition.endSec - transition.startSec) * i / 60)
      expect(y).toBeGreaterThanOrEqual(previous - 0.001)
      expect(y - previous).toBeLessThan((to - from) / 25)
      previous = y
    }
    expect(previous).toBeCloseTo(to)

    // Mid-measure authored condensation at m=5 beat 2 (t = 12.75s): departing P2 plays ONLY on beat 4
    // (which belongs to shot 2, NOT shot 1!) -> transition must start at 12.75s, NOT delayed to 15s!
    const xmlMidBar = buildXml(totalBars, [
      { id: 'P1', name: 'Flute', barBuilder: () => note('G', 5, 16) },
      {
        id: 'P2',
        name: 'Oboe',
        barBuilder: (m) => (m <= 4 ? note('E', 5, 16) : m === 5 ? rest(12) + note('E', 5, 4) : rest()),
      },
    ])
    const staves2 = makeStaves(['Flute', 'Oboe'])
    const ink2 = buildDefaultMeasureInkTable(staves2, totalBars)
    const projMid = buildContinuousScoreProjection({ musicXml: xmlMidBar, meter })
    const modelMid = buildOccurrencePassageModel({
      projection: projMid,
      staffGeoms: staves2,
      measureGeoms: measures8,
      inkTable: ink2,
      alignment: linearAlign(totalBars, 3),
      durationSec: 24,
      globalDelayMs: 0,
      meter,
      rosterHash: '777788889999aaaa',
    })
    const solver2 = createPlacementSolver({
      staffGeoms: staves2,
      blocks: modelMid.roster.blocks,
      measureGeoms: measures8,
      inkTable: ink2,
      medianStaffHeight: 720,
      origWorldTopY: 400,
      origWorldBottomY: staves2[1].bottomY + 800,
      hostW: 1920,
      hostH: 700,
      gutterWidth: 180,
      topPadPx: 8,
      bottomPadPx: 12,
      openingHeaderUnits: 200,
    })
    const midPlan = planDirectedPresentation({
      model: modelMid,
      solver: solver2,
      meter,
      hostW: 1920,
      hostH: 700,
      topPadPx: 8,
      bottomPadPx: 12,
      origWorldTopY: 400,
      origWorldBottomY: staves2[1].bottomY + 800,
      direction: {
        schemaVersion: 2,
        staffRosterHash: '777788889999aaaa',
        shots: [
          { id: 'both', start: { m: 1 }, end: { m: 5, beat: 2 }, primary: ['P1', 'P2'], fill: 'none' },
          { id: 'flute', start: { m: 5, beat: 2 }, end: { m: 9 }, primary: ['P1'], fill: 'none' },
        ],
      },
    })
    expect(midPlan.shots[1].transition.startSec).toBeLessThanOrEqual(12.8)

    // Cross-measure barline text-gap + padding grazing staff line still splits cleanly
    const svgNs = 'http://www.w3.org/2000/svg'
    const idPt = (_el: Element, x: number, y: number) => ({ x, y })
    const makeBarEl = (barX: number, withDir: boolean) => {
      const m = document.createElementNS(svgNs, 'g')
      for (let s = 0; s < 2; s++) {
        const st = document.createElementNS(svgNs, 'g')
        st.setAttribute('class', 'staff')
        st.setAttribute('data-n', String(s + 1))
        m.appendChild(st)
      }
      const blG = document.createElementNS(svgNs, 'g')
      blG.setAttribute('class', 'barLine')
      const blP = document.createElementNS(svgNs, 'path')
      blP.setAttribute('d', `M${barX} ${staves2[0].topY} L${barX} ${staves2[1].bottomY}`)
      blG.appendChild(blP)
      m.appendChild(blG)
      let dirEl: SVGGElement | null = null
      if (withDir) {
        dirEl = document.createElementNS(svgNs, 'g')
        dirEl.setAttribute('class', 'dir')
        dirEl.setAttribute('data-staff', '1')
        const t = document.createElementNS(svgNs, 'text')
        t.textContent = 'espressivo'
        dirEl.appendChild(t)
        m.appendChild(dirEl)
      }
      return { m, blP, dirEl }
    }
    const barA = makeBarEl(4000, false)
    const barB = makeBarEl(8000, true)
    const bindA = indexMeasureCondenseBinding(barA.m, staves2, new Map(), new Map(), idPt, () => null)
    const bindB = indexMeasureCondenseBinding(barB.m, staves2, new Map(), new Map(), idPt, (el) =>
      el === barB.dirEl
        ? {
            // Protrudes leftward across barA's x=4000 AND starts only 20 units below staff 0 (so -40 pad grazes staff 0!)
            left: 3850,
            right: 4400,
            top: staves2[0].bottomY + 20,
            bottom: staves2[0].bottomY + 260,
            centerY: staves2[0].bottomY + 140,
          }
        : null
    )
    attachCrossMeasureBarlineTextGaps([bindA, bindB], staves2)
    applyCondensationToMeasure(
      bindA,
      {
        deltaY: new Float32Array([0, 0]),
        opacity: new Float32Array([1, 1]),
        visible: new Uint8Array([1, 1]),
        topAnchorDeltaY: 0,
        worldTopY: 400,
        worldBottomY: staves2[1].bottomY + 400,
        inkWorldTopY: 400,
        inkWorldBottomY: staves2[1].bottomY + 400,
        isIdentity: false,
      },
      1
    )
    const splitSegs = (barA.blP.getAttribute('d') ?? '').match(/M[\d.]+ [\d.]+ L[\d.]+ [\d.]+/g) ?? []
    expect(splitSegs.length).toBe(2)

    // Gutter: hidden row returning 0 does NOT poison em-width cache, and scaled signature never overlaps label
    const stage = document.createElement('div')
    document.body.appendChild(stage)
    const gutter = createStaffGutterController(
      stage,
      null,
      'reg-test',
      staves2,
      [
        [{ tick: 0, mNum: 1, clefHref: null, clefYRel: 540, clefScale: 0.72, keyCount: 7, keyAccidType: 'sharp', keyAccidHref: null }],
        [{ tick: 0, mNum: 1, clefHref: null, clefYRel: 540, clefScale: 0.72, keyCount: 0, keyAccidType: null, keyAccidHref: null }],
      ]
    )
    for (const row of gutter.rows) {
      ;(row.labelText as unknown as { getComputedTextLength: () => number }).getComputedTextLength = () =>
        row.rowGroup.style.display === 'none' ? 0 : 140
    }
    const gScale = 44 / 720
    gutter.updateLayout(217, 700, gScale, 100, {
      deltaY: new Float32Array([0, 0]),
      opacity: new Float32Array([1, 0]),
      visible: new Uint8Array([1, 0]),
    })
    // Label right edge must sit strictly left of scaled signature left edge!
    const labelX = Number.parseFloat(gutter.rows[0].labelText.getAttribute('x') ?? '0')
    const sigTf = gutter.rows[0].sigGroup.getAttribute('transform') ?? ''
    const mTf = /translate\(([\d.]+), 0\) scale\(([\d.]+)\)/.exec(sigTf)
    expect(mTf).not.toBeNull()
    const sigLeftEdge = Number.parseFloat(mTf![1]) - (79 * Number.parseFloat(mTf![2]))
    expect(labelX).toBeLessThan(sigLeftEdge)

    // Reveal row 1 at the EXACT same scale: must measure non-zero em-width and shrink font to fit
    gutter.updateScaleAndPlacement(gScale, 100, 700, {
      deltaY: new Float32Array([0, 0]),
      opacity: new Float32Array([1, 1]),
      visible: new Uint8Array([1, 1]),
    })
    const row1Font = Number.parseFloat(gutter.rows[1].labelText.getAttribute('font-size') ?? '99')
    expect(row1Font).toBeLessThan(12)
    stage.remove()
  })
})
