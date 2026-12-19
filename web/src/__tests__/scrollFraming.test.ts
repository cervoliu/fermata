// @vitest-environment node
import { describe, expect, it } from 'vitest'
import type { AlignmentPoint, CommentaryEntry, MotifDef, SemanticTarget } from '../core/types'
import { buildPerformanceTimeline } from '../core/performanceTimeline'
import { timeToTick } from '../core/tickMapper'
import type { MeasureGeom } from '../plugins/score-verovio/scrollCamera'
import {
  ADAPTIVE_ZOOM_HOLD_SEC,
  ADAPTIVE_ZOOM_RAMP_SEC,
  buildAdaptiveZoomPlan,
  buildVerticalFollowPlan,
  computeCanonicalFrameProjection,
  computeLayoutRequiredWorldH,
  computePlayheadXForScale,
  sampleAdaptiveZoomScale,
  sampleVerticalFollowCameraTopWorldY,
  VERTICAL_FOLLOW_MIN_STAFF_PX,
  type AdaptiveZoomPlan,
  type BuildAdaptiveZoomPlanInput,
  type BuildVerticalFollowPlanInput,
  type CanonicalFrameProjection,
  type VerticalFollowPlan,
} from '../plugins/score-verovio/scrollFraming'
import { buildStaffActivityIndex, findVisibleMeasureRange, type StaffActivityIndex } from '../plugins/score-verovio/staffActivity'
import {
  buildDeterministicCondensationPlan,
  computeCompactedVerticalLayout,
  computePeakCondensedWorldHForPlan,
  deriveDeterministicActiveMask,
  sampleDeterministicCondensation,
  type CompactedVerticalLayout,
  type StaffInkEnvelope,
} from '../plugins/score-verovio/staffCondensation'
import type { StaffGeom } from '../plugins/score-verovio/staffGutter'
import type { PartStaffMap } from '../plugins/score-verovio/timemapIndex'

const TICKS_PER_MEASURE = 1920
const MEASURE_WIDTH = 5000
const HOST_W = 1920
const HOST_H = 1080
const GUTTER_W = 140
const TOP_PAD = 16
const BOTTOM_PAD = 16
const AVAIL_H = HOST_H - TOP_PAD - BOTTOM_PAD
const OPENING_HEADER_UNITS = 8500

interface ScoreFixture {
  staffGeoms: StaffGeom[]
  origWorldTopY: number
  origWorldBottomY: number
  inkEnvelopes: StaffInkEnvelope[]
  measureGeoms: MeasureGeom[]
  activityIndex: StaffActivityIndex
  alignment: AlignmentPoint[]
  durationSec: number
  medianStaffHeight: number
  worldXAtTick: (tick: number) => number
}

const PART_STAFF_MAP_24: PartStaffMap = {
  byInstrument: new Map([['flute', [0]], ['horn', [11, 12]], ['contrabass', [23]]]),
  byFamily: new Map([['woodwinds', [0, 1, 2, 3]], ['brass', [8, 9, 10, 11, 12, 13]], ['strings_low', [21, 22, 23]]]),
}

function makeScoreFixture(opts: {
  staffCount: number
  gap: number
  measureCount: number
  durationSec: number
  perMeasureNotes: boolean[][]
  rawGroups?: number[][]
}): ScoreFixture {
  const staffH = 720
  const staffGeoms: StaffGeom[] = []
  const inkEnvelopes: StaffInkEnvelope[] = []
  let y = 1000
  for (let i = 0; i < opts.staffCount; i++) {
    staffGeoms.push({ staffIdx: i, label: `Staff ${i + 1}`, topY: y, bottomY: y + staffH, centerY: y + staffH * 0.5, height: staffH, lineCount: 5 })
    inkEnvelopes.push({ topPad: 180 + (i % 3) * 40, bottomPad: 200 + ((i + 1) % 3) * 40 })
    y += staffH + opts.gap
  }
  const measureGeoms: MeasureGeom[] = Array.from({ length: opts.measureCount }, (_, m) => ({
    mNum: m + 1,
    printedLabel: String(m + 1),
    svgId: `m-${m + 1}`,
    left: m * MEASURE_WIDTH,
    contentLeft: m * MEASURE_WIDTH + 120,
    right: (m + 1) * MEASURE_WIDTH,
    inkLeft: m * MEASURE_WIDTH - 60,
    inkRight: (m + 1) * MEASURE_WIDTH + 60,
  }))
  return {
    staffGeoms,
    origWorldTopY: staffGeoms[0].topY - 600,
    origWorldBottomY: staffGeoms[opts.staffCount - 1].bottomY + 600,
    inkEnvelopes,
    measureGeoms,
    activityIndex: buildStaffActivityIndex(opts.staffCount, opts.measureCount, opts.rawGroups, opts.perMeasureNotes),
    alignment: [
      { tick: 0, m: 1, beat: 1, timeSec: 0 },
      { tick: opts.measureCount * TICKS_PER_MEASURE, m: opts.measureCount, beat: 4, timeSec: opts.durationSec },
    ],
    durationSec: opts.durationSec,
    medianStaffHeight: staffH,
    worldXAtTick: (tick) => (tick / TICKS_PER_MEASURE) * MEASURE_WIDTH,
  }
}

