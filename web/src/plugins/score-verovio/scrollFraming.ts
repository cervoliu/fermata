import type {
  AlignmentPoint,
  CommentaryEntry,
  CommentaryLevel,
  MeterSpec,
  MotifDef,
} from '../../core/types'
import { timeToTick } from '../../core/tickMapper'
import {
  perfTickToScorePosition,
  type PerformanceTimeline,
} from '../../core/performanceTimeline'
import type { CondensationTransitionMode, ScrollFramingMode } from '../../export/contracts'
import type { MeasureGeom } from './scrollCamera'
import type { StaffGeom } from './staffGutter'
import { findVisibleMeasureRange, StaffActivityIndex } from './staffActivity'
import {
  buildDeterministicCondensationPlan,
  CompactedVerticalLayout,
  computeCompactedVerticalLayout,
  deriveDeterministicActiveMask,
  DeterministicCondensationPlan,
  sampleDeterministicCondensation,
  StaffInkEnvelope,
} from './staffCondensation'
import {
  findLastIndexAtOrBefore,
  PartStaffMap,
  resolveTargetStaffIndices,
  SoundingStateEntry,
} from './timemapIndex'

export const ADAPTIVE_ZOOM_RAMP_SEC = 1.2
export const ADAPTIVE_ZOOM_HOLD_SEC = 1.5
export const VERTICAL_FOLLOW_MIN_STAFF_PX = 22
export const VERTICAL_FOLLOW_SMOOTH_RADIUS_SEC = 1.0

const PLAN_LATTICE_FPS = 30

export interface CanonicalFrameProjection {
  readonly scale: number
  readonly svgH: number
  readonly offsetY: number
  readonly scrollTop: number
  readonly playheadX: number
  readonly tx: number
  readonly visLeftPx: number
  readonly visRightPx: number
}

export interface AdaptiveZoomPlan {
  readonly durationSec: number
  readonly playheadX: number
  readonly fitPeakScale: number
  readonly maxScale: number
  readonly rampSec: number
  readonly holdSec: number
  readonly timesSec: Float64Array
  readonly scales: Float64Array
  readonly condensationPlan: DeterministicCondensationPlan | null
  readonly converged: boolean
}

interface BaseFramingPlanInput {
  readonly staffGeoms: readonly StaffGeom[]
  readonly measureGeoms: readonly MeasureGeom[]
  readonly activityIndex: StaffActivityIndex
  readonly alignment: readonly AlignmentPoint[]
  readonly durationSec: number
  readonly globalDelayMs: number
  readonly worldXAtTick: (tick: number) => number
  readonly hostW: number
  readonly hostH: number
  readonly gutterWidth: number
  readonly topPadPx: number
  readonly bottomPadPx: number
  readonly openingHeaderUnits: number
  readonly medianStaffHeight: number
  readonly origWorldTopY: number
  readonly origWorldBottomY: number
  readonly inkEnvelopes?: readonly StaffInkEnvelope[]
  readonly fitPeakScale: number
  readonly adaptiveCondense: boolean
  readonly condensationTransition: CondensationTransitionMode
  readonly meter?: MeterSpec
  readonly timeline?: PerformanceTimeline
}

export interface BuildAdaptiveZoomPlanInput extends BaseFramingPlanInput {
  readonly initialCondensationPlan?: DeterministicCondensationPlan | null
}

export interface VerticalFollowPlan {
  readonly durationSec: number
  readonly scale: number
  readonly playheadX: number
  readonly hostH: number
  readonly smoothRadiusSec: number
  readonly timesSec: Float64Array
  readonly cameraTopWorldY: Float64Array
  readonly condensationPlan: DeterministicCondensationPlan | null
}

export interface BuildVerticalFollowPlanInput extends BaseFramingPlanInput {
  readonly commentary?: readonly CommentaryEntry[]
  readonly commentaryLevel?: CommentaryLevel
  readonly motifs?: readonly MotifDef[]
  readonly partStaffMap?: PartStaffMap
  readonly showMotifOverlay?: boolean
  readonly activeMotifId?: string | null
  readonly soundingStates?: SoundingStateEntry[]
  readonly noteToStaffIdx?: ReadonlyMap<string, number>
}

