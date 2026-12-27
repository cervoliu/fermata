// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import type { AlignmentPoint, DirectionFile, MeterSpec, MotifDef } from '../core/types'
import { buildContinuousScoreProjection } from '../plugins/score-verovio/continuousScoreProjection'
import {
  buildDefaultMeasureInkTable,
  createPlacementSolver,
  DIRECTED_MIN_STAFF_PX,
  type RigidBlock,
} from '../plugins/score-verovio/placementSolver'
import {
  buildSyntheticSceneInkGeometry,
  computeProfileMaxBottom,
  computeProfileMaxTop,
  computeProfilePairGap,
  createInkProfileRangeIndex,
  worldXToBinRange,
  type SceneInkGeometry,
} from '../plugins/score-verovio/staffInkProfiles'
import {
  buildOccurrencePassageModel,
  extractScoreRosterFromXml,
  hydratePassageModel,
} from '../plugins/score-verovio/occurrencePassageModel'
import {
  blocksToMask,
  buildGapEvidenceAndKnots,
  buildWorldXAtSec,
  DEFAULT_DIRECTOR_PARAMS,
  EMPTY_MASK,
  evalAtomsReward,
  evalKnotMergedReward,
  generateTopMSubsetsExactOrGuided,
  maskAdd,
  maskIsSubset,
  maskToBlocks,
  packedConfigKey,
  readabilityAtPx,
  type HardClause,
  solveMandatoryCoresBnB,
} from '../plugins/score-verovio/directorEvidence'
import { planDirectedPresentation } from '../plugins/score-verovio/directorPlanner'
import { compileMotionRuns, sampleMotionRun, verifyPlacementSubsetStrict } from '../plugins/score-verovio/staffMotion'
import { auditPresentationPlan, samplePresentationPlan, type PlannedShot } from '../plugins/score-verovio/trajectorySampler'
import type { StaffGeom } from '../plugins/score-verovio/staffGutter'
import type { MeasureGeom } from '../plugins/score-verovio/scrollCamera'
import { buildPartStaffMap } from '../plugins/score-verovio/timemapIndex'

function makeStaves(labels: string[], gap = 1400): StaffGeom[] {
  return labels.map((label, staffIdx) => {
    const topY = 1000 + staffIdx * (720 + gap)
    return {
      label,
      staffIdx,
      topY,
      centerY: topY + 360,
      bottomY: topY + 720,
      height: 720,
      lineCount: 5,
    }
  })
}

function makeMeasures(count: number, w = 2200): MeasureGeom[] {
  return Array.from({ length: count }, (_, i) => ({
    mNum: i + 1,
    printedLabel: String(i + 1),
    svgId: `m${i + 1}`,
    left: 400 + i * w,
    contentLeft: 400 + i * w + 200,
    right: 400 + (i + 1) * w,
    inkLeft: 400 + i * w,
    inkRight: 400 + (i + 1) * w,
  }))
}

function linearAlign(bars: number, secPerBar = 3): AlignmentPoint[] {
  return Array.from({ length: bars + 1 }, (_, i) => ({
    tick: i * 1920,
    m: i + 1,
    beat: 1,
    timeSec: i * secPerBar,
  }))
}

function noteXml(step: string, octave: number, dur = 16, extra = ''): string {
  return `<note><pitch><step>${step}</step><octave>${octave}</octave></pitch><duration>${dur}</duration>${extra}</note>`
}

function restXml(dur = 16): string {
  return `<note><rest/><duration>${dur}</duration></note>`
}

function buildXml(
  totalBars: number,
  parts: Array<{
    id: string
    name: string
    midiProgram?: number
    sound?: string
    staves?: number
    barBuilder: (m: number) => string
  }>,
  divisions = 4,
): string {
  const partList = parts
    .map((p) => {
      const soundAttr = p.sound ? `<instrument-sound>${p.sound}</instrument-sound>` : ''
      const scoreInst = p.sound
        ? `<score-instrument id="${p.id}-I1"><instrument-name>${p.name}</instrument-name>${soundAttr}</score-instrument>`
        : ''
      const midi = p.midiProgram
        ? `<midi-instrument id="${p.id}-I1"><midi-program>${p.midiProgram}</midi-program></midi-instrument>`
        : ''
      return `<score-part id="${p.id}"><part-name>${p.name}</part-name>${scoreInst}${midi}</score-part>`
    })
    .join('')
  const bodies = parts
    .map((p) => {
      const measures = Array.from({ length: totalBars }, (_, idx) => {
        const m = idx + 1
        const stavesXml = p.staves && p.staves > 1 ? `<staves>${p.staves}</staves>` : ''
        const attr =
          m === 1
            ? `<attributes><divisions>${divisions}</divisions><time><beats>4</beats><beat-type>4</beat-type></time>${stavesXml}</attributes>`
            : ''
        return `<measure number="${m}">${attr}${p.barBuilder(m)}</measure>`
      }).join('')
      return `<part id="${p.id}">${measures}</part>`
    })
    .join('')
  return `<?xml version="1.0"?><score-partwise version="4.0"><part-list>${partList}</part-list>${bodies}</score-partwise>`
}

