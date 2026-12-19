// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import type { MeasureGeom } from '../plugins/score-verovio/scrollCamera'
import { buildStaffActivityIndex } from '../plugins/score-verovio/staffActivity'
import {
  buildDeterministicCondensationPlan,
  computeCompactedVerticalLayout,
  computePeakCondensedWorldHForPlan,
  sampleDeterministicCondensation,
  SMOOTH_CONDENSE_FALL_SEC,
  SMOOTH_CONDENSE_HOLD_SEC,
  SMOOTH_CONDENSE_RISE_SEC,
  type CompactedVerticalLayout,
  type StaffInkEnvelope,
} from '../plugins/score-verovio/staffCondensation'
import type { StaffGeom } from '../plugins/score-verovio/staffGutter'
import {
  applyCondensationToMeasure,
  indexMeasureCondenseBinding,
} from '../plugins/score-verovio/staffSceneBindings'

function makeStaffGeoms(gaps: readonly number[], staffH = 720, startY = 1000, pad = 600) {
  const staffGeoms: StaffGeom[] = []
  let y = startY
  for (let i = 0; i <= gaps.length; i++) {
    staffGeoms.push({ staffIdx: i, label: `Staff ${i + 1}`, topY: y, bottomY: y + staffH, centerY: y + staffH * 0.5, height: staffH, lineCount: 5 })
    if (i < gaps.length) y += staffH + gaps[i]
  }
  return { staffGeoms, origWorldTopY: staffGeoms[0].topY - pad, origWorldBottomY: staffGeoms[gaps.length].bottomY + pad }
}

function makeLinearMeasures(count: number, w = 2000): MeasureGeom[] {
  return Array.from({ length: count }, (_, m) => ({
    mNum: m + 1,
    printedLabel: String(m + 1),
    svgId: `m-${m + 1}`,
    left: m * w,
    contentLeft: m * w + 120,
    right: (m + 1) * w,
    inkLeft: m * w - 80,
    inkRight: (m + 1) * w + 80,
  }))
}

function makePlanFixture(opts: {
  gaps: readonly number[]
  perMeasure: readonly (readonly boolean[])[]
  durationSec: number
  measureGeoms?: MeasureGeom[]
  rawGroups?: number[][]
  globalDelayMs?: number
  leftMarginWorld?: number
  rightMarginWorld?: number
  inkEnvelopes?: readonly StaffInkEnvelope[]
}) {
  const { staffGeoms, origWorldTopY, origWorldBottomY } = makeStaffGeoms(opts.gaps)
  const measureCount = opts.perMeasure.length
  const alignMeasures = opts.measureGeoms ? 10 : measureCount
  return buildDeterministicCondensationPlan({
    staffGeoms,
    measureGeoms: opts.measureGeoms ?? makeLinearMeasures(measureCount),
    activityIndex: buildStaffActivityIndex(staffGeoms.length, measureCount, opts.rawGroups, opts.perMeasure.map((r) => [...r])),
    alignment: [
      { tick: 0, m: 1, beat: 1, timeSec: 0 },
      { tick: alignMeasures * 1920, m: alignMeasures, beat: 4, timeSec: opts.durationSec },
    ],
    durationSec: opts.durationSec,
    globalDelayMs: opts.globalDelayMs ?? 0,
    worldXAtTick: (tick) => (tick / 1920) * 2000,
    leftMarginWorld: opts.leftMarginWorld ?? 1000,
    rightMarginWorld: opts.rightMarginWorld ?? 3000,
    origWorldTopY,
    origWorldBottomY,
    inkEnvelopes: opts.inkEnvelopes,
  })
}

const requiredLayoutH = (l: CompactedVerticalLayout) =>
  Math.max(l.worldBottomY - l.worldTopY, l.inkWorldBottomY - l.inkWorldTopY, l.inkWorldBottomY - l.worldTopY, l.worldBottomY - l.inkWorldTopY)

const float32Bits = (arr: Float32Array) => Array.from(new Uint32Array(arr.buffer, arr.byteOffset, arr.length))

