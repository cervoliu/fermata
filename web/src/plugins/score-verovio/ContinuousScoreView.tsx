import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  AlignmentPoint,
  CommentaryEntry,
  MotifDef,
  PluginProps,
  type PulseStripSceneSnapshot,
  ScoreEdition,
  RenderFrame,
} from '../../core/types'
import { buildPulseScene, createPulseStripHub, pulseTiming } from '../orchestra-beatmap/pulseStripModel'
import { useFermata } from '../../core/context'
import type { ScrollFramingMode } from '../../export/contracts'
import { useCaptureCoordinator, useCaptureSettings } from '../../render/CaptureProvider'
import { useLocale } from '../../i18n/context'
import { localizeStaffLabel } from '../../core/instrumentAssets'
import { hasPickupMeasure, meterSpecKey } from '../../core/tickMapper'
import {
  assertContinuousEngravingMatchesProjection,
  buildContinuousScoreProjection,
  findOccurrenceAtPerfTick,
  findOccurrenceByLinearM,
  projectScoreIntervalToOccurrence,
  timelineKey,
  type ContinuousScoreProjection,
} from './continuousScoreProjection'
import { formatPassBadge, type PerformanceTimeline } from '../../core/performanceTimeline'
import {
  buildPartStaffMap,
  findLastIndexAtOrBefore,
  PartStaffMap,
  TimemapTables,
} from './timemapIndex'
import {
  buildCameraKnots,
  CanonicalMeasureMapping,
  createPchipScrollCamera,
  createTimeScrollCamera,
  findMeasureAtMusicalX,
  FIXED_PLAYHEAD_MAX_DRIFT_PX,
  MeasureGeom,
  medianFinite,
  RawOnsetPoint,
  ScrollCamera,
  TimeScrollCamera,
} from './scrollCamera'
import {
  createStaffGutterController,
  extractSignatureTimelinesFromMusicXml,
  extractStaffLineSpan,
  extractStaffSignatureTimelines,
  resolveStaffLabels,
  StaffGeom,
  StaffGutterController,
} from './staffGutter'
import {
  applyActiveHighlights,
  engraveContinuousScore,
  extractFallbackStaffLabels,
  isValidCoord,
  measureControlVisualBBox,
  resolveDirCollisions,
} from './verovioToolkit'
import {
  buildIdentityFrameLayout,
  computeCenteredOffsetY,
  computePlayheadXForScale,
  createPlacementSolver,
  DIRECTED_MAX_STAFF_PX,
  FrameLayout,
  frameLayoutsDiffer,
  MeasureInkTable,
  quantizeScaleFloor,
} from './placementSolver'
import {
  allocateBlockInkProfiles,
  buildCoarseBlockProjections,
  normalizeStaffDependencies,
  stampBlockInkRange,
  stampRefinedStaffInk,
  TOP_PINNED_CLEARANCE_WORLD,
  worldXToBinRange,
  type SceneInkGeometry,
  type StaffDependency,
} from './staffInkProfiles'
import {
  buildOccurrencePassageModel,
  extractScoreRosterFromXml,
  OccurrencePassageModel,
  rebindPassageModelTiming,
} from './occurrencePassageModel'
import { planDirectedPresentation } from './directorPlanner'
import {
  canUseDirectorWorker,
  planDirectedInWorker,
  releaseDirectorWorkerScene,
} from './directorClient'
import {
  type DirectedFrame,
  OmittedStaffGap,
  PresentationPlan,
  samplePresentationPlan,
} from './trajectorySampler'
import {
  applyCondensationToMeasure,
  applyCondensationToSystem,
  attachCrossMeasureBarlineTextGaps,
  collectSuppressedSystemHeaderReplicas,
  indexMeasureCondenseBinding,
  indexSystemCondenseBinding,
  MeasureCondenseBinding,
  SystemCondenseBinding,
} from './staffSceneBindings'
import {
  applyPersistentMotifPaint,
  buildNoteMotifColorMap,
  createEmptyMotifPaintedState,
  prepareScoreRoster,
  type MeasureMotifSlice,
  type MotifPaintedState,
  type MotifPaintIndex,
  type StaffRosterLookup,
} from './motifNoteBindings'

const SVG_NS = 'http://www.w3.org/2000/svg'
const NO_ALIGNMENT: readonly AlignmentPoint[] = []

interface EngravedScore {
  sourceMusicXml: string
  sourceMeterKey: string
  verifyRoster: boolean
  projection: ContinuousScoreProjection
  binding: Awaited<ReturnType<typeof prepareScoreRoster>>
  svg: string
  mapping: CanonicalMeasureMapping
  timemap: TimemapTables
}

interface MeasureCullItem {
  geom: MeasureGeom
  el: SVGGElement
  binding: MeasureCondenseBinding
  parent: Node | null
  anchor: Comment | null
  attached: boolean
}

type InteractionState = 'idle' | 'pointer' | 'drag' | 'wheel' | 'coast'

const planInputIds = new WeakMap<object, number>()
let nextPlanInputId = 1
function getPlanInputId(obj: object | null | undefined): number {
  if (!obj) return 0
  let id = planInputIds.get(obj)
  if (id === undefined) {
    id = nextPlanInputId++
    planInputIds.set(obj, id)
  }
  return id
}

export interface AnchoredVirtualItem {
  el: Element
  parent: Node | null
  anchor: Comment | null
  attached: boolean
}

/**
 * Compute sliding SVG strip CSS width bounded to <= 10,240 device px (safe GPU texture ceiling)
 * and <= 1,024px forward slack (keeps natural re-center DOM swap batch K ~ 5-8 measures -> <3ms BMF).
 */
export function computeStripWidth(scoreAreaW: number, dpr: number): number {
  const safeScoreW = Math.max(80, scoreAreaW)
  const safeDpr = Math.max(1, Number.isFinite(dpr) ? dpr : 1)
  const maxTextureCssW = Math.floor(10240 / safeDpr)
  const desiredStripW = Math.max(
    safeScoreW + 512,
    Math.min(safeScoreW + 1024, Math.ceil(safeScoreW * 2.5))
  )
  return Math.max(safeScoreW + 128, Math.min(desiredStripW, maxTextureCssW))
}

export function formatStripViewBox(
  originPx: number,
  offsetY: number,
  stripW: number,
  svgH: number,
  scale: number,
  deterministic: boolean
): string {
  const decimals = deterministic ? 4 : 2
  return `${(originPx / scale).toFixed(decimals)} ${(-offsetY / scale).toFixed(decimals)} ${(stripW / scale).toFixed(decimals)} ${(svgH / scale).toFixed(decimals)}`
}

/** Max relative scale drift before interactive adaptive-zoom rebakes the SVG strip viewBox. */
export const INTERACTIVE_ZOOM_REBAKE_DRIFT = 0.06

const INTERACTIVE_ZOOM_SETTLE_MS = 180

export interface BakedStripState {
  initialized: boolean
  scale: number
  originWorldX: number
  offsetY: number
  widthPx: number
  heightPx: number
  /** World-space horizontal bounds currently attached/culled into DOM */
  culledWorldLeft: number
  culledWorldRight: number
}

function createEmptyBakedStripState(): BakedStripState {
  return {
    initialized: false,
    scale: 0,
    originWorldX: 0,
    offsetY: 0,
    widthPx: 0,
    heightPx: 0,
    culledWorldLeft: Number.POSITIVE_INFINITY,
    culledWorldRight: Number.NEGATIVE_INFINITY,
  }
}

/**
 * Compute GPU-composited CSS transform (`translate3d(dx, dy, 0) scale(ratio)` with `transform-origin: 0 0`)
 * that maps every world point `(wx, wy)` inside a baked SVG strip to its exact canonical stage screen
 * coordinate `(projection.tx + wx * projection.scale, projection.offsetY + wy * projection.scale)`.
 */
export function computeInteractiveStripTransform(
  projection: { scale: number; tx: number; offsetY: number },
  baked: Pick<BakedStripState, 'scale' | 'originWorldX' | 'offsetY'>,
  gutterWidth: number
): { ratio: number; dx: number; dy: number } {
  const ratio = baked.scale > 0 ? projection.scale / baked.scale : 1
  const dx = projection.tx + baked.originWorldX * projection.scale - gutterWidth
  const dy = projection.offsetY - ratio * baked.offsetY
  return { ratio, dx, dy }
}

/**
 * Decide whether an interactive sliding SVG strip must rebake its `viewBox` and DOM culling window.
 * Keeps zoom ramps smooth via CSS scale while guaranteeing bounded scale drift and full horizontal/vertical coverage.
 */
export function needsInteractiveStripRebake(params: {
  baked: BakedStripState
  projection: { scale: number; tx: number; offsetY: number; svgH: number }
  hostW: number
  hostH: number
  gutterWidth: number
  stripW: number
  requiredWorldTopY: number
  requiredWorldBottomY: number
  driftThreshold?: number
}): boolean {
  const {
    baked,
    projection,
    hostW,
    hostH,
    gutterWidth,
    stripW,
    requiredWorldTopY,
    requiredWorldBottomY,
  } = params
  const driftThreshold = params.driftThreshold ?? INTERACTIVE_ZOOM_REBAKE_DRIFT

  if (
    !baked.initialized ||
    !Number.isFinite(baked.scale) ||
    baked.scale <= 0 ||
    !Number.isFinite(projection.scale) ||
    projection.scale <= 0 ||
    baked.widthPx !== stripW ||
    baked.heightPx <= 0
  ) {
    return true
  }

  // 1. Relative scale drift ceiling
  const ratio = projection.scale / baked.scale
  if (Math.abs(ratio - 1) > driftThreshold) {
    return true
  }

  // 2. Horizontal coverage check (guards zoom-out strip narrowing and horizontal panning)
  const scoreAreaW = Math.max(1, hostW - gutterWidth)
  const visWorldLeft = (gutterWidth - projection.tx) / projection.scale
  const visWorldRight = (hostW - projection.tx) / projection.scale
  const bakedLeft = baked.originWorldX
  const bakedRight = baked.originWorldX + baked.widthPx / baked.scale

  if (bakedRight - bakedLeft < visWorldRight - visWorldLeft) {
    return true
  }
  const edgePadWorld =
    Math.min(96, Math.max(0, baked.widthPx - scoreAreaW) * 0.15) / projection.scale
  if (visWorldLeft < bakedLeft + edgePadWorld || visWorldRight > bakedRight - edgePadWorld) {
    return true
  }
  if (
    Number.isFinite(baked.culledWorldLeft) &&
    Number.isFinite(baked.culledWorldRight) &&
    (visWorldLeft < baked.culledWorldLeft || visWorldRight > baked.culledWorldRight)
  ) {
    return true
  }

  // 3. Vertical coverage check (guards vertical clipping as condensation or zoom changes)
  const bakedTopY = -baked.offsetY / baked.scale
  const bakedBotY = (baked.heightPx - baked.offsetY) / baked.scale
  const viewH = Math.max(hostH, projection.svgH)
  const viewTopY = -projection.offsetY / projection.scale
  const viewBotY = (viewH - projection.offsetY) / projection.scale

  const visibleInkTopY = Math.max(requiredWorldTopY, viewTopY)
  const visibleInkBotY = Math.min(requiredWorldBottomY, viewBotY)
  if (visibleInkTopY < visibleInkBotY) {
    if (visibleInkTopY < bakedTopY - 1e-3 || visibleInkBotY > bakedBotY + 1e-3) {
      return true
    }
  }

  return false
}

/**
 * Comment-anchored DOM virtualization: detaches out-of-window SVG nodes from Blink's LayoutTree
 * and re-inserts in-window nodes immediately before their permanent Comment anchor, preserving
 * exact sibling order around non-measure system elements (braces, volta endings, barlines).
 */
export function syncAnchoredVirtualList<T extends AnchoredVirtualItem>(
  items: readonly T[],
  shouldShow: (item: T) => boolean,
  onBeforeAttach?: (item: T) => void
): void {
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    const show = shouldShow(item)
    if (show === item.attached) continue
    if (show) {
      if (!item.parent || !item.anchor || item.anchor.parentNode !== item.parent) continue
      onBeforeAttach?.(item)
      item.parent.insertBefore(item.el, item.anchor)
      item.attached = true
    } else {
      item.el.remove()
      item.attached = false
    }
  }
}

interface ViewportLayout {
  hostW: number
  hostH: number
  svgH: number
  scale: number
  offsetY: number
  lastGutterOffsetY: number
  gutterWidth: number
  playheadX: number
  topLineY: number
  stripW: number
  windowOriginPx: number
  windowInitialized: boolean
  lastTx: number
}

interface ViewportDims {
  hostW: number
  hostH: number
  gutterWidth: number
  scoreAreaW: number
  fitAllScale: number
  maxScale: number
  fixedScale: number | null
  targetSvgH: number
}

type DragFrameAnchor = Pick<ViewportLayout, 'hostW' | 'gutterWidth' | 'playheadX' | 'scale' | 'offsetY' | 'svgH'> & {
  scrollable: boolean
}

interface WorldScene {
  projection: ContinuousScoreProjection
  sourceMusicXml: string
  checkedTimeline?: PerformanceTimeline
  stageEl: HTMLDivElement
  clipEl: HTMLDivElement
  stripSvg: SVGSVGElement
  worldEl: SVGGElement
  playheadLineEl: HTMLDivElement
  gutter: StaffGutterController
  measures: MeasureCullItem[]
  measureGeoms: MeasureGeom[]
  measureByNum: Map<number, MeasureGeom>
  measureStaffNoteIds: Map<number, string[][]>
  staffGeoms: StaffGeom[]
  projectedRoster: OccurrencePassageModel['roster']
  pulseSceneCache: {
    key: string
    snapshot: PulseStripSceneSnapshot
    secAtTick: (tick: number) => number
  } | null
  pulseSecAtTick?: (tick: number) => number
  lastVisualTick?: number
  inkTable: MeasureInkTable
  inkGeometry: SceneInkGeometry
  staffRosterLookup: StaffRosterLookup | null
  systemBinding: SystemCondenseBinding
  condenseLayout: FrameLayout
  lastDirectedOmissions?: readonly OmittedStaffGap[]
  condenseVersion: number
  directedPlan: PresentationPlan | null
  directorSessionKey: string
  appliedPlanKey: string | null
  planCache: Map<string, PresentationPlan>
  inFlightPlans: Map<string, Promise<PresentationPlan>>
  passageModelCache: {
    motifs: readonly MotifDef[] | undefined
    motifStaffRosterHash: string | undefined
    commentary: readonly CommentaryEntry[] | undefined
    partStaffMap: PartStaffMap
    alignment: readonly AlignmentPoint[]
    durationSec: number
    globalDelayMs: number
    model: OccurrencePassageModel
  } | null
  noteToStaffIdx: Map<string, number>
  baseScale: number
  basePlayheadX: number
  medianStaffHeight: number
  origWorldTopY: number
  origWorldBottomY: number
  openingHeaderUnits: number
  exactCamera: ScrollCamera
  timeCamera: TimeScrollCamera | null
  timeCameraCache: Map<string, TimeScrollCamera>
  timemap: TimemapTables
  noteIndex: MotifPaintIndex
  motifPainted: MotifPaintedState
  activeNoteIds: Set<string>
  lastStateIdx: number
  lastBadgeText: string | null
  lastWorldX: number
  layout: ViewportLayout
  dragFrameAnchor: DragFrameAnchor | null
  dragDeferredCommit: {
    dims: ViewportDims
    directedPlan: PresentationPlan | null
    planKey: string | null
    markScoreReady: boolean
  } | null
  bakedStrip: BakedStripState
}

const PLAYHEAD_BADGE_TOP_PX = 2
const PLAYHEAD_TOP_PAD_PX = 8
const PLAYHEAD_BOTTOM_PAD_PX = 12
const PLAYHEAD_LINE_TOP_PX = 0
const PLAYHEAD_BOTTOM_INSET_PX = 0
const DIRECTOR_RESIZE_DEBOUNCE_MS = 180
const DIRECTOR_PLAN_CACHE_SIZE = 6
let nextDirectorSessionSeq = 1

function cacheViewportEntry<T>(cache: Map<string, T>, key: string, value: T) {
  // Reinsert hits to keep the least recently used entry first.
  cache.delete(key)
  cache.set(key, value)
  if (cache.size > DIRECTOR_PLAN_CACHE_SIZE) {
    cache.delete(cache.keys().next().value!)
  }
}

function dragSvgHeight(anchor: DragFrameAnchor, hostH: number, fullWorldH: number) {
  const verticalPadPx = PLAYHEAD_TOP_PAD_PX + PLAYHEAD_BOTTOM_PAD_PX
  return anchor.scrollable ? Math.max(hostH, Math.ceil(fullWorldH * anchor.scale + verticalPadPx)) : hostH
}

function fitViewportHeight(
  bounds: FrameLayout,
  current: Pick<DirectedFrame, 'scale' | 'offsetY' | 'svgH'>,
  hostH: number,
  scaleMode: 'fixed' | 'shrink'
) {
  const svgH = Math.max(1, hostH)
  const availH = Math.max(1, svgH - PLAYHEAD_TOP_PAD_PX - PLAYHEAD_BOTTOM_PAD_PX)
  const minWorldY = Math.min(bounds.worldTopY, bounds.inkWorldTopY)
  const maxWorldY = Math.max(bounds.worldBottomY, bounds.inkWorldBottomY)
  const reqWorldH = Math.max(1, maxWorldY - minWorldY, bounds.worldBottomY - bounds.worldTopY)
  let scale = current.scale
  let offsetY: number
  if (reqWorldH * scale <= availH) {
    const rawOffsetY = current.offsetY + (svgH - current.svgH) * 0.5
    const minY = PLAYHEAD_TOP_PAD_PX - minWorldY * scale
    const maxY = svgH - PLAYHEAD_BOTTOM_PAD_PX - maxWorldY * scale
    offsetY = minY <= maxY
      ? Math.max(minY, Math.min(maxY, rawOffsetY))
      : computeCenteredOffsetY(bounds, scale, svgH, PLAYHEAD_TOP_PAD_PX, PLAYHEAD_BOTTOM_PAD_PX)
  } else {
    if (scaleMode === 'shrink') {
      scale = Number(Math.max(0.001, availH / reqWorldH).toFixed(6))
    }
    offsetY = computeCenteredOffsetY(bounds, scale, svgH, PLAYHEAD_TOP_PAD_PX, PLAYHEAD_BOTTOM_PAD_PX)
  }
  return { scale, svgH, offsetY }
}