const buildTwoStaffFixture = () =>
  makeScoreFixture({
    staffCount: 2,
    gap: 950,
    measureCount: 30,
    durationSec: 15,
    perMeasureNotes: Array.from({ length: 30 }, (_, m) => (m <= 9 ? [true, false] : m <= 19 ? [true, true] : [false, true])),
  })

function buildTwentyFourStaffFixture(opts?: { uncondensed?: boolean; durationSec?: number }): ScoreFixture {
  if (opts?.uncondensed) {
    return makeScoreFixture({
      staffCount: 24,
      gap: 1200,
      measureCount: 36,
      durationSec: opts.durationSec ?? 18,
      perMeasureNotes: Array.from({ length: 36 }, () => new Array<boolean>(24).fill(true)),
    })
  }
  const rawGroups: number[][] = []
  for (let s = 0; s < 24; s++) rawGroups.push(s === 14 ? [14, (s++, 15)] : [s])
  return makeScoreFixture({
    staffCount: 24,
    gap: 1200,
    measureCount: 80,
    durationSec: opts?.durationSec ?? 40,
    rawGroups,
    perMeasureNotes: Array.from({ length: 80 }, (_, m) => {
      const row = new Array<boolean>(24).fill(false)
      if (m < 28) row[0] = true
      else if (m < 46) row.fill(true)
      else if (m < 60) row[0] = row[12] = row[23] = true
      else row[22] = true
      return row
    }),
  })
}

const makeCommentary = (id: string, mStart: number, mEnd: number, focus: SemanticTarget, motifIds: string[] = []): CommentaryEntry => ({
  id, sectionId: 'A', mStart, mEnd, tickStart: (mStart - 1) * TICKS_PER_MEASURE, tickEnd: mEnd * TICKS_PER_MEASURE,
  focus, motifIds, beginner: { title: id, body: id }, advanced: { title: id, body: id },
})

const makeMotif = (id: string, mStart: number, mEnd: number, target: SemanticTarget): MotifDef => ({
  id, code: id.slice(0, 2).toUpperCase(), name: id, color: '#2c5a7a', description: '',
  occurrences: [{ id: `occ-${id}`, start: { m: mStart, beat: 1 }, end: { m: mEnd, beat: 4 }, tickStart: (mStart - 1) * TICKS_PER_MEASURE, tickEnd: mEnd * TICKS_PER_MEASURE, target }],
})

const f64View = new Float64Array(1)
const u64View = new BigUint64Array(f64View.buffer)
const float64Bits = (v: number): bigint => ((f64View[0] = v), u64View[0])

function deterministicPermutation(count: number, seed = 0x51a7c0de): number[] {
  const arr = Array.from({ length: count }, (_, i) => i)
  let state = seed >>> 0
  for (let i = count - 1; i > 0; i--) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    const j = state % (i + 1)
    ;[arr[i], arr[j]] = [arr[j], arr[i]]
  }
  return arr
}

function expectProjectionBitIdentical(a: CanonicalFrameProjection, b: CanonicalFrameProjection, label: string): void {
  for (const k of ['scale', 'svgH', 'offsetY', 'scrollTop', 'playheadX', 'tx', 'visLeftPx', 'visRightPx'] as const) {
    expect(float64Bits(a[k]), `${label}.${k}`).toBe(float64Bits(b[k]))
  }
}

const layoutAt = (f: ScoreFixture, w: Float32Array): CompactedVerticalLayout =>
  computeCompactedVerticalLayout(f.staffGeoms, f.origWorldTopY, f.origWorldBottomY, w, f.inkEnvelopes, f.activityIndex.staffToGroupIdx)