export interface ComputeCanonicalFrameProjectionInput {
  readonly mode: ScrollFramingMode
  readonly layout: CompactedVerticalLayout
  readonly worldX: number
  readonly timeSec: number
  readonly hostW: number
  readonly hostH: number
  readonly gutterWidth: number
  readonly topPadPx: number
  readonly bottomPadPx: number
  readonly baseScale: number
  readonly basePlayheadX: number
  readonly deterministic: boolean
  readonly isCaptureSurface: boolean
  readonly adaptiveZoomPlan?: AdaptiveZoomPlan | null
  readonly verticalFollowPlan?: VerticalFollowPlan | null
}

const clamp = (v: number, lo: number, hi: number): number => (v <= lo ? lo : v >= hi ? hi : v)
const quantizeScaleFloor = (s: number): number =>
  Number((Math.floor(Math.max(0.001, s) * 1e6 + 1e-9) / 1e6).toFixed(6))
const quantizeScaleCeil = (s: number): number =>
  Number((Math.ceil(Math.max(0.001, s) * 1e6 - 1e-12) / 1e6).toFixed(6))

export function computePlayheadXForScale(
  gutterWidth: number,
  scoreAreaW: number,
  openingHeaderUnits: number,
  scale: number
): number {
  const defaultPlayheadX = gutterWidth + scoreAreaW * 0.3
  const minPlayheadX = Math.min(
    gutterWidth + scoreAreaW * 0.45,
    gutterWidth + Math.max(0, openingHeaderUnits) * scale + 14
  )
  return Math.max(defaultPlayheadX, minPlayheadX)
}

export function computeLayoutRequiredWorldH(layout: CompactedVerticalLayout): number {
  return Math.max(
    1,
    Math.max(layout.worldBottomY, layout.inkWorldBottomY) - Math.min(layout.worldTopY, layout.inkWorldTopY)
  )
}

export function computeCenteredOffsetY(
  layout: CompactedVerticalLayout,
  scale: number,
  svgH: number,
  topPadPx: number,
  bottomPadPx: number
): number {
  const worldH = Math.max(1, layout.worldBottomY - layout.worldTopY)
  const spareH = Math.max(0, svgH - worldH * scale - topPadPx - bottomPadPx)
  const centered = topPadPx + spareH * 0.5 - layout.worldTopY * scale
  const minY = topPadPx - Math.min(layout.worldTopY, layout.inkWorldTopY) * scale
  const maxY = svgH - bottomPadPx - Math.max(layout.worldBottomY, layout.inkWorldBottomY) * scale
  return minY <= maxY ? clamp(centered, minY, maxY) : centered
}

function slidingWindowMin(src: Float64Array, radius: number): Float64Array {
  const n = src.length
  const out = new Float64Array(n)
  const r = Math.max(0, Math.floor(radius))
  if (n === 0 || r === 0) {
    out.set(src)
    return out
  }
  const dq = new Int32Array(n)
  let head = 0
  let tail = 0
  const push = (idx: number) => {
    const v = src[idx]
    while (tail > head && src[dq[tail - 1]] >= v) tail--
    dq[tail++] = idx
  }
  for (let j = 0; j <= Math.min(n - 1, r); j++) push(j)
  for (let i = 0; i < n; i++) {
    if (i > 0 && i + r < n) push(i + r)
    while (head < tail && dq[head] < i - r) head++
    out[i] = src[dq[head]]
  }
  return out
}

function buildRaisedCosineKernel(halfSamples: number, stepResponse: boolean): Float64Array {
  const h = Math.max(0, Math.floor(halfSamples))
  const len = 2 * h + 1
  const kernel = new Float64Array(len)
  if (h === 0) {
    kernel[0] = 1
    return kernel
  }
  let sum = 0
  for (let i = 0; i < len; i++) {
    const w = stepResponse
      ? Math.max(0, 0.5 * (Math.cos((Math.PI * i) / len) - Math.cos((Math.PI * (i + 1)) / len)))
      : 0.5 * (1 + Math.cos((Math.PI * (i - h)) / (h + 1)))
    kernel[i] = w
    sum += w
  }
  if (sum > 0) for (let i = 0; i < len; i++) kernel[i] /= sum
  return kernel
}

