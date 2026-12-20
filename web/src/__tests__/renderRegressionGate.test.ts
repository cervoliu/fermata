// @vitest-environment jsdom
/**
 * Layer 1 Rendering Regression Gate (fast, deterministic, zero external deps).
 *
 * Locks down the 4 highest-recurrence rendering/director bug classes found in git history:
 *   1. Director multi-frame continuity (60fps), rigid grand-staff spacing, viewport bounds, and authored guide handoffs
 *   2. Real repeat-unfolding projection & PCHIP scroll camera monotonicity across dense grace-note clusters
 *   3. Dirty MusicXML normalization & SMuFL PUA / multi-class collision hygiene
 *   4. Random-access frame sampling determinism & recording timing rebind parity
 */
import { describe, expect, it } from 'vitest'
import { normalizeFullScoreMusicXml } from '../core/fullScoreNormalizer'
import type { DirectionFile, MeterSpec } from '../core/types'
import { buildContinuousScoreProjection } from '../plugins/score-verovio/continuousScoreProjection'
import { planDirectedPresentation } from '../plugins/score-verovio/directorPlanner'
import {
  buildOccurrencePassageModel,
  rebindPassageModelTiming,
} from '../plugins/score-verovio/occurrencePassageModel'
import {
  buildDefaultMeasureInkTable,
  createPlacementSolver,
} from '../plugins/score-verovio/placementSolver'
import {
  createPchipScrollCamera,
  type CameraKnot,
} from '../plugins/score-verovio/scrollCamera'
import { samplePresentationPlan } from '../plugins/score-verovio/trajectorySampler'
import {
  hasSmuflMetronomePua,
  resolveDirCollisions,
  upgradeSmuflMetronomePuaInMei,
} from '../plugins/score-verovio/verovioToolkit'

const SVG_NS = 'http://www.w3.org/2000/svg'

interface PartBlueprint {
  id: string
  name: string
  staves?: number
  active: (m: number) => boolean
}

function buildStressOrchestraXml(
  parts: readonly PartBlueprint[],
  totalMeasures: number,
  opts?: {
    pickupBeats?: number
    repeat?: { start: number; end: number }
  }
): string {
  const pickupBeats = opts?.pickupBeats ?? 0
  const partList = parts
    .map((p) => `    <score-part id="${p.id}"><part-name>${p.name}</part-name></score-part>`)
    .join('\n')

  const partBodies = parts
    .map((p, partIdx) => {
      const staves = p.staves ?? 1
      const measures: string[] = []
      const startM = pickupBeats > 0 ? 0 : 1
      for (let m = startM; m <= totalMeasures; m++) {
        const isFirst = m === startM
        const beatsInBar = m === 0 ? pickupBeats : 4
        const stavesXml = staves > 1 ? `<staves>${staves}</staves>` : ''
        const clefsXml =
          staves > 1
            ? '<clef number="1"><sign>G</sign><line>2</line></clef><clef number="2"><sign>F</sign><line>4</line></clef>'
            : '<clef><sign>G</sign><line>2</line></clef>'
        const attrs = isFirst
          ? `<attributes><divisions>2</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time>${stavesXml}${clefsXml}</attributes>`
          : ''
        const leftBarline =
          opts?.repeat && m === opts.repeat.start
            ? '<barline location="left"><bar-style>heavy-light</bar-style><repeat direction="forward"/></barline>'
            : ''
        const rightBarline =
          opts?.repeat && m === opts.repeat.end
            ? '<barline location="right"><bar-style>light-heavy</bar-style><repeat direction="backward"/></barline>'
            : ''

        const isActive = p.active(m)
        const durUnits = beatsInBar * 2
        const staffBodies: string[] = []
        for (let s = 1; s <= staves; s++) {
          const staffTag = staves > 1 ? `<staff>${s}</staff>` : ''
          const voiceTag = `<voice>${s}</voice>`
          if (isActive) {
            const notes: string[] = []
            for (let b = 0; b < beatsInBar; b++) {
              // Include real grace notes on downbeats of bars 2 and 6 in Flute
              if (partIdx === 0 && s === 1 && b === 0 && (m === 2 || m === 6)) {
                notes.push(
                  `<note><grace slash="yes"/><pitch><step>F</step><octave>5</octave></pitch>${voiceTag}<type>eighth</type>${staffTag}</note>`
                )
              }
              const step = ['C', 'D', 'E', 'G'][(m + b + s) % 4]
              const oct = s === 2 ? 3 : 4 + ((m + b) % 2)
              notes.push(
                `<note><pitch><step>${step}</step><octave>${oct}</octave></pitch><duration>2</duration>${voiceTag}<type>quarter</type>${staffTag}</note>`
              )
            }
            staffBodies.push(notes.join(''))
          } else {
            staffBodies.push(
              `<note><rest/><duration>${durUnits}</duration>${voiceTag}<type>whole</type>${staffTag}</note>`
            )
          }
          if (s < staves) {
            staffBodies.push(`<backup><duration>${durUnits}</duration></backup>`)
          }
        }
        const mAttr = m === 0 ? 'number="0" implicit="yes"' : `number="${m}"`
        measures.push(`    <measure ${mAttr}>${leftBarline}${attrs}${staffBodies.join('')}${rightBarline}</measure>`)
      }
      return `  <part id="${p.id}">\n${measures.join('\n')}\n  </part>`
    })
    .join('\n')

  return `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">
  <part-list>
${partList}
  </part-list>
${partBodies}
</score-partwise>`
}

