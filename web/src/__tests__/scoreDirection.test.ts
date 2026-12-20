// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import type { AlignmentPoint, DirectionFile, MeterSpec, MotifDef } from '../core/types'
import { buildContinuousScoreProjection } from '../plugins/score-verovio/continuousScoreProjection'
import { buildPartStaffMap } from '../plugins/score-verovio/timemapIndex'
import {
  buildDefaultMeasureInkTable,
  createPlacementSolver,
  DIRECTED_MIN_STAFF_PX,
  frameLayoutsDiffer,
  type MeasureInkTable,
} from '../plugins/score-verovio/placementSolver'
import {
  buildOccurrencePassageModel,
  computeStaffDoublingSimilarity,
  extractScoreRosterFromXml,
  rebindPassageModelTiming,
} from '../plugins/score-verovio/occurrencePassageModel'
import { planDirectedPresentation } from '../plugins/score-verovio/directorPlanner'
import { samplePresentationPlan } from '../plugins/score-verovio/trajectorySampler'
import {
  applyCondensationToMeasure,
  applyCondensationToSystem,
  indexMeasureCondenseBinding,
  indexSystemCondenseBinding,
} from '../plugins/score-verovio/staffSceneBindings'
import type { StaffGeom } from '../plugins/score-verovio/staffGutter'
import type { MeasureGeom } from '../plugins/score-verovio/scrollCamera'

interface PartSpec {
  id: string
  name: string
  midiProgram?: number
  transposeChromatic?: number
  staves?: number
  barBuilder: (m: number) => string
}

function buildScoreXml(totalBars: number, parts: readonly PartSpec[]): string {
  const partList = parts
    .map((p) => {
      const midi = p.midiProgram
        ? `<midi-instrument id="${p.id}-I1"><midi-program>${p.midiProgram}</midi-program></midi-instrument>`
        : ''
      return `    <score-part id="${p.id}"><part-name>${p.name}</part-name>${midi}</score-part>`
    })
    .join('\n')

  const partsXml = parts
    .map((p) => {
      const measures: string[] = []
      for (let m = 1; m <= totalBars; m++) {
        const attrs =
          m === 1
            ? `<attributes><divisions>4</divisions><time><beats>4</beats><beat-type>4</beat-type></time>${
                p.staves && p.staves > 1 ? `<staves>${p.staves}</staves>` : ''
              }${
                p.transposeChromatic
                  ? `<transpose><diatonic>0</diatonic><chromatic>${p.transposeChromatic}</chromatic></transpose>`
                  : ''
              }</attributes>`
            : ''
        measures.push(`    <measure number="${m}">${attrs}${p.barBuilder(m)}</measure>`)
      }
      return `  <part id="${p.id}">\n${measures.join('\n')}\n  </part>`
    })
    .join('\n')

  return `<?xml version="1.0" encoding="UTF-8"?>\n<score-partwise version="3.1">\n  <part-list>\n${partList}\n  </part-list>\n${partsXml}\n</score-partwise>`
}

const noteXml = (step: string, oct: number, dur: number, alter = 0, staff?: number) =>
  `<note><pitch><step>${step}</step>${alter ? `<alter>${alter}</alter>` : ''}<octave>${oct}</octave></pitch><duration>${dur}</duration>${
    staff ? `<staff>${staff}</staff>` : ''
  }</note>`

const unpitchedXml = (dur: number) =>
  `<note><unpitched><display-step>C</display-step><display-octave>5</display-octave></unpitched><duration>${dur}</duration></note>`

const restXml = (dur = 16, staff?: number) =>
  `<note><rest/><duration>${dur}</duration>${staff ? `<staff>${staff}</staff>` : ''}</note>`