function convolveReplicate(src: Float64Array, kernel: Float64Array): Float64Array {
  const n = src.length
  const out = new Float64Array(n)
  const h = (kernel.length - 1) >>> 1
  if (n === 0 || h <= 0) {
    out.set(src)
    return out
  }
  for (let i = 0; i < n; i++) {
    let acc = 0
    for (let k = -h; k <= h; k++) {
      acc += src[clamp(i + k, 0, n - 1)] * kernel[k + h]
    }
    out[i] = acc
  }
  return out
}

function samplePiecewiseLinear(times: Float64Array, values: Float64Array, timeSec: number, fallback: number): number {
  const n = times.length
  if (n === 0 || values.length !== n) return fallback
  if (n === 1) return values[0]
  const t = Number.isFinite(timeSec) ? timeSec : 0
  if (t <= times[0]) return values[0]
  if (t >= times[n - 1]) return values[n - 1]
  let lo = 0
  let hi = n - 2
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (times[mid] <= t) {
      if (t <= times[mid + 1]) {
        const span = times[mid + 1] - times[mid]
        return values[mid] + (values[mid + 1] - values[mid]) * (span > 1e-12 ? (t - times[mid]) / span : 0)
      }
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return values[n - 1]
}

function makeTimeLattice(durationSec: number) {
  const stepCount = Math.max(1, Math.ceil(durationSec * PLAN_LATTICE_FPS))
  const n = stepCount + 1
  const dt = durationSec / stepCount
  const timesSec = new Float64Array(n)
  for (let i = 0; i < n; i++) timesSec[i] = i === stepCount ? durationSec : i * dt
  return { timesSec, n, dt, actualFps: dt > 0 ? 1 / dt : PLAN_LATTICE_FPS }
}

function buildSmoothPlanForScale(
  input: BaseFramingPlanInput,
  playheadX: number,
  scale: number,
  durationSec: number
): DeterministicCondensationPlan {
  return buildDeterministicCondensationPlan({
    staffGeoms: input.staffGeoms,
    measureGeoms: input.measureGeoms,
    activityIndex: input.activityIndex,
    alignment: input.alignment as AlignmentPoint[],
    durationSec,
    globalDelayMs: input.globalDelayMs,
    worldXAtTick: input.worldXAtTick,
    leftMarginWorld: Math.max(0, (playheadX - input.gutterWidth) / scale),
    rightMarginWorld: Math.max(0, (input.hostW - playheadX) / scale),
    origWorldTopY: input.origWorldTopY,
    origWorldBottomY: input.origWorldBottomY,
    inkEnvelopes: input.inkEnvelopes,
    meter: input.meter,
    timeline: input.timeline,
  })
}

function sampleSnapWeights(
  input: BaseFramingPlanInput,
  wx: number,
  playheadX: number,
  scale: number,
  out: Float32Array
): Float32Array {
  const { first, last } = findVisibleMeasureRange(
    input.measureGeoms,
    wx - (playheadX - input.gutterWidth) / scale,
    wx + (input.hostW - playheadX) / scale
  )
  const mask = deriveDeterministicActiveMask(input.activityIndex, first, last)
  for (let s = 0; s < out.length; s++) out[s] = mask[s] ? 1 : 0
  return out
}

function createLayoutCache(input: BaseFramingPlanInput) {
  const prev = new Float32Array(input.staffGeoms.length)
  let cached: CompactedVerticalLayout | null = null
  return {
    reset: () => { cached = null },
    eval: (weights: Float32Array): CompactedVerticalLayout => {
      if (cached && weights.every((w, i) => w === prev[i])) return cached
      prev.set(weights)
      cached = computeCompactedVerticalLayout(
        input.staffGeoms,
        input.origWorldTopY,
        input.origWorldBottomY,
        weights,
        input.inkEnvelopes,
        input.activityIndex.staffToGroupIdx
      )
      return cached
    },
  }
}

/**
 * Build a stateless time-indexed adaptive-zoom plan over `[0, durationSec]`.
 *
 * Anchors `playheadX` at `maxScale` (scale-invariant) and applies 1.5s hold min-erosion + 1.2s
 * symmetric raised-cosine smoothing capped by the hold-eroded envelope (`min(smoothed, holdEroded)`),
 * guaranteeing C1 smoothness and zero vertical clipping in at most 2 convergence passes.
 */
export function buildAdaptiveZoomPlan(input: BuildAdaptiveZoomPlanInput): AdaptiveZoomPlan {
  const safeDuration = Math.max(0, Number.isFinite(input.durationSec) ? input.durationSec : 0)
  const availH = Math.max(1, input.hostH - input.topPadPx - input.bottomPadPx)
  const maxScale = Number((56 / Math.max(1, input.medianStaffHeight)).toFixed(6))
  const safeFitPeakScale = quantizeScaleFloor(clamp(input.fitPeakScale, 0.001, maxScale))
  const playheadX = computePlayheadXForScale(
    input.gutterWidth,
    Math.max(80, input.hostW - input.gutterWidth),
    input.openingHeaderUnits,
    maxScale
  )
  const delaySec = (Number.isFinite(input.globalDelayMs) ? input.globalDelayMs : 0) / 1000
  const alignPoints = input.alignment as AlignmentPoint[]
  const canCondense =
    input.adaptiveCondense &&
    input.staffGeoms.length > 1 &&
    input.activityIndex.staffGroups.length > 1 &&
    input.measureGeoms.length > 0

  if (!canCondense || safeDuration <= 0) {
    const timesSec = safeDuration > 0 ? Float64Array.from([0, safeDuration]) : Float64Array.from([0])
    return {
      durationSec: safeDuration,
      playheadX,
      fitPeakScale: safeFitPeakScale,
      maxScale,
      rampSec: ADAPTIVE_ZOOM_RAMP_SEC,
      holdSec: ADAPTIVE_ZOOM_HOLD_SEC,
      timesSec,
      scales: new Float64Array(timesSec.length).fill(safeFitPeakScale),
      condensationPlan:
        canCondense && input.condensationTransition === 'smooth'
          ? buildSmoothPlanForScale(input, playheadX, safeFitPeakScale, safeDuration)
          : input.initialCondensationPlan ?? null,
      converged: true,
    }
  }

  const { timesSec, n, dt, actualFps } = makeTimeLattice(safeDuration)
  const rampHalf = Math.max(1, Math.round(ADAPTIVE_ZOOM_RAMP_SEC * 0.5 * actualFps))
  const holdHalf = Math.ceil(ADAPTIVE_ZOOM_HOLD_SEC * 0.5 * actualFps)
  const smoothKernel = buildRaisedCosineKernel(rampHalf, true)
  const scratchWeights = new Float32Array(input.staffGeoms.length)
  const layoutCache = createLayoutCache(input)

  const toScoreTick = (perfTick: number): number =>
    input.meter && input.timeline && !input.timeline.isIdentity
      ? perfTickToScorePosition(perfTick, input.meter, input.timeline).scoreTick
      : perfTick

  const evalRequiredH = (t: number, snapScale: number, condPlan: DeterministicCondensationPlan | null): number => {
    const weights = condPlan
      ? sampleDeterministicCondensation(condPlan, t)
      : sampleSnapWeights(
          input,
          input.worldXAtTick(toScoreTick(timeToTick(Math.max(0, t + delaySec), alignPoints))),
          playheadX,
          snapScale,
          scratchWeights
        )
    return computeLayoutRequiredWorldH(layoutCache.eval(weights))
  }

  let marginScale = safeFitPeakScale
  let activePlan =
    input.condensationTransition === 'smooth'
      ? buildSmoothPlanForScale(input, playheadX, marginScale, safeDuration)
      : null
  let currentScales: Float64Array = new Float64Array(n).fill(safeFitPeakScale)
  let minScale = safeFitPeakScale

  for (let pass = 0; pass < 2; pass++) {
    layoutCache.reset()
    const rawScales = new Float64Array(n)
    for (let i = 0; i < n; i++) {
      rawScales[i] = clamp(quantizeScaleFloor(availH / evalRequiredH(timesSec[i], currentScales[i], activePlan)), 0.001, maxScale)
    }

    if (activePlan) {
      const { riseSec, holdSec, fallSec } = activePlan
      for (const intervals of activePlan.groupActiveIntervals) {
        for (const { startSec, endSec } of intervals) {
          const pts = [
            ...(startSec > 1e-6 ? [startSec - riseSec, startSec - riseSec * 0.5] : []),
            startSec,
            endSec,
            ...(endSec < safeDuration - 1e-6
              ? [endSec + holdSec, endSec + holdSec + fallSec * 0.5, endSec + holdSec + fallSec]
              : []),
          ]
          for (const rawT of pts) {
            const bt = clamp(rawT, 0, safeDuration)
            const lo = clamp(Math.floor(bt / dt), 0, n - 1)
            const hi = clamp(Math.ceil(bt / dt), 0, n - 1)
            const fit = clamp(quantizeScaleFloor(availH / evalRequiredH(bt, currentScales[lo], activePlan)), 0.001, maxScale)
            if (fit < rawScales[lo]) rawScales[lo] = fit
            if (fit < rawScales[hi]) rawScales[hi] = fit
          }
        }
      }
    }

    const holdEroded = slidingWindowMin(rawScales, holdHalf)
    const smoothed = convolveReplicate(slidingWindowMin(holdEroded, rampHalf), smoothKernel)
    let nextMin = maxScale
    let changed = false
    for (let i = 0; i < n; i++) {
      const q = quantizeScaleFloor(clamp(Math.min(smoothed[i], holdEroded[i]), 0.001, maxScale))
      if (Math.abs(q - currentScales[i]) > 1e-5) changed = true
      smoothed[i] = q
      if (q < nextMin) nextMin = q
    }

    currentScales = smoothed
    minScale = nextMin

    if (pass === 0) {
      if (input.condensationTransition === 'smooth' && Math.abs(minScale - marginScale) > 1e-5) {
        marginScale = clamp(minScale, 0.001, maxScale)
        activePlan = buildSmoothPlanForScale(input, playheadX, marginScale, safeDuration)
      } else if (input.condensationTransition !== 'smooth' && changed) {
        continue
      } else {
        break
      }
    }
  }

  const ok = Number.isFinite(minScale) && minScale > 0
  return {
    durationSec: safeDuration,
    playheadX,
    fitPeakScale: safeFitPeakScale,
    maxScale,
    rampSec: ADAPTIVE_ZOOM_RAMP_SEC,
    holdSec: ADAPTIVE_ZOOM_HOLD_SEC,
    timesSec,
    scales: ok ? currentScales : new Float64Array(n).fill(safeFitPeakScale),
    condensationPlan: ok
      ? activePlan
      : input.condensationTransition === 'smooth'
        ? buildSmoothPlanForScale(input, playheadX, safeFitPeakScale, safeDuration)
        : null,
    converged: ok,
  }
}

export function sampleAdaptiveZoomScale(plan: AdaptiveZoomPlan, timeSec: number): number {
  return quantizeScaleFloor(clamp(samplePiecewiseLinear(plan.timesSec, plan.scales, timeSec, plan.fitPeakScale), 0.001, plan.maxScale))
}

interface ResolvedIntervalFocus {
  readonly tickStart: number
  readonly tickEnd: number
  readonly staffIndices: readonly number[]
  readonly motifIds?: readonly string[]
}

const tickMatches = (tick: number, start: number, end: number): boolean =>
  tick >= start && (tick < end || (end <= start && tick === start))

/**
 * Build a stateless deterministic vertical-follow camera plan over `[0, durationSec]`.
 *
 * Enforces `>= 22px`/staff readability (upward quantized), tracks commentary -> motif -> sounding
 * density center, applies 1.0s raised-cosine smoothing, and strictly clamps to score bounds.
 */
export function buildVerticalFollowPlan(input: BuildVerticalFollowPlanInput): VerticalFollowPlan {
  const safeDuration = Math.max(0, Number.isFinite(input.durationSec) ? input.durationSec : 0)
  const availH = Math.max(1, input.hostH - input.topPadPx - input.bottomPadPx)
  const safeMedianStaffH = Math.max(1, input.medianStaffHeight)
  const maxScale = Number((56 / safeMedianStaffH).toFixed(6))
  const readableFloor = Math.min(maxScale, quantizeScaleCeil(VERTICAL_FOLLOW_MIN_STAFF_PX / safeMedianStaffH))
  const scale = Math.max(Number(clamp(input.fitPeakScale, 0.001, maxScale).toFixed(6)), readableFloor)
  const playheadX = computePlayheadXForScale(
    input.gutterWidth,
    Math.max(80, input.hostW - input.gutterWidth),
    input.openingHeaderUnits,
    scale
  )
  const delaySec = (Number.isFinite(input.globalDelayMs) ? input.globalDelayMs : 0) / 1000
  const alignPoints = input.alignment as AlignmentPoint[]
  const staffCount = input.staffGeoms.length
  const viewWorldH = availH / scale

  const canCondense =
    input.adaptiveCondense &&
    staffCount > 1 &&
    input.activityIndex.staffGroups.length > 1 &&
    input.measureGeoms.length > 0

  const condensationPlan =
    canCondense && input.condensationTransition === 'smooth'
      ? buildSmoothPlanForScale(input, playheadX, scale, safeDuration)
      : null

  if (staffCount === 0 || safeDuration <= 0) {
    return {
      durationSec: safeDuration,
      scale,
      playheadX,
      hostH: input.hostH,
      smoothRadiusSec: VERTICAL_FOLLOW_SMOOTH_RADIUS_SEC,
      timesSec: Float64Array.from([0]),
      cameraTopWorldY: Float64Array.from([input.origWorldTopY]),
      condensationPlan,
    }
  }

  const motifOccsById = new Map<string, ResolvedIntervalFocus[]>()
  const overlayMotifFocus: ResolvedIntervalFocus[] = []
  if (input.partStaffMap) {
    for (const motif of input.motifs ?? []) {
      const list: ResolvedIntervalFocus[] = []
      for (const occ of motif.occurrences) {
        const staffIndices = resolveTargetStaffIndices(occ.target, input.partStaffMap)
        if (staffIndices.length === 0) continue
        const item: ResolvedIntervalFocus = { tickStart: occ.tickStart, tickEnd: occ.tickEnd, staffIndices }
        list.push(item)
        if (input.showMotifOverlay && (!input.activeMotifId || input.activeMotifId === motif.id)) {
          overlayMotifFocus.push(item)
        }
      }
      if (list.length > 0) motifOccsById.set(motif.id, list)
    }
  }

  const commentaryFocus: ResolvedIntervalFocus[] = input.partStaffMap
    ? (input.commentary ?? []).map((entry) => ({
        tickStart: entry.tickStart,
        tickEnd: entry.tickEnd,
        staffIndices: resolveTargetStaffIndices(entry.focus, input.partStaffMap!),
        motifIds: entry.motifIds,
      }))
    : []

  const { timesSec, n, actualFps } = makeTimeLattice(safeDuration)
  const rawCameraTopY = new Float64Array(n)
  const spanTops = new Float64Array(n)
  const spanBots = new Float64Array(n)
  const scratchWeights = new Float32Array(staffCount)
  const allOneWeights = new Float32Array(staffCount).fill(1)
  const noteCounts = new Int32Array(staffCount)
  const layoutCache = createLayoutCache(input)
  const soundingStates = input.soundingStates ?? []

  const centerOfStaves = (staves: Iterable<number>, layout: CompactedVerticalLayout): number | null => {
    let minTop = Number.POSITIVE_INFINITY
    let maxBot = Number.NEGATIVE_INFINITY
    for (const s of staves) {
      if (s < 0 || s >= staffCount || layout.weights[s] <= 0.05) continue
      if (layout.compactedTopY[s] < minTop) minTop = layout.compactedTopY[s]
      if (layout.compactedBottomY[s] > maxBot) maxBot = layout.compactedBottomY[s]
    }
    return Number.isFinite(minTop) && Number.isFinite(maxBot) ? (minTop + maxBot) * 0.5 : null
  }

  const collectMotifStaves = (list: readonly ResolvedIntervalFocus[], tick: number, out: Set<number>) => {
    for (const item of list) {
      if (tickMatches(tick, item.tickStart, item.tickEnd)) {
        for (const s of item.staffIndices) out.add(s)
      }
    }
  }

  for (let i = 0; i < n; i++) {
    const t = timesSec[i]
    const rawPerfTick = timeToTick(Math.max(0, t + delaySec), alignPoints)
    const tick =
      input.meter && input.timeline && !input.timeline.isIdentity
        ? perfTickToScorePosition(rawPerfTick, input.meter, input.timeline).scoreTick
        : rawPerfTick
    const wx = input.worldXAtTick(tick)
    const weights = !canCondense
      ? allOneWeights
      : condensationPlan
        ? sampleDeterministicCondensation(condensationPlan, t)
        : sampleSnapWeights(input, wx, playheadX, scale, scratchWeights)
    const layout = layoutCache.eval(weights)

    const spanTop = Math.min(layout.worldTopY, layout.inkWorldTopY)
    const spanBot = Math.max(layout.worldBottomY, layout.inkWorldBottomY)
    const spanH = Math.max(1, spanBot - spanTop)
    spanTops[i] = spanTop
    spanBots[i] = spanBot

    if (spanH <= viewWorldH) {
      rawCameraTopY[i] = spanTop - (viewWorldH - spanH) * 0.5
      continue
    }

    let targetCenterY: number | null = null

    // Priority 1: First matching commentary entry (matching CommentaryPlugin.tsx)
    const activeCf = commentaryFocus.find((cf) => tickMatches(tick, cf.tickStart, cf.tickEnd))
    if (activeCf) {
      if (activeCf.staffIndices.length > 0) {
        targetCenterY = centerOfStaves(activeCf.staffIndices, layout)
      } else if (activeCf.motifIds?.length) {
        const matched = new Set<number>()
        for (const id of activeCf.motifIds) {
          const occs = motifOccsById.get(id)
          if (occs) collectMotifStaves(occs, tick, matched)
        }
        if (matched.size > 0) targetCenterY = centerOfStaves(matched, layout)
      }
    }

    // Priority 2: Active motif overlay span
    if (targetCenterY === null && overlayMotifFocus.length > 0) {
      const matched = new Set<number>()
      collectMotifStaves(overlayMotifFocus, tick, matched)
      if (matched.size > 0) targetCenterY = centerOfStaves(matched, layout)
    }

    // Priority 3: Density-weighted center of active sounding staves
    if (targetCenterY === null && soundingStates.length > 0 && input.noteToStaffIdx) {
      const sIdx = findLastIndexAtOrBefore(soundingStates, tick)
      if (sIdx >= 0) {
        noteCounts.fill(0)
        let total = 0
        for (const noteId of soundingStates[sIdx].notesOn) {
          const st = input.noteToStaffIdx.get(noteId)
          if (st !== undefined && st >= 0 && st < staffCount && layout.weights[st] > 0.05) {
            noteCounts[st]++
            total++
          }
        }
        if (total > 0) {
          let weightedY = 0
          for (let s = 0; s < staffCount; s++) {
            if (noteCounts[s] > 0) weightedY += noteCounts[s] * layout.compactedCenterY[s]
          }
          targetCenterY = weightedY / total
        }
      }
    }

    // Fallback during rests: active staves in current measure, else all visible staves
    if (targetCenterY === null) {
      const avgWeightedY = (row?: Uint8Array): number | null => {
        let wSum = 0
        let ySum = 0
        for (let s = 0; s < staffCount; s++) {
          if ((!row || row[s]) && layout.weights[s] > 0.05) {
            ySum += layout.compactedCenterY[s] * layout.weights[s]
            wSum += layout.weights[s]
          }
        }
        return wSum > 0 ? ySum / wSum : null
      }
      let measureRow: Uint8Array | undefined
      if (input.measureGeoms.length > 0 && input.activityIndex.measureCount > 0) {
        const { first, last } = findVisibleMeasureRange(input.measureGeoms, wx, wx)
        measureRow = input.activityIndex.measureActivity[clamp(first <= last ? first : 0, 0, input.activityIndex.measureCount - 1)]
      }
      targetCenterY = (measureRow ? avgWeightedY(measureRow) : null) ?? avgWeightedY() ?? (spanTop + spanBot) * 0.5
    }

    rawCameraTopY[i] = clamp(targetCenterY - viewWorldH * 0.5, spanTop, spanBot - viewWorldH)
  }

  const smoothed = convolveReplicate(
    rawCameraTopY,
    buildRaisedCosineKernel(Math.max(1, Math.round(VERTICAL_FOLLOW_SMOOTH_RADIUS_SEC * actualFps)), false)
  )
  for (let i = 0; i < n; i++) {
    const spanH = Math.max(1, spanBots[i] - spanTops[i])
    smoothed[i] =
      spanH <= viewWorldH
        ? spanTops[i] - (viewWorldH - spanH) * 0.5
        : clamp(smoothed[i], spanTops[i], spanBots[i] - viewWorldH)
  }

  return {
    durationSec: safeDuration,
    scale,
    playheadX,
    hostH: input.hostH,
    smoothRadiusSec: VERTICAL_FOLLOW_SMOOTH_RADIUS_SEC,
    timesSec,
    cameraTopWorldY: smoothed,
    condensationPlan,
  }
}

export function sampleVerticalFollowCameraTopWorldY(plan: VerticalFollowPlan, timeSec: number): number {
  return samplePiecewiseLinear(plan.timesSec, plan.cameraTopWorldY, timeSec, 0)
}

export function sampleVerticalFollowOffsetY(
  plan: VerticalFollowPlan,
  layout: CompactedVerticalLayout,
  timeSec: number,
  availH: number,
  topPadPx: number
): { offsetY: number; scrollTop: number; svgH: number } {
  const safeAvailH = Math.max(1, availH)
  const viewWorldH = safeAvailH / plan.scale
  const spanTop = Math.min(layout.worldTopY, layout.inkWorldTopY)
  const spanBot = Math.max(layout.worldBottomY, layout.inkWorldBottomY)

  if (Math.max(1, spanBot - spanTop) <= viewWorldH) {
    return {
      offsetY: computeCenteredOffsetY(layout, plan.scale, plan.hostH, topPadPx, Math.max(0, plan.hostH - topPadPx - safeAvailH)),
      scrollTop: 0,
      svgH: plan.hostH,
    }
  }

  const clampedTop = clamp(sampleVerticalFollowCameraTopWorldY(plan, timeSec), spanTop, spanBot - viewWorldH)
  return { offsetY: topPadPx - clampedTop * plan.scale, scrollTop: 0, svgH: plan.hostH }
}

export function computeCanonicalFrameProjection(
  input: ComputeCanonicalFrameProjectionInput
): CanonicalFrameProjection {
  const { mode, layout, worldX, timeSec, hostW, hostH, gutterWidth, topPadPx, bottomPadPx } = input
  const verticalPadPx = topPadPx + bottomPadPx
  const availH = Math.max(1, hostH - verticalPadPx)

  let scale = input.baseScale
  let playheadX = input.basePlayheadX
  let svgH = hostH
  let offsetY = 0
  let scrollTop = 0

  if (mode === 'adaptive-zoom' && input.adaptiveZoomPlan) {
    scale = sampleAdaptiveZoomScale(input.adaptiveZoomPlan, timeSec)
    playheadX = input.adaptiveZoomPlan.playheadX
    const reqWorldH = computeLayoutRequiredWorldH(layout)
    svgH = reqWorldH * scale <= availH + 0.5 ? hostH : Math.max(hostH, Math.ceil(reqWorldH * scale + verticalPadPx))
    offsetY = computeCenteredOffsetY(layout, scale, svgH, topPadPx, bottomPadPx)
  } else if (mode === 'vertical-follow' && input.verticalFollowPlan) {
    scale = input.verticalFollowPlan.scale
    playheadX = input.verticalFollowPlan.playheadX
    const vf = sampleVerticalFollowOffsetY(input.verticalFollowPlan, layout, timeSec, availH, topPadPx)
    svgH = vf.svgH
    offsetY = vf.offsetY
    scrollTop = vf.scrollTop
  } else {
    const worldH = Math.max(1, layout.worldBottomY - layout.worldTopY)
    const isDeterministicFit = Boolean(input.deterministic || input.isCaptureSurface)
    const spanWorldH = isDeterministicFit ? computeLayoutRequiredWorldH(layout) : worldH
    svgH = Math.max(hostH, Math.ceil(spanWorldH * scale + verticalPadPx))
    offsetY = isDeterministicFit
      ? computeCenteredOffsetY(layout, scale, svgH, topPadPx, bottomPadPx)
      : topPadPx + Math.max(0, svgH - worldH * scale - verticalPadPx) * 0.5 - layout.worldTopY * scale
  }

  const tx = playheadX - worldX * scale
  return {
    scale,
    svgH,
    offsetY,
    scrollTop,
    playheadX,
    tx,
    visLeftPx: gutterWidth - tx,
    visRightPx: hostW - tx,
  }
}