function buildSyntheticScene(
  staffLabels: readonly string[],
  occurrences: readonly { seq: number; m: number; label: string }[]
) {
  const staffPitch = 2100
  const staffHeight = 720
  const staffGeoms = staffLabels.map((label, staffIdx) => {
    const topY = 1000 + staffIdx * staffPitch
    return {
      label,
      staffIdx,
      topY,
      centerY: topY + staffHeight / 2,
      bottomY: topY + staffHeight,
      height: staffHeight,
      lineCount: 5,
    }
  })
  const measureGeoms = occurrences.map((occ) => {
    const left = occ.seq * 3600
    return {
      mNum: occ.m,
      printedLabel: occ.label,
      svgId: `occ_${occ.seq}_m${occ.m}`,
      left,
      contentLeft: left + 180,
      right: left + 3600,
      inkLeft: left,
      inkRight: left + 3600,
    }
  })
  const inkTable = buildDefaultMeasureInkTable(staffGeoms, occurrences.length)
  const lastStaff = staffGeoms[staffGeoms.length - 1]
  const viewport = {
    hostW: 1920,
    hostH: 720,
    topPadPx: 10,
    bottomPadPx: 14,
    origWorldTopY: 400,
    origWorldBottomY: lastStaff.bottomY + 600,
  }
  return { staffGeoms, measureGeoms, inkTable, viewport }
}