function computeFitPeakScaleForFixture(f: ScoreFixture, hostH = HOST_H, openingHeaderUnits = OPENING_HEADER_UNITS) {
  const availH = Math.max(1, hostH - TOP_PAD - BOTTOM_PAD)
  const fullWorldH = Math.max(1, f.origWorldBottomY - f.origWorldTopY)
  let scale = Math.min(Number((56 / f.medianStaffHeight).toFixed(6)), Number((Math.floor((availH / fullWorldH) * 1e6) / 1e6).toFixed(6)))
  const scoreAreaW = Math.max(80, HOST_W - GUTTER_W)
  const buildPlan = (s: number) => {
    const ph = computePlayheadXForScale(GUTTER_W, scoreAreaW, openingHeaderUnits, s)
    return buildDeterministicCondensationPlan({
      staffGeoms: f.staffGeoms,
      measureGeoms: f.measureGeoms,
      activityIndex: f.activityIndex,
      alignment: f.alignment,
      durationSec: f.durationSec,
      globalDelayMs: 0,
      worldXAtTick: f.worldXAtTick,
      leftMarginWorld: Math.max(0, (ph - GUTTER_W) / s),
      rightMarginWorld: Math.max(0, (HOST_W - ph) / s),
      origWorldTopY: f.origWorldTopY,
      origWorldBottomY: f.origWorldBottomY,
      inkEnvelopes: f.inkEnvelopes,
    })
  }
  let plan = buildPlan(scale)
  const peakWorldH = computePeakCondensedWorldHForPlan(plan, 60)
  if (peakWorldH * scale > availH + 0.5) {
    scale = Math.min(scale, Number((Math.floor((availH / peakWorldH) * 1e6) / 1e6).toFixed(6)))
    plan = buildPlan(scale)
  }
  return { fitPeakScale: scale, playheadX: computePlayheadXForScale(GUTTER_W, scoreAreaW, openingHeaderUnits, scale), condensationPlan: plan }
}

const basePlanInput = (f: ScoreFixture, fitPeakScale: number, hostH = HOST_H, openingHeaderUnits = OPENING_HEADER_UNITS) => ({
  staffGeoms: f.staffGeoms, measureGeoms: f.measureGeoms, activityIndex: f.activityIndex, alignment: f.alignment,
  durationSec: f.durationSec, globalDelayMs: 0, worldXAtTick: f.worldXAtTick, hostW: HOST_W, hostH,
  gutterWidth: GUTTER_W, topPadPx: TOP_PAD, bottomPadPx: BOTTOM_PAD, openingHeaderUnits,
  medianStaffHeight: f.medianStaffHeight, origWorldTopY: f.origWorldTopY, origWorldBottomY: f.origWorldBottomY,
  inkEnvelopes: f.inkEnvelopes, fitPeakScale, adaptiveCondense: true, condensationTransition: 'smooth' as const,
})

function makeAdaptivePlan(f: ScoreFixture, overrides: Partial<BuildAdaptiveZoomPlanInput> = {}) {
  const hostH = overrides.hostH ?? HOST_H
  const openingHeaderUnits = overrides.openingHeaderUnits ?? OPENING_HEADER_UNITS
  const { fitPeakScale, condensationPlan } = computeFitPeakScaleForFixture(f, hostH, openingHeaderUnits)
  return {
    fitPeakScale,
    plan: buildAdaptiveZoomPlan({
      ...basePlanInput(f, fitPeakScale, hostH, openingHeaderUnits),
      initialCondensationPlan: overrides.condensationTransition === 'snap' ? undefined : condensationPlan,
      ...overrides,
    }),
  }
}

function makeVerticalPlan(f: ScoreFixture, overrides: Partial<BuildVerticalFollowPlanInput> = {}) {
  const fitPeakScale = overrides.fitPeakScale ?? Number((Math.floor((AVAIL_H / (f.origWorldBottomY - f.origWorldTopY)) * 1e6) / 1e6).toFixed(6))
  return {
    fitPeakScale,
    plan: buildVerticalFollowPlan({
      ...basePlanInput(f, fitPeakScale, overrides.hostH ?? HOST_H, overrides.openingHeaderUnits ?? OPENING_HEADER_UNITS),
      adaptiveCondense: false,
      partStaffMap: PART_STAFF_MAP_24,
      ...overrides,
    }),
  }
}

const projectCanonical = (opts: {
  mode: 'fit-peak' | 'adaptive-zoom' | 'vertical-follow'
  layout: CompactedVerticalLayout
  worldX: number
  timeSec: number
  hostH?: number
  baseScale: number
  basePlayheadX: number
  adaptiveZoomPlan?: AdaptiveZoomPlan
  verticalFollowPlan?: VerticalFollowPlan
}) =>
  computeCanonicalFrameProjection({
    ...opts, hostW: HOST_W, hostH: opts.hostH ?? HOST_H, gutterWidth: GUTTER_W,
    topPadPx: TOP_PAD, bottomPadPx: BOTTOM_PAD, deterministic: true, isCaptureSurface: true,
  })