function makeStaffGeoms(labels: readonly string[], gap = 1500): StaffGeom[] {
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

function makeMeasureGeoms(count: number, barW = 4000): MeasureGeom[] {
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

function makeLinearAlignment(totalBars: number, secPerBar: number): AlignmentPoint[] {
  const pts: AlignmentPoint[] = []
  for (let m = 0; m <= totalBars; m++) {
    pts.push({ tick: m * 1920, m: m + 1, beat: 1, timeSec: m * secPerBar })
  }
  return pts
}

describe('Performed motif handoffs', () => {
  const meter: MeterSpec = { numerator: 4, denominator: 4, totalMeasures: 10 }
  const hash = 'fedcba9876543210'
  const handoff = 4 * 1920 + 1200 // m5 beat 3.5
  const pitch = (dur: number) => noteXml('C', 5, dur)
  const musicXml = buildScoreXml(10, [
    { id: 'P1', name: 'Flute 1', barBuilder: m => m < 5 ? pitch(16) : m === 5 ? pitch(10) + restXml(6) : restXml() },
    { id: 'P2', name: 'Flute 2', barBuilder: m => m < 5 ? restXml() : m === 5 ? restXml(10) + pitch(6) : pitch(16) },
    { id: 'P3', name: 'Cello', barBuilder: () => noteXml('G', 3, 16) },
    { id: 'P4', name: 'Oboe', barBuilder: m => m === 5 ? restXml(12) + pitch(4) : restXml() },
  ])
  const motifs: MotifDef[] = [{
    id: 'M', code: 'M', name: 'Call and answer', description: '', color: '#aa4444',
    occurrences: [
      { id: 'answer', start: { m: 5, beat: 4 }, end: { m: 6 }, tickStart: handoff + 240,
        tickEnd: 5 * 1920, staves: ['P4'], target: { families: ['woodwinds'], instruments: ['oboe'] }, role: 'response' },
      { id: 'call', start: { m: 5, beat: 3.5 }, end: { m: 7 }, tickStart: handoff,
        tickEnd: 6 * 1920, staves: ['P2'], target: { families: ['woodwinds'], instruments: ['flute'] }, role: 'exposition' },
    ],
  }]
  function fixture(rosterHash = hash, repeat = false, hostH = 620) {
    const projection = buildContinuousScoreProjection({
      musicXml, meter, segments: repeat ? [[1, 10], [1, 10]] : undefined,
    })
    const n = projection.occurrences.length
    const staffGeoms = makeStaffGeoms(['Flute 1', 'Flute 2', 'Cello', 'Oboe'])
    const measureGeoms = makeMeasureGeoms(n)
    const inkTable = buildDefaultMeasureInkTable(staffGeoms, n)
    const model = buildOccurrencePassageModel({
      projection, meter, staffGeoms, measureGeoms, inkTable, motifs, rosterHash,
      motifStaffRosterHash: hash, partStaffMap: buildPartStaffMap(musicXml),
      durationSec: n * 4, alignment: makeLinearAlignment(n, 4), globalDelayMs: 0,
    })
    const viewport = {
      hostW: 1600, hostH, topPadPx: 8, bottomPadPx: 12,
      origWorldTopY: 400, origWorldBottomY: staffGeoms[3].bottomY + 800,
    }
    const solver = createPlacementSolver({
      ...viewport, staffGeoms, measureGeoms, inkTable, blocks: model.roster.blocks,
      medianStaffHeight: 720, gutterWidth: 192, openingHeaderUnits: 200,
    })
    return { model, meter, solver, ...viewport }
  }

  it('carries a fractional pickup into each pass and keeps the close response in the same shot', () => {
    const input = fixture(hash, true)
    const plan = planDirectedPresentation({
      ...input,
      form: [{ id: 'B', label: 'B', shortLabel: 'B', key: '', color: '', subs: [],
        mStart: 6, mEnd: 10, tickStart: 5 * 1920, tickEnd: 10 * 1920 }],
    })
    for (const offset of [0, 10 * 1920]) {
      const at = handoff + offset
      const i = plan.shots.findIndex(s => s.perfTickStart === at)
      expect(i).toBeGreaterThan(0)
      expect(plan.shots[i - 1].perfTickEnd).toBe(at)
      expect(plan.shots[i - 1].seqEnd).toBe(plan.shots[i].seqStart)
      expect(plan.shots[i - 1].placement.blocks).toEqual([0, 2])
      expect(plan.shots[i].placement.blocks).toEqual([1, 2, 3])
      const sec = input.model.secAtPerfTick(at)
      expect(samplePresentationPlan(plan, sec - 0.01).layout.opacity[0]).toBe(1)
      expect(samplePresentationPlan(plan, sec).layout.opacity[1]).toBe(1)
      expect(samplePresentationPlan(plan, sec + 0.5).layout.opacity[3]).toBe(1)
    }
    expect(input.model.cues.map(c => c.perfTickStart)).toEqual([handoff, handoff + 240, handoff + 19200, handoff + 19440])
  })

  it('keeps a line for each entrance before filling a doubling under a height limit', () => {
    const input = fixture(hash, false, 195)
    const [call, answer] = input.model.cues
    const plan = planDirectedPresentation({
      ...input,
      model: { ...input.model, cues: [
        { ...call, perfTickStart: 7680, requirementBlockSets: [[0], [1]] }, answer,
      ] },
      direction: {
        schemaVersion: 2, staffRosterHash: hash,
        shots: [{ id: 'cello', start: { m: 1 }, end: { m: 11 }, primary: ['P3'], fill: 'auto' }],
      },
    })
    const ids = plan.shots[0].placement.blocks
    expect(ids).toHaveLength(3)
    expect(ids).toEqual(expect.arrayContaining([2, 3]))
    expect(ids.some(id => id === 0 || id === 1)).toBe(true)
  })

  it('excludes a same-instrument chair whose last note ends exactly at the cue start', () => {
    const input = fixture(hash, false, 150)
    const [call] = input.model.cues
    // Both flutes play in the shot. Only flute 2 plays inside this short cue.
    const plan = planDirectedPresentation({
      ...input,
      model: { ...input.model, cues: [
        { ...call, seqEnd: 4, perfTickEnd: 9600, requirementBlockSets: [[0, 1]] },
      ] },
      direction: {
        schemaVersion: 2, staffRosterHash: hash,
        shots: [{ id: 'cello', start: { m: 1 }, end: { m: 11 }, primary: ['P3'], fill: 'auto' }],
      },
    })
    expect(plan.shots[0].placement.blocks).toEqual([1, 2])
    expect(Array.from(input.model.soundingMaskForPerfInterval(handoff, handoff + 240))).toEqual([0, 1, 1, 0])
  })

  it('fills partial-measure gaps exactly and never inherits a roster that misses the answer', () => {
    const input = fixture()
    const direction: DirectionFile = {
      schemaVersion: 2, staffRosterHash: hash,
      shots: [
        { id: 'a', start: { m: 1 }, end: { m: 5, beat: 3.5 }, primary: ['P1', 'P3'] },
        { id: 'b', start: { m: 6 }, end: { m: 10, beat: 2 }, primary: ['P2', 'P3'] },
      ],
    }
    const plan = planDirectedPresentation({ ...input, direction })
    expect(plan.shots.map(s => [s.source, s.perfTickStart, s.perfTickEnd])).toEqual([
      ['authored', 0, handoff], ['auto', handoff, 9600],
      ['authored', 9600, 17760], ['auto', 17760, 19200],
    ])
    expect(plan.shots[1].placement.blocks).toEqual([1, 2, 3])
    expect(samplePresentationPlan(plan, 19).layout.opacity[3]).toBe(1)
    const unverified = planDirectedPresentation({ ...fixture(''), direction })
    expect(unverified.authored).toBe(false)
    expect(unverified.diagnostics[0].code).toBe('DIRECTION_ROSTER_HASH_MISMATCH')
  })
})

describe('Directed Score v3 four-layer architecture', () => {
  it('Layer 2: local 2-bar sliding clearance isolates distant movement extremes and expands capacity', () => {
    const labels = Array.from({ length: 10 }, (_, i) => `Staff ${i + 1}`)
    const staffGeoms = makeStaffGeoms(labels, 2400)
    const measureGeoms = makeMeasureGeoms(20, 5000)
    const roster = extractScoreRosterFromXml('', staffGeoms)

    const inkTable: MeasureInkTable = {
      measureCount: 20,
      staffCount: 10,
      topPad: new Float32Array(20 * 10).fill(250),
      bottomPad: new Float32Array(20 * 10).fill(250),
      topPinnedHeight: new Float32Array(20),
    }
    for (let s = 0; s < 10; s++) {
      inkTable.topPad[18 * 10 + s] = 2800
      inkTable.bottomPad[18 * 10 + s] = 2200
    }
    inkTable.topPinnedHeight[18] = 600

    const solver = createPlacementSolver({
      staffGeoms,
      blocks: roster.blocks,
      measureGeoms,
      inkTable,
      medianStaffHeight: 720,
      origWorldTopY: 400,
      origWorldBottomY: staffGeoms[9].bottomY + 1200,
      hostW: 1920,
      hostH: 700,
      gutterWidth: 180,
      topPadPx: 8,
      bottomPadPx: 12,
      openingHeaderUnits: 200,
    })

    const calm8 = solver.fit(0, 3, [0, 1, 2, 3, 4, 5, 6, 7], { targetStaffPx: 24 })
    expect(calm8).not.toBeNull()
    expect(calm8!.staffPx).toBeGreaterThanOrEqual(DIRECTED_MIN_STAFF_PX - 0.01)

    const climaxH = solver.measureBlocksHeight(16, 19, [0, 1, 2, 3, 4, 5, 6, 7])
    const calmH = solver.measureBlocksHeight(0, 5, [0, 1, 2, 3, 4, 5, 6, 7])
    expect(climaxH).toBeGreaterThan(calmH * 2.5)
  })

  it('Layer 1: detects concert-pitch transposing doublings, separates grand staves from divisi, and suppresses ostinatos & unpitched percussion', () => {
    const xml = buildScoreXml(8, [
      {
        id: 'P1',
        name: 'Flute 1',
        midiProgram: 74,
        barBuilder: (m) =>
          m % 2 === 1
            ? noteXml('C', 5, 8) + noteXml('D', 5, 8)
            : noteXml('E', 5, 8) + noteXml('G', 5, 8),
      },
      {
        id: 'P2',
        name: 'Bb Clarinet 1',
        midiProgram: 72,
        transposeChromatic: -2,
        barBuilder: (m) =>
          m % 2 === 1
            ? noteXml('D', 5, 8) + noteXml('E', 5, 8)
            : noteXml('F', 5, 8, 1) + noteXml('A', 5, 8),
      },
      {
        id: 'P3',
        name: 'Harp',
        midiProgram: 47,
        staves: 2,
        barBuilder: () =>
          Array.from({ length: 4 }, () =>
            noteXml('C', 4, 1, 0, 1) +
            noteXml('E', 4, 1, 0, 1) +
            noteXml('G', 4, 1, 0, 1) +
            noteXml('E', 4, 1, 0, 1)
          ).join('') + `<backup><duration>16</duration></backup>` + noteXml('C', 3, 16, 0, 2),
      },
      {
        id: 'P4',
        name: 'Horn 1-4 in F',
        midiProgram: 61,
        transposeChromatic: -7,
        staves: 2,
        barBuilder: () =>
          noteXml('G', 4, 16, 0, 1) + `<backup><duration>16</duration></backup>` + restXml(16, 2),
      },
      {
        id: 'P5',
        name: 'Triangle',
        barBuilder: () => unpitchedXml(4) + unpitchedXml(4) + unpitchedXml(4) + unpitchedXml(4),
      },
      {
        id: 'P6',
        name: 'Contrabass',
        midiProgram: 44,
        transposeChromatic: -12,
        barBuilder: () => noteXml('C', 3, 16),
      },
    ])

    const meter: MeterSpec = { numerator: 4, denominator: 4, totalMeasures: 8 }
    const projection = buildContinuousScoreProjection({ musicXml: xml, meter })
    const staffGeoms = makeStaffGeoms([
      'Flute 1',
      'Bb Clarinet 1',
      'Harp (1)',
      'Harp (2)',
      'Horn 1-4 (1)',
      'Horn 1-4 (2)',
      'Triangle',
      'Contrabass',
    ])
    const model = buildOccurrencePassageModel({
      projection,
      staffGeoms,
      measureGeoms: makeMeasureGeoms(8),
      inkTable: buildDefaultMeasureInkTable(staffGeoms, 8),
      alignment: makeLinearAlignment(8, 3),
      durationSec: 24,
      globalDelayMs: 0,
      meter,
    })

    expect(model.roster.blocks).toHaveLength(7)
    expect(model.roster.blocks[2]).toMatchObject({ topology: 'grand', startStaff: 2, endStaff: 3, canonicalRef: 'P3' })
    expect(model.roster.blocks[3]).toMatchObject({ topology: 'divisi', startStaff: 4, endStaff: 4, canonicalRef: 'P4#1' })
    expect(model.roster.blocks[4]).toMatchObject({ topology: 'divisi', startStaff: 5, endStaff: 5, canonicalRef: 'P4#2' })

    const sim = computeStaffDoublingSimilarity(model, 2, 0, 1)
    expect(sim).toBeGreaterThan(0.95)

    const fluteQ = model.melodicScore[3 * model.staffCount + 0]
    const harpOstinatoQ = model.melodicScore[3 * model.staffCount + 2]
    const triQ = model.melodicScore[3 * model.staffCount + 6]
    expect(fluteQ).toBeGreaterThan(harpOstinatoQ)
    expect(fluteQ).toBeGreaterThan(triQ * 2)

    expect(model.lowerContourFrac[3 * model.staffCount + 7]).toBeCloseTo(1, 2)
    expect(model.upperContourFrac[3 * model.staffCount + 0]).toBeCloseTo(1, 2)
  })

  it('Layer 3: enforces per-instrument motif requirements, bass outer contour, sparse direction.json v2 overrides, and repeat unfolding', () => {
    const xml = buildScoreXml(10, [
      { id: 'P1', name: 'Flute 1', midiProgram: 74, barBuilder: (m) => (m <= 4 ? noteXml('G', 5, 8) + noteXml('A', 5, 8) : restXml()) },
      { id: 'P2', name: 'Horn 1', midiProgram: 61, transposeChromatic: -7, barBuilder: (m) => (m === 5 || m === 6 ? noteXml('C', 5, 16) : restXml()) },
      { id: 'P3', name: 'Violin 1', midiProgram: 41, barBuilder: (m) => (m !== 6 ? noteXml('E', 5, 8) + noteXml('F', 5, 8) : restXml()) },
      { id: 'P4', name: 'Violin 2', midiProgram: 41, barBuilder: (m) => (m === 6 ? noteXml('B', 4, 8) + noteXml('C', 5, 8) : restXml()) },
      { id: 'P5', name: 'Violoncello', midiProgram: 43, barBuilder: () => noteXml('C', 3, 16) },
      { id: 'P6', name: 'Contrabass', midiProgram: 44, transposeChromatic: -12, barBuilder: () => noteXml('C', 3, 16) },
    ])
    const meter: MeterSpec = { numerator: 4, denominator: 4, totalMeasures: 10 }
    const segments: Array<[number, number]> = [
      [1, 8],
      [1, 8],
      [9, 10],
    ]
    const projection = buildContinuousScoreProjection({ musicXml: xml, meter, segments })
    expect(projection.occurrences).toHaveLength(18)

    const staffGeoms = makeStaffGeoms(['Flute 1', 'Horn 1', 'Violin 1', 'Violin 2', 'Violoncello', 'Contrabass'])
    const measureGeoms = makeMeasureGeoms(18)
    const inkTable = buildDefaultMeasureInkTable(staffGeoms, 18)
    const partStaffMap = buildPartStaffMap(projection.musicXml)

    const motifs: MotifDef[] = [
      {
        id: 'M4',
        code: 'M4',
        name: 'Horn Call',
        color: '#b45309',
        description: 'Horn + Cello motif',
        occurrences: [
          {
            id: 'M4-1',
            start: { m: 5, beat: 1 },
            end: { m: 7, beat: 1 },
            tickStart: 4 * 1920,
            tickEnd: 6 * 1920,
            target: { families: ['brass', 'strings_low'], instruments: ['horn', 'cello'] },
            role: 'exposition',
          },
        ],
      },
    ]

    const model = buildOccurrencePassageModel({
      projection,
      staffGeoms,
      measureGeoms,
      inkTable,
      alignment: makeLinearAlignment(18, 4),
      durationSec: 72,
      globalDelayMs: 0,
      meter,
      rosterHash: 'abcdef0123456789',
      partStaffMap,
      motifs,
    })

    const solver = createPlacementSolver({
      staffGeoms,
      blocks: model.roster.blocks,
      measureGeoms,
      inkTable,
      medianStaffHeight: 720,
      origWorldTopY: 400,
      origWorldBottomY: staffGeoms[5].bottomY + 800,
      hostW: 1920,
      hostH: 700,
      gutterWidth: 180,
      topPadPx: 8,
      bottomPadPx: 12,
      openingHeaderUnits: 200,
    })

    const sparseDir: DirectionFile = {
      schemaVersion: 2,
      staffRosterHash: 'abcdef0123456789',
      shots: [
        {
          id: 'pass2-horn-closeup',
          start: { m: 5, beat: 1 },
          end: { m: 7, beat: 1 },
          pass: 2,
          primary: ['P2', 'P4'],
          fill: 'none',
          transition: 'cut',
          note: 'Pass 2 closeup on Horn 1 + Violin 2 only',
        },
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
      origWorldBottomY: staffGeoms[5].bottomY + 800,
      direction: sparseDir,
    })

    expect(plan.authored).toBe(true)
    expect(plan.diagnostics).toEqual([])

    const pass1Mid = samplePresentationPlan(plan, 21)
    expect(pass1Mid.layout.visible[1]).toBe(1)
    expect(pass1Mid.layout.visible[4]).toBe(1)
    expect(pass1Mid.layout.visible[5]).toBe(1)

    const pass2Mid = samplePresentationPlan(plan, 53)
    expect(pass2Mid.activeShotId).toBe('pass2-horn-closeup')
    expect(Array.from(pass2Mid.layout.visible)).toEqual([0, 1, 0, 1, 0, 0])
  })

  it('Layer 4 & bindings: zero blank frames on disjoint fade-cut, maxOp barlines, and data-staff>1 tempo attachment', () => {
    const staffGeoms = makeStaffGeoms(['Flute', 'Oboe', 'Violin 1', 'Violin 2'])
    const measureGeoms = makeMeasureGeoms(8)
    const inkTable = buildDefaultMeasureInkTable(staffGeoms, 8)
    const xml = buildScoreXml(8, [
      { id: 'P1', name: 'Flute', barBuilder: (m) => (m <= 4 ? noteXml('C', 5, 16) : restXml()) },
      { id: 'P2', name: 'Oboe', barBuilder: (m) => (m <= 4 ? noteXml('A', 4, 16) : restXml()) },
      { id: 'P3', name: 'Violin 1', barBuilder: (m) => (m >= 5 ? noteXml('E', 5, 16) : restXml()) },
      { id: 'P4', name: 'Violin 2', barBuilder: (m) => (m >= 5 ? noteXml('C', 5, 16) : restXml()) },
    ])
    const meter: MeterSpec = { numerator: 4, denominator: 4, totalMeasures: 8 }
    const projection = buildContinuousScoreProjection({ musicXml: xml, meter })
    const model = buildOccurrencePassageModel({
      projection,
      staffGeoms,
      measureGeoms,
      inkTable,
      alignment: makeLinearAlignment(8, 3),
      durationSec: 24,
      globalDelayMs: 0,
      meter,
      rosterHash: '1111222233334444',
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
      staffRosterHash: '1111222233334444',
      shots: [
        { id: 'winds', start: { m: 1 }, end: { m: 5 }, primary: ['P1', 'P2'], fill: 'none' },
        { id: 'strings', start: { m: 5 }, end: { m: 9 }, primary: ['P3', 'P4'], fill: 'none', transition: 'cut' },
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
    // Disjoint non-silent boundary uses clean direct cut (zero blank-paper flash at midpoint!)
    expect(plan.shots[1].transition.kind).toBe('cut')

    const beforeCut = samplePresentationPlan(plan, plan.shots[1].startSec - 0.02)
    const atCut = samplePresentationPlan(plan, plan.shots[1].startSec)
    expect(beforeCut.layout.opacity[0]).toBe(1)
    expect(beforeCut.layout.visible[2]).toBe(0)
    expect(atCut.layout.opacity[2]).toBe(1)
    expect(atCut.layout.visible[0]).toBe(0)
    expect(frameLayoutsDiffer(beforeCut.layout, atCut.layout)).toBe(true)

    const svgNs = 'http://www.w3.org/2000/svg'
    const sysEl = document.createElementNS(svgNs, 'g')
    const grpBracket = document.createElementNS(svgNs, 'g')
    grpBracket.setAttribute('class', 'grpSym')
    sysEl.appendChild(grpBracket)

    const mEl = document.createElementNS(svgNs, 'g')
    for (let s = 0; s < 4; s++) {
      const st = document.createElementNS(svgNs, 'g')
      st.setAttribute('class', 'staff')
      st.setAttribute('data-n', String(s + 1))
      mEl.appendChild(st)
    }
    const midTempo = document.createElementNS(svgNs, 'g')
    midTempo.setAttribute('class', 'tempo')
    midTempo.setAttribute('data-staff', '3')
    mEl.appendChild(midTempo)

    const blG = document.createElementNS(svgNs, 'g')
    blG.setAttribute('class', 'barLine')
    const blPath = document.createElementNS(svgNs, 'path')
    blPath.setAttribute('d', `M2000 ${staffGeoms[0].topY} L2000 ${staffGeoms[3].bottomY}`)
    blG.appendChild(blPath)
    mEl.appendChild(blG)

    const idPt = (_el: Element, x: number, y: number) => ({ x, y })
    const bbox = (el: SVGGraphicsElement) =>
      el === grpBracket
        ? { top: staffGeoms[0].topY, bottom: staffGeoms[3].bottomY, centerY: 4000 }
        : { top: staffGeoms[2].topY - 200, bottom: staffGeoms[2].topY - 50, centerY: staffGeoms[2].topY - 125 }

    const mBind = indexMeasureCondenseBinding(mEl, staffGeoms, new Map(), new Map(), idPt, bbox, model.roster.staffToBlockIdx)
    const sBind = indexSystemCondenseBinding(sysEl, staffGeoms, idPt, bbox, model.roster.staffToBlockIdx)

    expect(mBind.topPinnedEls).toHaveLength(0)
    expect(mBind.attachedEls.some((a) => a.el === midTempo && a.staffIdx === 2)).toBe(true)

    applyCondensationToMeasure(mBind, beforeCut.layout, 1)
    applyCondensationToSystem(sBind, beforeCut.layout, 1)
    const dAttr = blPath.getAttribute('d') ?? ''
    const match = /M[\d.]+ ([\d.]+) L[\d.]+ ([\d.]+)/.exec(dAttr)
    expect(match).not.toBeNull()
    const y1 = Number.parseFloat(match![1])
    const y2 = Number.parseFloat(match![2])
    expect(y2 - y1).toBeGreaterThan(720 * 1.5)
    expect(grpBracket.style.display).toBe('none')
  })

  it('parses MusicXML only once in buildOccurrencePassageModel and rebinds timing in O(1) without re-parsing', () => {
    const xml = buildScoreXml(4, [
      { id: 'P1', name: 'Flute', barBuilder: () => noteXml('C', 5, 16) },
      { id: 'P2', name: 'Violoncello', barBuilder: () => noteXml('C', 3, 16) },
    ])
    const meter: MeterSpec = { numerator: 4, denominator: 4, totalMeasures: 4 }
    const projection = buildContinuousScoreProjection({ musicXml: xml, meter })
    const staffGeoms = makeStaffGeoms(['Flute', 'Violoncello'])

    const parseSpy = vi.spyOn(DOMParser.prototype, 'parseFromString')
    try {
      const model = buildOccurrencePassageModel({
        projection,
        staffGeoms,
        measureGeoms: makeMeasureGeoms(4),
        inkTable: buildDefaultMeasureInkTable(staffGeoms, 4),
        alignment: makeLinearAlignment(4, 3),
        durationSec: 12,
        globalDelayMs: 0,
        meter,
      })
      expect(parseSpy).toHaveBeenCalledTimes(1)

      const rebound = rebindPassageModelTiming(model, makeLinearAlignment(4, 5), 20, 500)
      expect(parseSpy).toHaveBeenCalledTimes(1)
      expect(rebound.melodicScore).toBe(model.melodicScore)
      expect(rebound.durationSec).toBe(20)
      expect(rebound.secAtPerfTick(1920)).toBeCloseTo(4.5, 4)
    } finally {
      parseSpy.mockRestore()
    }
  })
})