describe('M2.3 staffCondensation deterministic smooth condensation', () => {
  describe('computeCompactedVerticalLayout continuity & rigid bounds', () => {
    const sweep = [0, 0.0005, 0.0009, 0.001, 0.0011, 0.05, 0.5, 1.0]

    function assertSmoothSweep(
      label: string,
      staffGeoms: readonly StaffGeom[],
      topY: number,
      botY: number,
      buildWeights: (w: number) => Float32Array,
      ink?: readonly StaffInkEnvelope[],
      groups?: Int32Array
    ) {
      const layouts = sweep.map((w) => computeCompactedVerticalLayout(staffGeoms, topY, botY, buildWeights(w), ink, groups))
      const maxSlope = (botY - topY) * 1.5
      for (let i = 1; i < sweep.length; i++) {
        const bound = maxSlope * (sweep[i] - sweep[i - 1]) + 1e-2
        const [prev, cur] = [layouts[i - 1], layouts[i]]
        expect(Math.abs(cur.worldTopY - prev.worldTopY), `${label} worldTopY`).toBeLessThanOrEqual(bound)
        expect(Math.abs(cur.worldBottomY - prev.worldBottomY), `${label} worldBottomY`).toBeLessThanOrEqual(bound)
        expect(Math.abs(cur.topAnchorDeltaY - prev.topAnchorDeltaY), `${label} topAnchorDeltaY`).toBeLessThanOrEqual(bound)
        for (let s = 0; s < staffGeoms.length; s++) {
          expect(Math.abs(cur.compactedTopY[s] - prev.compactedTopY[s]), `${label} s=${s}`).toBeLessThanOrEqual(bound)
        }
      }
      const [a, b] = [layouts[sweep.indexOf(0.0009)], layouts[sweep.indexOf(0.0011)]]
      expect(Math.abs(b.worldTopY - a.worldTopY)).toBeLessThan(5)
      expect(Math.abs(b.worldBottomY - a.worldBottomY)).toBeLessThan(5)
    }

    it('is continuous across [0, 0.001, 0.5, 1] for top, middle, bottom, identity, and coupled staves', () => {
      const { staffGeoms, origWorldTopY, origWorldBottomY } = makeStaffGeoms([900, 1500, 700, 1300])
      const ink: StaffInkEnvelope[] = [
        { topPad: 560, bottomPad: 480 },
        { topPad: 500, bottomPad: 540 },
        { topPad: 460, bottomPad: 460 },
        { topPad: 520, bottomPad: 500 },
        { topPad: 480, bottomPad: 550 },
      ]
      assertSmoothSweep('top', staffGeoms, origWorldTopY, origWorldBottomY, (w) => new Float32Array([w, 0, 1, 0, 1]), ink)
      assertSmoothSweep('middle', staffGeoms, origWorldTopY, origWorldBottomY, (w) => new Float32Array([1, w, 1, 0, 1]), ink)
      assertSmoothSweep('bottom', staffGeoms, origWorldTopY, origWorldBottomY, (w) => new Float32Array([1, 0, 1, 0, w]), ink)
      assertSmoothSweep('identity', staffGeoms, origWorldTopY, origWorldBottomY, (w) => new Float32Array([1, w, 1, 1, 1]), ink)

      const groups = new Int32Array([0, 1, 1, 2, 3])
      assertSmoothSweep('coupled', staffGeoms, origWorldTopY, origWorldBottomY, (w) => new Float32Array([1, w, w, 0, 1]), ink, groups)
      for (const w of sweep) {
        const lay = computeCompactedVerticalLayout(staffGeoms, origWorldTopY, origWorldBottomY, new Float32Array([1, w, w, 0, 1]), ink, groups)
        expect(lay.deltaY[1]).toBe(lay.deltaY[2])
      }

      const zero = computeCompactedVerticalLayout(staffGeoms, origWorldTopY, origWorldBottomY, new Float32Array([0, 0, 0, 0, 0]))
      expect(zero.isIdentity).toBe(false)
      expect(zero.worldTopY).toBe(origWorldTopY)
      expect(zero.worldBottomY).toBe(origWorldBottomY)
    })

    it('covers full rigid translated inkWorldBottomY for partially-visible coupled blocks', () => {
      const { staffGeoms, origWorldTopY, origWorldBottomY } = makeStaffGeoms([900, 900, 900, 900], 720, 0, 520)
      const layout = computeCompactedVerticalLayout(
        staffGeoms,
        origWorldTopY,
        origWorldBottomY,
        new Float32Array([1, 0.125, 0.125, 0.125, 0.125]),
        undefined,
        new Int32Array([0, 1, 1, 1, 1])
      )
      expect(layout.compactedBottomY[4]).toBeGreaterThanOrEqual(6400)
      expect(layout.inkWorldBottomY).toBeGreaterThanOrEqual(layout.compactedBottomY[4])
      expect(layout.inkWorldTopY).toBeLessThanOrEqual(layout.worldTopY)
      expect(layout.inkWorldBottomY).toBeGreaterThanOrEqual(layout.worldBottomY)
    })

    it('spans full rigid coupled grand-staff barlines without collapsing into the gap', () => {
      const svgNs = 'http://www.w3.org/2000/svg'
      const checkBarline = (gaps: number[], weights: number[], groups: number[], heightBottom: number, step: number) => {
        const { staffGeoms, origWorldTopY, origWorldBottomY } = makeStaffGeoms(gaps, 720, 0, 520)
        const mEl = document.createElementNS(svgNs, 'g')
        mEl.setAttribute('class', 'measure')
        const blEl = document.createElementNS(svgNs, 'g')
        blEl.setAttribute('class', 'barLine')
        const blPath = document.createElementNS(svgNs, 'path')
        blPath.setAttribute('d', `M5000 0 L5000 ${heightBottom}`)
        blEl.appendChild(blPath)
        mEl.appendChild(blEl)
        const binding = indexMeasureCondenseBinding(mEl, staffGeoms, new Map(), new Map(), (_e, x, y) => ({ x, y }), () => null)
        const layout = computeCompactedVerticalLayout(
          staffGeoms,
          origWorldTopY,
          origWorldBottomY,
          new Float32Array(weights),
          undefined,
          new Int32Array(groups)
        )
        applyCondensationToMeasure(binding, layout, step)
        return blPath
      }

      const bl2 = checkBarline([1000], [0.5, 0.5], [0, 0], 2440, 1)
      expect(bl2.getAttribute('d')).toBe('M5000.0 0.0 L5000.0 2440.0')
      expect(Number(bl2.style.opacity)).toBeCloseTo(0.5, 3)

      const bl3 = checkBarline([1000, 1000], [0, 0.5, 0.5], [0, 1, 1], 4160, 2)
      expect(bl3.getAttribute('d')).toBe('M5000.0 0.0 L5000.0 2440.0')
    })

    it('preserves full ink clearance against the next visible staff across collapsed staves', () => {
      const { staffGeoms, origWorldTopY, origWorldBottomY } = makeStaffGeoms([1000, 1000], 720, 0, 520)
      const envelopes = [
        { topPad: 300, bottomPad: 900 }, // e.g. Tuba with low f dynamic
        { topPad: 200, bottomPad: 200 }, // collapsed intervening percussion staff
        { topPad: 1100, bottomPad: 300 }, // e.g. Violin I with tall Tempo I heading above
      ]
      const layout = computeCompactedVerticalLayout(
        staffGeoms,
        origWorldTopY,
        origWorldBottomY,
        new Float32Array([1, 0, 1]),
        envelopes,
        new Int32Array([0, 1, 2])
      )
      const actualGap = layout.compactedTopY[2] - layout.compactedBottomY[0]
      expect(actualGap).toBeGreaterThanOrEqual(envelopes[0].bottomPad + envelopes[2].topPad)
    })

    it('lifts top-pinned tempo markings above the topmost visible staff local upper ink when staff 0 collapses', () => {
      const svgNs = 'http://www.w3.org/2000/svg'
      const { staffGeoms, origWorldTopY, origWorldBottomY } = makeStaffGeoms([1000], 720, 0, 520)
      const mEl = document.createElementNS(svgNs, 'g')
      mEl.setAttribute('class', 'measure')

      // Staff 0 (Flute rest) and Staff 1 (Violin I with tall upper beam + dir reaching 500 units above topY)
      const s0 = document.createElementNS(svgNs, 'g')
      s0.setAttribute('class', 'staff')
      s0.setAttribute('data-n', '1')
      const s1 = document.createElementNS(svgNs, 'g')
      s1.setAttribute('class', 'staff')
      s1.setAttribute('data-n', '2')
      const tempoEl = document.createElementNS(svgNs, 'g')
      tempoEl.setAttribute('class', 'tempo')
      mEl.append(s0, s1, tempoEl)

      const boxMap = new Map<Element, { top: number; bottom: number; centerY: number }>([
        [s0, { top: staffGeoms[0].topY, bottom: staffGeoms[0].bottomY, centerY: staffGeoms[0].centerY }],
        [s1, { top: staffGeoms[1].topY - 500, bottom: staffGeoms[1].bottomY, centerY: staffGeoms[1].centerY }],
        // Tempo originally sat cozy 120 units above empty Flute staff 0
        [tempoEl, { top: staffGeoms[0].topY - 320, bottom: staffGeoms[0].topY - 120, centerY: staffGeoms[0].topY - 220 }],
      ])

      const binding = indexMeasureCondenseBinding(
        mEl,
        staffGeoms,
        new Map(),
        new Map(),
        (_e, x, y) => ({ x, y }),
        (el) => boxMap.get(el) ?? null
      )

      // Collapse staff 0 so Violin I (staff 1) becomes the top visible staff at staffGeoms[0].topY
      const layout = computeCompactedVerticalLayout(
        staffGeoms,
        origWorldTopY,
        origWorldBottomY,
        new Float32Array([0, 1]),
        undefined,
        new Int32Array([0, 1])
      )
      applyCondensationToMeasure(binding, layout, 1)

      const tf = tempoEl.getAttribute('transform') ?? ''
      const match = /translate\(0,\s*([+-]?[\d.]+)\)/.exec(tf)
      expect(match).not.toBeNull()
      const appliedDy = Number(match![1])
      // Placed tempo bottom must clear Violin I's upper ink (staff0.topY - 500) by >= 160 world units
      const placedBottom = staffGeoms[0].topY - 120 + appliedDy
      expect(placedBottom).toBeLessThanOrEqual(staffGeoms[0].topY - 500 - 160 + 1)
    })
  })

  describe('buildDeterministicCondensationPlan preimages, curve & fallback', () => {
    it('computes forward-playback [tEnter, tExit] with positive and negative globalDelayMs', () => {
      const perMeasure = Array.from({ length: 10 }, (_, m) => [true, m === 5, m === 9])
      const planPos = makePlanFixture({ gaps: [1000, 1000], perMeasure, durationSec: 10, globalDelayMs: 250 })
      expect(planPos.measureVisibleIntervals[5]).toEqual([{ startSec: expect.closeTo(3.25, 5), endSec: expect.closeTo(6.25, 5) }])

      const planNeg = makePlanFixture({ gaps: [1000, 1000], perMeasure, durationSec: 10, globalDelayMs: -300 })
      expect(planNeg.measureVisibleIntervals[5]).toEqual([{ startSec: expect.closeTo(3.8, 5), endSec: expect.closeTo(6.8, 5) }])
    })

    it('preserves opening weight=1.0, closing plateau, always-visible, and never-visible measures', () => {
      const measureGeoms: MeasureGeom[] = [
        [0, 2000],
        [0, 20000],
        [18000, 20000],
        [26000, 28000],
        [-5000, -3000],
      ].map(([left, right], i) => ({
        mNum: i + 1,
        printedLabel: String(i + 1),
        svgId: `m-${i + 1}`,
        left,
        contentLeft: left + 100,
        right,
        inkLeft: left,
        inkRight: right,
      }))
      const plan = makePlanFixture({
        gaps: [1000, 1000, 1000],
        durationSec: 10,
        measureGeoms,
        perMeasure: [
          [true, false, false, false],
          [false, true, false, false],
          [false, false, true, false],
          [false, false, false, true],
          [false, false, false, true],
        ],
      })
      expect(plan.measureVisibleIntervals[0]).toEqual([{ startSec: 0, endSec: expect.closeTo(1.5, 5) }])
      expect(plan.measureVisibleIntervals[1]).toEqual([{ startSec: 0, endSec: 10 }])
      expect(plan.measureVisibleIntervals[2]).toEqual([{ startSec: expect.closeTo(7.5, 5), endSec: 10 }])
      expect(plan.measureVisibleIntervals[3]).toEqual([])
      expect(plan.measureVisibleIntervals[4]).toEqual([])
      expect(Array.from(sampleDeterministicCondensation(plan, 0))).toEqual([1, 1, 0, 0])
      expect(Array.from(sampleDeterministicCondensation(plan, 10))).toEqual([0, 1, 1, 0])
      for (const t of [0, 1.5, 5, 7.5, 10]) {
        const w = sampleDeterministicCondensation(plan, t)
        expect(w[1]).toBe(1)
        expect(w[3]).toBe(0)
      }
    })

    it('matches exact 0.24s cubic rise, 0.60s hold plateau, and 0.24s cubic fall curve', () => {
      expect([SMOOTH_CONDENSE_RISE_SEC, SMOOTH_CONDENSE_HOLD_SEC, SMOOTH_CONDENSE_FALL_SEC]).toEqual([0.24, 0.6, 0.24])
      const plan = makePlanFixture({
        gaps: [1000],
        durationSec: 12,
        leftMarginWorld: 1000,
        rightMarginWorld: 2000,
        perMeasure: Array.from({ length: 12 }, (_, m) => [true, m === 5]),
      })
      const { startSec: tEnter, endSec: tExit } = plan.measureVisibleIntervals[5][0]
      expect(tEnter).toBeCloseTo(4.0, 5)
      expect(tExit).toBeCloseTo(6.5, 5)
      const riseStart = tEnter - SMOOTH_CONDENSE_RISE_SEC
      const holdEnd = tExit + SMOOTH_CONDENSE_HOLD_SEC
      const fallEnd = holdEnd + SMOOTH_CONDENSE_FALL_SEC

      expect(sampleDeterministicCondensation(plan, riseStart)[1]).toBe(0)
      for (const u of [0.25, 0.5, 0.75]) {
        expect(sampleDeterministicCondensation(plan, riseStart + u * SMOOTH_CONDENSE_RISE_SEC)[1]).toBeCloseTo(1 - Math.pow(1 - u, 3), 5)
        expect(sampleDeterministicCondensation(plan, holdEnd + u * SMOOTH_CONDENSE_FALL_SEC)[1]).toBeCloseTo(Math.pow(1 - u, 3), 5)
      }
      for (const t of [tEnter, 5.25, tExit, tExit + 0.3, holdEnd]) {
        expect(sampleDeterministicCondensation(plan, t)[1]).toBe(1)
      }
      expect(sampleDeterministicCondensation(plan, fallEnd)[1]).toBe(0)
    })

    it('falls back during silent passages and leading silent intros without dropping all staves to 0', () => {
      const plan = makePlanFixture({
        gaps: [1000, 1000],
        durationSec: 12,
        leftMarginWorld: 400,
        rightMarginWorld: 400,
        perMeasure: Array.from({ length: 12 }, (_, m) =>
          m <= 1 ? [true, false, false] : m <= 6 ? [false, false, false] : [false, true, false]
        ),
      })
      const tExitM1 = plan.measureVisibleIntervals[1][0].endSec
      const tExitM6 = plan.measureVisibleIntervals[6][0].endSec
      expect(plan.groupActiveIntervals[0]).toEqual([{ startSec: 0, endSec: expect.closeTo(tExitM6, 5) }])
      expect(Array.from(sampleDeterministicCondensation(plan, tExitM1 + 2.5))).toEqual([1, 0, 0])
      expect(sampleDeterministicCondensation(plan, tExitM6 + 0.59)[0]).toBe(1)
      expect(sampleDeterministicCondensation(plan, tExitM6 + 0.85)[0]).toBe(0)
      for (let k = 0; k <= 120; k++) {
        const w = sampleDeterministicCondensation(plan, (k / 120) * 12)
        expect(Math.max(w[0], w[1], w[2])).toBe(1)
        expect(w[2]).toBe(0)
      }

      const introPlan = makePlanFixture({
        gaps: [1000, 1000],
        durationSec: 6,
        leftMarginWorld: 400,
        rightMarginWorld: 400,
        perMeasure: Array.from({ length: 6 }, (_, m) => [false, m >= 2, false]),
      })
      expect(Array.from(sampleDeterministicCondensation(introPlan, 0))).toEqual([0, 1, 0])
    })
  })

  describe('stateless random access & peak height bound', () => {
    it('returns bit-identical Float32Array weights across sequential, scrambled, and reverse sampling', () => {
      const plan = makePlanFixture({
        gaps: [900, 1200, 800, 1400, 1100],
        durationSec: 16,
        globalDelayMs: 120,
        leftMarginWorld: 800,
        rightMarginWorld: 2400,
        rawGroups: [[2, 3]],
        perMeasure: Array.from({ length: 16 }, (_, m) =>
          m === 7 || m === 8
            ? [false, false, false, false, false, false]
            : [m <= 5 || m >= 12, m >= 2 && m <= 6, m >= 4 && m <= 11, false, m >= 9 && m <= 14, m <= 3 || m >= 10]
        ),
      })
      const times = [-0.25, 0, 16, 16.5, ...Array.from({ length: 81 }, (_, k) => (k / 80) * 16)]
      for (const ivs of plan.groupActiveIntervals) {
        for (const iv of ivs) times.push(iv.startSec - 0.12, iv.startSec, iv.endSec + 0.3, iv.endSec + 0.72)
      }
      const sequential = times.map((t) => sampleDeterministicCondensation(plan, t))
      const perm = times.map((_, i) => i)
      let seed = 0x51a7e1e5
      for (let i = perm.length - 1; i > 0; i--) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
        const j = seed % (i + 1)
        ;[perm[i], perm[j]] = [perm[j], perm[i]]
      }
      const scrambled = new Array<Float32Array>(times.length)
      for (const idx of perm) scrambled[idx] = sampleDeterministicCondensation(plan, times[idx])
      const reversed = new Array<Float32Array>(times.length)
      for (let i = times.length - 1; i >= 0; i--) reversed[i] = sampleDeterministicCondensation(plan, times[i])

      for (let i = 0; i < times.length; i++) {
        const seqBits = float32Bits(sequential[i])
        expect(float32Bits(scrambled[i])).toEqual(seqBits)
        expect(float32Bits(reversed[i])).toEqual(seqBits)
        expect(seqBits[2]).toBe(seqBits[3])
      }
    })

    it('bounds worldH across all frames, transition midpoints, and hold-overlap peaks', () => {
      const plan = makePlanFixture({
        gaps: [400, 400, 2600, 2600, 1100],
        durationSec: 10,
        leftMarginWorld: 800,
        rightMarginWorld: 2200,
        rawGroups: [[2, 3]],
        inkEnvelopes: [
          { topPad: 520, bottomPad: 500 },
          { topPad: 480, bottomPad: 560 },
          { topPad: 540, bottomPad: 480 },
          { topPad: 500, bottomPad: 520 },
          { topPad: 460, bottomPad: 500 },
          { topPad: 500, bottomPad: 580 },
        ],
        perMeasure: Array.from({ length: 14 }, (_, m) => [
          m <= 4 || m >= 10,
          m >= 2 && m <= 6,
          m >= 4 && m <= 9,
          m >= 6 && m <= 11,
          m >= 3 && m <= 8,
          m <= 2 || m >= 8,
        ]),
      })
      const peak = computePeakCondensedWorldHForPlan(plan, 60)
      const requiredAt = (t: number) =>
        requiredLayoutH(
          computeCompactedVerticalLayout(
            plan.staffGeoms,
            plan.origWorldTopY,
            plan.origWorldBottomY,
            sampleDeterministicCondensation(plan, t),
            plan.inkEnvelopes,
            plan.staffToGroupIdx
          )
        )
      for (let k = 0; k <= 600; k++) expect(peak).toBeGreaterThanOrEqual(requiredAt(k === 600 ? 10 : k / 60))
      for (const ivs of plan.groupActiveIntervals) {
        for (const iv of ivs) {
          for (const rawT of [iv.startSec - plan.riseSec * 0.5, iv.startSec, iv.endSec + plan.holdSec, iv.endSec + plan.holdSec + plan.fallSec * 0.5]) {
            expect(peak).toBeGreaterThanOrEqual(requiredAt(Math.max(0, Math.min(10, rawT))))
          }
        }
      }

      const overlapPlan = makePlanFixture({
        gaps: [1000, 1000, 1000],
        durationSec: 6,
        leftMarginWorld: 100,
        rightMarginWorld: 1200,
        perMeasure: [
          [true, true, false, false],
          [true, true, false, false],
          [false, false, true, false],
          [false, false, true, true],
          [false, false, true, true],
          [false, false, true, true],
        ],
      })
      expect(Array.from(sampleDeterministicCondensation(overlapPlan, 2.5))).toEqual([1, 1, 1, 1])
      expect(computePeakCondensedWorldHForPlan(overlapPlan, 60)).toBeCloseTo(overlapPlan.origWorldBottomY - overlapPlan.origWorldTopY, 4)
    })

    it('includes ink envelopes of every staff inside a rigid coupled block', () => {
      const { staffGeoms, origWorldTopY, origWorldBottomY } = makeStaffGeoms([1000, 1000], 720, 0, 520)
      const envelopes = [
        { topPad: 520, bottomPad: 520 },
        { topPad: 520, bottomPad: 520 },
        { topPad: 3000, bottomPad: 520 },
      ]
      const layout = computeCompactedVerticalLayout(
        staffGeoms,
        origWorldTopY,
        origWorldBottomY,
        new Float32Array([0, 1, 1]),
        envelopes,
        [0, 1, 1]
      )
      // Staff 2 moves up by -1720 (to topY=1720), so its 3000-unit top headroom reaches -1280
      expect(layout.inkWorldTopY).toBeLessThanOrEqual(-1280)
    })
  })
})