describe('M2.4 scrollFraming canonical frame projections & plans', () => {
  describe('fit-peak mode', () => {
    it('maintains constant scale, constant playheadX, and zero clipping on 2-staff and 24-staff fixtures', () => {
      for (const [label, fixture, hostH] of [
        ['2-staff', buildTwoStaffFixture(), 260],
        ['24-staff', buildTwentyFourStaffFixture(), HOST_H],
      ] as const) {
        const availH = hostH - TOP_PAD - BOTTOM_PAD
        const { fitPeakScale, playheadX, condensationPlan } = computeFitPeakScaleForFixture(fixture, hostH)
        const totalFrames = Math.round(fixture.durationSec * 30)
        for (let f = 0; f <= totalFrames; f += 3) {
          const t = Math.min(fixture.durationSec, f / 30)
          const wx = fixture.worldXAtTick(timeToTick(t, fixture.alignment))
          const layout = layoutAt(fixture, sampleDeterministicCondensation(condensationPlan, t))
          const proj = projectCanonical({ mode: 'fit-peak', layout, worldX: wx, timeSec: t, hostH, baseScale: fitPeakScale, basePlayheadX: playheadX })
          expect(proj.scale, `${label} f=${f}`).toBe(fitPeakScale)
          expect(proj.playheadX).toBe(playheadX)
          expect(proj.scrollTop).toBe(0)
          expect(proj.svgH).toBe(hostH)
          expect(computeLayoutRequiredWorldH(layout) * proj.scale).toBeLessThanOrEqual(availH + 0.5)
          expect(proj.tx).toBeCloseTo(proj.playheadX - wx * proj.scale, 9)
        }
      }
    })
  })

  describe('adaptive-zoom mode', () => {
    it('zooms through both copies of an unfolded solo and tutti passage', () => {
      const fixture = makeScoreFixture({
        staffCount: 24, gap: 1200, measureCount: 120, durationSec: 48,
        perMeasureNotes: Array.from({ length: 120 }, (_, m) =>
          Array.from({ length: 24 }, (_, s) => m % 60 >= 30 || s === 0)),
      })
      for (const condensationTransition of ['smooth', 'snap'] as const) {
        const { plan } = makeAdaptivePlan(fixture, { condensationTransition })
        const scale = (t: number) => sampleAdaptiveZoomScale(plan, t)
        expect(scale(6)).toBeGreaterThan(scale(18))
        expect(scale(30)).toBeCloseTo(scale(6))
        expect(scale(42)).toBeCloseTo(scale(18))
      }
    })

    it('freezes playheadX, prevents clipping across 24-staff tutti burst, zooms in on solos, and ramps smoothly', () => {
      const fixture = buildTwentyFourStaffFixture()
      const { fitPeakScale, plan: azPlan } = makeAdaptivePlan(fixture)
      expect(azPlan.converged).toBe(true)
      expect(azPlan.condensationPlan).not.toBeNull()
      expect([azPlan.rampSec, azPlan.holdSec]).toEqual([ADAPTIVE_ZOOM_RAMP_SEC, ADAPTIVE_ZOOM_HOLD_SEC])

      const naiveLowPh = computePlayheadXForScale(GUTTER_W, HOST_W - GUTTER_W, OPENING_HEADER_UNITS, fitPeakScale)
      const naiveHighPh = computePlayheadXForScale(GUTTER_W, HOST_W - GUTTER_W, OPENING_HEADER_UNITS, azPlan.maxScale)
      expect(naiveHighPh).not.toBe(naiveLowPh)
      expect(float64Bits(azPlan.playheadX)).toBe(float64Bits(naiveHighPh))

      const expectedPhBits = float64Bits(azPlan.playheadX)
      const dt = 1 / 60
      const totalFrames = Math.round(fixture.durationSec * 60)
      const scaleSpan = azPlan.maxScale - fitPeakScale
      const maxAllowedStep = ((scaleSpan * Math.PI * 0.5) / ADAPTIVE_ZOOM_RAMP_SEC) * dt * 1.2
      const sEarly = sampleAdaptiveZoomScale(azPlan, 0.5)
      const sTutti = sampleAdaptiveZoomScale(azPlan, 18.0)

      let prevScale = sampleAdaptiveZoomScale(azPlan, 0)
      let maxStep = 0
      let transitionFrames = 0
      for (let f = 0; f <= totalFrames; f++) {
        const t = Math.min(fixture.durationSec, f * dt)
        const layout = layoutAt(fixture, sampleDeterministicCondensation(azPlan.condensationPlan!, t))
        const proj = projectCanonical({
          mode: 'adaptive-zoom',
          layout,
          worldX: fixture.worldXAtTick(timeToTick(t, fixture.alignment)),
          timeSec: t,
          baseScale: azPlan.fitPeakScale,
          basePlayheadX: azPlan.playheadX,
          adaptiveZoomPlan: azPlan,
        })
        expect(float64Bits(proj.playheadX), `frame ${f}`).toBe(expectedPhBits)
        expect(proj.scrollTop).toBe(0)
        expect(proj.svgH).toBe(HOST_H)
        expect(computeLayoutRequiredWorldH(layout) * proj.scale, `frame ${f}`).toBeLessThanOrEqual(AVAIL_H + 0.5)
        expect(Math.min(layout.worldTopY, layout.inkWorldTopY) * proj.scale + proj.offsetY).toBeGreaterThanOrEqual(TOP_PAD - 0.5)
        expect(Math.max(layout.worldBottomY, layout.inkWorldBottomY) * proj.scale + proj.offsetY).toBeLessThanOrEqual(HOST_H - BOTTOM_PAD + 0.5)
        if (f > 0) {
          maxStep = Math.max(maxStep, Math.abs(proj.scale - prevScale))
          prevScale = proj.scale
        }
        if (proj.scale > sTutti + scaleSpan * 0.05 && proj.scale < sEarly - scaleSpan * 0.05) transitionFrames++
      }

      expect(sampleAdaptiveZoomScale(azPlan, 2.0)).toBeGreaterThan(sTutti * 2.0)
      expect(sampleAdaptiveZoomScale(azPlan, 38.0)).toBeGreaterThan(sTutti * 2.0)
      expect(sTutti).toBeLessThanOrEqual(fitPeakScale + 1e-4)
      expect(maxStep).toBeGreaterThan(0)
      expect(maxStep).toBeLessThanOrEqual(maxAllowedStep)
      expect(transitionFrames).toBeGreaterThanOrEqual(40)
    })

    it('converges on 2-staff tight viewport (smooth & snap) and guarantees stateless random access', () => {
      const twoStaff = buildTwoStaffFixture()
      const tightHostH = 260
      for (const transition of ['smooth', 'snap'] as const) {
        const { plan: azPlan } = makeAdaptivePlan(twoStaff, { hostH: tightHostH, openingHeaderUnits: 800, condensationTransition: transition })
        expect(azPlan.converged).toBe(true)
        expect(sampleAdaptiveZoomScale(azPlan, 0.5)).toBeGreaterThan(sampleAdaptiveZoomScale(azPlan, 7.5) * 1.15)
        for (let f = 0; f <= 150; f++) {
          const t = Math.min(twoStaff.durationSec, f / 10)
          const scale = sampleAdaptiveZoomScale(azPlan, t)
          const weights = azPlan.condensationPlan
            ? sampleDeterministicCondensation(azPlan.condensationPlan, t)
            : (() => {
                const wx = twoStaff.worldXAtTick(timeToTick(t, twoStaff.alignment))
                const { first, last } = findVisibleMeasureRange(twoStaff.measureGeoms, wx - (azPlan.playheadX - GUTTER_W) / scale, wx + (HOST_W - azPlan.playheadX) / scale)
                return Float32Array.from(deriveDeterministicActiveMask(twoStaff.activityIndex, first, last), (v) => (v ? 1 : 0))
              })()
          expect(computeLayoutRequiredWorldH(layoutAt(twoStaff, weights)) * scale).toBeLessThanOrEqual(tightHostH - TOP_PAD - BOTTOM_PAD + 0.5)
        }
      }

      const fixture = buildTwentyFourStaffFixture()
      const { plan: azPlan } = makeAdaptivePlan(fixture)
      const frameCount = 120
      const evalFrame = (idx: number) => {
        const t = (idx / (frameCount - 1)) * fixture.durationSec
        return projectCanonical({
          mode: 'adaptive-zoom',
          layout: layoutAt(fixture, sampleDeterministicCondensation(azPlan.condensationPlan!, t)),
          worldX: fixture.worldXAtTick(timeToTick(t, fixture.alignment)),
          timeSec: t,
          baseScale: azPlan.fitPeakScale,
          basePlayheadX: azPlan.playheadX,
          adaptiveZoomPlan: azPlan,
        })
      }
      const sequential = Array.from({ length: frameCount }, (_, i) => evalFrame(i))
      for (const idx of deterministicPermutation(frameCount, 0xabcdef01)) {
        expectProjectionBitIdentical(evalFrame(idx), sequential[idx], `adaptive-zoom frame ${idx}`)
      }
    })
  })

  describe('vertical-follow mode', () => {
    it('enforces >= 22px/staff readable scale floor across staff heights', () => {
      const fixture = buildTwentyFourStaffFixture({ uncondensed: true, durationSec: 6 })
      const { fitPeakScale, plan: vfPlan } = makeVerticalPlan(fixture)
      expect(fitPeakScale * fixture.medianStaffHeight).toBeLessThan(VERTICAL_FOLLOW_MIN_STAFF_PX)
      expect(vfPlan.scale).toBeGreaterThan(fitPeakScale)
      expect(vfPlan.scale * fixture.medianStaffHeight).toBeGreaterThanOrEqual(VERTICAL_FOLLOW_MIN_STAFF_PX)

      const { plan: plan576 } = makeVerticalPlan(fixture, { medianStaffHeight: 576, fitPeakScale: 0.015 })
      expect(plan576.scale).toBe(0.038195)
      expect(plan576.scale * 576).toBeGreaterThanOrEqual(VERTICAL_FOLLOW_MIN_STAFF_PX)
    })

    it('projects focus across both passes, skips the first ending and keeps sounding states linear', () => {
      const fixture = buildTwentyFourStaffFixture({ uncondensed: true, durationSec: 36 })
      const meter = { numerator: 4, denominator: 4, totalMeasures: 30 }
      const timeline = buildPerformanceTimeline(meter, [[1, 12], [1, 12], [19, 30]])
      const top = { families: ['woodwinds'], instruments: ['flute'] }
      const bottom = { families: ['strings_low'], instruments: ['contrabass'] }
      const seen: number[] = []
      const { plan } = makeVerticalPlan(fixture, {
        meter, timeline, hostH: 720, showMotifOverlay: true,
        worldXAtTick: tick => { seen.push(tick); return fixture.worldXAtTick(tick) },
        commentary: [makeCommentary('skip', 13, 18, bottom), makeCommentary('top', 1, 6, top)],
        motifs: [makeMotif('bottom', 7, 12, bottom), makeMotif('skip', 13, 18, bottom)],
        soundingStates: [
          { tick: 0, mNum: 1, notesOn: ['bass'] },
          { tick: 24 * TICKS_PER_MEASURE, mNum: 25, notesOn: ['flute'] },
        ],
        noteToStaffIdx: new Map([['bass', 23], ['flute', 0]]),
      })
      const y = (t: number) => sampleVerticalFollowCameraTopWorldY(plan, t)
      expect(y(9)).toBeGreaterThan(y(3) + 10000)
      expect(y(15)).toBeCloseTo(y(3))
      expect(y(21)).toBeCloseTo(y(9))
      expect(y(27)).toBeCloseTo(y(3))
      expect(seen.at(-1)).toBe(timeline.totalPerfTicks)
    })

    it('follows commentary > motif > density priority and selects only the single active commentary entry', () => {
      const fixture = buildTwentyFourStaffFixture({ uncondensed: true, durationSec: 18 })
      const hostH = 720
      const noteToStaffIdx = new Map<string, number>()
      const topNotes = Array.from({ length: 6 }, (_, i) => (noteToStaffIdx.set(`t${i}`, 0), `t${i}`))
      const botNotes = Array.from({ length: 6 }, (_, i) => (noteToStaffIdx.set(`b${i}`, 23), `b${i}`))

      const { plan: vfPlan } = makeVerticalPlan(fixture, {
        hostH,
        commentary: [makeCommentary('c-flute', 1, 12, { families: ['woodwinds'], instruments: ['flute'] })],
        motifs: [
          makeMotif('m-horn', 1, 12, { families: ['brass'], instruments: ['horn'] }),
          makeMotif('m-bass', 13, 24, { families: ['strings_low'], instruments: ['contrabass'] }),
        ],
        showMotifOverlay: true,
        activeMotifId: null,
        soundingStates: [
          { tick: 0, mNum: 1, notesOn: [...botNotes] },
          { tick: 12 * TICKS_PER_MEASURE, mNum: 13, notesOn: [...topNotes] },
          { tick: 24 * TICKS_PER_MEASURE, mNum: 25, notesOn: [...topNotes, botNotes[0]] },
        ],
        noteToStaffIdx,
      })

      const topSpan = fixture.origWorldTopY
      const maxCameraTop = fixture.origWorldBottomY - (hostH - TOP_PAD - BOTTOM_PAD) / vfPlan.scale
      const midpoint = (topSpan + maxCameraTop) * 0.5
      expect(maxCameraTop).toBeGreaterThan(topSpan + 10_000)
      expect(sampleVerticalFollowCameraTopWorldY(vfPlan, 3.0)).toBeCloseTo(topSpan, 1)
      expect(sampleVerticalFollowCameraTopWorldY(vfPlan, 9.0)).toBeCloseTo(maxCameraTop, 1)
      expect(sampleVerticalFollowCameraTopWorldY(vfPlan, 15.0)).toBeLessThan(midpoint - 3000)

      // Overlapping commentary entries match first-matching entry bit-for-bit without accumulation
      const motifOnly = makeCommentary('c-motif', 1, 36, { families: [] }, ['m-horn'])
      const directBot = makeCommentary('c-bot', 1, 36, { families: ['strings_low'], instruments: ['contrabass'] })
      const emptyEntry = makeCommentary('c-empty', 1, 36, { families: [] })
      const hornMotif = [makeMotif('m-horn', 1, 36, { families: ['brass'], instruments: ['horn'] })]
      const overlapCam = (commentary: CommentaryEntry[]) =>
        sampleVerticalFollowCameraTopWorldY(
          makeVerticalPlan(fixture, {
            hostH,
            commentary,
            commentaryLevel: 'beginner',
            motifs: hornMotif,
            showMotifOverlay: false,
            soundingStates: [{ tick: 0, mNum: 1, notesOn: ['t0'] }],
            noteToStaffIdx,
          }).plan,
          9.0
        )

      expect(float64Bits(overlapCam([motifOnly, directBot]))).toBe(float64Bits(overlapCam([motifOnly])))
      expect(float64Bits(overlapCam([directBot, motifOnly]))).toBe(float64Bits(overlapCam([directBot])))
      expect(overlapCam([emptyEntry, directBot])).toBeCloseTo(topSpan, 1)
    })

    it('enforces bounded vertical clamping with scrollTop === 0, smooth tracking, and stateless random access', () => {
      const fixture = buildTwentyFourStaffFixture({ uncondensed: true, durationSec: 12 })
      const hostH = 720
      const availH = hostH - TOP_PAD - BOTTOM_PAD
      const { plan: vfPlan } = makeVerticalPlan(fixture, {
        hostH,
        commentary: [
          makeCommentary('c-top', 1, 18, { families: ['woodwinds'], instruments: ['flute'] }),
          makeCommentary('c-bot', 19, 36, { families: ['strings_low'], instruments: ['contrabass'] }),
        ],
      })

      const layout = layoutAt(fixture, new Float32Array(24).fill(1))
      const maxOffsetY = TOP_PAD - Math.min(layout.worldTopY, layout.inkWorldTopY) * vfPlan.scale
      const minOffsetY = TOP_PAD - (Math.max(layout.worldBottomY, layout.inkWorldBottomY) - availH / vfPlan.scale) * vfPlan.scale
      const frameCount = Math.round(fixture.durationSec * 60)
      const evalFrame = (f: number) => {
        const t = Math.min(fixture.durationSec, f / 60)
        return projectCanonical({
          mode: 'vertical-follow',
          layout,
          worldX: fixture.worldXAtTick(timeToTick(t, fixture.alignment)),
          timeSec: t,
          hostH,
          baseScale: vfPlan.scale,
          basePlayheadX: vfPlan.playheadX,
          verticalFollowPlan: vfPlan,
        })
      }

      const sequential: CanonicalFrameProjection[] = []
      let maxOffsetDelta = 0
      for (let f = 0; f <= frameCount; f++) {
        const proj = evalFrame(f)
        sequential.push(proj)
        expect(proj.scrollTop).toBe(0)
        expect(proj.svgH).toBe(hostH)
        expect(proj.scale).toBe(vfPlan.scale)
        expect(proj.playheadX).toBe(vfPlan.playheadX)
        expect(proj.offsetY).toBeLessThanOrEqual(maxOffsetY + 1e-4)
        expect(proj.offsetY).toBeGreaterThanOrEqual(minOffsetY - 1e-4)
        if (f > 0) maxOffsetDelta = Math.max(maxOffsetDelta, Math.abs(proj.offsetY - sequential[f - 1].offsetY))
      }
      const totalTravelPx = Math.abs(sequential[0].offsetY - sequential[frameCount].offsetY)
      expect(totalTravelPx).toBeGreaterThan(300)
      expect(maxOffsetDelta).toBeLessThan(totalTravelPx * 0.05)

      for (const idx of deterministicPermutation(frameCount + 1, 0x12345678)) {
        expectProjectionBitIdentical(evalFrame(idx), sequential[idx], `vertical-follow frame ${idx}`)
      }

      const twoStaff = buildTwoStaffFixture()
      const { plan: twoPlan } = makeVerticalPlan(twoStaff, { openingHeaderUnits: 400, fitPeakScale: 0.077778, partStaffMap: undefined })
      const twoLayout = layoutAt(twoStaff, new Float32Array([1, 1]))
      const twoProj = projectCanonical({ mode: 'vertical-follow', layout: twoLayout, worldX: 0, timeSec: 3.0, baseScale: twoPlan.scale, basePlayheadX: twoPlan.playheadX, verticalFollowPlan: twoPlan })
      expect(twoProj.scrollTop).toBe(0)
      expect(twoProj.svgH).toBe(HOST_H)
      expect(twoLayout.worldTopY * twoProj.scale + twoProj.offsetY).toBeGreaterThanOrEqual(TOP_PAD)
      expect(twoLayout.worldBottomY * twoProj.scale + twoProj.offsetY).toBeLessThanOrEqual(HOST_H - BOTTOM_PAD)
    })

    it('falls back to active staves when commentary focus instruments are resting and avoids condensation whiplash', () => {
      // Staves 0..3 (woodwinds) play only in m.1..12, then rest in m.13..36; staves 4..5 form a collapsed
      // 2-staff block (like Harp) between woodwinds and staves 6..23 (18 staves playing throughout).
      // Commentary entry spans m.1..24 with flute focus: during m.13..24 flute is resting, so camera falls back to active staves 6..23.
      // When woodwinds collapse off-screen above the camera around m.13..18, the focused middle staff stays rock-steady on screen (< 0.5px drift),
      // and panning across the collapsed 2-staff block [4, 5] around m.12->13 is strictly monotonic with zero reversals.
      const perMeasureNotes = Array.from({ length: 36 }, (_, m) =>
        Array.from({ length: 24 }, (_, s) => (s <= 3 ? m < 12 : s >= 6))
      )
      const rawGroups: number[][] = []
      for (let s = 0; s < 24; s++) rawGroups.push(s === 4 ? [4, (s++, 5)] : [s])
      const fixture = makeScoreFixture({
        staffCount: 24,
        gap: 1200,
        measureCount: 36,
        durationSec: 18,
        perMeasureNotes,
        rawGroups,
      })
      const hostH = 720
      const { plan } = makeVerticalPlan(fixture, {
        hostH,
        adaptiveCondense: true,
        condensationTransition: 'smooth',
        commentary: [
          makeCommentary('c-flute-long', 1, 24, { families: ['woodwinds'], instruments: ['flute'] }),
          makeCommentary('c-bass-end', 25, 36, { families: ['strings_low'], instruments: ['contrabass'] }),
        ],
      })

      const evalScreenY = (t: number, staffIdx: number): number => {
        const w = plan.condensationPlan
          ? sampleDeterministicCondensation(plan.condensationPlan, t)
          : new Float32Array(24).fill(1)
        const layout = layoutAt(fixture, w)
        const proj = projectCanonical({
          mode: 'vertical-follow',
          layout,
          worldX: fixture.worldXAtTick(timeToTick(t, fixture.alignment)),
          timeSec: t,
          hostH,
          baseScale: plan.scale,
          basePlayheadX: plan.playheadX,
          verticalFollowPlan: plan,
        })
        return layout.compactedCenterY[staffIdx] * proj.scale + proj.offsetY
      }

      // At t=2s (m.4): flute IS active -> flute staff (0) is inside viewport
      const fluteYAt2 = evalScreenY(2.0, 0)
      expect(fluteYAt2).toBeGreaterThanOrEqual(TOP_PAD)
      expect(fluteYAt2).toBeLessThanOrEqual(hostH - BOTTOM_PAD)

      // At t=9s (m.18): commentary still names flute, but flute has been resting since m.13 -> camera tracks active staves 6..23 (center ~staff 14-15)
      const midActiveYAt9 = evalScreenY(9.0, 15)
      expect(midActiveYAt9).toBeGreaterThanOrEqual(TOP_PAD)
      expect(midActiveYAt9).toBeLessThanOrEqual(hostH - BOTTOM_PAD)

      // Panning across the collapsed 2-staff block [4, 5] during m.12->m.13 transition (t=5.0..7.2s) must be strictly monotonic (0 reversals)
      let prevPanY = evalScreenY(5.0, 15)
      for (let t = 5.05; t <= 7.2; t += 0.05) {
        const curY = evalScreenY(t, 15)
        expect(curY).toBeLessThanOrEqual(prevPanY + 1e-4)
        prevPanY = curY
      }

      // Across t=7.5..10.5s (spanning off-screen woodwind condensation collapse above the camera while musical focus is steady),
      // staff 15 remains locked on screen with < 0.5px drift (zero condensation whiplash).
      const ys: number[] = []
      for (let t = 7.5; t <= 10.5; t += 0.05) ys.push(evalScreenY(t, 15))
      expect(Math.max(...ys) - Math.min(...ys)).toBeLessThan(0.5)
    })

    it('clamps deterministic fit-peak vertical placement so asymmetric ink bounds never clip', () => {
      const layout = {
        worldTopY: -760,
        worldBottomY: 1920,
        inkWorldTopY: -2000,
        inkWorldBottomY: 1920,
        compactedTopY: [0],
        compactedBottomY: [720],
        compactedCenterY: [360],
        deltaY: [0],
        weights: new Float32Array([1]),
        topAnchorDeltaY: 0,
        staffToBlockIdx: [0],
      }
      const proj = computeCanonicalFrameProjection({
        mode: 'fit-peak',
        layout,
        worldX: 0,
        timeSec: 0,
        hostW: 1920,
        hostH: 324,
        gutterWidth: 80,
        topPadPx: 33,
        bottomPadPx: 16,
        baseScale: 0.07,
        basePlayheadX: 500,
        deterministic: true,
        isCaptureSurface: true,
      })
      expect(layout.inkWorldTopY * proj.scale + proj.offsetY).toBeGreaterThanOrEqual(33 - 1e-6)
      expect(layout.inkWorldBottomY * proj.scale + proj.offsetY).toBeLessThanOrEqual(324 - 16 + 1e-6)
    })
  })
})