describe('Layer 1 Render Regression Gate — Director 60fps continuity, repeats & handoffs', () => {
  const parts: PartBlueprint[] = [
    { id: 'P1', name: 'Flute', active: (m) => m <= 6 || m >= 13 },
    { id: 'P2', name: 'Oboe', active: (m) => m >= 3 && m <= 10 },
    { id: 'P3', name: 'Clarinet in Bb', active: (m) => m >= 5 && m <= 12 },
    { id: 'P4', name: 'Horn in F', active: (m) => m >= 7 && m <= 14 },
    { id: 'P5', name: 'Piano', staves: 2, active: (m) => m >= 1 && m <= 16 },
    { id: 'P6', name: 'Violin I', active: (m) => m <= 8 || m >= 11 },
    { id: 'P7', name: 'Violoncello', active: (m) => m >= 0 },
  ]
  const staffLabels = ['Flute', 'Oboe', 'Clarinet in Bb', 'Horn in F', 'Piano RH', 'Piano LH', 'Violin I', 'Violoncello']
  const totalMeasures = 16
  // Real repeat unfolding: pickup m=0..8, then repeat bars 5..16
  const meter: MeterSpec = {
    numerator: 4,
    denominator: 4,
    totalMeasures,
    irregularBars: [{ m: 0, ticks: 480 }],
  }
  const repeatSegments: readonly [number, number][] = [
    [0, 8],
    [5, 16],
  ]
  const musicXml = buildStressOrchestraXml(parts, totalMeasures, {
    pickupBeats: 1,
    repeat: { start: 5, end: 8 },
  })
  const projection = buildContinuousScoreProjection({ musicXml, meter, segments: repeatSegments })
  const occs = projection.occurrences.map((o) => ({
    seq: o.seq,
    m: o.urtextM,
    label: o.printedLabel,
  }))
  const { staffGeoms, measureGeoms, inkTable, viewport } = buildSyntheticScene(staffLabels, occs)
  const rosterHash = 'gate_orchestra_v1'
  const secPerBar = 2.4

  const alignment = [
    ...projection.occurrences.map((o) => ({
      tick: o.perfTickStart,
      m: o.urtextM,
      beat: o.urtextM === 0 ? 4 : 1,
      timeSec: (o.perfTickStart / 1920) * secPerBar,
    })),
    {
      tick: projection.totalPerfTicks,
      m: totalMeasures,
      beat: 4,
      timeSec: (projection.totalPerfTicks / 1920) * secPerBar,
    },
  ]
  const durationSec = alignment[alignment.length - 1].timeSec

  const model = buildOccurrencePassageModel({
    projection,
    meter,
    staffGeoms,
    measureGeoms,
    inkTable,
    rosterHash,
    alignment,
    durationSec,
    globalDelayMs: 0,
  })
  const solver = createPlacementSolver({
    ...viewport,
    staffGeoms,
    measureGeoms,
    inkTable,
    blocks: model.roster.blocks,
    medianStaffHeight: 720,
    gutterWidth: 180,
    openingHeaderUnits: 200,
  })
  const direction: DirectionFile = {
    schemaVersion: 2,
    staffRosterHash: rosterHash,
    shots: [
      { id: 'opening-winds', start: { m: 0 }, end: { m: 5 }, primary: ['P1', 'P5'], fill: 'auto' },
      { id: 'repeat-brass', pass: 2, start: { m: 5 }, end: { m: 9 }, primary: ['P3', 'P4', 'P5'], fill: 'auto' },
      { id: 'finale-strings', start: { m: 11 }, end: { m: 17 }, primary: ['P6', 'P7'], fill: 'auto' },
    ],
  }
  const plan = planDirectedPresentation({
    ...viewport,
    model,
    meter,
    solver,
    direction,
  })

  it('unfolds repeat occurrences onto a strictly monotonic perfTick timeline', () => {
    // m=0..8 (9 bars) + m=5..16 (12 bars) = 21 occurrences
    expect(projection.occurrences.length).toBe(21)
    expect(projection.isIdentity).toBe(false)
    const bar5Passes = projection.occurrences.filter((o) => o.urtextM === 5)
    expect(bar5Passes.length).toBe(2)
    expect(bar5Passes[1].perfTickStart).toBeGreaterThan(bar5Passes[0].perfTickEnd)
    for (let i = 1; i < projection.occurrences.length; i++) {
      expect(projection.occurrences[i].perfTickStart).toBe(
        projection.occurrences[i - 1].perfTickEnd
      )
    }
  })

  it('enforces runtime-grade 60fps continuity, non-overlap, rigid grand-staff spacing, and viewport bounds', () => {
    const fps = 60
    const totalFrames = Math.ceil(plan.durationSec * fps)
    expect(totalFrames).toBeGreaterThan(1000)

    const grandBlocks = plan.blocks.filter((b) => b.endStaff > b.startStaff)
    expect(grandBlocks.length).toBeGreaterThanOrEqual(1)

    const prevY = new Float64Array(plan.staffCount)
    const prevOp = new Float64Array(plan.staffCount)
    const prevVis = new Uint8Array(plan.staffCount)
    let hasPrev = false
    let transitionsObserved = 0

    for (let f = 0; f <= totalFrames; f++) {
      const t = Math.min(plan.durationSec, f / fps)
      const frame = samplePresentationPlan(plan, t)
      if (frame.inTransition) transitionsObserved++

      expect(Number.isFinite(frame.scale) && frame.scale > 0).toBe(true)
      expect(Number.isFinite(frame.offsetY)).toBe(true)
      expect(Number.isFinite(frame.svgH) && frame.svgH > 0).toBe(true)
      expect(Number.isFinite(frame.playheadX)).toBe(true)

      // Visible rigid blocks (grand staves) must maintain identical deltaY within <0.5px
      for (const block of grandBlocks) {
        const startVis = frame.layout.visible[block.startStaff] > 0 && frame.layout.opacity[block.startStaff] > 0.05
        if (!startVis) continue
        const refDelta = frame.layout.deltaY[block.startStaff]
        for (let s = block.startStaff + 1; s <= block.endStaff; s++) {
          const curVis = frame.layout.visible[s] > 0 && frame.layout.opacity[s] > 0.05
          if (!curVis) continue
          const driftPx = Math.abs(frame.layout.deltaY[s] - refDelta) * frame.scale
          expect(driftPx, `frame ${f} visible grand-staff drift ${driftPx.toFixed(3)}px`).toBeLessThan(0.5)
        }
      }

      // Check cut crossing (only real cut boundaries exempt single-frame step limits)
      const isCutCrossing = plan.shots.some(
        (sh) => sh.transition.kind === 'cut' && Math.abs(t - sh.startSec) <= 1.5 / fps
      )

      let prevBot = -Infinity
      let visibleCount = 0

      for (let s = 0; s < plan.staffCount; s++) {
        const vis = frame.layout.visible[s] > 0
        const op = vis ? frame.layout.opacity[s] : 0
        const dy = frame.layout.deltaY[s]
        expect(Number.isFinite(dy)).toBe(true)
        expect(Number.isFinite(op) && op >= 0 && op <= 1).toBe(true)

        // Exact runtime projection formula from trajectorySampler.ts:326-328
        const sg = staffGeoms[s]
        const yTop = (sg.topY + dy) * frame.scale + frame.offsetY
        const yBot = (sg.bottomY + dy) * frame.scale + frame.offsetY
        const yMid = 0.5 * (yTop + yBot)

        if (vis && op > 0.05) {
          visibleCount++
          // Runtime auditor clip threshold: 1.5px
          expect(yTop, `frame ${f} staff ${sg.label} clipped above viewport (${yTop.toFixed(1)})`).toBeGreaterThanOrEqual(-1.5)
          expect(yBot, `frame ${f} staff ${sg.label} clipped below viewport (${yBot.toFixed(1)})`).toBeLessThanOrEqual(viewport.hostH + 1.5)

          // Runtime auditor collision threshold: 0.5px
          if (prevBot > -Infinity) {
            expect(
              yTop,
              `frame ${f} (t=${t.toFixed(2)}s): ${sg.label} yTop=${yTop.toFixed(1)} overlaps prevBot=${prevBot.toFixed(1)}`
            ).toBeGreaterThanOrEqual(prevBot - 0.5)
          }
          prevBot = yBot
        }

        if (hasPrev && !isCutCrossing) {
          // Runtime auditor opacity-snap threshold: 0.08 per 60fps frame
          const dop = Math.abs(op - prevOp[s])
          expect(
            dop,
            `frame ${f} (t=${t.toFixed(2)}s) ${sg.label} opacity snap ${prevOp[s].toFixed(2)} -> ${op.toFixed(2)}`
          ).toBeLessThanOrEqual(0.08)

          // Runtime auditor pos-jump threshold: 8px per 60fps frame
          if (vis && prevVis[s] > 0 && op > 0.05 && prevOp[s] > 0.05) {
            const jump = Math.abs(yMid - prevY[s])
            expect(
              jump,
              `frame ${f} (t=${t.toFixed(2)}s) ${sg.label} single-frame jump ${jump.toFixed(1)}px`
            ).toBeLessThanOrEqual(8)
          }
        }

        prevY[s] = yMid
        prevOp[s] = op
        prevVis[s] = vis ? 1 : 0
      }

      expect(visibleCount, `frame ${f} has zero visible staves`).toBeGreaterThan(0)
      hasPrev = true
    }

    // Fixture must genuinely exercise staff transitions, not stay static
    expect(transitionsObserved).toBeGreaterThan(0)
  })

  it('preserves independently verified authored guide handoffs and random-access determinism', () => {
    const expectedAuthored: Array<{ id: string; primaryStaves: number[] }> = [
      { id: 'opening-winds', primaryStaves: [0, 4, 5] }, // P1 (Flute), P5 (Piano RH/LH)
      { id: 'repeat-brass', primaryStaves: [2, 3, 4, 5] }, // P3 (Clarinet), P4 (Horn), P5 (Piano)
      { id: 'finale-strings', primaryStaves: [6, 7] }, // P6 (Violin I), P7 (Violoncello)
    ]

    for (const exp of expectedAuthored) {
      const shot = plan.shots.find((s) => s.id === exp.id && s.source === 'authored')
      expect(shot, `missing authored shot ${exp.id}`).toBeDefined()
      const midT = (shot!.startSec + shot!.endSec) / 2
      const frame = samplePresentationPlan(plan, midT)
      for (const staffIdx of exp.primaryStaves) {
        expect(frame.layout.visible[staffIdx], `shot ${exp.id} hid primary staff ${staffIdx}`).toBe(1)
        expect(frame.layout.opacity[staffIdx], `shot ${exp.id} faded primary staff ${staffIdx}`).toBeGreaterThanOrEqual(0.99)
      }
    }

    // Random-access determinism across pre/mid/post transition timestamps
    const probes = [0.2, 11.5, 24.3, 41.8, 11.5, 0.2, 24.3, 41.8]
    const baseline = new Map<number, ReturnType<typeof samplePresentationPlan>>()
    for (const rawT of probes) {
      const t = Math.min(plan.durationSec, rawT)
      const sampled = samplePresentationPlan(plan, t)
      const prev = baseline.get(t)
      if (prev) {
        expect(sampled.scale).toBe(prev.scale)
        expect(sampled.offsetY).toBe(prev.offsetY)
        expect(sampled.activeShotId).toBe(prev.activeShotId)
        expect(Array.from(sampled.layout.visible)).toEqual(Array.from(prev.layout.visible))
        expect(Array.from(sampled.layout.deltaY)).toEqual(Array.from(prev.layout.deltaY))
        expect(Array.from(sampled.layout.opacity)).toEqual(Array.from(prev.layout.opacity))
      } else {
        baseline.set(t, sampled)
      }
    }
  })

  it('matches fresh planning after recording timing rebind', () => {
    const fasterAlignment = alignment.map((pt) => ({ ...pt, timeSec: pt.timeSec * 0.75 }))
    const fasterDur = fasterAlignment[fasterAlignment.length - 1].timeSec
    const rebound = rebindPassageModelTiming(model, fasterAlignment, fasterDur, 0)
    const fresh = buildOccurrencePassageModel({
      projection,
      meter,
      staffGeoms,
      measureGeoms,
      inkTable,
      rosterHash,
      alignment: fasterAlignment,
      durationSec: fasterDur,
      globalDelayMs: 0,
    })
    const planRebound = planDirectedPresentation({ ...viewport, model: rebound, meter, solver, direction })
    const planFresh = planDirectedPresentation({ ...viewport, model: fresh, meter, solver, direction })

    for (const frac of [0.1, 0.35, 0.6, 0.85]) {
      const t = fasterDur * frac
      const a = samplePresentationPlan(planRebound, t)
      const b = samplePresentationPlan(planFresh, t)
      expect(a.scale).toBeCloseTo(b.scale, 5)
      expect(a.offsetY).toBeCloseTo(b.offsetY, 5)
      expect(Array.from(a.layout.visible)).toEqual(Array.from(b.layout.visible))
      expect(Array.from(a.layout.opacity)).toEqual(Array.from(b.layout.opacity))
    }
  })
})