// Pending previews and committed plans must fit from the same original drag frame.
function fitDragViewport(
  scene: WorldScene,
  anchor: DragFrameAnchor,
  { hostW, hostH, gutterWidth }: Pick<ViewportDims, 'hostW' | 'hostH' | 'gutterWidth'>,
  directed: boolean
) {
  const playheadX = hostW === anchor.hostW && gutterWidth === anchor.gutterWidth
    ? anchor.playheadX
    : directed
      ? computeDirectedPlayheadX(scene, hostW, gutterWidth)
      : computePlayheadXForScale(gutterWidth, Math.max(80, hostW - gutterWidth), scene.openingHeaderUnits, anchor.scale)
  const fullWorldH = Math.max(1, scene.origWorldBottomY - scene.origWorldTopY)
  const svgH = dragSvgHeight(anchor, hostH, fullWorldH)
  const { offsetY } = fitViewportHeight(scene.condenseLayout, anchor, svgH, 'fixed')
  return { scale: anchor.scale, playheadX, svgH, offsetY }
}

// Match the placement solver's fixed anchor even when the preview uses a smaller scale.
function computeDirectedPlayheadX(scene: WorldScene, hostW: number, gutterWidth: number): number {
  const maxFocusScale = quantizeScaleFloor(DIRECTED_MAX_STAFF_PX / Math.max(1, scene.medianStaffHeight))
  return computePlayheadXForScale(gutterWidth, Math.max(80, hostW - gutterWidth), scene.openingHeaderUnits, maxFocusScale)
}

// Keep sampling the current shot while a plan for the new viewport is pending.
function fitPendingViewport(sampled: DirectedFrame, scene: WorldScene) {
  const { hostW, hostH, gutterWidth } = scene.layout
  const { scale, svgH, offsetY } = fitViewportHeight(sampled.layout, sampled, hostH, 'shrink')
  const playheadX = computeDirectedPlayheadX(scene, hostW, gutterWidth)
  return { scale, svgH, offsetY, playheadX }
}

function syncFixedPlayheadEl(
  playheadLineEl: HTMLDivElement,
  playheadBadgeEl: HTMLDivElement | null,
  playheadX: number,
  svgH: number
): void {
  const topY = PLAYHEAD_LINE_TOP_PX
  const height = Math.max(1, svgH - PLAYHEAD_LINE_TOP_PX - PLAYHEAD_BOTTOM_INSET_PX)
  playheadLineEl.style.height = `${height.toFixed(1)}px`
  playheadLineEl.style.transform = `translate3d(${(playheadX - 1).toFixed(2)}px, ${topY.toFixed(1)}px, 0)`
  if (playheadBadgeEl) {
    playheadBadgeEl.style.transform = `translate3d(${playheadX.toFixed(2)}px, ${PLAYHEAD_BADGE_TOP_PX}px, 0) translateX(-50%)`
    playheadBadgeEl.style.visibility = 'visible'
  }
}

function getToWorldMatrix(el: Element, world: SVGGElement, fallbackOffset: { x: number; y: number }): DOMMatrix | null {
  try {
    const wCtm = world.getScreenCTM()
    const eCtm = (el as SVGGraphicsElement).getScreenCTM?.()
    if (wCtm && eCtm) {
      return wCtm.inverse().multiply(eCtm)
    }
  } catch {
    // Non-rendered or jsdom fallback
  }
  if (typeof DOMMatrix !== 'undefined') {
    return new DOMMatrix().translate(fallbackOffset.x, fallbackOffset.y)
  }
  return null
}

function mapPointToWorld(
  el: Element,
  x: number,
  y: number,
  world: SVGGElement,
  fallbackOffset: { x: number; y: number }
): { x: number; y: number } {
  const m = getToWorldMatrix(el, world, fallbackOffset)
  if (!m) return { x: x + fallbackOffset.x, y: y + fallbackOffset.y }
  return {
    x: m.a * x + m.c * y + m.e,
    y: m.b * x + m.d * y + m.f,
  }
}

function getLocalVisualBBox(el: SVGGraphicsElement): { x: number; y: number; width: number; height: number } | null {
  const cls = (el.getAttribute('class') ?? '').trim().split(/\s+/)[0] ?? ''
  if (cls === 'tempo' || cls === 'dynam' || cls === 'dir' || cls === 'reh') {
    return measureControlVisualBBox(el)
  }
  try {
    const b = el.getBBox()
    if (!isValidCoord(b.x) || !isValidCoord(b.y) || (b.width === 0 && b.height === 0)) {
      return null
    }
    return { x: b.x, y: b.y, width: b.width, height: b.height }
  } catch {
    return null
  }
}

function mapBBoxToWorld(
  el: SVGGraphicsElement,
  world: SVGGElement,
  fallbackOffset: { x: number; y: number }
): { left: number; right: number; top: number; bottom: number; centerX: number; centerY: number } | null {
  const b = getLocalVisualBBox(el)
  if (!b) return null
  const m = getToWorldMatrix(el, world, fallbackOffset)
  if (!m) {
    const left = b.x + fallbackOffset.x
    const top = b.y + fallbackOffset.y
    return {
      left,
      right: left + b.width,
      top,
      bottom: top + b.height,
      centerX: left + b.width * 0.5,
      centerY: top + b.height * 0.5,
    }
  }
  const x0 = b.x
  const y0 = b.y
  const x1 = b.x + b.width
  const y1 = b.y + b.height
  const xs = [
    m.a * x0 + m.c * y0 + m.e,
    m.a * x1 + m.c * y0 + m.e,
    m.a * x0 + m.c * y1 + m.e,
    m.a * x1 + m.c * y1 + m.e,
  ]
  const ys = [
    m.b * x0 + m.d * y0 + m.f,
    m.b * x1 + m.d * y0 + m.f,
    m.b * x0 + m.d * y1 + m.f,
    m.b * x1 + m.d * y1 + m.f,
  ]
  const left = Math.min(...xs)
  const right = Math.max(...xs)
  const top = Math.min(...ys)
  const bottom = Math.max(...ys)
  if (!isValidCoord(left) || !isValidCoord(right)) return null
  return {
    left,
    right,
    top,
    bottom,
    centerX: (left + right) * 0.5,
    centerY: (top + bottom) * 0.5,
  }
}

function parsePageMarginOffset(pageMarginEl: Element | null): { x: number; y: number } {
  const tf = pageMarginEl?.getAttribute('transform') ?? ''
  const match = /translate\(\s*([+-]?[\d.]+)(?:[\s,]+([+-]?[\d.]+))?\s*\)/.exec(tf)
  if (!match) return { x: 0, y: 0 }
  return {
    x: Number.parseFloat(match[1]) || 0,
    y: Number.parseFloat(match[2] ?? '0') || 0,
  }
}

export interface ContinuousScoreViewProps extends PluginProps {
  edition?: ScoreEdition
  musicXml: string
  active: boolean
  onEngraveError?: (failedMusicXml: string, message: string) => void
}

const RulerSectionMarking = React.memo(({ bundle, active }: Pick<ContinuousScoreViewProps, 'bundle' | 'active'>) => {
  const { controller } = useFermata()
  const resolveMarking = useCallback(
    (m: number) => {
      const form = bundle.form ?? []
      const sec = form.find((s) => m >= s.mStart && m <= s.mEnd)
      const key = (sec?.key ?? bundle.keySignature ?? '').trim()
      const rawTempo = (sec?.tempo ?? '').trim()
      const norm = (s: string) => s.toLowerCase().replace(/\s+/g, '')
      const mastheadTitleNorm = norm(bundle.title ?? '')

      const parts: string[] = []
      if (key) parts.push(key)
      if (rawTempo) {
        const segs = rawTempo
          .split(/\s*·\s*/)
          .map((s) => s.trim())
          .filter((s) => {
            if (!s) return false
            const n = norm(s)
            return !mastheadTitleNorm.endsWith(n)
          })
        if (segs.length > 0) parts.push(segs.join(' · '))
      }
      return parts.join(' · ')
    },
    [bundle.form, bundle.keySignature, bundle.title, bundle.tempoMarking]
  )

  const [marking, setMarking] = useState(() => resolveMarking(controller.getFrame().m))
  const lastTextRef = useRef(marking)

  useEffect(() => {
    if (!active) return
    // subscribe synchronously supplies the current bar, including on reactivation.
    let lastM: number | undefined
    return controller.subscribe(({ m }) => {
      if (m === lastM) return
      lastM = m
      const next = resolveMarking(m)
      if (next === lastTextRef.current) return
      lastTextRef.current = next
      setMarking(next)
    })
  }, [active, controller, resolveMarking])

  if (!marking) return null
  return (
    <span className="font-serif-editorial pointer-events-none absolute top-0 left-7 block h-[20px] max-w-[520px] truncate text-[13px] leading-[20px] tracking-[0.02em] text-[var(--fm-ink-secondary)]">
      {marking}
    </span>
  )
})