describe('ADR-1..7 Adversarial Invariants', () => {
  it('3-level super-chunk InkProfileRangeIndex matches brute-force scan bit-for-bit across arbitrary windows', () => {
    const binCount = 2400
    const blockCount = 5
    const xOrigin = 100
    const binWidth = 40
    const staves = makeStaves(['S0', 'S1', 'S2', 'S3', 'S4'])
    const coarse = buildDefaultMeasureInkTable(staves, 4)

    let seed = 1337
    const next = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0
      return (seed & 0xffff) / 65535
    }
    const profiles = Array.from({ length: blockCount }, (_, b) => {
      const top = new Float32Array(binCount)
      const bottom = new Float32Array(binCount)
      for (let i = 0; i < binCount; i++) {
        top[i] = Math.round(next() * 250 + (i % 197 === b * 17 ? 800 : 0))
        bottom[i] = Math.round(next() * 280 + (i % 251 === b * 13 ? 750 : 0))
      }
      return { blockId: b, xOrigin, binWidth, binCount, top, bottom }
    })
    const sceneInk: SceneInkGeometry = {
      generation: 1,
      staffCount: blockCount,
      blockCount,
      measureCount: 4,
      coarse,
      xOrigin,
      binWidth,
      binCount,
      profiles,
      dependencies: [],
      familyByBlock: Array.from({ length: blockCount }, () => 'woodwinds'),
      blockTopPad: new Float32Array(4 * blockCount),
      blockBotPad: new Float32Array(4 * blockCount),
      blockSpanH: new Float64Array(blockCount).fill(720),
    }
    const idx = createInkProfileRangeIndex(sceneInk)
    const windows: Array<[number, number]> = [
      [100, 140],
      [100, 740],
      [140, 2100],
      [780, 19500],
      [1220, 62800],
      [100, 100 + binCount * 40],
      [5120, 5120 + 16 * 40],
      [5120, 5120 + 128 * 40],
      [5120, 5120 + 1024 * 40],
    ]
    for (const [xL, xR] of windows) {
      const [binLo, binHi] = worldXToBinRange(xOrigin, binWidth, binCount, xL, xR)
      for (let b = 0; b < blockCount; b++) {
        expect(idx.queryMaxTop(b, binLo, binHi)).toBe(computeProfileMaxTop(profiles[b], binLo, binHi))
        expect(idx.queryMaxBottom(b, binLo, binHi)).toBe(computeProfileMaxBottom(profiles[b], binLo, binHi))
      }
      for (let a = 0; a < blockCount; a++) {
        for (let b = a + 1; b < blockCount; b++) {
          expect(idx.queryPairGap(a, b, binLo, binHi, 540, 80)).toBe(
            computeProfilePairGap(profiles[a], profiles[b], binLo, binHi, 540, 80),
          )
        }
      }
    }
  })

  it('hardHeightForWindow is strictly monotone under subset addition and window expansion even with chained narrow dependencies', () => {
    const names = ['Flute', 'Oboe', 'Clarinet', 'Bassoon', 'Horn']
    const staves = makeStaves(names, 400) // narrow native gap < ink clearance!
    const measures = makeMeasures(6)
    const ink = buildDefaultMeasureInkTable(staves, 6)
    const blocks: RigidBlock[] = names.map((label, idx) => ({
      id: idx,
      startStaff: idx,
      endStaff: idx,
      staffIndices: [idx],
      topology: 'single',
      partId: `P${idx + 1}`,
      canonicalRef: `P${idx + 1}`,
      label,
      family: 'woodwinds',
    }))
    const inkGeometry = buildSyntheticSceneInkGeometry({
      staffGeoms: staves,
      blocks,
      measureGeoms: measures,
      coarse: ink,
      medianStaffHeight: 720,
      dependencies: [
        { firstBlock: 0, lastBlock: 1, xLeft: 1000, xRight: 6000, kind: 'slur' },
        { firstBlock: 1, lastBlock: 2, xLeft: 2500, xRight: 9000, kind: 'slur' },
      ],
    })
    const solver = createPlacementSolver({
      staffGeoms: staves,
      blocks,
      measureGeoms: measures,
      inkTable: ink,
      inkGeometry,
      medianStaffHeight: 720,
      origWorldTopY: 400,
      origWorldBottomY: staves[4].bottomY + 800,
      hostW: 1920,
      hostH: 220,
      gutterWidth: 180,
      topPadPx: 8,
      bottomPadPx: 12,
      openingHeaderUnits: 200,
    })

    const wSmall: readonly [number, number] = [1200, 3000]
    const wBig: readonly [number, number] = [400, 11000]
    for (let m = 1; m < 1 << 5; m++) {
      const subset: number[] = []
      for (let b = 0; b < 5; b++) if (m & (1 << b)) subset.push(b)
      const hSmall = solver.hardHeightForWindow(subset, wSmall)
      const hBig = solver.hardHeightForWindow(subset, wBig)
      expect(hBig).toBeGreaterThanOrEqual(hSmall - 1e-6)
      for (let add = 0; add < 5; add++) {
        if (m & (1 << add)) continue
        const superset = [...subset, add].sort((a, b) => a - b)
        expect(solver.hardHeightForWindow(superset, wBig)).toBeGreaterThanOrEqual(hBig - 1e-6)
      }
    }

    // Strict placeFixed: never silently degrades scale when tier overflows!
    const s32 = solver.scaleForTier(32)
    expect(solver.placeFixed([0, 1, 2, 3, 4], s32, wBig)).toBeNull()
    const ok = solver.placeFixed([0, 3], s32, [10000, 12000])
    expect(ok).not.toBeNull()
    expect(Math.abs(ok!.scale - s32)).toBeLessThan(1e-9)
  })

  it('enforces hard 4.0s knot ceiling, unified >1e-12s direct overlap, and IEEE-754 lossless knotScoreAtoms', () => {
    const totalBars = 6
    const meter: MeterSpec = { numerator: 4, denominator: 4, totalMeasures: totalBars }
    // Divisions = 480 -> 2 ticks at 4s/bar = ~4.17ms short note
    const xml = buildXml(
      totalBars,
      [
        {
          id: 'P1',
          name: 'Flute',
          barBuilder: (m) =>
            m === 1
              ? noteXml('C', 5, 2) + restXml(1918)
              : m === 4
                ? noteXml('G', 5, 1920)
                : restXml(1920),
        },
        {
          id: 'P2',
          name: 'Violin 1',
          barBuilder: (m) => (m === 3 ? noteXml('E', 5, 1920) : restXml(1920)),
        },
      ],
      480,
    )
    const staves = makeStaves(['Flute', 'Violin 1'])
    const measures = makeMeasures(totalBars)
    const ink = buildDefaultMeasureInkTable(staves, totalBars)
    const projection = buildContinuousScoreProjection({ musicXml: xml, meter })
    const secPerBar = 4.0000005
    const model = buildOccurrencePassageModel({
      projection,
      staffGeoms: staves,
      measureGeoms: measures,
      inkTable: ink,
      alignment: linearAlign(totalBars, secPerBar),
      durationSec: totalBars * secPerBar,
      globalDelayMs: 0,
      meter,
    })
    const solver = createPlacementSolver({
      staffGeoms: staves,
      blocks: model.roster.blocks,
      measureGeoms: measures,
      inkTable: ink,
      medianStaffHeight: 720,
      origWorldTopY: 400,
      origWorldBottomY: staves[1].bottomY + 800,
      hostW: 1920,
      hostH: 700,
      gutterWidth: 180,
      topPadPx: 8,
      bottomPadPx: 12,
      openingHeaderUnits: 200,
    })
    const worldXAtSec = buildWorldXAtSec(model)
    const tl = buildGapEvidenceAndKnots(model, solver, 0, totalBars * secPerBar, worldXAtSec, DEFAULT_DIRECTOR_PARAMS)

    // Hard 4.0s ceiling on EVERY knot (even when silent interval is 4.0000005 s!)
    for (let k = 0; k < tl.K; k++) {
      expect(tl.knotSec[k + 1] - tl.knotSec[k]).toBeLessThanOrEqual(4.0 + 1e-12)
    }
    // 4.17ms short note at bar 1 MUST be captured in atom[0] as unique sounding (direct overlap > 1e-12s!)
    expect(tl.atoms[0].sounding[0]).toBe(1)
    expect(tl.atoms[0].clauses.some((c) => c.source === 'unique' && c.blocks[0] === 0)).toBe(true)

    // IEEE-754 lossless knotScoreAtoms: merged score matches exact atom-by-atom evaluation within 1e-12!
    const masks = [blocksToMask([0]), blocksToMask([1]), blocksToMask([0, 1])]
    for (let k = 0; k < tl.K; k++) {
      for (const mask of masks) {
        for (const tierPx of [18, 24, 32]) {
          const exact = evalAtomsReward(tl, tl.knotAtomIdx[k], tl.knotAtomIdx[k + 1], mask, tierPx, DEFAULT_DIRECTOR_PARAMS)
          const [music, blank] = evalKnotMergedReward(tl, k, mask, DEFAULT_DIRECTOR_PARAMS)
          const merged = readabilityAtPx(tierPx, DEFAULT_DIRECTOR_PARAMS) * music - blank
          expect(Math.abs(exact - merged)).toBeLessThan(1e-12)
        }
      }
    }
  })

  it('computes exact inclusion-minimal cores, clause-order invariance, and minimal MUC on overlapping OR-clauses', () => {
    const names = ['S0', 'S1', 'S2', 'S3', 'S4']
    const staves = makeStaves(names)
    const measures = makeMeasures(4)
    const ink = buildDefaultMeasureInkTable(staves, 4)
    const blocks: RigidBlock[] = names.map((label, id) => ({
      id,
      startStaff: id,
      endStaff: id,
      staffIndices: [id],
      topology: 'single',
      partId: `P${id + 1}`,
      canonicalRef: `P${id + 1}`,
      label,
      family: 'strings',
    }))
    // hostH = 121 -> availH = 101 -> at 18px (~43px/block), fits <= 2 blocks; at 32px (~76px/block), fits <= 1 block!
    const solver = createPlacementSolver({
      staffGeoms: staves,
      blocks,
      measureGeoms: measures,
      inkTable: ink,
      medianStaffHeight: 720,
      origWorldTopY: 400,
      origWorldBottomY: staves[4].bottomY + 800,
      hostW: 1920,
      hostH: 121,
      gutterWidth: 180,
      topPadPx: 8,
      bottomPadPx: 12,
      openingHeaderUnits: 200,
    })
    const w: readonly [number, number] = [400, 2600]
    const cA: HardClause[] = [
      { id: 'c0', source: 'motif', blocks: [0, 1] },
      { id: 'c1', source: 'motif', blocks: [1, 2] },
      { id: 'c2', source: 'motif', blocks: [0, 2] },
    ]
    const cB: HardClause[] = [cA[2], cA[0], cA[1]]

    const rA = solveMandatoryCoresBnB(cA, solver.scaleForTier(18), w, solver, 5, 8)
    const rB = solveMandatoryCoresBnB(cB, solver.scaleForTier(18), w, solver, 5, 8)
    expect(rA.status).toBe('ok')
    expect(rA.cores).toEqual(rB.cores)
    expect(rA.cores).toHaveLength(3) // {0,1}, {0,2}, {1,2}

    // At 32px (only 1 block fits!), the 3 overlapping OR-clauses are infeasible and ALL 3 form the MUC!
    const rInf = solveMandatoryCoresBnB(cA, solver.scaleForTier(32), w, solver, 5, 8)
    expect(rInf.status).toBe('infeasible')
    expect(rInf.muc?.length).toBe(3)
  })

  it('ADR-6 fails fast on DIRECTION_UNKNOWN_REF primary and falls back to auto DAG without 6-block stuffing', () => {
    const hash = 'abcdef1234567890'
    const names = ['Flute', 'Oboe', 'Violin 1', 'Violoncello']
    const totalBars = 6
    const meter: MeterSpec = { numerator: 4, denominator: 4, totalMeasures: totalBars }
    const xml = buildXml(
      totalBars,
      names.map((name, i) => ({
        id: `P${i + 1}`,
        name,
        barBuilder: () => (i === 0 ? noteXml('G', 5, 16) : restXml(16)),
      })),
    )
    const staves = makeStaves(names)
    const measures = makeMeasures(totalBars)
    const ink = buildDefaultMeasureInkTable(staves, totalBars)
    const projection = buildContinuousScoreProjection({ musicXml: xml, meter })
    const model = buildOccurrencePassageModel({
      projection,
      staffGeoms: staves,
      measureGeoms: measures,
      inkTable: ink,
      alignment: linearAlign(totalBars, 3),
      durationSec: 18,
      globalDelayMs: 0,
      meter,
      rosterHash: hash,
    })
    const solver = createPlacementSolver({
      staffGeoms: staves,
      blocks: model.roster.blocks,
      measureGeoms: measures,
      inkTable: ink,
      medianStaffHeight: 720,
      origWorldTopY: 400,
      origWorldBottomY: staves[3].bottomY + 800,
      hostW: 1920,
      hostH: 700,
      gutterWidth: 180,
      topPadPx: 8,
      bottomPadPx: 12,
      openingHeaderUnits: 200,
    })
    const badDirection: DirectionFile = {
      schemaVersion: 2,
      staffRosterHash: hash,
      shots: [
        { id: 'bad1', start: { m: 1 }, end: { m: 7 }, primary: ['P1', 'NON_EXISTENT_STAFF'], fill: 'none' },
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
      origWorldBottomY: staves[3].bottomY + 800,
      direction: badDirection,
    })
    expect(plan.diagnostics.some((d) => d.code === 'DIRECTION_UNKNOWN_REF')).toBe(true)
    expect(plan.shots.some((s) => s.id === 'bad1')).toBe(false)
    expect(plan.shots[0].source).toBe('auto')
    expect(plan.shots[0].placement.blocks).toEqual([0])
  })

  it('ADR-1 end-to-end label-rename / Chinese-translation produces bit-identical PresentationPlan and 60fps FrameLayouts', () => {
    const totalBars = 12
    const meter: MeterSpec = { numerator: 4, denominator: 4, totalMeasures: totalBars }
    const buildForLabels = (labels: string[], hash: string) => {
      const xml = buildXml(totalBars, [
        {
          id: 'P1',
          name: labels[0],
          midiProgram: 74,
          barBuilder: (m) =>
            m <= 6 ? noteXml('E', 5, 4) + noteXml('F', 5, 4) + noteXml('G', 5, 4) + noteXml('A', 5, 4) : restXml(16),
        },
        {
          id: 'P2',
          name: labels[1],
          midiProgram: 61,
          barBuilder: (m) =>
            m <= 6 ? noteXml('C', 4, 16) : noteXml('G', 4, 4) + noteXml('A', 4, 4) + noteXml('B', 4, 4) + noteXml('C', 5, 4),
        },
        {
          id: 'P3',
          name: labels[2],
          midiProgram: 41,
          barBuilder: (m) => (m >= 4 ? noteXml('D', 5, 8) + noteXml('E', 5, 8) : restXml(16)),
        },
        {
          id: 'P4',
          name: labels[3],
          midiProgram: 43,
          barBuilder: () => noteXml('C', 3, 8) + noteXml('G', 2, 8),
        },
      ])
      const staves = makeStaves(labels)
      const measures = makeMeasures(totalBars)
      const ink = buildDefaultMeasureInkTable(staves, totalBars)
      const projection = buildContinuousScoreProjection({ musicXml: xml, meter })
      const model = buildOccurrencePassageModel({
        projection,
        staffGeoms: staves,
        measureGeoms: measures,
        inkTable: ink,
        alignment: linearAlign(totalBars, 3),
        durationSec: 36,
        globalDelayMs: 0,
        meter,
        rosterHash: hash,
      })
      const solver = createPlacementSolver({
        staffGeoms: staves,
        blocks: model.roster.blocks,
        measureGeoms: measures,
        inkTable: ink,
        medianStaffHeight: 720,
        origWorldTopY: 400,
        origWorldBottomY: staves[3].bottomY + 800,
        hostW: 1920,
        hostH: 200,
        gutterWidth: 180,
        topPadPx: 8,
        bottomPadPx: 12,
        openingHeaderUnits: 200,
      })
      return planDirectedPresentation({
        model,
        solver,
        meter,
        hostW: 1920,
        hostH: 200,
        topPadPx: 8,
        bottomPadPx: 12,
        origWorldTopY: 400,
        origWorldBottomY: staves[3].bottomY + 800,
      })
    }

    const planEn = buildForLabels(['Flute 1', 'Horn 3-4', 'Violin I', 'Violoncello'], '1111222233334444')
    const planZh = buildForLabels(['第一长笛', '圆号三四', '第一小提琴', '大提琴'], '1111222233334444')
    const planOpaque = buildForLabels(['Track X', 'Track Y', 'Track Z', 'Track W'], '1111222233334444')

    expect(planZh.shots.map((s) => s.placement.blocks)).toEqual(planEn.shots.map((s) => s.placement.blocks))
    expect(planOpaque.shots.map((s) => s.placement.blocks)).toEqual(planEn.shots.map((s) => s.placement.blocks))
    expect(planZh.shots.map((s) => s.placement.scale)).toEqual(planEn.shots.map((s) => s.placement.scale))
    expect(planOpaque.shots.map((s) => s.placement.scale)).toEqual(planEn.shots.map((s) => s.placement.scale))
    for (let t = 0; t <= 36; t += 0.25) {
      const fEn = samplePresentationPlan(planEn, t)
      const fZh = samplePresentationPlan(planZh, t)
      const fOp = samplePresentationPlan(planOpaque, t)
      expect(fZh.scale).toBe(fEn.scale)
      expect(fOp.scale).toBe(fEn.scale)
      expect(Array.from(fZh.layout.deltaY)).toEqual(Array.from(fEn.layout.deltaY))
      expect(Array.from(fOp.layout.deltaY)).toEqual(Array.from(fEn.layout.deltaY))
      expect(Array.from(fZh.layout.opacity)).toEqual(Array.from(fEn.layout.opacity))
      expect(Array.from(fOp.layout.opacity)).toEqual(Array.from(fEn.layout.opacity))
    }
    expect(auditPresentationPlan(planEn, 60).jumpEvents).toEqual([])
    expect(auditPresentationPlan(planEn, 60).minStaffPx).toBeGreaterThanOrEqual(DIRECTED_MIN_STAFF_PX - 0.1)
  })

  it('pure-data hydratePassageModel reproduces bit-identical planDirectedPresentation with zero DOMParser dependency', () => {
    const totalBars = 8
    const meter: MeterSpec = { numerator: 4, denominator: 4, totalMeasures: totalBars }
    const xml = buildXml(totalBars, [
      { id: 'P1', name: 'Flute', midiProgram: 74, barBuilder: (m) => (m <= 4 ? noteXml('G', 5, 8) + noteXml('A', 5, 8) : restXml(16)) },
      { id: 'P2', name: 'Violin 1', midiProgram: 41, barBuilder: (m) => (m >= 5 ? noteXml('E', 5, 4) + noteXml('F', 5, 4) + noteXml('G', 5, 8) : restXml(16)) },
      { id: 'P3', name: 'Violoncello', midiProgram: 43, barBuilder: () => noteXml('C', 3, 16) },
    ])
    const staves = makeStaves(['Flute', 'Violin 1', 'Violoncello'])
    const measures = makeMeasures(totalBars)
    const ink = buildDefaultMeasureInkTable(staves, totalBars)
    const projection = buildContinuousScoreProjection({ musicXml: xml, meter })
    const alignment = linearAlign(totalBars, 3)
    const mainModel = buildOccurrencePassageModel({
      projection,
      staffGeoms: staves,
      measureGeoms: measures,
      inkTable: ink,
      alignment,
      durationSec: 24,
      globalDelayMs: 0,
      meter,
    })

    const savedDomParser = globalThis.DOMParser
    ;(globalThis as { DOMParser?: typeof DOMParser }).DOMParser = undefined
    try {
      const workerModel = hydratePassageModel(mainModel.serializableData, alignment, 24, 0)
      const makeSolver = () =>
        createPlacementSolver({
          staffGeoms: staves,
          blocks: workerModel.roster.blocks,
          measureGeoms: measures,
          inkTable: ink,
          medianStaffHeight: 720,
          origWorldTopY: 400,
          origWorldBottomY: staves[2].bottomY + 800,
          hostW: 1920,
          hostH: 200,
          gutterWidth: 180,
          topPadPx: 8,
          bottomPadPx: 12,
          openingHeaderUnits: 200,
        })
      const pMain = planDirectedPresentation({
        model: mainModel,
        solver: makeSolver(),
        meter,
        hostW: 1920,
        hostH: 200,
        topPadPx: 8,
        bottomPadPx: 12,
        origWorldTopY: 400,
        origWorldBottomY: staves[2].bottomY + 800,
      })
      const pWorker = planDirectedPresentation({
        model: workerModel,
        solver: makeSolver(),
        meter,
        hostW: 1920,
        hostH: 200,
        topPadPx: 8,
        bottomPadPx: 12,
        origWorldTopY: 400,
        origWorldBottomY: staves[2].bottomY + 800,
      })
      expect(pWorker.shots.map((s) => s.placement.blocks)).toEqual(pMain.shots.map((s) => s.placement.blocks))
      expect(pWorker.shots.map((s) => s.startSec)).toEqual(pMain.shots.map((s) => s.startSec))
      expect(pWorker.shots.map((s) => s.placement.scale)).toEqual(pMain.shots.map((s) => s.placement.scale))
    } finally {
      globalThis.DOMParser = savedDomParser
    }
  })

  it('sampleMotionRun returns exact fromP at t <= t0 with zero boundary snap', () => {
    const totalBars = 6
    const meter: MeterSpec = { numerator: 4, denominator: 4, totalMeasures: totalBars }
    const xml = buildXml(totalBars, [
      { id: 'P1', name: 'Flute', barBuilder: () => noteXml('G', 5, 16) },
      { id: 'P2', name: 'Oboe', barBuilder: () => noteXml('E', 5, 16) },
    ])
    const staves = makeStaves(['Flute', 'Oboe'])
    const measures = makeMeasures(totalBars)
    const ink = buildDefaultMeasureInkTable(staves, totalBars)
    const projection = buildContinuousScoreProjection({ musicXml: xml, meter })
    const hash = '0000111122223333'
    const model = buildOccurrencePassageModel({
      projection,
      staffGeoms: staves,
      measureGeoms: measures,
      inkTable: ink,
      alignment: linearAlign(totalBars, 3),
      durationSec: 18,
      globalDelayMs: 0,
      meter,
      rosterHash: hash,
    })
    const solver = createPlacementSolver({
      staffGeoms: staves,
      blocks: model.roster.blocks,
      measureGeoms: measures,
      inkTable: ink,
      medianStaffHeight: 720,
      origWorldTopY: 400,
      origWorldBottomY: staves[1].bottomY + 800,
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
      origWorldBottomY: staves[1].bottomY + 800,
      direction: {
        schemaVersion: 2,
        staffRosterHash: hash,
        shots: [
          { id: 's1', start: { m: 1 }, end: { m: 4 }, primary: ['P1'], fill: 'none' },
          { id: 's2', start: { m: 4 }, end: { m: 7 }, primary: ['P1', 'P2'], fill: 'none' },
        ],
      },
    })
    expect(plan.motion).toBeDefined()
    expect(plan.motion!).toHaveLength(1)
    const tr = plan.motion![0].transitions[0]
    expect(tr).toBeDefined()
    const atStart = sampleMotionRun(plan, plan.motion![0], tr.t0)
    expect(atStart.scale).toBe(plan.shots[0].placement.scale)
    expect(Array.from(atStart.layout.deltaY)).toEqual(Array.from(plan.shots[0].placement.layout.deltaY))
    expect(Array.from(atStart.layout.opacity)).toEqual(Array.from(plan.shots[0].placement.layout.opacity))
    expect(maskAdd(EMPTY_MASK, 0)).toEqual({ lo: 1, hi: 0 })
  })

  it('ADR-2 preserves explicit multi-block OR motif clauses verbatim while clustering exact-staves tutti', () => {
    const hash = '9988776655443322'
    const totalBars = 4
    const meter: MeterSpec = { numerator: 4, denominator: 4, totalMeasures: totalBars }
    const xml = buildXml(totalBars, [
      { id: 'P1', name: 'Flute 1', midiProgram: 74, barBuilder: () => noteXml('C', 5, 16) },
      { id: 'P2', name: 'Flute 2', midiProgram: 74, barBuilder: () => noteXml('E', 5, 16) },
      { id: 'P3', name: 'Violin 1', midiProgram: 41, barBuilder: () => noteXml('G', 5, 16) },
    ])
    const staves = makeStaves(['Flute 1', 'Flute 2', 'Violin 1'])
    const measures = makeMeasures(totalBars)
    const ink = buildDefaultMeasureInkTable(staves, totalBars)
    const projection = buildContinuousScoreProjection({ musicXml: xml, meter })
    const motifs: MotifDef[] = [
      {
        id: 'M1',
        code: 'M1',
        name: 'Flute Choir Cue',
        description: '',
        color: '#287D9F',
        occurrences: [
          {
            id: 'occ1',
            start: { m: 1, beat: 1 },
            end: { m: 5, beat: 1 },
            tickStart: 0,
            tickEnd: 4 * 1920,
            target: { families: ['woodwinds'], instruments: ['flute'] },
            role: 'climax',
          },
        ],
      },
    ]
    const model = buildOccurrencePassageModel({
      projection,
      staffGeoms: staves,
      measureGeoms: measures,
      inkTable: ink,
      alignment: linearAlign(totalBars, 3),
      durationSec: 12,
      globalDelayMs: 0,
      meter,
      rosterHash: hash,
      motifStaffRosterHash: hash,
      partStaffMap: buildPartStaffMap(xml),
      motifs,
    })
    expect(model.cues).toHaveLength(1)
    expect(model.cues[0].requirementBlockSets).toEqual([[0, 1]])
  })

  it('preserves alternating-chair explicit OR clauses verbatim without rewriting into AND (P1 regression)', () => {
    const hash = '1212343456567878'
    const meter: MeterSpec = { numerator: 4, denominator: 4, totalMeasures: 1 }
    // Flute 1 sounds on beat 1-2 ([0,960)), Flute 2 on beat 3-4 ([960,1920)), Violin continuously
    const xml = buildXml(1, [
      { id: 'P1', name: 'Flute 1', midiProgram: 74, barBuilder: () => noteXml('C', 5, 8) + restXml(8) },
      { id: 'P2', name: 'Flute 2', midiProgram: 74, barBuilder: () => restXml(8) + noteXml('E', 5, 8) },
      { id: 'P3', name: 'Violin 1', midiProgram: 41, barBuilder: () => noteXml('G', 4, 16) },
    ])
    const staves = makeStaves(['Flute 1', 'Flute 2', 'Violin 1'])
    const measures = makeMeasures(1)
    const ink = buildDefaultMeasureInkTable(staves, 1)
    const projection = buildContinuousScoreProjection({ musicXml: xml, meter })
    const motifs: MotifDef[] = [{
      id: 'M1', code: 'M1', name: 'Flutes', description: '', color: '#287D9F',
      occurrences: [{
        id: 'o1', start: { m: 1, beat: 1 }, end: { m: 2, beat: 1 }, tickStart: 0, tickEnd: 1920,
        target: { families: ['woodwinds'], instruments: ['flute'] }, role: 'climax',
      }],
    }]
    const model = buildOccurrencePassageModel({
      projection, staffGeoms: staves, measureGeoms: measures, inkTable: ink,
      alignment: linearAlign(1, 2), durationSec: 2, globalDelayMs: 0, meter,
      rosterHash: hash, motifStaffRosterHash: hash, partStaffMap: buildPartStaffMap(xml), motifs,
    })
    const solver = createPlacementSolver({
      staffGeoms: staves, blocks: model.roster.blocks, measureGeoms: measures, inkTable: ink,
      medianStaffHeight: 720, origWorldTopY: 400, origWorldBottomY: staves[2].bottomY + 800,
      hostW: 1920, hostH: 700, gutterWidth: 180, topPadPx: 8, bottomPadPx: 12, openingHeaderUnits: 200,
    })
    const tl = buildGapEvidenceAndKnots(model, solver, 0, 2, buildWorldXAtSec(model), DEFAULT_DIRECTOR_PARAMS)
    // BOTH halves of the bar MUST retain the explicit OR clause [0, 1] verbatim (NEVER narrowed to [0] and [1]!)
    for (const at of tl.atoms) {
      const mCl = at.clauses.find((c) => c.source === 'motif')
      expect(mCl?.blocks).toEqual([0, 1])
    }
  })

  it('keeps diverging C->D and D->C exact-staves lines as separate mandatory clusters per atom (P1 regression)', () => {
    const hash = 'ababcdcdefef0101'
    const meter: MeterSpec = { numerator: 4, denominator: 4, totalMeasures: 1 }
    const xml = buildXml(1, [
      { id: 'P1', name: 'Oboe 1', midiProgram: 69, barBuilder: () => noteXml('C', 5, 8) + noteXml('D', 5, 8) },
      { id: 'P2', name: 'Clarinet 1', midiProgram: 72, barBuilder: () => noteXml('D', 5, 8) + noteXml('C', 5, 8) },
    ])
    const staves = makeStaves(['Oboe 1', 'Clarinet 1'])
    const measures = makeMeasures(1)
    const ink = buildDefaultMeasureInkTable(staves, 1)
    const projection = buildContinuousScoreProjection({ musicXml: xml, meter })
    const motifs: MotifDef[] = [{
      id: 'M2', code: 'M2', name: 'Voice exchange', description: '', color: '#C94732',
      occurrences: [{
        id: 'o1', start: { m: 1, beat: 1 }, end: { m: 2, beat: 1 }, tickStart: 0, tickEnd: 1920,
        staves: ['P1', 'P2'], target: { families: ['woodwinds'] }, role: 'climax',
      }],
    }]
    const model = buildOccurrencePassageModel({
      projection, staffGeoms: staves, measureGeoms: measures, inkTable: ink,
      alignment: linearAlign(1, 2), durationSec: 2, globalDelayMs: 0, meter,
      rosterHash: hash, motifStaffRosterHash: hash, motifs,
    })
    const solver = createPlacementSolver({
      staffGeoms: staves, blocks: model.roster.blocks, measureGeoms: measures, inkTable: ink,
      medianStaffHeight: 720, origWorldTopY: 400, origWorldBottomY: staves[1].bottomY + 800,
      hostW: 1920, hostH: 700, gutterWidth: 180, topPadPx: 8, bottomPadPx: 12, openingHeaderUnits: 200,
    })
    const tl = buildGapEvidenceAndKnots(model, solver, 0, 2, buildWorldXAtSec(model), DEFAULT_DIRECTOR_PARAMS)
    // On every atom, Oboe (C vs D) and Clarinet (D vs C) have 0 instantaneous PC overlap -> 2 SEPARATE mandatory clauses!
    for (const at of tl.atoms) {
      const mClauses = at.clauses.filter((c) => c.source === 'motif').map((c) => c.blocks).sort((a, b) => a[0] - b[0])
      expect(mClauses).toEqual([[0], [1]])
    }
  })

  it('bounds non-recursive MUC extraction linearly, prevents packed-key/bit-31 collisions, and matches Python multi-instrument lookup', () => {
    // P1 #11: bit-31 signed compare, >=64 out-of-range guard, and disjoint packedConfigKey
    const m31 = blocksToMask([31])
    expect(maskIsSubset(m31, m31)).toBe(true)
    expect(maskToBlocks(blocksToMask([64]), 65)).toEqual([])
    expect(packedConfigKey(18, blocksToMask([0]))).not.toBe(packedConfigKey(18, blocksToMask([0, 55])))

    // P1 #5: 16 infeasible singleton clauses extract MUC linearly without exponential recursion
    const names = Array.from({ length: 16 }, (_, i) => `S${i}`)
    const staves = makeStaves(names)
    const measures = makeMeasures(2)
    const ink = buildDefaultMeasureInkTable(staves, 2)
    const blocks: RigidBlock[] = names.map((label, id) => ({
      id, startStaff: id, endStaff: id, staffIndices: [id], topology: 'single',
      partId: `P${id + 1}`, canonicalRef: `P${id + 1}`, label, family: 'strings',
    }))
    const solver = createPlacementSolver({
      staffGeoms: staves, blocks, measureGeoms: measures, inkTable: ink,
      medianStaffHeight: 720, origWorldTopY: 400, origWorldBottomY: staves[15].bottomY + 800,
      hostW: 1920, hostH: 100, gutterWidth: 180, topPadPx: 8, bottomPadPx: 12, openingHeaderUnits: 200,
    })
    const singletons: HardClause[] = names.map((_, i) => ({ id: `s${i}`, source: 'prominence', blocks: [i] }))
    const mucRes = solveMandatoryCoresBnB(singletons, solver.scaleForTier(18), [400, 2600], solver, 16, 4, 1500)
    expect(mucRes.status).toBe('infeasible')
    expect(mucRes.nodesVisited).toBeLessThanOrEqual(40) // linear O(N), never 49,152!
    expect(mucRes.muc?.length).toBeGreaterThanOrEqual(2)

    // P2 #1: multiple <midi-instrument> where only the second declares <midi-program>1</midi-program> -> grand topology
    const multiMidiXml = `<?xml version="1.0"?><score-partwise version="4.0"><part-list>
      <score-part id="P1"><part-name>Keyboard</part-name>
        <midi-instrument id="P1-I1"><midi-channel>1</midi-channel></midi-instrument>
        <midi-instrument id="P1-I2"><midi-channel>2</midi-channel><midi-program>1</midi-program></midi-instrument>
      </score-part></part-list>
      <part id="P1"><measure number="1"><attributes><divisions>4</divisions><staves>2</staves></attributes>
        <note><pitch><step>C</step><octave>4</octave></pitch><duration>16</duration><staff>1</staff></note>
      </measure></part></score-partwise>`
    const roster = extractScoreRosterFromXml(multiMidiXml)
    expect(roster.parts[0].topology).toBe('grand')
    expect(roster.parts[0].midiProgram).toBe(1)
  })

  it('enforces NO_FEASIBLE_TRANSITION diagnostic, J-cut prev.startSec bound after holds, and nonlinear perfTickAtSec', () => {
    const hash = 'feedfacecafebeef'
    const meter: MeterSpec = { numerator: 4, denominator: 4, totalMeasures: 4 }
    const xml = buildXml(4, [
      { id: 'P1', name: 'Flute', barBuilder: () => noteXml('G', 5, 16) },
      { id: 'P2', name: 'Violin 1', barBuilder: () => noteXml('E', 5, 16) },
    ])
    const staves = makeStaves(['Flute', 'Violin 1'])
    const measures = makeMeasures(4)
    const ink = buildDefaultMeasureInkTable(staves, 4)
    const projection = buildContinuousScoreProjection({ musicXml: xml, meter })
    // Nonlinear interior anchor: bar 1 lasts 4s, with tick 960 at t = 1.0s!
    const nonLinearAlign: AlignmentPoint[] = [
      { tick: 0, m: 1, beat: 1, timeSec: 0 },
      { tick: 960, m: 1, beat: 3, timeSec: 1.0 },
      { tick: 1920, m: 2, beat: 1, timeSec: 4.0 },
      { tick: 3840, m: 3, beat: 1, timeSec: 4.4 },
      { tick: 5760, m: 4, beat: 1, timeSec: 4.8 },
      { tick: 7680, m: 5, beat: 1, timeSec: 8.8 },
    ]
    const model = buildOccurrencePassageModel({
      projection, staffGeoms: staves, measureGeoms: measures, inkTable: ink,
      alignment: nonLinearAlign, durationSec: 8.8, globalDelayMs: 0, meter, rosterHash: hash,
    })
    // P2 #5: exact nonlinear inverse alignment!
    expect(model.perfTickAtSec(1.0)).toBe(960)

    const solver = createPlacementSolver({
      staffGeoms: staves, blocks: model.roster.blocks, measureGeoms: measures, inkTable: ink,
      medianStaffHeight: 720, origWorldTopY: 400, origWorldBottomY: staves[1].bottomY + 800,
      hostW: 1920, hostH: 700, gutterWidth: 180, topPadPx: 8, bottomPadPx: 12, openingHeaderUnits: 200,
    })
    // P1 #6: two adjacent 0.4s disjoint authored shots (bars 2 & 3 = [4.0,4.4) and [4.4,4.8)) cannot fit 1.2s disjoint swap -> NO_FEASIBLE_TRANSITION!
    const plan = planDirectedPresentation({
      model, solver, meter, hostW: 1920, hostH: 700, topPadPx: 8, bottomPadPx: 12,
      origWorldTopY: 400, origWorldBottomY: staves[1].bottomY + 800,
      direction: {
        schemaVersion: 2, staffRosterHash: hash,
        shots: [
          { id: 'sh1', start: { m: 1 }, end: { m: 2 }, primary: ['P1'], fill: 'none' },
          { id: 'sh2', start: { m: 2 }, end: { m: 3 }, primary: ['P2'], fill: 'none' },
          { id: 'sh3', start: { m: 3 }, end: { m: 4 }, primary: ['P1'], fill: 'none' },
          { id: 'sh4', start: { m: 4 }, end: { m: 5 }, primary: ['P2'], fill: 'none' },
        ],
      },
    })
    expect(plan.diagnostics.some((d) => d.code === 'NO_FEASIBLE_TRANSITION')).toBe(true)

    // P1 #8: J-cut after a zero-motion hold must never start before `prev.startSec`!
    const s32 = solver.scaleForTier(32)
    const pA = solver.placeFixed([0], s32, [400, 9200])!
    const pB = solver.placeFixed([1], s32, [400, 9200])!
    const mkShot = (id: string, s0: number, s1: number, p: typeof pA, kind: 'none' | 'move'): PlannedShot => ({
      id, intent: 'focus', source: 'authored', seqStart: 0, seqEnd: 3, perfTickStart: 0, perfTickEnd: 7680,
      startSec: s0, endSec: s1, placement: p, primaryMask: p.visibleMask, omissions: [],
      transition: { kind, startSec: s0, endSec: s0, outgoing: [], retained: [], incoming: [] },
    })
    const holdSeq = [
      mkShot('a1', 0, 5, pA, 'none'),
      mkShot('b1', 5, 8, pB, 'move'),
      mkShot('b2', 8, 8.2, pB, 'move'), // 0.2s hold!
      mkShot('a2', 8.2, 12, pA, 'move'),
    ]
    const compiledHold = compileMotionRuns(holdSeq, staves, model.roster.blocks, solver, buildWorldXAtSec(model))
    for (const run of compiledHold.runs) {
      for (const tr of run.transitions) {
        expect(tr.t0).toBeGreaterThanOrEqual(holdSeq[tr.fromShotIndex].startSec - 1e-6)
      }
    }
  })

  it('matches brute-force pair gap bit-for-bit on fractional Float32 profiles and keeps strict <=4.0s knots under 5e-13 merge', () => {
    // P2 #2: fractional Float32 profile bit-exact pairGap
    const binCount = 300
    const staves = makeStaves(['S0', 'S1'])
    const coarse = buildDefaultMeasureInkTable(staves, 2)
    const top0 = new Float32Array(binCount), bot0 = new Float32Array(binCount)
    const top1 = new Float32Array(binCount), bot1 = new Float32Array(binCount)
    for (let i = 0; i < binCount; i++) {
      top0[i] = (i * 0.37) % 97.13
      bot0[i] = (i * 0.73 + 11.125) % 131.7
      top1[i] = (i * 0.53 + 7.3) % 109.9
      bot1[i] = (i * 0.29) % 83.4
    }
    const profiles = [
      { blockId: 0, xOrigin: 0, binWidth: 40, binCount, top: top0, bottom: bot0 },
      { blockId: 1, xOrigin: 0, binWidth: 40, binCount, top: top1, bottom: bot1 },
    ]
    const idx = createInkProfileRangeIndex({
      generation: 1, staffCount: 2, blockCount: 2, measureCount: 2, coarse,
      xOrigin: 0, binWidth: 40, binCount, profiles, dependencies: [],
      familyByBlock: ['strings', 'strings'],
      blockTopPad: new Float32Array(4), blockBotPad: new Float32Array(4), blockSpanH: new Float64Array([720, 720]),
    })
    for (let lo = 0; lo < binCount; lo += 13) {
      for (let hi = lo; hi < binCount; hi += 29) {
        expect(idx.queryPairGap(0, 1, lo, hi, 540, 80)).toBe(computeProfilePairGap(profiles[0], profiles[1], lo, hi, 540, 80))
      }
    }

    // P2 #3: non-knot timestamp at `4 - 5e-13` merging with planned knot at `4.0` never exceeds strict 4.0s!
    const meter: MeterSpec = { numerator: 4, denominator: 4, totalMeasures: 2 }
    const xml = buildXml(2, [{ id: 'P1', name: 'Flute', barBuilder: () => restXml(16) }])
    const s1 = makeStaves(['Flute']), m2 = makeMeasures(2), ink2 = buildDefaultMeasureInkTable(s1, 2)
    const proj = buildContinuousScoreProjection({ musicXml: xml, meter })
    const model = buildOccurrencePassageModel({
      projection: proj, staffGeoms: s1, measureGeoms: m2, inkTable: ink2,
      alignment: [
        { tick: 0, m: 1, beat: 1, timeSec: 0 },
        { tick: 1920, m: 2, beat: 1, timeSec: 4 - 5e-13 },
        { tick: 3840, m: 3, beat: 1, timeSec: 8 },
      ],
      durationSec: 8, globalDelayMs: 0, meter,
    })
    const solver = createPlacementSolver({
      staffGeoms: s1, blocks: model.roster.blocks, measureGeoms: m2, inkTable: ink2,
      medianStaffHeight: 720, origWorldTopY: 400, origWorldBottomY: s1[0].bottomY + 800,
      hostW: 1920, hostH: 700, gutterWidth: 180, topPadPx: 8, bottomPadPx: 12, openingHeaderUnits: 200,
    })
    const tl = buildGapEvidenceAndKnots(model, solver, 0, 8, buildWorldXAtSec(model), DEFAULT_DIRECTOR_PARAMS)
    for (let k = 0; k < tl.K; k++) {
      expect(tl.knotSec[k + 1] - tl.knotSec[k]).toBeLessThanOrEqual(4.0)
    }
  })

  it('subdivides disjoint unique-only solo knots, enforces strict MUC minimality, and preserves Top-M tie prefix (Round-2 regressions)', () => {
    // 1. Disjoint sequential solos inside 3s at tight 80px availH (fits 1 block at 32px, not 2):
    //    Block 0 sounds on [0, 0.5), silence [0.5, 2.5), Block 1 sounds on [2.5, 3.0) -> MUST NOT report INFEASIBLE_REQUIREMENTS!
    const meter3: MeterSpec = { numerator: 3, denominator: 4, totalMeasures: 1 }
    // Divisions = 4 -> 12 ticks/bar; 0.5s out of 3s = 2 ticks!
    const xmlDisjoint = `<?xml version="1.0"?><score-partwise version="4.0"><part-list>
      <score-part id="P1"><part-name>Flute</part-name></score-part>
      <score-part id="P2"><part-name>Violin 1</part-name></score-part>
    </part-list>
    <part id="P1"><measure number="1"><attributes><divisions>4</divisions><time><beats>3</beats><beat-type>4</beat-type></time></attributes>
      ${noteXml('G', 5, 2)}${restXml(10)}</measure></part>
    <part id="P2"><measure number="1"><attributes><divisions>4</divisions><time><beats>3</beats><beat-type>4</beat-type></time></attributes>
      ${restXml(10)}${noteXml('E', 5, 2)}</measure></part></score-partwise>`
    const s2 = makeStaves(['Flute', 'Violin 1'])
    const m1 = makeMeasures(1)
    const ink1 = buildDefaultMeasureInkTable(s2, 1)
    const proj1 = buildContinuousScoreProjection({ musicXml: xmlDisjoint, meter: meter3 })
    const modelDisj = buildOccurrencePassageModel({
      projection: proj1, staffGeoms: s2, measureGeoms: m1, inkTable: ink1,
      alignment: [
        { tick: 0, m: 1, beat: 1, timeSec: 0 },
        { tick: 1440, m: 2, beat: 1, timeSec: 3.0 },
      ],
      durationSec: 3.0, globalDelayMs: 0, meter: meter3,
    })
    // hostH = 100 -> availH = 80px -> 1 block fits at 32px (~76px), 2 blocks need ~84px at 18px!
    const solver80 = createPlacementSolver({
      staffGeoms: s2, blocks: modelDisj.roster.blocks, measureGeoms: m1, inkTable: ink1,
      medianStaffHeight: 720, origWorldTopY: 400, origWorldBottomY: s2[1].bottomY + 800,
      hostW: 1920, hostH: 100, gutterWidth: 180, topPadPx: 8, bottomPadPx: 12, openingHeaderUnits: 200,
    })
    const planDisj = planDirectedPresentation({
      model: modelDisj, solver: solver80, meter: meter3, hostW: 1920, hostH: 100,
      topPadPx: 8, bottomPadPx: 12, origWorldTopY: 400, origWorldBottomY: s2[1].bottomY + 800,
    })
    expect(planDisj.diagnostics.some((d) => d.code === 'INFEASIBLE_REQUIREMENTS')).toBe(false)
    expect(planDisj.shots.length).toBeGreaterThanOrEqual(2)
    expect(Math.min(...planDisj.shots.map((s) => s.placement.staffPx))).toBeGreaterThanOrEqual(DIRECTED_MIN_STAFF_PX - 0.1)

    // 2. Strict MUC minimality: 9 disjoint OR-pairs [0,1]..[16,17] + redundant superset [0,1,2] at capacity <= 8 -> MUC length MUST be 9!
    const names18 = Array.from({ length: 18 }, (_, i) => `S${i}`)
    const staves18 = makeStaves(names18)
    const ink18 = buildDefaultMeasureInkTable(staves18, 1)
    const blocks18: RigidBlock[] = names18.map((label, id) => ({
      id, startStaff: id, endStaff: id, staffIndices: [id], topology: 'single',
      partId: `P${id + 1}`, canonicalRef: `P${id + 1}`, label, family: 'strings',
    }))
    // Pick hostH so exactly 8 blocks fit at 18px (~43px/block -> availH = 360 -> 8 fit, 9 overflow!)
    const solverCap8 = createPlacementSolver({
      staffGeoms: staves18, blocks: blocks18, measureGeoms: m1, inkTable: ink18,
      medianStaffHeight: 720, origWorldTopY: 400, origWorldBottomY: staves18[17].bottomY + 800,
      hostW: 1920, hostH: 380, gutterWidth: 180, topPadPx: 8, bottomPadPx: 12, openingHeaderUnits: 200,
    })
    const w8: readonly [number, number] = [400, 2600]
    const s18 = solverCap8.scaleForTier(18)
    expect(solverCap8.fitsFixed([0, 1, 2, 3, 4, 5, 6, 7], s18, w8)).toBe(true)
    expect(solverCap8.fitsFixed([0, 1, 2, 3, 4, 5, 6, 7, 8], s18, w8)).toBe(false)
    const pairs10: HardClause[] = [
      ...Array.from({ length: 9 }, (_, i) => ({ id: `p${i}`, source: 'motif' as const, blocks: [2 * i, 2 * i + 1] })),
      { id: 'redundant', source: 'motif', blocks: [0, 1, 2] },
    ]
    const muc10 = solveMandatoryCoresBnB(pairs10, s18, w8, solverCap8, 18, 4, 1500)
    expect(muc10.status).toBe('infeasible')
    expect(muc10.muc).toHaveLength(9)
    expect(muc10.muc!.some((c) => c.id === 'redundant')).toBe(false)

    // 3. Exact Top-M tie-breaking prefix invariance: 5 identical-value independent blocks, capacity 2, mandatory block 0
    const meter1: MeterSpec = { numerator: 4, denominator: 4, totalMeasures: 1 }
    const pitches: Array<[string, number]> = [['C', 5], ['D', 5], ['E', 5], ['F', 5], ['G', 5]]
    const xmlTie = buildXml(1, pitches.map(([st, oc], i) => ({
      id: `P${i + 1}`, name: `V${i}`, barBuilder: () => noteXml(st, oc, 16),
    })))
    const s5 = makeStaves(['V0', 'V1', 'V2', 'V3', 'V4'])
    const ink5 = buildDefaultMeasureInkTable(s5, 1)
    const proj5 = buildContinuousScoreProjection({ musicXml: xmlTie, meter: meter1 })
    const modelTie = buildOccurrencePassageModel({
      projection: proj5, staffGeoms: s5, measureGeoms: m1, inkTable: ink5,
      alignment: linearAlign(1, 2), durationSec: 2, globalDelayMs: 0, meter: meter1,
    })
    const solverCap2 = createPlacementSolver({
      staffGeoms: s5, blocks: modelTie.roster.blocks, measureGeoms: m1, inkTable: ink5,
      medianStaffHeight: 720, origWorldTopY: 400, origWorldBottomY: s5[4].bottomY + 800,
      hostW: 1920, hostH: 121, gutterWidth: 180, topPadPx: 8, bottomPadPx: 12, openingHeaderUnits: 200,
    })
    const tlTie = buildGapEvidenceAndKnots(modelTie, solverCap2, 0, 2, buildWorldXAtSec(modelTie), DEFAULT_DIRECTOR_PARAMS)
    // Make all 5 blocks have exact equal salience 1.0 in atom 0 so all 2-block subsets containing block 0 tie!
    for (let b = 0; b < 5; b++) tlTie.atoms[0].v[b] = 1.0
    const top1 = generateTopMSubsetsExactOrGuided(modelTie, tlTie, solverCap2, 0, tlTie.atoms.length, 18, w8, blocksToMask([0]), DEFAULT_DIRECTOR_PARAMS, 1)
    const top6 = generateTopMSubsetsExactOrGuided(modelTie, tlTie, solverCap2, 0, tlTie.atoms.length, 18, w8, blocksToMask([0]), DEFAULT_DIRECTOR_PARAMS, 6)
    expect(top1[0]).toEqual(top6[0])

    // 4. F1 regression: verifyPlacementSubsetStrict enforces cross-family break increment consistently with placeFixed!
    const famStaves = makeStaves(['Flute', 'Horn'])
    const famMeasures = makeMeasures(2)
    const famInk = buildDefaultMeasureInkTable(famStaves, 2)
    const famBlocks: RigidBlock[] = [
      { id: 0, startStaff: 0, endStaff: 0, topology: 'single', partId: 'P1', canonicalRef: 'P1' },
      { id: 1, startStaff: 1, endStaff: 1, topology: 'single', partId: 'P2', canonicalRef: 'P2' },
    ]
    const famInkGeom = buildSyntheticSceneInkGeometry({
      staffGeoms: famStaves,
      blocks: famBlocks,
      measureGeoms: famMeasures,
      coarse: famInk,
      medianStaffHeight: 720,
      familyByBlock: ['wind', 'brass'],
    })
    // Stamp bar-2 excursion on block 0 so pBar1's gap lies strictly between `rawGap2` and `famGap2`!
    const famSolverBase = createPlacementSolver({
      staffGeoms: famStaves, blocks: famBlocks, measureGeoms: famMeasures, inkTable: famInk,
      inkGeometry: famInkGeom, familyByBlock: ['wind', 'brass'],
      medianStaffHeight: 720, origWorldTopY: 400, origWorldBottomY: famStaves[1].bottomY + 800,
      hostW: 1920, hostH: 150, gutterWidth: 180, topPadPx: 8, bottomPadPx: 12, openingHeaderUnits: 200,
    })
    const s24 = famSolverBase.scaleForTier(24)
    const pBar1 = famSolverBase.placeFixed([0, 1], s24, [400, 2200])!
    expect(pBar1).not.toBeNull()
    const actualGapWorld =
      (famStaves[1].topY + pBar1.layout.deltaY[1]) - (famStaves[0].bottomY + pBar1.layout.deltaY[0])
    // Set bar-2 downward ink so rawGap2 < actualGapWorld < famGap2 (exact F1 counterexample!)
    const targetBotInk = Math.max(0, Math.round(actualGapWorld - 150 - (famInkGeom.profiles[1].top[20] ?? 0)))
    for (let k = 0; k < famInkGeom.binCount; k++) {
      const bx = famInkGeom.xOrigin + k * famInkGeom.binWidth
      if (bx >= 2600 && bx <= 4800) famInkGeom.profiles[0].bottom[k] = targetBotInk
    }
    const famSolver = createPlacementSolver({
      staffGeoms: famStaves, blocks: famBlocks, measureGeoms: famMeasures, inkTable: famInk,
      inkGeometry: famInkGeom, familyByBlock: ['wind', 'brass'],
      medianStaffHeight: 720, origWorldTopY: 400, origWorldBottomY: famStaves[1].bottomY + 800,
      hostW: 1920, hostH: 150, gutterWidth: 180, topPadPx: 8, bottomPadPx: 12, openingHeaderUnits: 200,
    })
    const rawGap2 = famSolver.measurePairGapForWorldWindow(0, 1, [2600, 4800])
    const famGap2 = famSolver.measurePairGapWithFamilyForWorldWindow(0, 1, [2600, 4800])
    expect(actualGapWorld).toBeGreaterThanOrEqual(rawGap2)
    expect(actualGapWorld).toBeLessThan(famGap2 - 5)
    expect(verifyPlacementSubsetStrict(pBar1, [0, 1], [2600, 4800], famSolver, famStaves, famBlocks).ok).toBe(false)
  })
})