describe('Layer 1 Render Regression Gate — Scroll camera monotonicity', () => {
  it('PCHIP scroll camera is strictly non-decreasing across dense grace-note clusters and flat plateaus', () => {
    const knots: CameraKnot[] = [
      { tick: 0, x: 100, mNum: 0 },
      { tick: 480, x: 420, mNum: 1 },
      { tick: 960, x: 420, mNum: 1 },
      { tick: 1020, x: 425, mNum: 1 },
      { tick: 1080, x: 432, mNum: 1 },
      { tick: 1920, x: 1850, mNum: 2 },
      { tick: 2400, x: 2210, mNum: 2 },
      { tick: 3840, x: 3900, mNum: 3 },
    ]
    const cam = createPchipScrollCamera(knots)
    let prevX = -Infinity
    for (let tick = 0; tick <= 3840; tick += 15) {
      const x = cam.xAtTick(tick)
      expect(Number.isFinite(x)).toBe(true)
      expect(x, `backward drift at tick ${tick}: ${x} < ${prevX}`).toBeGreaterThanOrEqual(prevX - 1e-6)
      prevX = x
    }
    for (const k of knots) {
      expect(cam.xAtTick(k.tick)).toBeCloseTo(k.x, 4)
    }
  })
})

describe('Layer 1 Render Regression Gate — Dirty MusicXML & SMuFL hygiene', () => {
  it('strips PUA glyph-hack words and analytical colored/hidden lyrics while preserving real vocal lyrics', () => {
    const puaBrace = String.fromCharCode(0xe000)
    const dirtyXml = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">
  <part-list><score-part id="P1"><part-name>Soprano</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>1</divisions><time><beats>2</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>
      <direction placement="below"><direction-type><words font-family="Leland Text">${puaBrace}</words></direction-type></direction>
      <note>
        <pitch><step>C</step><octave>5</octave></pitch><duration>1</duration><type>quarter</type>
        <lyric number="1"><text>Freu-</text></lyric>
        <lyric number="2" color="#FF0000"><text>Motif A</text></lyric>
        <lyric number="3" print-object="no"><text>hidden-tag</text></lyric>
      </note>
      <note>
        <pitch><step>D</step><octave>5</octave></pitch><duration>1</duration><type>quarter</type>
        <lyric number="1"><text>de</text></lyric>
      </note>
    </measure>
  </part>
</score-partwise>`

    const normalized = normalizeFullScoreMusicXml(dirtyXml, { numerator: 2, denominator: 4, totalMeasures: 1 })
    expect(normalized).not.toContain(puaBrace)
    expect(normalized).not.toContain('Motif A')
    expect(normalized).not.toContain('hidden-tag')
    expect(normalized).toContain('Freu-')
    expect(normalized).toContain('de')
  })

  it('upgrades SMuFL metronome PUA in MEI into standard SMuFL <rend> glyphs with zero residual PUA', () => {
    const puaQuarter = String.fromCharCode(0xeca5)
    const mei = `<mei><music><body><mdiv><score><section><measure n="1"><tempo staff="1" tstamp="1">${puaQuarter} = 120</tempo></measure></section></score></mdiv></body></music></mei>`
    expect(hasSmuflMetronomePua(mei)).toBe(true)
    const upgraded = upgradeSmuflMetronomePuaInMei(mei)
    expect(upgraded.changed).toBe(true)
    expect(hasSmuflMetronomePua(upgraded.mei)).toBe(false)
    expect(upgraded.mei).toContain('<rend')
    expect(upgraded.mei).toContain('\uE1D5')
  })

  it('resolves overlapping multi-class markings on the same staff without residual overlap', () => {
    const svg = document.createElementNS(SVG_NS, 'svg')
    const measure = document.createElementNS(SVG_NS, 'g')
    measure.setAttribute('class', 'measure')
    const staff = document.createElementNS(SVG_NS, 'g')
    staff.setAttribute('class', 'staff')
    staff.setAttribute('data-n', '1')
    const staffLine = document.createElementNS(SVG_NS, 'path')
    staffLine.setAttribute('d', 'M0 1000 L4000 1000 M0 1180 L4000 1180 M0 1360 L4000 1360 M0 1540 L4000 1540 M0 1720 L4000 1720')
    staff.appendChild(staffLine)
    measure.appendChild(staff)

    const makeControl = (cls: string, y: number, h: number) => {
      const g = document.createElementNS(SVG_NS, 'g')
      g.setAttribute('class', cls)
      g.setAttribute('data-staff', '1')
      const box = { x: 400, y, width: 520, height: h }
      ;(g as unknown as { getBBox: () => DOMRect }).getBBox = () =>
        ({ ...box, top: box.y, left: box.x, right: box.x + box.width, bottom: box.y + box.height, toJSON: () => box }) as DOMRect
      measure.appendChild(g)
      return { g, box }
    }

    const dir = makeControl('dir', 1760, 260)
    const dynam = makeControl('dynam', 1780, 240)
    svg.appendChild(measure)

    resolveDirCollisions(svg)

    const getShifted = (item: { g: Element; box: { y: number; height: number } }) => {
      const t = item.g.getAttribute('transform') ?? ''
      const m = /translate\(\s*([+-]?[\d.]+)\s*,\s*([+-]?[\d.]+)\s*\)/.exec(t)
      const dy = m ? Number(m[2]) : 0
      return { top: item.box.y + dy, bottom: item.box.y + dy + item.box.height }
    }
    const a = getShifted(dir)
    const b = getShifted(dynam)
    const overlap = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
    expect(overlap).toBeLessThanOrEqual(0)
  })
})