export const ContinuousScoreView: React.FC<ContinuousScoreViewProps> = React.memo(({
  bundle,
  ui,
  musicXml,
  edition = 'full',
  active,
  onEngraveError,
}) => {
  const { controller, actions, surface, scoreBridge } = useFermata()
  const hubRef = useRef<ReturnType<typeof createPulseStripHub> | null>(null)
  const hub = hubRef.current ??= createPulseStripHub()
  const pulseStripBridge = hub.bridge
  useLayoutEffect(() => {
    if (active && scoreBridge && scoreBridge.pulseStrip !== pulseStripBridge) {
      actions.reportScoreShellBridge({ ...scoreBridge, pulseStrip: pulseStripBridge })
    }
  }, [active, actions, scoreBridge, pulseStripBridge])
  const canPublishPulse = (!Array.isArray(bundle.enabledPlugins) || bundle.enabledPlugins.includes('orchestra-beatmap')) &&
    ui.beatmapOpen !== false
  // Read subscriber demand at notification time, including while paused between renders.
  const pulseDemandRef = useRef({ canPublishPulse, open: ui.beatmapOpen })
  pulseDemandRef.current = { canPublishPulse, open: ui.beatmapOpen }
  const hasPulseDemand = useCallback(() => {
    const { canPublishPulse, open } = pulseDemandRef.current
    return canPublishPulse && (Boolean(open) || hub.hasSubscribers())
  }, [hub])
  useLayoutEffect(() => () => hub.setScene(null, false), [active, hub])
  const captureCoordinator = useCaptureCoordinator()
  const captureSettings = useCaptureSettings()
  const isCaptureSurface = surface === 'capture'
  const scrollFraming: ScrollFramingMode = isCaptureSurface
    ? (captureSettings?.scrollFraming ?? ui.scrollFraming ?? 'directed')
    : ui.scrollFraming
  const overviewStaffPx: number | null = isCaptureSurface
    ? (captureSettings?.overviewStaffPx ?? ui.overviewStaffPx ?? null)
    : ui.overviewStaffPx
  const activeRecording = actions.getActiveRecording() ??
    ui.recordings.find(r => r.id === ui.activeRecordingId) ?? null
  const effectiveSegments = activeRecording ? activeRecording.segments : bundle.defaultAlignment.segments
  const sourceMeterKey = meterSpecKey(bundle.meter)
  const verifyRoster = edition === 'full' && Boolean(bundle.motifStaffRosterHash || bundle.direction)
  const projectionState = useMemo(() => {
    try {
      const projection = buildContinuousScoreProjection({
        musicXml, meter: bundle.meter, segments: effectiveSegments,
      })
      return { projection, error: null }
    } catch (err) {
      return { projection: null, error: err instanceof Error ? err.message : 'SCORE_RENDER_FAILED' }
    }
  }, [musicXml, bundle.meter, effectiveSegments])
  const effectiveAlignment = activeRecording?.alignment ?? bundle.defaultAlignment?.points ?? NO_ALIGNMENT
  const isDirectedActive = scrollFraming === 'directed' && effectiveAlignment.length >= 2
  const hasFixedOverviewScale = !isDirectedActive && overviewStaffPx !== null && Number.isFinite(overviewStaffPx)
  const effectiveDurationSec = activeRecording?.durationSec ?? bundle.defaultAlignment?.durationSec ?? 0
  const effectiveGlobalDelayMs = activeRecording?.globalDelayMs ?? ui.globalDelayMs ?? 0
  const { t } = useLocale()
  const geometryRevisionRef = useRef(0)
  const directorPlanGenRef = useRef(0)
  const directorPlanPendingRef = useRef(false)
  const pendingWorkerKeyRef = useRef<string | null>(null)
  const directorResizeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastObservedViewportRef = useRef<{ w: number; h: number }>({ w: 0, h: 0 })
  const appliedFramingRef = useRef<{
    scene: WorldScene | null
    scrollFraming: ScrollFramingMode
    overviewStaffPx: number | null
  }>({ scene: null, scrollFraming, overviewStaffPx })
  const scrollFramingRef = useRef<ScrollFramingMode>(scrollFraming)
  scrollFramingRef.current = scrollFraming
  const cancelDirectorPlan = useCallback(() => {
    if (directorResizeTimerRef.current !== null) {
      clearTimeout(directorResizeTimerRef.current)
      directorResizeTimerRef.current = null
    }
    pendingWorkerKeyRef.current = null
    directorPlanPendingRef.current = false
    directorPlanGenRef.current += 1
  }, [])
  // A collapsed host skips viewport measurement, even when leaving Directed.
  useLayoutEffect(() => {
    if (scrollFraming !== 'directed') cancelDirectorPlan()
  }, [scrollFraming, cancelDirectorPlan])
  const tRef = useRef(t)
  tRef.current = t
  const onEngraveErrorRef = useRef(onEngraveError)
  onEngraveErrorRef.current = onEngraveError
  const reactId = useId()
  const instanceId = useMemo(() => reactId.replace(/[^a-zA-Z0-9_-]/g, ''), [reactId])

  const hostRef = useRef<HTMLDivElement | null>(null)
  const mountRef = useRef<HTMLDivElement | null>(null)
  const engravedRef = useRef<EngravedScore | null>(null)
  const mountedVersionRef = useRef(0)
  const sceneRef = useRef<WorldScene | null>(null)
  const stage4MountedSceneRef = useRef<WorldScene | null>(null)
  const playheadBadgeRef = useRef<HTMLDivElement | null>(null)
  const engraveGenRef = useRef(0)
  const zoomSettleTimerRef = useRef<number | null>(null)
  const activeRef = useRef(active)
  activeRef.current = active
  const interactionStateRef = useRef<InteractionState>('idle')
  const syncSubscriberDeliveriesRef = useRef(0)
  const gestureControlRef = useRef<{
    isInternalSeek: boolean
    cancel: (renderNow?: boolean) => void
    getVisualWorldX: () => number | null
  }>({
    isInternalSeek: false,
    cancel: () => {},
    getVisualWorldX: () => null,
  })

  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [engraveVersion, setEngraveVersion] = useState(0)
  const [sceneVersion, setSceneVersion] = useState(0)

  const partStaffMap = useMemo(() => buildPartStaffMap(musicXml), [musicXml])
  const fallbackLabels = useMemo(() => extractFallbackStaffLabels(musicXml), [musicXml])
  const focusMetaRef = useRef({
    commentary: bundle.commentary,
    commentaryLevel: ui.commentaryLevel,
    motifs: bundle.motifs,
    motifStaffRosterHash: bundle.motifStaffRosterHash,
    partStaffMap,
    showMotifOverlay: ui.showMotifOverlay,
    activeMotifId: ui.activeMotifId,
  })
  focusMetaRef.current = {
    commentary: bundle.commentary,
    commentaryLevel: ui.commentaryLevel,
    motifs: bundle.motifs,
    motifStaffRosterHash: bundle.motifStaffRosterHash,
    partStaffMap,
    showMotifOverlay: ui.showMotifOverlay,
    activeMotifId: ui.activeMotifId,
  }

  const clearZoomSettleTimer = useCallback(() => {
    if (zoomSettleTimerRef.current !== null) {
      window.clearTimeout(zoomSettleTimerRef.current)
      zoomSettleTimerRef.current = null
    }
  }, [])

  const syncStripWindow = useCallback(
    (
      scene: WorldScene,
      projection: { scale: number; tx: number; offsetY: number; svgH: number },
      forceCull = false,
      forceRebake = false
    ) => {
      const { layout, bakedStrip, stripSvg, measures, condenseLayout, condenseVersion } = scene
      const scoreAreaW = Math.max(1, layout.hostW - layout.gutterWidth)
      const requiredWorldTopY = Math.min(condenseLayout.worldTopY, condenseLayout.inkWorldTopY)
      const requiredWorldBottomY = Math.max(
        condenseLayout.worldBottomY,
        condenseLayout.inkWorldBottomY
      )

      const shouldRebake =
        forceRebake ||
        needsInteractiveStripRebake({
          baked: bakedStrip,
          projection,
          hostW: layout.hostW,
          hostH: layout.hostH,
          gutterWidth: layout.gutterWidth,
          stripW: layout.stripW,
          requiredWorldTopY,
          requiredWorldBottomY,
        })

      if (shouldRebake) {
        const visLeftPx = layout.gutterWidth - projection.tx
        const slack = Math.max(0, layout.stripW - scoreAreaW)
        // Forward-biased hysteresis: 25% slack behind, 75% ahead (re-centers once every ~15-30s)
        const targetOriginPx = Math.round(visLeftPx - slack * 0.25)
        const originWorldX = targetOriginPx / projection.scale

        bakedStrip.initialized = true
        bakedStrip.scale = projection.scale
        bakedStrip.originWorldX = originWorldX
        bakedStrip.offsetY = projection.offsetY
        bakedStrip.widthPx = layout.stripW
        bakedStrip.heightPx = projection.svgH
        bakedStrip.culledWorldLeft = originWorldX - 64 / projection.scale
        bakedStrip.culledWorldRight = originWorldX + (layout.stripW + 64) / projection.scale

        layout.windowOriginPx = targetOriginPx
        layout.windowInitialized = true

        stripSvg.setAttribute('width', String(bakedStrip.widthPx))
        stripSvg.setAttribute('height', String(bakedStrip.heightPx))
        stripSvg.setAttribute(
          'viewBox',
          formatStripViewBox(
            targetOriginPx,
            bakedStrip.offsetY,
            bakedStrip.widthPx,
            bakedStrip.heightPx,
            bakedStrip.scale,
            false
          )
        )
      }

      if (shouldRebake || forceCull) {
        // Virtualize out-of-window measures via Comment-anchored DOM detach/attach,
        // stamping the latest vertical condensation layout BEFORE re-inserting detached nodes (M10).
        const stripWorldLeft = bakedStrip.culledWorldLeft
        const stripWorldRight = bakedStrip.culledWorldRight

        syncAnchoredVirtualList(
          measures,
          (m) => m.geom.inkRight >= stripWorldLeft && m.geom.inkLeft <= stripWorldRight,
          (m) => applyCondensationToMeasure(m.binding, condenseLayout, condenseVersion)
        )

        if (forceCull) {
          for (let i = 0; i < measures.length; i++) {
            const m = measures[i]
            if (m.attached && m.binding.appliedVersion !== condenseVersion) {
              applyCondensationToMeasure(m.binding, condenseLayout, condenseVersion)
            }
          }
        }
      }

      // GPU-composited sliding/scaling strip transform (zero SVG DOM repaint on intermediate zoom/pan frames)
      const { ratio, dx, dy } = computeInteractiveStripTransform(
        projection,
        bakedStrip,
        layout.gutterWidth
      )
      if (Math.abs(ratio - 1) <= 1e-6 && Math.abs(dy) <= 1e-3) {
        stripSvg.style.transform = `translate3d(${dx.toFixed(2)}px, 0, 0)`
      } else {
        stripSvg.style.transform = `translate3d(${dx.toFixed(2)}px, ${dy.toFixed(2)}px, 0) scale(${ratio.toFixed(6)})`
      }
    },
    []
  )

  const scheduleZoomSettle = useCallback(
    (resetExisting: boolean) => {
      if (resetExisting) {
        clearZoomSettleTimer()
      } else if (zoomSettleTimerRef.current !== null) {
        return
      }
      zoomSettleTimerRef.current = window.setTimeout(() => {
        zoomSettleTimerRef.current = null
        const scene = sceneRef.current
        if (
          !scene ||
          !activeRef.current ||
          controller.isDeterministic() ||
          isCaptureSurface ||
          interactionStateRef.current === 'drag'
        ) {
          return
        }
        const { layout, bakedStrip } = scene
        if (layout.hostW <= 0 || layout.scale <= 0) return
        if (
          bakedStrip.initialized &&
          bakedStrip.scale > 0 &&
          Math.abs(layout.scale / bakedStrip.scale - 1) > 1e-5
        ) {
          syncStripWindow(
            scene,
            {
              scale: layout.scale,
              tx: layout.lastTx,
              offsetY: layout.offsetY,
              svgH: layout.svgH,
            },
            false,
            true
          )
        }
        scene.gutter.settleScaleMetrics(layout.scale)
      }, INTERACTIVE_ZOOM_SETTLE_MS)
    },
    [clearZoomSettleTimer, controller, isCaptureSurface, syncStripWindow]
  )

  // Only opacity follows the engraving. Physical motif references belong to the source.
  const ensurePulseScene = useCallback((scene: WorldScene) => {
    if (!activeRef.current || !hasPulseDemand()) {
      scene.pulseSecAtTick = undefined
      hub.setScene(null, false)
      return
    }
    const key = [scene.directorSessionKey, edition, getPlanInputId(effectiveAlignment),
      effectiveDurationSec, effectiveGlobalDelayMs].join('|')
    if (scene.pulseSceneCache?.key !== key) {
      const timing = pulseTiming(effectiveAlignment, effectiveDurationSec, effectiveGlobalDelayMs, scene.projection.totalPerfTicks)
      const snapshot = buildPulseScene({
        projection: scene.projection, roster: scene.projectedRoster, staffGeoms: scene.staffGeoms,
        ...timing,
      }, scene.exactCamera, edition, key, scene.sourceMusicXml, bundle.meter)
      scene.pulseSceneCache = { key, snapshot, secAtTick: timing.secAtPerfTick }
    }
    const { snapshot, secAtTick } = scene.pulseSceneCache
    scene.pulseSecAtTick = secAtTick
    if (hub.bridge.getScene() !== snapshot || !hub.bridge.isActive()) {
      hub.setScene(snapshot, true)
    }
    return scene.pulseSecAtTick
  }, [hub, hasPulseDemand, edition, effectiveAlignment, effectiveDurationSec, effectiveGlobalDelayMs, bundle.meter])

  const publishPulseFrame = useCallback((scene: WorldScene, perfTick: number, timeSec: number, isTerminal: boolean) => {
    const { hostW, gutterWidth, playheadX, lastTx: tx, scale } = scene.layout
    hub.publish({
      perfTick, timeSec, isTerminal, scrollFraming: scrollFramingRef.current,
      hostW, gutterWidth, playheadX, tx, scale,
      visWorldLeft: (gutterWidth - tx) / scale,
      visWorldRight: (hostW - tx) / scale,
      staffOpacity: scene.condenseLayout.opacity,
    })
  }, [hub])

  const renderVisualState = useCallback(
    (
      worldX: number,
      tick: number,
      forceHighlightRefresh: boolean,
      deterministic: boolean,
      forceCull = false,
      explicitMeasure?: number,
      timeSec?: number,
      passIndex = 1,
      isTerminal = false
    ) => {
      const scene = sceneRef.current
      if (!scene) return
      const dragFrameAnchor = interactionStateRef.current === 'drag' ? scene.dragFrameAnchor : null
      const { layout, timemap, noteIndex, gutter } = scene
      if (layout.hostW <= 0 || layout.scale <= 0) return

      // A gesture may have chosen the later tick on a camera plateau. Preserve that choice on opening.
      scene.lastVisualTick = tick
      const effectiveTimeSec = timeSec ?? scene.pulseSecAtTick?.(tick)
        ?? (scene.directedPlan ? scene.passageModelCache?.model.secAtPerfTick(tick) : undefined)
        ?? controller.getFrame().timeSec
      if (deterministic || isCaptureSurface) {
        // Strict canonical deterministic commit order for capture frames:
        // 1. Sample condensation weights & CompactedVerticalLayout
        // 2. Compute CanonicalFrameProjection (scale, svgH, offsetY, scrollTop, playheadX, tx)
        // 3. Update stageEl, stripSvg height/viewBox (4-decimal) & comment-anchored SVG virtualization + bindings
        // 4. Update gutter via scale-aware placement & sync fixed playhead, set host.scrollTop = projection.scrollTop
        clearZoomSettleTimer()
        scene.bakedStrip.initialized = false
        let directedOmissions: readonly OmittedStaffGap[] | undefined
        let projection: {
          scale: number
          svgH: number
          offsetY: number
          scrollTop: number
          playheadX: number
          tx: number
          visLeftPx: number
          visRightPx: number
        }

        if (scrollFramingRef.current === 'directed' && scene.directedPlan) {
          const sampled = samplePresentationPlan(scene.directedPlan, effectiveTimeSec)
          // Exact reference check preserves 100% history-independent determinism on transition frames
          // while skipping redundant vertical re-application across stationary shot bodies.
          if (sampled.layout !== scene.condenseLayout) {
            scene.condenseVersion += 1
            scene.condenseLayout = sampled.layout
          }
          directedOmissions = sampled.omissions
          const { scale, svgH, offsetY, playheadX } =
            !isCaptureSurface && (scene.directedPlan.hostW !== layout.hostW || scene.directedPlan.hostH !== layout.hostH ||
              Math.abs(scene.directedPlan.playheadX - computeDirectedPlayheadX(scene, layout.hostW, layout.gutterWidth)) > 1e-6)
              ? fitPendingViewport(sampled, scene)
              : sampled
          const tx = playheadX - worldX * scale
          projection = {
            scale,
            svgH,
            offsetY,
            scrollTop: 0,
            playheadX,
            tx,
            visLeftPx: layout.gutterWidth - tx,
            visRightPx: layout.hostW - tx,
          }
        } else {
          if (!scene.condenseLayout.isIdentity) {
            scene.condenseVersion += 1
            scene.condenseLayout = buildIdentityFrameLayout(
              scene.staffGeoms.length,
              scene.origWorldTopY,
              scene.origWorldBottomY
            )
          }
          const scale = scene.baseScale
          const playheadX = scene.basePlayheadX
          const verticalPadPx = PLAYHEAD_TOP_PAD_PX + PLAYHEAD_BOTTOM_PAD_PX
          const fullWorldH = Math.max(1, scene.origWorldBottomY - scene.origWorldTopY)
          const svgH = scrollFramingRef.current === 'directed' && effectiveAlignment.length >= 2 ? layout.hostH
            : Math.max(layout.hostH, Math.ceil(fullWorldH * scale + verticalPadPx))
          const offsetY = computeCenteredOffsetY(
            scene.condenseLayout,
            scale,
            svgH,
            PLAYHEAD_TOP_PAD_PX,
            PLAYHEAD_BOTTOM_PAD_PX
          )
          const tx = playheadX - worldX * scale
          projection = {
            scale,
            svgH,
            offsetY,
            scrollTop: 0,
            playheadX,
            tx,
            visLeftPx: layout.gutterWidth - tx,
            visRightPx: layout.hostW - tx,
          }
        }

        scene.lastDirectedOmissions = directedOmissions
        layout.scale = projection.scale
        layout.svgH = projection.svgH
        layout.offsetY = projection.offsetY
        layout.playheadX = projection.playheadX
        layout.topLineY = PLAYHEAD_LINE_TOP_PX
        layout.lastTx = projection.tx
        layout.windowOriginPx = projection.visLeftPx
        layout.windowInitialized = true
        scene.lastWorldX = worldX

        scene.stageEl.style.height = `${projection.svgH}px`
        scene.stripSvg.setAttribute('height', String(projection.svgH))
        scene.stripSvg.setAttribute(
          'viewBox',
          formatStripViewBox(
            projection.visLeftPx,
            projection.offsetY,
            layout.stripW,
            projection.svgH,
            projection.scale,
            true
          )
        )
        scene.stripSvg.style.transform = 'none'

        const stripWorldLeft = (projection.visLeftPx - 64) / projection.scale
        const stripWorldRight = (projection.visRightPx + 64) / projection.scale
        const { condenseLayout, condenseVersion } = scene

        syncAnchoredVirtualList(
          scene.measures,
          (m) => m.geom.inkRight >= stripWorldLeft && m.geom.inkLeft <= stripWorldRight,
          (m) => applyCondensationToMeasure(m.binding, condenseLayout, condenseVersion)
        )

        applyCondensationToSystem(scene.systemBinding, condenseLayout, condenseVersion)
        for (let i = 0; i < scene.measures.length; i++) {
          const m = scene.measures[i]
          if (m.attached) {
            applyCondensationToMeasure(m.binding, condenseLayout, condenseVersion)
          }
        }

        gutter.updateScaleAndPlacement(
          projection.scale,
          projection.offsetY,
          projection.svgH,
          condenseLayout,
          { exactMetrics: true }
        )
        gutter.updateOmissions(
          directedOmissions,
          projection.scale,
          projection.offsetY,
          projection.svgH,
          condenseLayout
        )
        layout.lastGutterOffsetY = projection.offsetY
        syncFixedPlayheadEl(
          scene.playheadLineEl,
          playheadBadgeRef.current,
          projection.playheadX,
          projection.svgH
        )
        if (hostRef.current) {
          hostRef.current.scrollTop = projection.scrollTop
        }
      } else if (scrollFramingRef.current === 'directed' && scene.directedPlan) {
        if (dragFrameAnchor) {
          const { playheadX, offsetY, svgH } = fitDragViewport(scene, dragFrameAnchor, layout, effectiveAlignment.length >= 2)
          if (playheadX !== layout.playheadX || offsetY !== layout.offsetY || svgH !== layout.svgH) {
            layout.playheadX = playheadX
            layout.offsetY = offsetY
            layout.svgH = svgH
            scene.stageEl.style.height = `${layout.svgH}px`
            syncFixedPlayheadEl(scene.playheadLineEl, playheadBadgeRef.current, layout.playheadX, layout.svgH)
            gutter.updateScaleAndPlacement(layout.scale, layout.offsetY, layout.svgH, scene.condenseLayout)
            gutter.updateOmissions(
              scene.lastDirectedOmissions,
              layout.scale, layout.offsetY, layout.svgH, scene.condenseLayout
            )
            layout.lastGutterOffsetY = layout.offsetY
          }
          const tx = layout.playheadX - worldX * layout.scale
          layout.lastTx = tx
          syncStripWindow(
            scene,
            { scale: layout.scale, tx, offsetY: layout.offsetY, svgH: layout.svgH },
            forceCull
          )
          scene.lastWorldX = worldX
        } else {
          let condenseChanged = false
          const sampled = samplePresentationPlan(scene.directedPlan, effectiveTimeSec)
          const { scale, svgH, offsetY, playheadX } =
            scene.directedPlan.hostW !== layout.hostW || scene.directedPlan.hostH !== layout.hostH ||
            Math.abs(scene.directedPlan.playheadX - computeDirectedPlayheadX(scene, layout.hostW, layout.gutterWidth)) > 1e-6
              ? fitPendingViewport(sampled, scene)
              : sampled
          const directedOmissions = sampled.omissions
          scene.lastDirectedOmissions = directedOmissions
          if (frameLayoutsDiffer(sampled.layout, scene.condenseLayout)) {
            scene.condenseVersion += 1
            scene.condenseLayout = sampled.layout
            condenseChanged = true
          }
          const tx = playheadX - worldX * scale
          const projection = {
            scale,
            svgH,
            offsetY,
            scrollTop: 0,
            playheadX,
            tx,
            visLeftPx: layout.gutterWidth - tx,
            visRightPx: layout.hostW - tx,
          }

          const scaleChanged = Math.abs(projection.scale - layout.scale) > 1e-5
          const svgHChanged = projection.svgH !== layout.svgH
          const gutterOffsetChanged =
            !Number.isFinite(layout.lastGutterOffsetY) ||
            Math.abs(projection.offsetY - layout.lastGutterOffsetY) > 0.01
          const playheadChanged = Math.abs(projection.playheadX - layout.playheadX) > 0.05

          layout.scale = projection.scale
          layout.svgH = projection.svgH
          layout.offsetY = projection.offsetY
          layout.playheadX = projection.playheadX
          layout.topLineY = PLAYHEAD_LINE_TOP_PX
          layout.lastTx = projection.tx
          scene.lastWorldX = worldX

          if (svgHChanged || scene.stageEl.style.height !== `${projection.svgH}px`) {
            scene.stageEl.style.height = `${projection.svgH}px`
          }

          syncStripWindow(scene, projection, forceCull)

          if (condenseChanged) {
            const { condenseLayout, condenseVersion } = scene
            applyCondensationToSystem(scene.systemBinding, condenseLayout, condenseVersion)
            for (let i = 0; i < scene.measures.length; i++) {
              const m = scene.measures[i]
              if (m.attached && m.binding.appliedVersion !== condenseVersion) {
                applyCondensationToMeasure(m.binding, condenseLayout, condenseVersion)
              }
            }
          }

          const scaleDriftedFromBaked =
            scene.bakedStrip.initialized &&
            scene.bakedStrip.scale > 0 &&
            Math.abs(projection.scale / scene.bakedStrip.scale - 1) > 1e-5

          if (scaleChanged || svgHChanged || gutterOffsetChanged || condenseChanged) {
            gutter.updateScaleAndPlacement(
              projection.scale,
              projection.offsetY,
              projection.svgH,
              scene.condenseLayout,
              { exactMetrics: !(scaleChanged || scaleDriftedFromBaked) }
            )
            layout.lastGutterOffsetY = projection.offsetY
          }
          gutter.updateOmissions(
            directedOmissions,
            projection.scale,
            projection.offsetY,
            projection.svgH,
            scene.condenseLayout
          )

          if (scaleChanged) {
            scheduleZoomSettle(true)
          } else if (scaleDriftedFromBaked) {
            scheduleZoomSettle(false)
          }

          if (svgHChanged || playheadChanged) {
            syncFixedPlayheadEl(
              scene.playheadLineEl,
              playheadBadgeRef.current,
              projection.playheadX,
              projection.svgH
            )
          }
          if (hostRef.current && hostRef.current.scrollTop !== projection.scrollTop) {
            hostRef.current.scrollTop = projection.scrollTop
          }
        }
      } else {
        // Interactive Overview mode: all staves preserved at fixed focal length or fit-all panorama
        gutter.updateOmissions(scene.lastDirectedOmissions, layout.scale, layout.offsetY, layout.svgH, scene.condenseLayout)
        const tx = layout.playheadX - worldX * layout.scale
        layout.lastTx = tx
        scene.lastWorldX = worldX
        syncStripWindow(
          scene,
          { scale: layout.scale, tx, offsetY: layout.offsetY, svgH: layout.svgH },
          forceCull
        )
      }

      // 3. Diffed 60-120fps active-note and shared-chord-stem highlighting
      const stateIdx = isTerminal ? -2 : findLastIndexAtOrBefore(timemap.soundingStates, tick)
      if (forceHighlightRefresh || stateIdx !== scene.lastStateIdx) {
        scene.lastStateIdx = stateIdx
        const nextNotes = stateIdx >= 0 ? timemap.soundingStates[stateIdx].notesOn : []
        scene.activeNoteIds = applyActiveHighlights(
          nextNotes,
          scene.activeNoteIds,
          noteIndex,
          forceHighlightRefresh
        )
      }

      // 4. Dynamic isolated left gutter clef & key signature update
      gutter.updateForTick(tick)

      // 5. Imperative playhead top measure-number badge (zero React re-renders; covers playback, deterministic capture & scrubbing)
      const badgeEl = playheadBadgeRef.current
      if (badgeEl) {
        const occ = explicitMeasure === undefined ? findOccurrenceAtPerfTick(scene.projection, tick) : null
        const nextM = explicitMeasure ?? occ?.urtextM
        const passSuffix = formatPassBadge(occ?.passIndex ?? passIndex)
        const nextText = passSuffix ? `${nextM} · ${passSuffix}` : String(nextM)
        if (nextM !== undefined && scene.lastBadgeText !== nextText) {
          scene.lastBadgeText = nextText
          badgeEl.textContent = nextText
        }
      }

      // Commit the strip synchronously, including gesture-only frames, before the score ack.
      if (activeRef.current && hasPulseDemand() && hub.bridge.isActive()) {
        publishPulseFrame(scene, tick, effectiveTimeSec, isTerminal)
      }
    },
    [
      hub,
      hasPulseDemand,
      publishPulseFrame,
      clearZoomSettleTimer,
      controller,
      effectiveAlignment.length,
      isCaptureSurface,
      scheduleZoomSettle,
      syncStripWindow,
    ]
  )

  const acknowledgeFrame = useCallback((frame: RenderFrame) => {
    if (!captureCoordinator || !activeRef.current || geometryRevisionRef.current <= 0 ||
        directorPlanPendingRef.current) return
    // A collapsed strip invalidates layout during publish. Settlement needs this ack to reapply it.
    captureCoordinator.reportScoreAck({
      sequence: captureCoordinator.getCurrentSequence(),
      generation: engraveGenRef.current,
      mode: 'scroll',
      tick: frame.perfTick,
      measure: frame.m,
      geometryRevision: geometryRevisionRef.current,
    })
  }, [captureCoordinator])

  // Stage 5: Synchronous, stateless 60-120fps frame application
  const applyFrameToDom = useCallback(
    (
      frame: RenderFrame,
      forceHighlightRefresh = false,
      forceCull = false
    ) => {
      const scene = sceneRef.current
      if (!scene) return
      // setRecording/updateAlignment publish synchronously, before React can replace the scene.
      if (scene.sourceMusicXml !== musicXml) return
      const timeline = controller.getTimeline()
      if (scene.checkedTimeline !== timeline) {
        if (timeline.totalPerfTicks !== scene.projection.totalPerfTicks ||
            timelineKey(bundle.meter, timeline) !== scene.projection.segmentsKey) {
          gestureControlRef.current.cancel()
          clearZoomSettleTimer()
          return
        }
        scene.checkedTimeline = timeline
      }
      const cameraX = scene.timeCamera
        ? scene.timeCamera.cameraXAtTime(frame.timeSec)
        : scene.exactCamera.xAtTick(frame.perfTick)
      renderVisualState(
        cameraX,
        frame.perfTick,
        forceHighlightRefresh,
        controller.isDeterministic(),
        forceCull,
        frame.m,
        frame.timeSec,
        frame.passIndex,
        Boolean(frame.isTerminal)
      )
      acknowledgeFrame(frame)
    },
    [bundle.meter, acknowledgeFrame, clearZoomSettleTimer, controller, musicXml, renderVisualState]
  )

  const renderViewportFrame = useCallback((scene: WorldScene, refreshHighlights: boolean) => {
    const gx = gestureControlRef.current.getVisualWorldX()
    if (gx !== null && interactionStateRef.current !== 'idle') {
      const { lastVisualTick, exactCamera } = scene
      const perfTick = lastVisualTick !== undefined && Math.abs(exactCamera.xAtTick(lastVisualTick) - gx) <= 1e-6
        ? lastVisualTick
        : exactCamera.tickAtX(gx)
      const occ = findOccurrenceAtPerfTick(scene.projection, perfTick)
      renderVisualState(gx, perfTick, refreshHighlights, false, true, occ?.urtextM, undefined, occ?.passIndex ?? 1)
    } else {
      applyFrameToDom(controller.getFrame(), refreshHighlights, true)
    }
  }, [applyFrameToDom, controller, renderVisualState])

  const commitViewportLayout = useCallback(
    (
      scene: WorldScene,
      dims: ViewportDims,
      directedPlan: PresentationPlan | null,
      planKey: string | null,
      markScoreReady: boolean,
      renderNow = true
    ) => {
      const {
        hostW, hostH, gutterWidth, scoreAreaW, fitAllScale,
        maxScale, fixedScale, targetSvgH,
      } = dims

      scene.appliedPlanKey = planKey
      if (directedPlan && planKey !== null) cacheViewportEntry(scene.planCache, planKey, directedPlan)

      let scale: number
      let playheadX: number
      let svgH: number
      let offsetY: number
      const dragFrameAnchor = interactionStateRef.current === 'drag' ? scene.dragFrameAnchor : null
      const freezeDrag = !isCaptureSurface && dragFrameAnchor !== null && dragFrameAnchor.scale > 0
      scene.dragDeferredCommit = freezeDrag ? { dims, directedPlan, planKey, markScoreReady } : null
      if (freezeDrag) {
        // Accept the plan now, but keep the pointer's pixel-to-world mapping until release.
        ({ scale, playheadX, svgH, offsetY } = fitDragViewport(scene, dragFrameAnchor, dims, isDirectedActive))
      } else if (directedPlan) {
        const initialSample = samplePresentationPlan(directedPlan, controller.getFrame().timeSec)
        scene.condenseVersion += 1
        scene.condenseLayout = initialSample.layout
        scene.lastDirectedOmissions = initialSample.omissions
        scale = initialSample.scale
        playheadX = directedPlan.playheadX
        svgH = initialSample.svgH
        offsetY = initialSample.offsetY
        scene.baseScale = scale
        scene.basePlayheadX = playheadX
      } else {
        scene.lastDirectedOmissions = undefined
        if (!scene.condenseLayout.isIdentity) {
          scene.condenseVersion += 1
          scene.condenseLayout = buildIdentityFrameLayout(
            scene.staffGeoms.length,
            scene.origWorldTopY,
            scene.origWorldBottomY
          )
        }
        scale = hasFixedOverviewScale && fixedScale !== null ? fixedScale : fitAllScale
        playheadX = isDirectedActive
          ? computeDirectedPlayheadX(scene, hostW, gutterWidth)
          : computePlayheadXForScale(gutterWidth, scoreAreaW, scene.openingHeaderUnits, scale)
        svgH = targetSvgH
        offsetY = computeCenteredOffsetY(
          scene.condenseLayout,
          scale,
          svgH,
          PLAYHEAD_TOP_PAD_PX,
          PLAYHEAD_BOTTOM_PAD_PX
        )
        scene.baseScale = scale
        scene.basePlayheadX = playheadX
      }

      scene.directedPlan = directedPlan
      if (effectiveAlignment.length >= 2 && effectiveDurationSec > 0) {
        const fallbackScale = scene.baseScale
        // Bound drift at the largest preview scale so every smaller viewport can reuse this camera.
        const previewCameraScale = isDirectedActive && directedPlan === null && !isCaptureSurface
          ? Math.max(fallbackScale, maxScale)
          : fallbackScale
        const framingKey = directedPlan ? `p:${getPlanInputId(directedPlan)}` : `s:${previewCameraScale}`
        const cameraKey = `${getPlanInputId(effectiveAlignment)}|${effectiveDurationSec}|${effectiveGlobalDelayMs}|${framingKey}`
        scene.timeCamera = scene.timeCameraCache.get(cameraKey) ?? createTimeScrollCamera({
          exactCamera: scene.exactCamera,
          alignment: effectiveAlignment,
          durationSec: effectiveDurationSec,
          globalDelayMs: effectiveGlobalDelayMs,
          scaleAtTimeSec: directedPlan
            ? (tSec) => samplePresentationPlan(directedPlan, tSec).scale
            : () => previewCameraScale,
          maxDriftPx: FIXED_PLAYHEAD_MAX_DRIFT_PX,
        })
        cacheViewportEntry(scene.timeCameraCache, cameraKey, scene.timeCamera)
      } else {
        scene.timeCamera = null
      }

      applyCondensationToSystem(scene.systemBinding, scene.condenseLayout, scene.condenseVersion)
      for (let i = 0; i < scene.measures.length; i++) {
        const m = scene.measures[i]
        if (m.attached) {
          applyCondensationToMeasure(m.binding, scene.condenseLayout, scene.condenseVersion)
        }
      }

      const stripW = isCaptureSurface
        ? Math.max(1, Math.round(scoreAreaW))
        : computeStripWidth(scoreAreaW, window.devicePixelRatio || 1)
      const topLineY = PLAYHEAD_LINE_TOP_PX
      const gutterWidthChanged = scene.layout.gutterWidth !== gutterWidth

      clearZoomSettleTimer()
      scene.bakedStrip.initialized = false
      scene.layout = {
        hostW,
        hostH,
        svgH,
        scale,
        offsetY,
        lastGutterOffsetY: offsetY,
        gutterWidth,
        playheadX,
        topLineY,
        stripW,
        windowOriginPx: scene.layout.windowOriginPx,
        windowInitialized: false,
        lastTx: scene.layout.lastTx,
      }

      scene.stageEl.style.width = `${hostW}px`
      scene.stageEl.style.height = `${svgH}px`
      scene.clipEl.style.left = `${gutterWidth}px`

      scene.stripSvg.setAttribute('width', String(stripW))
      scene.stripSvg.setAttribute('height', String(svgH))

      syncFixedPlayheadEl(scene.playheadLineEl, playheadBadgeRef.current, playheadX, svgH)

      if (!freezeDrag || gutterWidthChanged) {
        scene.gutter.updateLayout(gutterWidth, svgH, scale, offsetY, scene.condenseLayout)
      }
      if (freezeDrag) {
        scene.gutter.updateScaleAndPlacement(scale, offsetY, svgH, scene.condenseLayout)
        scene.gutter.updateOmissions(scene.lastDirectedOmissions, scale, offsetY, svgH, scene.condenseLayout)
      }

      geometryRevisionRef.current += 1
      captureCoordinator?.notifyLayoutInvalidated()

      if (markScoreReady) {
        directorPlanPendingRef.current = false
        pendingWorkerKeyRef.current = null
      }
      if (renderNow) renderViewportFrame(scene, true)
      if (activeRef.current && markScoreReady) {
        window.__fermataScoreReady = true
      }
    },
    [
      captureCoordinator,
      clearZoomSettleTimer,
      controller,
      effectiveAlignment,
      effectiveDurationSec,
      effectiveGlobalDelayMs,
      isCaptureSurface,
      isDirectedActive,
      renderViewportFrame,
      hasFixedOverviewScale,
    ]
  )
  const prepareHostForMeasure = useCallback(
    (host: HTMLDivElement, scene: WorldScene) => {
      // Horizontal overflow is hidden, so the vertical scrollbar cannot affect clientHeight.
      const hostH = Math.floor(host.clientHeight)
      if (hostH <= 1) {
        // Refit on same-size restore even if the engraving or zoom changed while collapsed.
        lastObservedViewportRef.current = { w: 0, h: 0 }
        return
      }
      const verticalPadPx = PLAYHEAD_TOP_PAD_PX + PLAYHEAD_BOTTOM_PAD_PX
      const fullWorldH = Math.max(1, scene.origWorldBottomY - scene.origWorldTopY)
      const safeMedianH = Math.max(1, scene.medianStaffHeight)
      const maxScale = Number((56 / safeMedianH).toFixed(6))
      const availH = Math.max(1, hostH - verticalPadPx)
      const fitAllScale = Number(
        (Math.floor(Math.max(0.001, Math.min(maxScale, availH / fullWorldH)) * 1e6) / 1e6).toFixed(6)
      )
      let fixedScale: number | null = null
      if (hasFixedOverviewScale) {
        const requestedScale = Math.max(0.001, Math.min(maxScale, overviewStaffPx / safeMedianH))
        fixedScale = isCaptureSurface ? Math.min(requestedScale, fitAllScale) : Number(requestedScale.toFixed(6))
      }
      // Even fit-all can overflow at the minimum scale. Resolve the scrollbar before measuring width.
      const anchor = !isCaptureSurface && interactionStateRef.current === 'drag' ? scene.dragFrameAnchor : null
      const targetSvgH = anchor ? dragSvgHeight(anchor, hostH, fullWorldH)
        : isDirectedActive ? hostH
        : Math.max(hostH, Math.ceil(fullWorldH * (fixedScale ?? fitAllScale) + verticalPadPx))
      const savedScrollTop = host.scrollTop
      const previousHeight = scene.stageEl.style.height
      const previousOverflow = host.style.overflowY
      scene.stageEl.style.height = `${targetSvgH}px`
      host.style.overflowY = (anchor ? anchor.scrollable : !isDirectedActive && targetSvgH > hostH)
        ? 'auto' : 'hidden'
      const hostW = Math.floor(host.clientWidth)
      if (hostW <= 1) {
        // Preserve the last visible stage during a width-only collapse.
        scene.stageEl.style.height = previousHeight
        host.style.overflowY = previousOverflow
        host.scrollTop = savedScrollTop
        lastObservedViewportRef.current = { w: 0, h: 0 }
        return
      }
      host.scrollTop = anchor ? savedScrollTop : Math.min(savedScrollTop, targetSvgH - hostH)
      return { hostW, hostH, fitAllScale, maxScale, fixedScale, targetSvgH }
    }, [isCaptureSurface, isDirectedActive, overviewStaffPx, hasFixedOverviewScale]
  )

  // Stage 4 helper: Recompute viewport layout (with async Web Worker offload & resize debounce for Directed mode)
  const updateViewportLayout = useCallback(
    (
      trigger: 'immediate' | 'discrete' | 'resize' = 'immediate',
      released?: ReturnType<typeof prepareHostForMeasure>,
      renderNow = true
    ) => {
      const host = hostRef.current
      const scene = sceneRef.current
      if (!host || !scene) return
      const measured = released ?? prepareHostForMeasure(host, scene)
      if (!measured) return
      appliedFramingRef.current = { scene, scrollFraming, overviewStaffPx }
      const { hostW, hostH, fitAllScale } = measured
      const prev = lastObservedViewportRef.current
      const effectiveTrigger = (prev.w <= 1 || prev.h <= 1) ? 'immediate' : trigger
      if (effectiveTrigger !== 'immediate' && hostW === prev.w && hostH === prev.h) return
      if (!released) lastObservedViewportRef.current = { w: hostW, h: hostH }

      const baseGutterW = hostW < 520 ? 84 : hostW < 760 ? 152 : 192
      const maxGutterW =
        hostW < 520 ? baseGutterW : baseGutterW + scene.gutter.extraSignatureWidth

      const gutterWidth =
        hostW < 520 ? baseGutterW : scene.gutter.computePreferredWidth(fitAllScale, maxGutterW)
      const scoreAreaW = Math.max(80, hostW - gutterWidth)
      const dims = { ...measured, gutterWidth, scoreAreaW }

      ensurePulseScene(scene)
      if (!isDirectedActive) {
        cancelDirectorPlan()
        commitViewportLayout(scene, dims, null, null, true, renderNow)
        return
      }
      // Refit the first preview without restarting a pending Worker or its slider debounce.
      if (released && !scene.directedPlan && directorPlanPendingRef.current &&
          scene.layout.hostW === hostW && scene.layout.hostH === hostH) {
        commitViewportLayout(scene, dims, null, null, false, renderNow)
        return
      }

      // Build or O(1)-rebind main-thread `OccurrencePassageModel` (DOMParser only exists on main thread)
      const focusMeta = focusMetaRef.current
      let passageModel: OccurrencePassageModel
      const cached = scene.passageModelCache
      if (
        cached &&
        cached.motifs === focusMeta.motifs &&
        cached.motifStaffRosterHash === focusMeta.motifStaffRosterHash &&
        cached.commentary === focusMeta.commentary &&
        cached.partStaffMap === focusMeta.partStaffMap
      ) {
        if (
          cached.alignment === effectiveAlignment &&
          cached.durationSec === effectiveDurationSec &&
          cached.globalDelayMs === effectiveGlobalDelayMs
        ) {
          passageModel = cached.model
        } else {
          passageModel = rebindPassageModelTiming(
            cached.model,
            effectiveAlignment,
            effectiveDurationSec,
            effectiveGlobalDelayMs
          )
          scene.passageModelCache = {
            ...cached,
            alignment: effectiveAlignment,
            durationSec: effectiveDurationSec,
            globalDelayMs: effectiveGlobalDelayMs,
            model: passageModel,
          }
        }
      } else {
        passageModel = buildOccurrencePassageModel({
          projection: scene.projection,
          staffGeoms: scene.staffGeoms,
          measureGeoms: scene.measureGeoms,
          inkTable: scene.inkTable,
          alignment: effectiveAlignment,
          durationSec: effectiveDurationSec,
          globalDelayMs: effectiveGlobalDelayMs,
          meter: bundle.meter,
          rosterHash: scene.staffRosterLookup?.rosterHash,
          partStaffMap: focusMeta.partStaffMap,
          motifs: focusMeta.motifs,
          motifStaffRosterHash: focusMeta.motifStaffRosterHash,
          commentary: focusMeta.commentary,
          soundingStates: scene.timemap.soundingStates,
          noteToStaffIdx: scene.noteToStaffIdx,
        })
        scene.passageModelCache = {
          motifs: focusMeta.motifs,
          motifStaffRosterHash: focusMeta.motifStaffRosterHash,
          commentary: focusMeta.commentary,
          partStaffMap: focusMeta.partStaffMap,
          alignment: effectiveAlignment,
          durationSec: effectiveDurationSec,
          globalDelayMs: effectiveGlobalDelayMs,
          model: passageModel,
        }
      }

      const planKey = [
        scene.directorSessionKey,
        hostW,
        hostH,
        gutterWidth,
        effectiveDurationSec,
        effectiveGlobalDelayMs,
        getPlanInputId(effectiveAlignment),
        getPlanInputId(passageModel),
        getPlanInputId(bundle.direction),
        getPlanInputId(bundle.form),
        getPlanInputId(focusMeta.motifs),
      ].join('|')

      // Synchronous reuse if identical plan is already committed: invalidate any in-flight
      // Worker job first so an A->B->A resize sequence can never commit stale response B!
      const cachedPlan = scene.appliedPlanKey === planKey && scene.directedPlan
        ? scene.directedPlan
        : scene.planCache.get(planKey)
      if (cachedPlan) {
        cancelDirectorPlan()
        commitViewportLayout(scene, dims, cachedPlan, planKey, true, renderNow)
        return
      }

      // A later Worker result or failure always needs its own render.
      const runSyncFallback = (renderPlan = true) => {
        const solver = createPlacementSolver({
          staffGeoms: scene.staffGeoms,
          blocks: passageModel.roster.blocks,
          measureGeoms: scene.measureGeoms,
          inkTable: scene.inkTable,
          inkGeometry: scene.inkGeometry,
          familyByBlock: passageModel.roster.familyByBlock,
          medianStaffHeight: scene.medianStaffHeight,
          origWorldTopY: scene.origWorldTopY,
          origWorldBottomY: scene.origWorldBottomY,
          hostW,
          hostH,
          gutterWidth,
          topPadPx: PLAYHEAD_TOP_PAD_PX,
          bottomPadPx: PLAYHEAD_BOTTOM_PAD_PX,
          openingHeaderUnits: scene.openingHeaderUnits,
        })
        const directedPlan = planDirectedPresentation({
          model: passageModel,
          solver,
          meter: bundle.meter,
          hostW,
          hostH,
          topPadPx: PLAYHEAD_TOP_PAD_PX,
          bottomPadPx: PLAYHEAD_BOTTOM_PAD_PX,
          origWorldTopY: scene.origWorldTopY,
          origWorldBottomY: scene.origWorldBottomY,
          form: bundle.form,
          direction: bundle.direction,
          cameraKnots: scene.exactCamera.knots,
        })
        for (const diag of directedPlan.diagnostics) {
          console.warn(`[ScoreDirector:${diag.code}] ${diag.message}`)
        }
        commitViewportLayout(scene, dims, directedPlan, planKey, true, renderPlan)
      }

      // Synchronous path when Worker is unavailable (jsdom / Vitest tests, or after Worker infra failure)
      if (!canUseDirectorWorker()) {
        cancelDirectorPlan()
        runSyncFallback(renderNow)
        return
      }

      // Asynchronous off-thread Web Worker path (ADR-5 item 3):
      const sameWorkerPending = directorPlanPendingRef.current && directorResizeTimerRef.current === null &&
        pendingWorkerKeyRef.current === planKey
      if (!sameWorkerPending) {
        cancelDirectorPlan()
        // A new plan can supersede the drag commit even at the same viewport size.
        scene.dragDeferredCommit = null
        directorPlanPendingRef.current = true
        pendingWorkerKeyRef.current = planKey
        if (activeRef.current) window.__fermataScoreReady = false
      }
      const reqGen = directorPlanGenRef.current

      const finishWorkerJob = () => {
        if (directorPlanGenRef.current !== reqGen) return false
        pendingWorkerKeyRef.current = null
        directorPlanPendingRef.current = false
        return sceneRef.current === scene && activeRef.current && scrollFramingRef.current === 'directed'
      }

      const dispatchWorkerJob = () => {
        if (directorPlanGenRef.current !== reqGen || sceneRef.current !== scene || !activeRef.current) {
          return
        }
        // A superseded request may have settled during the resize debounce.
        const cached = scene.planCache.get(planKey)
        if (cached) {
          pendingWorkerKeyRef.current = null
          directorPlanPendingRef.current = false
          commitViewportLayout(scene, dims, cached, planKey, true)
          return
        }
        let inflight = scene.inFlightPlans.get(planKey)
        if (!inflight) {
          inflight = planDirectedInWorker(
            {
              sessionKey: scene.directorSessionKey,
              modelData: passageModel.serializableData,
              inkGeometry: scene.inkGeometry,
              staffGeoms: scene.staffGeoms,
              measureGeoms: scene.measureGeoms,
              cameraKnots: scene.exactCamera.knots,
              medianStaffHeight: scene.medianStaffHeight,
              origWorldTopY: scene.origWorldTopY,
              origWorldBottomY: scene.origWorldBottomY,
              openingHeaderUnits: scene.openingHeaderUnits,
            },
            {
              sessionKey: scene.directorSessionKey,
              alignment: effectiveAlignment,
              durationSec: effectiveDurationSec,
              globalDelayMs: effectiveGlobalDelayMs,
              meter: bundle.meter,
              hostW,
              hostH,
              gutterWidth,
              topPadPx: PLAYHEAD_TOP_PAD_PX,
              bottomPadPx: PLAYHEAD_BOTTOM_PAD_PX,
              form: bundle.form,
              direction: bundle.direction,
            }
          ).then((plan) => {
            // A superseded viewport can still use this result when it returns.
            if (sceneRef.current === scene) cacheViewportEntry(scene.planCache, planKey, plan)
            return plan
          }).finally(() => {
            if (scene.inFlightPlans.get(planKey) === inflight) scene.inFlightPlans.delete(planKey)
          })
          scene.inFlightPlans.set(planKey, inflight)
        }
        inflight
          .then((directedPlan) => {
            if (!finishWorkerJob()) return
            for (const diag of directedPlan.diagnostics) {
              console.warn(`[ScoreDirector:${diag.code}] ${diag.message}`)
            }
            commitViewportLayout(scene, dims, directedPlan, planKey, true)
          })
          .catch((err) => {
            if (!finishWorkerJob()) return
            console.warn('[ScoreDirector:worker-fallback]', err)
            try {
              runSyncFallback()
            } catch (syncErr) {
              if (isCaptureSurface && captureCoordinator) {
                captureCoordinator.reportScoreError(
                  syncErr instanceof Error ? syncErr.message : 'DIRECTOR_PLAN_FAILED'
                )
              }
            }
          })
      }

      if (!isCaptureSurface) {
        // Keep the preview current even when the first plan is still in flight.
        const viewportChanged = scene.layout.hostW !== hostW || scene.layout.hostH !== hostH ||
          scene.layout.gutterWidth !== gutterWidth
        if (!scene.directedPlan && (viewportChanged || (!sameWorkerPending && effectiveTrigger !== 'resize'))) {
          commitViewportLayout(scene, dims, null, null, false, renderNow)
        } else if (scene.directedPlan && viewportChanged) {
          const { layout } = scene
          const gutterChanged = layout.gutterWidth !== gutterWidth
          // This preview supersedes the frozen commit's dimensions. Release will fit the current plan here.
          scene.dragDeferredCommit = null
          scene.bakedStrip.initialized = false
          layout.hostW = hostW
          layout.hostH = hostH
          layout.gutterWidth = gutterWidth
          layout.stripW = computeStripWidth(scoreAreaW, window.devicePixelRatio || 1)
          layout.windowInitialized = false
          scene.stageEl.style.width = `${hostW}px`
          scene.clipEl.style.left = `${gutterWidth}px`
          scene.stripSvg.setAttribute('width', String(layout.stripW))
          if (gutterChanged) {
            scene.gutter.updateLayout(gutterWidth, layout.svgH, layout.scale, layout.offsetY, scene.condenseLayout)
          }
          if (renderNow) renderViewportFrame(scene, false)
        } else if (renderNow && (released || (scene.directedPlan && effectiveTrigger === 'immediate'))) {
          renderViewportFrame(scene, false)
        }
      }
      if (sameWorkerPending) return
      if (isCaptureSurface) {
        captureCoordinator?.reportScorePending()
        dispatchWorkerJob()
      } else if (effectiveTrigger === 'resize') {
        directorResizeTimerRef.current = setTimeout(() => {
          directorResizeTimerRef.current = null
          dispatchWorkerJob()
        }, DIRECTOR_RESIZE_DEBOUNCE_MS)
      } else {
        dispatchWorkerJob()
      }
    },
    [
      bundle.direction,
      bundle.form,
      bundle.meter,
      captureCoordinator,
      cancelDirectorPlan,
      commitViewportLayout,
      ensurePulseScene,
      effectiveAlignment,
      effectiveDurationSec,
      effectiveGlobalDelayMs,
      isCaptureSurface,
      isDirectedActive,
      overviewStaffPx,
      prepareHostForMeasure,
      renderViewportFrame,
      scrollFraming,
    ]
  )

  // Keep gesture listeners mounted while release uses the latest Overview zoom.
  const viewportCallbacksRef = useRef({ prepareHostForMeasure, commitViewportLayout, updateViewportLayout })
  viewportCallbacksRef.current = { prepareHostForMeasure, commitViewportLayout, updateViewportLayout }

  // Stage 1: Engrave MusicXML into single continuous Verovio system off the main thread (Web Worker)
  useLayoutEffect(() => {
    if (!active || !musicXml) return
    const { projection } = projectionState
    const prev = engravedRef.current
    if (
      prev &&
      prev.sourceMusicXml === musicXml &&
      prev.sourceMeterKey === sourceMeterKey &&
      prev.verifyRoster === verifyRoster &&
      prev.projection.segmentsKey === projection?.segmentsKey
    ) {
      return
    }

    let cancelled = false
    const gen = ++engraveGenRef.current
    gestureControlRef.current.cancel()
    clearZoomSettleTimer()
    window.__fermataScoreReady = false
    if (playheadBadgeRef.current) playheadBadgeRef.current.style.visibility = 'hidden'
    setLoading(Boolean(projection))
    setError(projectionState.error)
    engravedRef.current = null
    hub.setScene(null, false)
    if (sceneRef.current) {
      sceneRef.current.inFlightPlans.clear()
      releaseDirectorWorkerScene(sceneRef.current.directorSessionKey)
    }
    stage4MountedSceneRef.current = null
    sceneRef.current = null
    appliedFramingRef.current.scene = null
    mountedVersionRef.current = 0
    mountRef.current?.replaceChildren()
    if (!projection) return

    void (async () => {
      try {
        const result = await engraveContinuousScore(projection.musicXml, projection.meter)

        if (!result || cancelled || engraveGenRef.current !== gen) return
        const binding = await prepareScoreRoster(projection.musicXml, verifyRoster)
        if (cancelled || engraveGenRef.current !== gen) return
        engravedRef.current = {
          ...result, sourceMusicXml: musicXml, sourceMeterKey, verifyRoster, projection, binding,
        }
        setLoading(false)
        setEngraveVersion((v) => v + 1)
      } catch (err) {
        if (!cancelled && engraveGenRef.current === gen) {
          const msg = err instanceof Error ? err.message : 'SCORE_RENDER_FAILED'
          setError(msg)
          setLoading(false)
          if (activeRef.current && projection.isIdentity) {
            onEngraveErrorRef.current?.(musicXml, msg)
          }
        }
      }
    })()

    return () => {
      cancelled = true
    }
  }, [active, musicXml, verifyRoster, sourceMeterKey, projectionState, clearZoomSettleTimer, hub])

  // Preview every UI resize before paint. Only discrete changes bypass the Worker debounce.
  const { beatmapOpen, lyricsOpen, calibratorOpen, sidebarOpen, commentaryAutoHide, mode } = ui
  const { enabledPlugins } = bundle
  const wasActiveRef = useRef(false)
  const lastDiscreteUiRef = useRef({
    beatmapOpen, lyricsOpen, calibratorOpen, sidebarOpen, commentaryAutoHide, mode, enabledPlugins,
    updateViewportLayout,
  })
  useLayoutEffect(() => {
    const last = lastDiscreteUiRef.current
    const discreteChanged = last.beatmapOpen !== beatmapOpen || last.lyricsOpen !== lyricsOpen ||
      last.calibratorOpen !== calibratorOpen || last.sidebarOpen !== sidebarOpen ||
      last.commentaryAutoHide !== commentaryAutoHide || last.mode !== mode || last.enabledPlugins !== enabledPlugins
    lastDiscreteUiRef.current = {
      beatmapOpen, lyricsOpen, calibratorOpen, sidebarOpen, commentaryAutoHide, mode, enabledPlugins,
      updateViewportLayout,
    }
    if (!active) {
      wasActiveRef.current = false
      return
    }
    const reactivated = !wasActiveRef.current
    wasActiveRef.current = true
    const scene = sceneRef.current
    // Stage 4 owns initial layout. A later toggle can reveal a scene first measured at zero.
    if (!scene || (stage4MountedSceneRef.current !== scene && scene.layout.hostW <= 0)) return
    // Hidden slots can receive a new zoom without ever applying it to the scene.
    const applied = appliedFramingRef.current
    const framingNeedsSync = applied.scene === scene &&
      (applied.scrollFraming !== scrollFraming || applied.overviewStaffPx !== overviewStaffPx)
    // Paged can invalidate readiness even when the Scroll viewport stayed the same size.
    const immediate = reactivated || applied.scene !== scene || framingNeedsSync ||
      last.updateViewportLayout !== updateViewportLayout
    updateViewportLayout(immediate ? 'immediate' : discreteChanged ? 'discrete' : 'resize')
  }, [
    active, sceneVersion, beatmapOpen, ui.beatmapHeight, lyricsOpen, calibratorOpen,
    sidebarOpen, ui.sidebarWidth, commentaryAutoHide, mode, enabledPlugins, scrollFraming, overviewStaffPx,
    updateViewportLayout,
  ])

  // A paused score may have no future frame or resize. Publish its current geometry on demand
  // without rerunning layout, rescheduling the director or issuing a capture acknowledgement.
  useLayoutEffect(() => {
    if (!active) return
    const sync = () => {
      const scene = sceneRef.current
      if (!scene) return
      if (!hasPulseDemand()) {
        ensurePulseScene(scene)
        return
      }
      const wasActiveWithScene = hub.bridge.isActive() && hub.bridge.getFrame() !== null
      const prevScene = hub.bridge.getScene()
      const secAtTick = ensurePulseScene(scene)
      if (!secAtTick || scene.layout.hostW <= 0) return
      // The layout effect may already have published this scene's opening frame.
      if (wasActiveWithScene && hub.bridge.getScene() === prevScene) return
      const gx = gestureControlRef.current.getVisualWorldX()
      if (gx !== null) {
        const tick = scene.lastVisualTick ?? scene.exactCamera.tickAtX(gx)
        publishPulseFrame(scene, tick, secAtTick(tick), false)
      } else {
        const frame = controller.getFrame()
        publishPulseFrame(scene, frame.perfTick, frame.timeSec, Boolean(frame.isTerminal))
      }
    }
    hub.onFirstSubscriber = sync
    hub.onLastSubscriber = sync
    sync()
    return () => {
      hub.onFirstSubscriber = null
      hub.onLastSubscriber = null
    }
  }, [active, canPublishPulse, ui.beatmapOpen, controller, hub, hasPulseDemand, ensurePulseScene, publishPulseFrame])

  useEffect(() => {
    if (!active) {
      clearZoomSettleTimer()
    }
  }, [active, clearZoomSettleTimer])

  // Unmount-only teardown so hiding the view preserves the keep-alive SVG & geometry cache
  useEffect(() => {
    return () => {
      clearZoomSettleTimer()
      cancelDirectorPlan()
      if (sceneRef.current) {
        sceneRef.current.planCache.clear()
        sceneRef.current.timeCameraCache.clear()
        sceneRef.current.inFlightPlans.clear()
        sceneRef.current.pulseSceneCache = null
        releaseDirectorWorkerScene(sceneRef.current.directorSessionKey)
      }
      stage4MountedSceneRef.current = null
      sceneRef.current = null
      engravedRef.current = null
      mountedVersionRef.current = 0
      if (activeRef.current) window.__fermataScoreReady = false
      mountRef.current?.replaceChildren()
    }
  }, [cancelDirectorPlan, clearZoomSettleTimer])

  // Stage 2: Imperatively mount SVG once while visible & index all invariant world-space geometry
  useEffect(() => {
    if (!active || engraveVersion === 0) return
    const mount = mountRef.current
    const engraved = engravedRef.current
    if (!mount || !engraved) return
    const { projection, binding } = engraved
    if (mountedVersionRef.current === engraveVersion && sceneRef.current) return

    mount.replaceChildren()
    if (sceneRef.current) {
      sceneRef.current.inFlightPlans.clear()
      releaseDirectorWorkerScene(sceneRef.current.directorSessionKey)
    }
    stage4MountedSceneRef.current = null
    sceneRef.current = null
    window.__fermataScoreReady = false

    try {
      assertContinuousEngravingMatchesProjection(engraved.svg, engraved.timemap, projection)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'SCORE_RENDER_FAILED')
      return
    }

    // Single HTML parse into detached container, then adopt nodes into viewport-sized root <svg>
    const tempDiv = document.createElement('div')
    tempDiv.innerHTML = engraved.svg
    const parsedSvg = tempDiv.querySelector('svg')
    if (!parsedSvg) {
      setError('SCORE_RENDER_FAILED')
      if (projection.isIdentity) onEngraveErrorRef.current?.(musicXml, 'SCORE_RENDER_FAILED')
      return
    }

    const verovioId = parsedSvg.getAttribute('id') || `fm-vrv-${instanceId}`
    const defScaleSvg = parsedSvg.querySelector('svg.definition-scale') ?? parsedSvg
    const defVbParts = (defScaleSvg.getAttribute('viewBox') ?? '0 0 10000 4000')
      .trim()
      .split(/\s+/)
      .map(Number)
    const defHeight = Number.isFinite(defVbParts[3]) && defVbParts[3] > 0 ? defVbParts[3] : 4000

    const stageEl = document.createElement('div')
    stageEl.className = 'fm-score-stage'
    stageEl.style.width = '1200px'
    stageEl.style.height = '480px'

    // Behind-score vertical playhead hairline (GPU-composited)
    const playheadLineEl = document.createElement('div')
    playheadLineEl.className = 'fm-playhead-line'
    playheadLineEl.setAttribute('aria-hidden', 'true')
    stageEl.appendChild(playheadLineEl)

    // Clipped sliding-window score container
    const clipEl = document.createElement('div')
    clipEl.className = 'fm-score-clip'
    clipEl.style.left = '0px'

    const stripSvg = document.createElementNS(SVG_NS, 'svg')
    stripSvg.setAttribute('class', 'fm-score-strip')
    stripSvg.setAttribute('width', '1200')
    stripSvg.setAttribute('height', '480')
    stripSvg.setAttribute('viewBox', '0 0 1200 480')

    // Transfer Verovio's <style> blocks and <defs> intact inside the single continuous SVG
    for (const styleEl of Array.from(parsedSvg.querySelectorAll('style'))) {
      stripSvg.appendChild(styleEl)
    }

    const defsEl = document.createElementNS(SVG_NS, 'defs')
    for (const srcDefs of Array.from(parsedSvg.querySelectorAll('defs'))) {
      while (srcDefs.firstChild) {
        defsEl.appendChild(srcDefs.firstChild)
      }
    }
    stripSvg.appendChild(defsEl)

    // Identity-transformed score world carrying Verovio's #<verovioId> style scope
    const worldEl = document.createElementNS(SVG_NS, 'g')
    worldEl.setAttribute('id', verovioId)
    worldEl.setAttribute('class', 'fm-score-world')
    worldEl.setAttribute('color', 'var(--fm-ink)')

    for (const child of Array.from(defScaleSvg.children)) {
      if (child.tagName.toLowerCase() === 'defs' || child.tagName.toLowerCase() === 'style') continue
      worldEl.appendChild(child)
    }

    stripSvg.appendChild(worldEl)
    clipEl.appendChild(stripSvg)
    stageEl.appendChild(clipEl)

    mount.appendChild(stageEl)

    // Hide Verovio's original first-system instrument labels (the fixed left gutter owns staff identity)
    worldEl.querySelectorAll<SVGGElement>('g.label, g.labelAbbr').forEach((el) => {
      el.style.display = 'none'
    })

    // Resolve g.dir label collisions BEFORE measuring final ink bounds, skipping lower-staff
    // replicas of authoritative top-pinned system tempos so they never push condensed controls.
    const suppressedReplicaSet = new Set<Element>()
    for (const mEl of Array.from(worldEl.querySelectorAll<SVGGElement>('g.measure'))) {
      for (const rep of collectSuppressedSystemHeaderReplicas(mEl)) {
        suppressedReplicaSet.add(rep)
      }
    }
    resolveDirCollisions(worldEl, suppressedReplicaSet)

    const pageMarginEl = worldEl.querySelector('g.page-margin')
    const fallbackOffset = parsePageMarginOffset(pageMarginEl)
    const systemEl = worldEl.querySelector<SVGGElement>('g.system')
    const measureEls = Array.from(worldEl.querySelectorAll<SVGGElement>('g.measure'))

    // Cache the single shared g.system -> worldEl matrix ONCE instead of calling getScreenCTM()
    // 63,000+ times across 21-staff orchestral scores (only falling back when a local transform exists).
    const systemMatrix = systemEl
      ? getToWorldMatrix(systemEl, worldEl, fallbackOffset)
      : null

    const hasTransformBeforeSystem = (el: Element): boolean => {
      let cur: Element | null = el
      while (cur && cur !== systemEl && cur !== worldEl) {
        if (cur.hasAttribute('transform')) return true
        cur = cur.parentElement
      }
      return false
    }

    const mapPtForEl = (el: Element, x: number, y: number) => {
      if (systemMatrix && !hasTransformBeforeSystem(el)) {
        return {
          x: systemMatrix.a * x + systemMatrix.c * y + systemMatrix.e,
          y: systemMatrix.b * x + systemMatrix.d * y + systemMatrix.f,
        }
      }
      return mapPointToWorld(el, x, y, worldEl, fallbackOffset)
    }

    const mapBBoxForEl = (el: SVGGraphicsElement) => {
      if (systemMatrix && !hasTransformBeforeSystem(el)) {
        const b = getLocalVisualBBox(el)
        if (!b) return null
        const x0 = b.x
        const y0 = b.y
        const x1 = b.x + b.width
        const y1 = b.y + b.height
        const left = Math.min(
          systemMatrix.a * x0 + systemMatrix.c * y0 + systemMatrix.e,
          systemMatrix.a * x1 + systemMatrix.c * y0 + systemMatrix.e,
          systemMatrix.a * x0 + systemMatrix.c * y1 + systemMatrix.e,
          systemMatrix.a * x1 + systemMatrix.c * y1 + systemMatrix.e
        )
        const right = Math.max(
          systemMatrix.a * x0 + systemMatrix.c * y0 + systemMatrix.e,
          systemMatrix.a * x1 + systemMatrix.c * y0 + systemMatrix.e,
          systemMatrix.a * x0 + systemMatrix.c * y1 + systemMatrix.e,
          systemMatrix.a * x1 + systemMatrix.c * y1 + systemMatrix.e
        )
        const top = Math.min(
          systemMatrix.b * x0 + systemMatrix.d * y0 + systemMatrix.f,
          systemMatrix.b * x1 + systemMatrix.d * y0 + systemMatrix.f,
          systemMatrix.b * x0 + systemMatrix.d * y1 + systemMatrix.f,
          systemMatrix.b * x1 + systemMatrix.d * y1 + systemMatrix.f
        )
        const bottom = Math.max(
          systemMatrix.b * x0 + systemMatrix.d * y0 + systemMatrix.f,
          systemMatrix.b * x1 + systemMatrix.d * y0 + systemMatrix.f,
          systemMatrix.b * x0 + systemMatrix.d * y1 + systemMatrix.f,
          systemMatrix.b * x1 + systemMatrix.d * y1 + systemMatrix.f
        )
        if (!isValidCoord(left) || !isValidCoord(right)) return null
        return {
          left,
          right,
          top,
          bottom,
          centerX: (left + right) * 0.5,
          centerY: (top + bottom) * 0.5,
        }
      }
      return mapBBoxToWorld(el, worldEl, fallbackOffset)
    }

    // 1. Extract native staff-line geometry (immune to ledger lines/stems)
    const firstStaffContainer =
      measureEls.find((mEl) => mEl.querySelectorAll(':scope > g.staff').length > 0) ?? measureEls[0]
    const firstStaffEls = firstStaffContainer
      ? Array.from(firstStaffContainer.querySelectorAll<SVGGElement>(':scope > g.staff'))
      : []
    const staffLabels = resolveStaffLabels(systemEl, firstStaffEls.length, fallbackLabels)
    const staffGeoms: StaffGeom[] = firstStaffEls.map((sEl, idx) => {
      const span = extractStaffLineSpan(sEl, (x, y) => mapPtForEl(sEl, x, y))
      if (span) {
        return {
          staffIdx: idx,
          label: staffLabels[idx] ?? `Staff ${idx + 1}`,
          topY: span.topY,
          bottomY: span.bottomY,
          centerY: span.centerY,
          height: span.height,
          lineCount: span.lineCount,
        }
      }
      const wb = mapBBoxToWorld(sEl, worldEl, fallbackOffset)
      const topY = wb ? wb.top : idx * 1800
      const bottomY = wb ? wb.bottom : topY + 720
      return {
        staffIdx: idx,
        label: staffLabels[idx] ?? `Staff ${idx + 1}`,
        topY,
        bottomY,
        centerY: (topY + bottomY) * 0.5,
        height: Math.max(120, bottomY - topY),
        lineCount: 5,
      }
    })

    const medianStaffHeight = medianFinite(staffGeoms.map((s) => s.height)) ?? 720

    // 2. Measure musical boundaries, ink bounds, and index all notes + chords + beams + voices + condensation bindings
    const noteMap = new Map<string, SVGGElement>()
    const noteToChord = new Map<string, SVGGElement>()
    const chordToNoteIds = new Map<SVGGElement, string[]>()
    const noteToBeam = new Map<string, SVGGElement>()
    const beamToNoteIds = new Map<SVGGElement, string[]>()
    const noteToVoice = new Map<string, string>()
    const noteToStaffIdx = new Map<string, number>()
    const restToStaffIdx = new Map<string, number>()
    const measureStaffNoteIds = new Map<number, string[][]>()
    const measures: MeasureCullItem[] = []
    const measureByNum = new Map<number, MeasureGeom>()
    const canonicalNums: number[] = []
    // Mismatched geometry uses synthetic blocks, which have no verified StaffRefs.
    const matchesRoster = binding.roster.staves.length === staffGeoms.length
    const stageRoster = matchesRoster ? binding.roster : extractScoreRosterFromXml('', staffGeoms)
    const staffToBlockIdx = stageRoster.staffToBlockIdx

    const hasPickup = hasPickupMeasure(projection.meter)
    const INK_OVERSCAN = 1200

    // Single pass to index notes, chords, rests, and per-measure staff bounds before binding control events
    const measurePreData: Array<{
      mEl: SVGGElement
      mNum: number
      printedLabel: string
      svgId: string
      staffEls: SVGGElement[]
      musicalLeft: number
      musicalRight: number
      perStaffNotes: string[][]
      staffHasNotes: boolean[]
    }> = []

    measureEls.forEach((mEl, seqIdx) => {
      const meta = engraved.mapping.bySeq[seqIdx]
      const mNum = meta ? meta.mNum : hasPickup ? seqIdx : seqIdx + 1
      const printedLabel = meta ? meta.printedLabel : mEl.getAttribute('data-n') ?? String(mNum)
      const svgId = mEl.getAttribute('id') ?? ''
      canonicalNums.push(mNum)

      const staffEls = Array.from(mEl.querySelectorAll<SVGGElement>(':scope > g.staff'))
      let musicalLeft = Number.POSITIVE_INFINITY
      let musicalRight = Number.NEGATIVE_INFINITY
      const perStaffNotes: string[][] = Array.from({ length: staffGeoms.length }, () => [])
      const staffHasNotes = new Array<boolean>(staffGeoms.length).fill(false)

      staffEls.forEach((sEl, idx) => {
        const parsedN = Number.parseInt(sEl.getAttribute('data-n') ?? '', 10)
        const sIdx =
          Number.isInteger(parsedN) && parsedN >= 1 && parsedN <= staffGeoms.length
            ? parsedN - 1
            : idx

        // All staves in a Verovio measure share identical horizontal bar bounds — extract once!
        if (!Number.isFinite(musicalLeft)) {
          const span = extractStaffLineSpan(sEl, (x, y) => mapPtForEl(sEl, x, y))
          if (span) {
            musicalLeft = span.left
            musicalRight = span.right
          }
        }

        const staffNoteIds: string[] = []
        sEl.querySelectorAll<SVGGElement>('g.note').forEach((nEl) => {
          const nid = nEl.getAttribute('id')
          if (!nid) return
          noteMap.set(nid, nEl)
          noteToStaffIdx.set(nid, sIdx)
          staffNoteIds.push(nid)
          const chordEl = nEl.closest<SVGGElement>('g.chord')
          if (chordEl) {
            noteToChord.set(nid, chordEl)
            let list = chordToNoteIds.get(chordEl)
            if (!list) {
              list = []
              chordToNoteIds.set(chordEl, list)
            }
            list.push(nid)
          }
          const beamEl = nEl.closest<SVGGElement>('g.beam')
          if (beamEl) {
            noteToBeam.set(nid, beamEl)
            let bList = beamToNoteIds.get(beamEl)
            if (!bList) {
              bList = []
              beamToNoteIds.set(beamEl, bList)
            }
            bList.push(nid)
          }
          const layerEl = nEl.closest<SVGGElement>('g.layer')
          const voiceN = layerEl?.getAttribute('data-n')?.trim()
          noteToVoice.set(nid, voiceN && voiceN.length > 0 ? voiceN : '1')
        })
        sEl.querySelectorAll<SVGGElement>('g.rest, g.mRest').forEach((rEl) => {
          const rid = rEl.getAttribute('id')
          if (rid) restToStaffIdx.set(rid, sIdx)
        })
        if (sIdx >= 0 && sIdx < staffGeoms.length) {
          perStaffNotes[sIdx] = staffNoteIds
          if (staffNoteIds.length > 0) staffHasNotes[sIdx] = true
        }
      })

      measurePreData.push({
        mEl,
        mNum,
        printedLabel,
        svgId,
        staffEls,
        musicalLeft,
        musicalRight,
        perStaffNotes,
        staffHasNotes,
      })
    })

    measurePreData.forEach((pre, seqIdx) => {
      const { mEl, mNum, printedLabel, svgId, staffEls, perStaffNotes } = pre
      let { musicalLeft, musicalRight } = pre

      const binding = indexMeasureCondenseBinding(
        mEl,
        staffGeoms,
        noteToStaffIdx,
        restToStaffIdx,
        mapPtForEl,
        mapBBoxForEl,
        staffToBlockIdx
      )

      const needFallbackBounds =
        !Number.isFinite(musicalLeft) ||
        !Number.isFinite(musicalRight) ||
        musicalRight <= musicalLeft
      // L-02: Measure actual ink bounds for measures carrying attached spanning notation (slurs,
      // hairpins, ties, directions) so wide extending graphics are never prematurely culled.
      const inkBox =
        needFallbackBounds || binding.attachedEls.length > 0 || binding.topPinnedEls.length > 0
          ? mapBBoxForEl(mEl)
          : null
      if (needFallbackBounds) {
        musicalLeft = inkBox ? inkBox.left : seqIdx * 1500
        musicalRight = inkBox ? inkBox.right : musicalLeft + 1500
      }

      // Compute post-header contentLeft from LEADING headers only (direct children of g.staff before g.layer)
      let contentLeft = musicalLeft
      for (let si = 0; si < staffEls.length; si++) {
        const sEl = staffEls[si]
        for (const child of Array.from(sEl.children)) {
          if (child.classList.contains('layer')) break
          if (
            child.classList.contains('clef') ||
            child.classList.contains('keySig') ||
            child.classList.contains('meterSig')
          ) {
            const hb = mapBBoxForEl(child as SVGGraphicsElement)
            if (hb && hb.right < musicalRight - 40) {
              contentLeft = Math.max(contentLeft, hb.right + 60)
            }
          }
        }
      }

      const geom: MeasureGeom = {
        mNum,
        printedLabel,
        svgId,
        left: musicalLeft,
        contentLeft,
        right: musicalRight,
        inkLeft: Math.min(musicalLeft, inkBox ? inkBox.left : musicalLeft) - INK_OVERSCAN,
        inkRight: Math.max(musicalRight, inkBox ? inkBox.right : musicalRight) + INK_OVERSCAN,
      }

      measures.push({
        geom,
        el: mEl,
        binding,
        parent: mEl.parentNode,
        anchor: null,
        attached: true,
      })
      measureByNum.set(mNum, geom)
      measureStaffNoteIds.set(mNum, perStaffNotes)
    })

    attachCrossMeasureBarlineTextGaps(
      measures.map((m) => m.binding),
      staffGeoms
    )

    const systemBinding = indexSystemCondenseBinding(
      systemEl,
      staffGeoms,
      mapPtForEl,
      mapBBoxForEl,
      staffToBlockIdx
    )

    // Single-pass 2D per-occurrence ink table + fine horizontal block profiles + local cross-staff
    // dependencies built ONCE per engraving generation (zero getBBox() calls on resize or playback).
    const M = measures.length
    const S = staffGeoms.length
    const B = stageRoster.blocks.length
    const inkTable: MeasureInkTable = {
      measureCount: M,
      staffCount: S,
      topPad: new Float32Array(M * S),
      bottomPad: new Float32Array(M * S),
      topPinnedHeight: new Float32Array(M),
    }
    const { xOrigin, binWidth, binCount, profiles: blockProfiles } = allocateBlockInkProfiles(
      stageRoster.blocks,
      measures.map((item) => item.geom),
      medianStaffHeight
    )
    const rawDependencies: StaffDependency[] = []

    const staffOfRef = (id?: string | null) => {
      const clean = id?.trim().replace(/^#/, '')
      return clean ? (noteToStaffIdx.get(clean) ?? restToStaffIdx.get(clean) ?? null) : null
    }
    const stampCellInk = (
      seq: number,
      staffIdx: number,
      boxTop: number,
      boxBottom: number,
      boxLeft: number,
      boxRight: number,
      stampAcrossMeasures: boolean
    ) => {
      const sg = staffGeoms[staffIdx]
      if (!sg) return
      const topEx = Math.max(0, Math.ceil(sg.topY - boxTop))
      const botEx = Math.max(0, Math.ceil(boxBottom - sg.bottomY))
      if (topEx <= 0 && botEx <= 0) return

      let qFirst = seq
      let qLast = seq
      if (stampAcrossMeasures && Number.isFinite(boxLeft) && Number.isFinite(boxRight)) {
        while (qFirst > 0 && measures[qFirst - 1].geom.right > boxLeft + 1) qFirst--
        while (qLast + 1 < M && measures[qLast + 1].geom.left < boxRight - 1) qLast++
      }
      for (let q = qFirst; q <= qLast; q++) {
        const idx = q * S + staffIdx
        if (topEx > inkTable.topPad[idx]) inkTable.topPad[idx] = topEx
        if (botEx > inkTable.bottomPad[idx]) inkTable.bottomPad[idx] = botEx
      }
    }

    for (let seq = 0; seq < M; seq++) {
      const { binding } = measures[seq]

      for (const { staffIdx, el } of binding.staves) {
        const box = mapBBoxForEl(el)
        if (!box || !Number.isFinite(box.top) || !Number.isFinite(box.bottom)) continue
        stampCellInk(seq, staffIdx, box.top, box.bottom, box.left, box.right, false)
        const bId = staffIdx < staffToBlockIdx.length ? staffToBlockIdx[staffIdx] : -1
        if (bId >= 0 && bId < B) {
          const blk = stageRoster.blocks[bId]
          const bTopY = staffGeoms[blk.startStaff]?.topY ?? 0
          const bBotY = staffGeoms[blk.endStaff]?.bottomY ?? 0
          stampRefinedStaffInk(el, box, blockProfiles[bId], bTopY, bBotY, mapBBoxForEl)
        }
      }

      for (const { staffIdx, el } of binding.attachedEls) {
        const s0 = staffOfRef(el.getAttribute('data-startid'))
        const s1 = staffOfRef(el.getAttribute('data-endid'))
        const isCrossStaff = s0 !== null && s1 !== null && s0 !== s1
        const b0 = s0 !== null && s0 < staffToBlockIdx.length ? staffToBlockIdx[s0] : -1
        const b1 = s1 !== null && s1 < staffToBlockIdx.length ? staffToBlockIdx[s1] : -1
        const sameGrandBlock = isCrossStaff && b0 >= 0 && b0 === b1

        const box = mapBBoxForEl(el)
        if (!box || !Number.isFinite(box.top) || !Number.isFinite(box.bottom)) continue

        if (isCrossStaff && !sameGrandBlock) {
          if (b0 >= 0 && b1 >= 0 && b0 !== b1 && Number.isFinite(box.left) && Number.isFinite(box.right)) {
            const firstBlock = Math.min(b0, b1)
            const lastBlock = Math.max(b0, b1)
            const cls = (el.getAttribute('class') ?? '').trim().split(/\s+/)[0] ?? ''
            const kind: StaffDependency['kind'] =
              cls === 'slur' ? 'slur' : cls === 'tie' ? 'tie' : cls === 'hairpin' ? 'hairpin' : 'other'
            rawDependencies.push({
              firstBlock,
              lastBlock,
              xLeft: box.left,
              xRight: box.right,
              kind,
            })
            // Also stamp outer vertical excursion onto the outer blocks of the dependency span
            const topBlk = stageRoster.blocks[firstBlock]
            const botBlk = stageRoster.blocks[lastBlock]
            const topBlkTopY = staffGeoms[topBlk.startStaff]?.topY ?? 0
            const topBlkBotY = staffGeoms[topBlk.endStaff]?.bottomY ?? 0
            const botBlkTopY = staffGeoms[botBlk.startStaff]?.topY ?? 0
            const botBlkBotY = staffGeoms[botBlk.endStaff]?.bottomY ?? 0
            stampBlockInkRange(
              blockProfiles[firstBlock],
              topBlkTopY,
              topBlkBotY,
              box.top,
              topBlkBotY,
              box.left,
              box.right
            )
            stampBlockInkRange(
              blockProfiles[lastBlock],
              botBlkTopY,
              botBlkBotY,
              botBlkTopY,
              box.bottom,
              box.left,
              box.right
            )
          }
          continue
        }

        if (sameGrandBlock && s0 !== null && s1 !== null) {
          const topS = Math.min(s0, s1)
          const botS = Math.max(s0, s1)
          stampCellInk(seq, topS, box.top, staffGeoms[topS].bottomY, box.left, box.right, true)
          stampCellInk(seq, botS, staffGeoms[botS].topY, box.bottom, box.left, box.right, true)
          const blk = stageRoster.blocks[b0]
          stampBlockInkRange(
            blockProfiles[b0],
            staffGeoms[blk.startStaff]?.topY ?? 0,
            staffGeoms[blk.endStaff]?.bottomY ?? 0,
            box.top,
            box.bottom,
            box.left,
            box.right
          )
        } else {
          stampCellInk(seq, staffIdx, box.top, box.bottom, box.left, box.right, true)
          const bId = staffIdx < staffToBlockIdx.length ? staffToBlockIdx[staffIdx] : -1
          if (bId >= 0 && bId < B) {
            const blk = stageRoster.blocks[bId]
            stampBlockInkRange(
              blockProfiles[bId],
              staffGeoms[blk.startStaff]?.topY ?? 0,
              staffGeoms[blk.endStaff]?.bottomY ?? 0,
              box.top,
              box.bottom,
              box.left,
              box.right
            )
          }
        }
      }
    }

    const { blockTopPad, blockBotPad, blockSpanH } = buildCoarseBlockProjections(
      staffGeoms,
      stageRoster.blocks,
      inkTable
    )

    // Pass 2: Resolve exact X-span upper-ink clearance and solver headroom for all top-pinned
    // measure groups and system voltas AFTER the complete scene ink profiles are populated
    // (captures cross-barline overflow into subsequent measures without unrelated whole-bar lift).
    const blockPinTopHead = new Float32Array(Math.max(1, M) * B)
    if (S > 0 && M > 0) {
      const top0 = staffGeoms[0]?.topY ?? 0
      const stampPinGroup = (
        pins: readonly {
          origLeft?: number
          origRight?: number
          origTopY?: number
          origBottomY?: number
          origHeight?: number
        }[],
        fallbackSeq: number
      ): Float32Array => {
        const upperInkTopByStaff = new Float32Array(S)
        for (let s = 0; s < S; s++) upperInkTopByStaff[s] = staffGeoms[s].topY
        const maxBlockEx = new Float32Array(B)
        let pinLeft = Number.POSITIVE_INFINITY
        let pinRight = Number.NEGATIVE_INFINITY
        let minTop = Number.POSITIVE_INFINITY
        let maxBot = Number.NEGATIVE_INFINITY
        let maxPinH = 0
        let hasHoriz = false

        for (const p of pins) {
          if (p.origHeight !== undefined && p.origHeight > maxPinH) maxPinH = p.origHeight
          if (p.origTopY !== undefined && p.origTopY < minTop) minTop = p.origTopY
          if (p.origBottomY !== undefined && p.origBottomY > maxBot) maxBot = p.origBottomY
          if (
            binCount > 0 &&
            p.origLeft !== undefined &&
            p.origRight !== undefined &&
            Number.isFinite(p.origLeft) &&
            Number.isFinite(p.origRight) &&
            p.origRight >= p.origLeft
          ) {
            hasHoriz = true
            if (p.origLeft < pinLeft) pinLeft = p.origLeft
            if (p.origRight > pinRight) pinRight = p.origRight
            const [binLo, binHi] = worldXToBinRange(xOrigin, binWidth, binCount, p.origLeft, p.origRight)
            for (let b = 0; b < B; b++) {
              const topArr = blockProfiles[b].top
              let ex = maxBlockEx[b]
              for (let k = binLo; k <= binHi; k++) {
                if (topArr[k] > ex) ex = topArr[k]
              }
              maxBlockEx[b] = ex
            }
          }
        }

        if (!hasHoriz && fallbackSeq >= 0) {
          for (let b = 0; b < B; b++) {
            maxBlockEx[b] = blockTopPad[fallbackSeq * B + b]
          }
        }

        for (let b = 0; b < B; b++) {
          const blk = stageRoster.blocks[b]
          for (let s = blk.startStaff; s <= blk.endStaff; s++) {
            upperInkTopByStaff[s] = staffGeoms[s].topY - maxBlockEx[b]
          }
        }

        const unionSpan =
          Number.isFinite(minTop) && Number.isFinite(maxBot) ? Math.max(0, maxBot - minTop) : 0
        const pinSpanH = Math.ceil(Math.max(maxPinH, unionSpan))
        const authoredSpan = Number.isFinite(minTop) ? Math.max(0, top0 - minTop) : 0
        const effectivePinH = Math.ceil(Math.max(pinSpanH, authoredSpan - TOP_PINNED_CLEARANCE_WORLD))

        let qFirst = fallbackSeq >= 0 ? fallbackSeq : 0
        let qLast = fallbackSeq >= 0 ? fallbackSeq : -1
        if (hasHoriz) {
          if (fallbackSeq >= 0) {
            while (qFirst > 0 && measures[qFirst - 1].geom.right > pinLeft + 1) qFirst--
            while (qLast + 1 < M && measures[qLast + 1].geom.left < pinRight - 1) qLast++
          } else {
            qFirst = M
            qLast = -1
            for (let q = 0; q < M; q++) {
              if (measures[q].geom.right >= pinLeft - 1 && measures[q].geom.left <= pinRight + 1) {
                if (q < qFirst) qFirst = q
                if (q > qLast) qLast = q
              }
            }
          }
        }

        for (let q = qFirst; q <= qLast; q++) {
          if (effectivePinH > inkTable.topPinnedHeight[q]) {
            inkTable.topPinnedHeight[q] = effectivePinH
          }
          for (let b = 0; b < B; b++) {
            const reqHead = Math.ceil(
              Math.max(authoredSpan, maxBlockEx[b] + TOP_PINNED_CLEARANCE_WORLD + pinSpanH)
            )
            const idx = q * B + b
            if (reqHead > blockPinTopHead[idx]) blockPinTopHead[idx] = reqHead
          }
        }

        return upperInkTopByStaff
      }

      for (let seq = 0; seq < M; seq++) {
        const { binding } = measures[seq]
        if (binding.topPinnedEls.length > 0) {
          binding.staffUpperInkTopY = stampPinGroup(binding.topPinnedEls, seq)
        }
      }
      for (const volta of systemBinding.topPinnedEls) {
        volta.staffUpperInkTopY = stampPinGroup([volta], -1)
      }
    }

    const inkGeometry: SceneInkGeometry = {
      generation: 1,
      staffCount: S,
      blockCount: B,
      measureCount: Math.max(1, M),
      coarse: inkTable,
      xOrigin,
      binWidth,
      binCount,
      profiles: blockProfiles,
      dependencies: normalizeStaffDependencies(rawDependencies),
      familyByBlock: stageRoster.familyByBlock,
      blockTopPad,
      blockBotPad,
      blockPinTopHead,
      blockSpanH,
    }

    // 3. Extract onset anchor median notehead X in world space & fit PCHIP scroll camera
    // Sample up to 5 evenly-distributed non-grace attacks per simultaneous Tutti column to keep
    // Stage 2 crisp while preventing zero-duration ornaments (e.g. trailing 32nd grace notes near
    // barlines) from pinning the playhead into freeze-then-teleport plateaus.
    const rawOnsets: RawOnsetPoint[] = engraved.timemap.onsetAnchors.map((entry) => {
      const ids = entry.attackIds
      if (ids.length > 0) {
        const nonGraceEls: SVGGraphicsElement[] = []
        for (let k = 0; k < ids.length; k++) {
          const noteEl = noteMap.get(ids[k])
          if (!noteEl) continue
          if (noteEl.hasAttribute('data-grace')) continue
          nonGraceEls.push(noteEl)
        }
        if (nonGraceEls.length > 0) {
          const xs: number[] = []
          const sampleCount = Math.min(5, nonGraceEls.length)
          const step = sampleCount < nonGraceEls.length ? (nonGraceEls.length - 1) / (sampleCount - 1) : 1
          for (let k = 0; k < sampleCount; k++) {
            const noteEl = nonGraceEls[sampleCount < nonGraceEls.length ? Math.round(k * step) : k]
            const headEl = noteEl.querySelector<SVGGraphicsElement>('g.notehead') ?? noteEl
            const wb = mapBBoxForEl(headEl)
            if (wb) xs.push(wb.centerX)
          }
          const med = medianFinite(xs)
          return {
            tick: entry.tick,
            mNum: entry.mNum,
            x: med,
            hasRealAttack: med !== null,
          }
        }
      }
      return {
        tick: entry.tick,
        mNum: entry.mNum,
        x: null,
        hasRealAttack: false,
      }
    })

    const measureGeoms = measures.map((m) => m.geom)
    const knots = buildCameraKnots(
      measureGeoms,
      rawOnsets,
      projection.meter
    )
    const exactCamera = createPchipScrollCamera(knots)

    // Compute world vertical bounds (from system ink + comfortable staff padding)
    const sysBox = systemEl ? mapBBoxToWorld(systemEl, worldEl, fallbackOffset) : null
    const firstTop = staffGeoms.length > 0 ? staffGeoms[0].topY - 520 : fallbackOffset.y
    const lastBot =
      staffGeoms.length > 0
        ? staffGeoms[staffGeoms.length - 1].bottomY + 520
        : fallbackOffset.y + defHeight
    const origWorldTopY = sysBox ? Math.min(sysBox.top - 160, firstTop) : firstTop
    const origWorldBottomY = sysBox ? Math.max(sysBox.bottom + 160, lastBot) : lastBot

    const initialCondenseLayout = buildIdentityFrameLayout(
      staffGeoms.length,
      origWorldTopY,
      origWorldBottomY
    )

    const openingHeaderUnits =
      measures.length > 0
        ? Math.max(0, exactCamera.xAtTick(0) - measures[0].geom.left)
        : 0

    // 4. Build isolated pinned left staff gutter using active edition's MusicXML signature timelines (M12)
    const xmlTimelines = extractSignatureTimelinesFromMusicXml(
      projection.musicXml,
      staffGeoms,
      projection.meter,
      defsEl
    )
    const timelines =
      xmlTimelines && xmlTimelines.length === staffGeoms.length
        ? xmlTimelines
        : extractStaffSignatureTimelines(
            measureEls,
            canonicalNums,
            staffGeoms,
            projection.meter,
            mapPtForEl
          )
    const initialDisplayLabels = staffGeoms.map((g) => localizeStaffLabel(g.label, tRef.current))
    const gutter = createStaffGutterController(
      stageEl,
      defsEl,
      instanceId,
      staffGeoms,
      timelines,
      initialDisplayLabels
    )

    // Place permanent Comment anchors right after each measure once all Stage 2 geometry reads are complete
    for (const m of measures) {
      if (m.parent) {
        const anchor = document.createComment('')
        m.parent.insertBefore(anchor, m.el.nextSibling)
        m.anchor = anchor
      }
    }

    sceneRef.current = {
      projection,
      sourceMusicXml: musicXml,
      stageEl,
      clipEl,
      stripSvg,
      worldEl,
      playheadLineEl,
      gutter,
      measures,
      measureGeoms,
      measureByNum,
      measureStaffNoteIds,
      staffGeoms,
      projectedRoster: binding.roster,
      pulseSceneCache: null,
      inkTable,
      inkGeometry,
      staffRosterLookup: matchesRoster ? binding.lookup : null,
      systemBinding,
      condenseLayout: initialCondenseLayout,
      condenseVersion: 0,
      directedPlan: null,
      directorSessionKey: `${instanceId}:s${nextDirectorSessionSeq++}`,
      appliedPlanKey: null,
      planCache: new Map(),
      inFlightPlans: new Map(),
      passageModelCache: null,
      noteToStaffIdx,
      baseScale: 0.055,
      basePlayheadX: 400,
      medianStaffHeight,
      origWorldTopY,
      origWorldBottomY,
      openingHeaderUnits,
      exactCamera,
      timeCamera: null,
      timeCameraCache: new Map(),
      timemap: engraved.timemap,
      noteIndex: { noteMap, noteToChord, chordToNoteIds, noteToBeam, beamToNoteIds, noteToVoice },
      motifPainted: createEmptyMotifPaintedState(),
      activeNoteIds: new Set(),
      lastStateIdx: -1,
      lastBadgeText: null,
      lastWorldX: Number.NaN,
      dragFrameAnchor: null,
      dragDeferredCommit: null,
      layout: {
        hostW: 0,
        hostH: 0,
        svgH: 480,
        scale: 0.055,
        offsetY: 0,
        lastGutterOffsetY: Number.NaN,
        gutterWidth: 192,
        playheadX: 400,
        topLineY: PLAYHEAD_LINE_TOP_PX,
        stripW: 2048,
        windowOriginPx: 0,
        windowInitialized: false,
        lastTx: 0,
      },
      bakedStrip: createEmptyBakedStripState(),
    }

    mountedVersionRef.current = engraveVersion
    setSceneVersion((v) => v + 1)
  }, [active, engraveVersion, musicXml, fallbackLabels, instanceId])

  // Update pinned left-gutter staff names immediately on i18n locale toggle (zero re-engraving)
  useEffect(() => {
    const scene = sceneRef.current
    if (!scene) return
    scene.gutter.updateLabels(scene.staffGeoms.map((g) => localizeStaffLabel(g.label, t)))
  }, [sceneVersion, t])

  // Stage 3: Paint persistent note-level motif ink directly on Verovio SVG notes/chords/beams (zero getBBox, zero background bands!)
  useEffect(() => {
    const scene = sceneRef.current
    if (!scene) return

    const noteOnsetTick = new Map<string, number>()
    if (ui.showMotifOverlay && bundle.motifs.length > 0) {
      for (const anchor of scene.timemap.onsetAnchors) {
        for (const nid of anchor.attackIds) {
          if (!noteOnsetTick.has(nid)) noteOnsetTick.set(nid, anchor.tick)
        }
      }
    }

    const slices: MeasureMotifSlice[] = []
    if (ui.showMotifOverlay && bundle.motifs.length > 0) {
      for (const mItem of scene.measures) {
        const occ = findOccurrenceByLinearM(scene.projection, mItem.geom.mNum)
        if (!occ) continue
        const perStaffNotes = scene.measureStaffNoteIds.get(mItem.geom.mNum) ?? []
        slices.push({
          scoreTickStart: occ.scoreTickStart,
          scoreTickEnd: occ.scoreTickEnd,
          project: (s, e) => projectScoreIntervalToOccurrence(s, e, occ),
          getStaffNoteIds: (staffIdx) => perStaffNotes[staffIdx] ?? [],
        })
      }
    }

    const nextColorMap = buildNoteMotifColorMap({
      motifs: bundle.motifs,
      motifStaffRosterHash: bundle.motifStaffRosterHash,
      showMotifOverlay: ui.showMotifOverlay,
      activeMotifId: ui.activeMotifId,
      partStaffMap,
      staffRoster: scene.staffRosterLookup,
      noteOnsetTick,
      noteToVoice: scene.noteIndex.noteToVoice,
      measures: slices,
    })

    scene.motifPainted = applyPersistentMotifPaint(nextColorMap, scene.motifPainted, scene.noteIndex)
    applyFrameToDom(controller.getFrame(), true, false)
  }, [
    sceneVersion,
    bundle.motifs,
    bundle.motifStaffRosterHash,
    partStaffMap,
    ui.showMotifOverlay,
    ui.activeMotifId,
    controller,
    applyFrameToDom,
  ])

  // Stage 4: Viewport sync + debounced ResizeObserver (consolidated to avoid redundant mount dispatches)
  useEffect(() => {
    if (!active) {
      cancelDirectorPlan()
      return
    }
    const host = hostRef.current
    const scene = sceneRef.current
    if (!host || !scene) return
    stage4MountedSceneRef.current = scene
    viewportCallbacksRef.current.updateViewportLayout(appliedFramingRef.current.scene === scene ? 'discrete' : 'immediate')

    const ro = new ResizeObserver(() => {
      const wasCollapsed = lastObservedViewportRef.current.w <= 1 || lastObservedViewportRef.current.h <= 1 ||
        (sceneRef.current?.layout.hostW ?? 0) <= 0
      viewportCallbacksRef.current.updateViewportLayout(wasCollapsed ? 'immediate' : 'resize')
    })
    ro.observe(host)
    return () => {
      ro.disconnect()
      if (directorResizeTimerRef.current !== null) cancelDirectorPlan()
    }
  }, [active, sceneVersion, cancelDirectorPlan])

  // Release Worker LRU scene cache cleanly on component unmount
  useEffect(() => {
    return () => {
      cancelDirectorPlan()
      const s = sceneRef.current
      if (s) releaseDirectorWorkerScene(s.directorSessionKey)
    }
  }, [cancelDirectorPlan])

  // Stage 5: 60-120fps imperative playback subscription (suspended while hidden)
  useEffect(() => {
    if (!active) return
    return controller.subscribe((frame) => {
      if (gestureControlRef.current.isInternalSeek) return
      syncSubscriberDeliveriesRef.current += 1
      gestureControlRef.current.cancel(false)
      applyFrameToDom(frame, false)
    })
  }, [active, controller, applyFrameToDom])

  // Reapply deterministic frame after layout settles in capture mode (updateViewportLayout itself
  // invokes applyFrameToDom synchronously under deterministic snap when no gesture is active).
  useEffect(() => {
    if (!active || !captureCoordinator) return
    return captureCoordinator.registerReapply(() => {
      updateViewportLayout()
    })
  }, [active, captureCoordinator, updateViewportLayout])

  useEffect(() => {
    if (active && error && captureCoordinator) {
      captureCoordinator.reportScoreError(error)
    }
  }, [active, error, captureCoordinator])

  const isBroadcast = ui.mode === 'broadcast' || isCaptureSurface

  // Toggle passive cursor class on stage in Broadcast mode
  useEffect(() => {
    const scene = sceneRef.current
    if (!scene) return
    scene.stageEl.classList.toggle('fm-score-stage--passive', isBroadcast)
  }, [isBroadcast, sceneVersion])

  // Interactive gestures: click measure to seek, zero-snap pointer-locked drag + flick inertia, damped wheel scrub (disabled in Broadcast)
  useEffect(() => {
    if (!active || isBroadcast) return
    const host = hostRef.current
    const scene = sceneRef.current
    if (!host || !scene) return

    const stage = scene.stageEl
    let pointerId: number | null = null
    let rawDownClientX = 0
    let startClientX = 0
    let startWorldX = 0
    let dragging = false
    // Unified temporary-pause ownership shared across wheel & drag handoffs
    let pausedByActiveGesture = false

    // Smooth visual worldX state shared by drag, flick coast, and wheel damping
    let visualWorldX = 0
    let wheelTargetWorldX = 0
    let wheelTauMs = 32
    let wheelActive = false
    let wheelResumeTimer: number | null = null

    let coastActive = false
    let coastVelocityWorldPerSec = 0
    let lastDragClientX = 0
    let lastDragTimeMs = 0
    let dragVelocityWorldPerSec = 0

    let gestureRafId: number | null = null
    let lastGestureRafMs: number | null = null
    let lastAudioSeekMs = 0

    const clampWorldX = (cur: WorldScene, x: number): number => {
      const ks = cur.exactCamera.knots
      if (ks.length === 0) return x
      return Math.max(ks[0].x, Math.min(ks[ks.length - 1].x, x))
    }

    const getCurrentDisplayedWorldX = (cur: WorldScene): number => {
      if (wheelActive || coastActive || dragging) {
        return visualWorldX
      }
      if (cur.layout.windowInitialized && cur.layout.scale > 0) {
        return clampWorldX(cur, (cur.layout.playheadX - cur.layout.lastTx) / cur.layout.scale)
      }
      return cur.exactCamera.xAtTick(controller.getFrame().perfTick)
    }

    const commitAudioSeek = (cur: WorldScene, worldX: number, bias: 'earliest' | 'latest') => {
      const targetPerfTick = cur.exactCamera.tickAtX(worldX, bias)
      gestureControlRef.current.isInternalSeek = true
      try {
        actions.seekPerfTick(targetPerfTick)
      } finally {
        gestureControlRef.current.isInternalSeek = false
      }
      lastAudioSeekMs = performance.now()
    }

    const flushDeferredDragCommit = (renderNow = true) => {
      if (dragging || interactionStateRef.current === 'drag') return false
      const deferred = scene.dragDeferredCommit
      scene.dragDeferredCommit = null
      scene.dragFrameAnchor = null
      if (sceneRef.current !== scene) return false

      // The host may have resized before ResizeObserver or the director Worker could reply.
      const { prepareHostForMeasure, commitViewportLayout, updateViewportLayout } = viewportCallbacksRef.current
      const released = prepareHostForMeasure(host, scene)
      // Measurement resets the observed size on collapse. Let the caller apply the controller frame.
      if (!released) return false
      const { hostW, hostH } = released
      if (!deferred && hostW === scene.layout.hostW && hostH === scene.layout.hostH) return false
      if (deferred?.directedPlan && hostW === deferred.dims.hostW && hostH === deferred.dims.hostH) {
        commitViewportLayout(scene, deferred.dims, deferred.directedPlan, deferred.planKey, deferred.markScoreReady, renderNow)
      } else {
        lastObservedViewportRef.current = { w: hostW, h: hostH }
        updateViewportLayout('immediate', released, renderNow)
      }
      return true
    }

    const reconcileWithController = () => {
      if (scene.dragFrameAnchor && flushDeferredDragCommit()) return
      // Re-sync displayed score with clamped controller frame (e.g., when globalDelayMs > 0 clamps timeSec to 0)
      applyFrameToDom(controller.getFrame(), false)
    }

    const renderGestureWorldX = (
      cur: WorldScene,
      worldX: number,
      bias: 'earliest' | 'latest',
      throttleMs: number | null
    ) => {
      const clamped = clampWorldX(cur, worldX)
      visualWorldX = clamped
      const perfTick = cur.exactCamera.tickAtX(clamped, bias)
      const occ = findOccurrenceAtPerfTick(cur.projection, perfTick)
      renderVisualState(clamped, perfTick, false, false, false, occ?.urtextM, undefined, occ?.passIndex ?? 1)

      if (throttleMs !== null && performance.now() - lastAudioSeekMs >= throttleMs) {
        commitAudioSeek(cur, clamped, bias)
      }
    }

    const clearWheelResumeTimer = () => {
      if (wheelResumeTimer !== null) {
        window.clearTimeout(wheelResumeTimer)
        wheelResumeTimer = null
      }
    }

    const stopGestureLoop = () => {
      if (gestureRafId !== null) {
        cancelAnimationFrame(gestureRafId)
        gestureRafId = null
      }
      lastGestureRafMs = null
    }

    const syncInteractionState = () => {
      if (dragging) interactionStateRef.current = 'drag'
      else if (pointerId !== null) interactionStateRef.current = 'pointer'
      else if (wheelActive) interactionStateRef.current = 'wheel'
      else if (coastActive) interactionStateRef.current = 'coast'
      else interactionStateRef.current = 'idle'
    }

    gestureControlRef.current.getVisualWorldX = () =>
      wheelActive || coastActive || dragging ? visualWorldX : null

    const abortPointerOnly = () => {
      if (pointerId === null) return
      const capturedId = pointerId
      pointerId = null
      dragging = false
      syncInteractionState()
      stage.classList.remove('fm-score-stage--dragging')
      try {
        if (stage.hasPointerCapture(capturedId)) {
          stage.releasePointerCapture(capturedId)
        }
      } catch {
        // Ignore unsupported capture release
      }
    }

    // Cancel running animations while keeping temporary-pause ownership across wheel <-> drag handoff
    const cancelAnimationsKeepOwnership = () => {
      clearWheelResumeTimer()
      wheelActive = false
      coastActive = false
      coastVelocityWorldPerSec = 0
      syncInteractionState()
      stopGestureLoop()
    }

    // Full abort for external seeks, keyboard shortcuts, recording switches, or window.__renderAt(t)
    const cancelAllGestures = (renderNow = true) => {
      pausedByActiveGesture = false
      abortPointerOnly()
      cancelAnimationsKeepOwnership()
      // Normal playback also calls cancel on every frame. Only a drag needs a release measurement.
      if (scene.dragFrameAnchor) flushDeferredDragCommit(renderNow)
    }

    gestureControlRef.current.cancel = cancelAllGestures

    const pauseForGesture = () => {
      const before = controller.getFrame()
      // Only media can have a pending play() while the last frame still says paused.
      if (!before.isPlaying && !actions.getActiveRecording()?.objectUrl) return
      gestureControlRef.current.isInternalSeek = true
      try {
        controller.pause()
        // pause() emits a new frame only if it actually stopped playback.
        if (controller.getFrame() !== before) pausedByActiveGesture = true
      } finally {
        gestureControlRef.current.isInternalSeek = false
      }
    }

    const resumeAfterGesture = () => {
      pausedByActiveGesture = false
      const prevDeliveries = syncSubscriberDeliveriesRef.current
      void controller.play()
      // The demo clock publishes synchronously. Media waits for audio.play().
      if (syncSubscriberDeliveriesRef.current === prevDeliveries) applyFrameToDom(controller.getFrame(), false)
    }

    const startGestureLoop = () => {
      if (gestureRafId !== null) return
      lastGestureRafMs = null

      const step = (now: number) => {
        const cur = sceneRef.current
        if (!cur || cur.layout.scale <= 0 || (!wheelActive && !coastActive)) {
          stopGestureLoop()
          return
        }

        const dtMs =
          lastGestureRafMs === null ? 0 : Math.max(0, Math.min(50, now - lastGestureRafMs))
        lastGestureRafMs = now

        if (wheelActive) {
          const diff = wheelTargetWorldX - visualWorldX
          const diffPx = Math.abs(diff) * cur.layout.scale
          const bias = diff >= 0 ? 'latest' : 'earliest'

          if (diffPx < 0.25) {
            wheelActive = false
            syncInteractionState()
            renderGestureWorldX(cur, wheelTargetWorldX, bias, null)
            commitAudioSeek(cur, wheelTargetWorldX, bias)
            if (!dragging) reconcileWithController()
            if (pausedByActiveGesture) {
              clearWheelResumeTimer()
              wheelResumeTimer = window.setTimeout(() => {
                wheelResumeTimer = null
                if (pausedByActiveGesture && !wheelActive && !dragging) {
                  // The wheel already reconciled its final frame before the delay.
                  pausedByActiveGesture = false
                  void controller.play()
                }
              }, 180)
            }
            stopGestureLoop()
            return
          }

          const alpha = dtMs > 0 ? 1 - Math.exp(-dtMs / wheelTauMs) : 0.35
          const nextX = visualWorldX + diff * alpha
          renderGestureWorldX(cur, nextX, bias, 120)
          gestureRafId = requestAnimationFrame(step)
          return
        }

        if (coastActive) {
          const dtSec = dtMs / 1000
          const decay = dtMs > 0 ? Math.exp(-dtMs / 140) : 1
          coastVelocityWorldPerSec *= decay
          const nextX = clampWorldX(cur, visualWorldX + coastVelocityWorldPerSec * dtSec)
          const bias = coastVelocityWorldPerSec >= 0 ? 'latest' : 'earliest'
          const speedPx = Math.abs(coastVelocityWorldPerSec) * cur.layout.scale

          const hitEdge = nextX === visualWorldX && dtSec > 0
          if (speedPx < 14 || hitEdge) {
            coastActive = false
            coastVelocityWorldPerSec = 0
            syncInteractionState()
            renderGestureWorldX(cur, nextX, bias, null)
            commitAudioSeek(cur, nextX, bias)
            reconcileWithController()
            stopGestureLoop()
            return
          }

          renderGestureWorldX(cur, nextX, bias, 140)
          gestureRafId = requestAnimationFrame(step)
        }
      }

      gestureRafId = requestAnimationFrame(step)
    }

    const finalizePointer = (
      e: PointerEvent | null,
      allowClickSeek: boolean,
      allowInertia: boolean
    ) => {
      if (pointerId === null) return
      if (e && e.pointerId !== pointerId) return

      const wasDragging = dragging
      const shouldResume = pausedByActiveGesture

      abortPointerOnly()

      const cur = sceneRef.current
      if (wasDragging) {
        if (cur && cur.layout.scale > 0) {
          const releaseSpeedPx = Math.abs(dragVelocityWorldPerSec) * cur.layout.scale
          const isRecentMove = performance.now() - lastDragTimeMs < 80
          const willCoast = Boolean(allowInertia && !shouldResume && isRecentMove && releaseSpeedPx > 140)
          const bias = dragVelocityWorldPerSec >= 0 ? 'latest' : 'earliest'
          // Keep the final coalesced delta, but publish only after resolving the released viewport.
          let finalBias: 'earliest' | 'latest' = bias
          if (e && allowInertia) {
            const finalDeltaX = e.clientX - startClientX
            finalBias = finalDeltaX < 0 ? 'latest' : 'earliest'
            visualWorldX = clampWorldX(cur, startWorldX - finalDeltaX / cur.layout.scale)
            cur.lastVisualTick = cur.exactCamera.tickAtX(visualWorldX, finalBias)
          }

          if (willCoast) {
            coastActive = true
            coastVelocityWorldPerSec = dragVelocityWorldPerSec
            syncInteractionState()
            if (!flushDeferredDragCommit() && e) renderGestureWorldX(cur, visualWorldX, finalBias, null)
            startGestureLoop()
          } else {
            commitAudioSeek(cur, visualWorldX, bias)
            if (shouldResume) {
              flushDeferredDragCommit(false)
              resumeAfterGesture()
            } else {
              reconcileWithController()
            }
          }
        } else if (shouldResume) {
          resumeAfterGesture()
        }
        return
      }

      // Click without dragging: restore gesture-paused playback if user merely tapped after wheeling
      if (allowClickSeek && e && cur && cur.layout.scale > 0) {
        const rect = stage.getBoundingClientRect()
        const localX = e.clientX - rect.left
        if (localX >= cur.layout.gutterWidth) {
          const worldX = (localX - cur.layout.lastTx) / cur.layout.scale
          const targetMeasure = findMeasureAtMusicalX(cur.measureGeoms, worldX)
          if (targetMeasure) {
            const occ = findOccurrenceByLinearM(cur.projection, targetMeasure.mNum)
            if (occ) actions.seekPerfTick(occ.perfTickStart)
          }
        }
      }
      if (shouldResume) resumeAfterGesture()
    }

    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0 || pointerId !== null) return
      const cur = sceneRef.current
      if (!cur || cur.layout.scale <= 0) return
      const rect = stage.getBoundingClientRect()
      if (e.clientX - rect.left < cur.layout.gutterWidth) return

      // Capture displayed position BEFORE stopping coast/wheel so interrupting inertia never snaps backward
      const currentX = getCurrentDisplayedWorldX(cur)
      cancelAnimationsKeepOwnership()

      pointerId = e.pointerId
      rawDownClientX = e.clientX
      startClientX = e.clientX
      startWorldX = currentX
      visualWorldX = currentX
      dragging = false
      syncInteractionState()
      dragVelocityWorldPerSec = 0
      lastDragClientX = e.clientX
      lastDragTimeMs = performance.now()
      try {
        stage.setPointerCapture(e.pointerId)
      } catch {
        // Ignore unsupported capture
      }
    }

    const onPointerMove = (e: PointerEvent) => {
      if (pointerId !== e.pointerId) return
      const cur = sceneRef.current
      if (!cur || cur.layout.scale <= 0) return

      if (!dragging) {
        const rawDelta = e.clientX - rawDownClientX
        if (Math.abs(rawDelta) <= 6) return
        dragging = true
        syncInteractionState()
        // Freeze the scrollbar and scale, but follow framing changes when the width changes.
        const { hostW, hostH, gutterWidth, playheadX, scale, offsetY, svgH } = cur.layout
        cur.dragFrameAnchor = {
          hostW, gutterWidth, playheadX, scale, offsetY, svgH,
          scrollable: svgH > hostH || host.style.overflowY === 'auto',
        }
        // Freeze any pending zoom settle while pointer dragging so gestures stay calm
        clearZoomSettleTimer()
        // Subtract only the 6px deadzone so coalesced fast drags preserve their real movement
        startClientX = rawDownClientX + Math.sign(rawDelta) * 6
        lastDragClientX = startClientX
        lastDragTimeMs = performance.now()
        dragVelocityWorldPerSec = 0
        pauseForGesture()
        stage.classList.add('fm-score-stage--dragging')
      }

      const now = performance.now()
      const dtMs = now - lastDragTimeMs
      if (dtMs > 1) {
        const instVel = -((e.clientX - lastDragClientX) / cur.layout.scale) / (dtMs / 1000)
        dragVelocityWorldPerSec = dragVelocityWorldPerSec * 0.55 + instVel * 0.45
        lastDragClientX = e.clientX
        lastDragTimeMs = now
      }

      const deltaX = e.clientX - startClientX
      const targetX = startWorldX - deltaX / cur.layout.scale
      const bias = deltaX < 0 ? 'latest' : 'earliest'
      renderGestureWorldX(cur, targetX, bias, 140)
    }

    const onPointerUp = (e: PointerEvent) => finalizePointer(e, true, true)
    const onPointerCancel = (e: PointerEvent) => finalizePointer(e, false, false)
    const onLostPointerCapture = (e: PointerEvent) => finalizePointer(e, false, false)

    const onWheel = (e: WheelEvent) => {
      if (dragging) return
      // Never hijack browser pinch-zoom gestures
      if (e.ctrlKey || e.metaKey) return
      const cur = sceneRef.current
      if (!cur || cur.layout.scale <= 0) return

      const unitPx =
        e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? Math.max(100, cur.layout.hostW * 0.5) : 1
      const dx = e.deltaX * unitPx
      const dy = e.deltaY * unitPx

      const isHorizontalIntent = Math.abs(dx) > Math.abs(dy) || e.shiftKey
      if (!isHorizontalIntent) return

      const scrollPx = Math.abs(dx) > Math.abs(dy) ? dx : dy
      if (scrollPx === 0) return

      e.preventDefault()
      clearWheelResumeTimer()

      if (!wheelActive) {
        // Initialize from displayed visual position (preserving continuity when interrupting coast!)
        visualWorldX = getCurrentDisplayedWorldX(cur)
        wheelTargetWorldX = visualWorldX
        coastActive = false
        coastVelocityWorldPerSec = 0
        wheelActive = true
        syncInteractionState()
        pauseForGesture()
      }

      // Stepped mouse wheel uses slightly gentler damping than fine macOS trackpad deltas
      const isStepped = e.deltaMode !== 0 || Math.abs(scrollPx) >= 40
      wheelTauMs = isStepped ? 55 : 32
      wheelTargetWorldX = clampWorldX(cur, wheelTargetWorldX + scrollPx / cur.layout.scale)
      startGestureLoop()
    }

    stage.addEventListener('pointerdown', onPointerDown)
    stage.addEventListener('pointermove', onPointerMove)
    stage.addEventListener('pointerup', onPointerUp)
    stage.addEventListener('pointercancel', onPointerCancel)
    stage.addEventListener('lostpointercapture', onLostPointerCapture)
    host.addEventListener('wheel', onWheel, { passive: false })

    return () => {
      const shouldRestorePlayback = pausedByActiveGesture
      finalizePointer(null, false, false)
      cancelAllGestures()
      gestureControlRef.current.cancel = () => {}
      gestureControlRef.current.getVisualWorldX = () => null
      interactionStateRef.current = 'idle'
      stage.removeEventListener('pointerdown', onPointerDown)
      stage.removeEventListener('pointermove', onPointerMove)
      stage.removeEventListener('pointerup', onPointerUp)
      stage.removeEventListener('pointercancel', onPointerCancel)
      stage.removeEventListener('lostpointercapture', onLostPointerCapture)
      host.removeEventListener('wheel', onWheel)
      // If leaving Scroll view while a gesture had temporarily paused playback, restore playback cleanly
      if (shouldRestorePlayback && !controller.isDeterministic()) {
        void controller.play()
      }
    }
  }, [active, isBroadcast, sceneVersion, actions, controller, applyFrameToDom, clearZoomSettleTimer, renderVisualState])

  const displayError = error === 'SCORE_RENDER_FAILED' ? t('score.renderFailed') : error
  const badgeDigits = Math.max(2, String(Math.max(0, bundle.meter.totalMeasures)).length)

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        className={`fm-playhead-ruler ${loading || displayError ? 'hidden' : ''}`}
      >
        <RulerSectionMarking bundle={bundle} active={active} />
        <div
          ref={playheadBadgeRef}
          aria-hidden="true"
          data-playhead-measure-badge
          style={{
            minWidth: `max(32px, calc(${badgeDigits}ch + 12px))`,
            visibility: 'hidden',
          }}
          className="fm-playhead-badge"
        />
      </div>
      <div
        ref={hostRef}
        title={!isBroadcast ? t('score.scrubHint') : undefined}
        className="fermata-verovio-host relative min-h-0 flex-1 overflow-x-hidden"
        style={{ overflowY: 'hidden' }}
      >
        {loading && (
          <div className="flex h-full items-center justify-center text-sm text-[var(--fm-ink-muted)]">
            <span className="font-serif-editorial tracking-wide">{t('score.engraving')}</span>
          </div>
        )}
        {displayError && (
          <div className="flex h-full items-center justify-center text-sm text-[#9e432e]">
            {displayError}
          </div>
        )}
        <div
          ref={mountRef}
          className={loading || displayError ? 'hidden' : 'block w-full'}
        />
      </div>
    </div>
  )
})
