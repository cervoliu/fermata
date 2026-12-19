import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  AlignmentPoint,
  CommentaryEntry,
  MotifDef,
  PluginProps,
  RenderFrame,
} from '../../core/types'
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
  resolveTargetStaffIndices,
  TimemapTables,
} from './timemapIndex'
import {
  buildCameraKnots,
  CanonicalMeasureMapping,
  createPchipScrollCamera,
  createSmoothScrollCamera,
  findMeasureAtMusicalX,
  MeasureGeom,
  medianFinite,
  RawOnsetPoint,
  ScrollCamera,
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
  ChordNoteIndex,
  engraveContinuousScore,
  extractFallbackStaffLabels,
  isValidCoord,
  measureControlVisualBBox,
  resolveDirCollisions,
} from './verovioToolkit'
import { sha256Text } from '../../core/alignClient'
import {
  buildIdentityFrameLayout,
  computeCenteredOffsetY,
  computePlayheadXForScale,
  createPlacementSolver,
  FrameLayout,
  frameLayoutsDiffer,
  MeasureInkTable,
} from './placementSolver'
import {
  allocateBlockInkProfiles,
  buildCoarseBlockProjections,
  normalizeStaffDependencies,
  stampBlockInkRange,
  stampRefinedStaffInk,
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
  OmittedStaffGap,
  PresentationPlan,
  samplePresentationPlan,
} from './trajectorySampler'
import {
  applyCondensationToMeasure,
  applyCondensationToMotifItem,
  applyCondensationToSystem,
  attachCrossMeasureBarlineTextGaps,
  indexMeasureCondenseBinding,
  indexSystemCondenseBinding,
  MeasureCondenseBinding,
  SystemCondenseBinding,
} from './staffSceneBindings'

const SVG_NS = 'http://www.w3.org/2000/svg'

interface EngravedScore {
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

interface MotifCullItem {
  left: number
  right: number
  staffIdx: number
  el: SVGRectElement
  parent: Node | null
  anchor: Comment | null
  attached: boolean
  appliedVersion: number
}

type InteractionState = 'idle' | 'pointer' | 'drag' | 'wheel' | 'coast'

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

interface WorldScene {
  projection: ContinuousScoreProjection
  sourceMusicXml: string
  checkedTimeline?: PerformanceTimeline
  stageEl: HTMLDivElement
  clipEl: HTMLDivElement
  stripSvg: SVGSVGElement
  worldEl: SVGGElement
  motifLayer: SVGGElement
  playheadLineEl: HTMLDivElement
  gutter: StaffGutterController
  measures: MeasureCullItem[]
  motifItems: MotifCullItem[]
  measureGeoms: MeasureGeom[]
  measureByNum: Map<number, MeasureGeom>
  measureStaffNoteIds: Map<number, string[][]>
  staffGeoms: StaffGeom[]
  inkTable: MeasureInkTable
  inkGeometry: SceneInkGeometry
  rosterHash: string
  systemBinding: SystemCondenseBinding
  condenseLayout: FrameLayout
  condenseVersion: number
  directedPlan: PresentationPlan | null
  passageModelCache: {
    motifs: readonly MotifDef[] | undefined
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
  worldCamera: ScrollCamera
  timemap: TimemapTables
  noteIndex: ChordNoteIndex
  colorMap: Map<string, string>
  activeNoteIds: Set<string>
  lastStateIdx: number
  lastBadgeText: string | null
  lastWorldX: number
  layout: ViewportLayout
  bakedStrip: BakedStripState
}

const PLAYHEAD_BADGE_TOP_PX = 2
const PLAYHEAD_TOP_PAD_PX = 8
const PLAYHEAD_BOTTOM_PAD_PX = 12
const PLAYHEAD_LINE_TOP_PX = 0
const PLAYHEAD_BOTTOM_INSET_PX = 0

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
  musicXml: string
  active: boolean
  onEngraveError?: (failedMusicXml: string, message: string) => void
}

export const ContinuousScoreView: React.FC<ContinuousScoreViewProps> = React.memo(({
  bundle,
  ui,
  musicXml,
  active,
  onEngraveError,
}) => {
  const { controller, actions, surface } = useFermata()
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
  const planAlignment =
    scrollFraming === 'directed'
      ? (activeRecording?.alignment ?? bundle.defaultAlignment.points)
      : null
  const planDurationSec =
    scrollFraming === 'directed'
      ? (activeRecording?.durationSec ?? bundle.defaultAlignment.durationSec)
      : 0
  const planGlobalDelayMs =
    scrollFraming === 'directed'
      ? (activeRecording?.globalDelayMs ?? ui.globalDelayMs ?? 0)
      : 0
  const { t } = useLocale()
  const geometryRevisionRef = useRef(0)
  const tRef = useRef(t)
  tRef.current = t
  const onEngraveErrorRef = useRef(onEngraveError)
  onEngraveErrorRef.current = onEngraveError
  const reactId = useId()
  const instanceId = useMemo(() => reactId.replace(/[^a-zA-Z0-9_-]/g, ''), [reactId])

  const hostRef = useRef<HTMLDivElement | null>(null)
  const mountRef = useRef<HTMLDivElement | null>(null)
  const engravedRef = useRef<EngravedScore | null>(null)
  const engravedProjectionRef = useRef<ContinuousScoreProjection | null>(null)
  const engravedScoreRef = useRef<{
    sourceMusicXml: string
    sourceMeterKey: string
    segmentsKey: string
  } | null>(null)
  const mountedVersionRef = useRef(0)
  const engravedRosterHashRef = useRef('')
  const sceneRef = useRef<WorldScene | null>(null)
  const playheadBadgeRef = useRef<HTMLDivElement | null>(null)
  const engraveGenRef = useRef(0)
  const zoomSettleTimerRef = useRef<number | null>(null)
  const activeRef = useRef(active)
  activeRef.current = active
  const interactionStateRef = useRef<InteractionState>('idle')
  const gestureControlRef = useRef<{
    isInternalSeek: boolean
    cancel: () => void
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
    partStaffMap,
    showMotifOverlay: ui.showMotifOverlay,
    activeMotifId: ui.activeMotifId,
  })
  focusMetaRef.current = {
    commentary: bundle.commentary,
    commentaryLevel: ui.commentaryLevel,
    motifs: bundle.motifs,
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
      const { layout, bakedStrip, stripSvg, measures, motifItems, condenseLayout, condenseVersion } =
        scene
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
        // Virtualize out-of-window measures & motif rects via Comment-anchored DOM detach/attach,
        // stamping the latest vertical condensation layout BEFORE re-inserting detached nodes (M10).
        const stripWorldLeft = bakedStrip.culledWorldLeft
        const stripWorldRight = bakedStrip.culledWorldRight

        syncAnchoredVirtualList(
          measures,
          (m) => m.geom.inkRight >= stripWorldLeft && m.geom.inkLeft <= stripWorldRight,
          (m) => applyCondensationToMeasure(m.binding, condenseLayout, condenseVersion)
        )
        syncAnchoredVirtualList(
          motifItems,
          (item) => item.right >= stripWorldLeft && item.left <= stripWorldRight,
          (item) => applyCondensationToMotifItem(item, condenseLayout, condenseVersion)
        )

        if (forceCull) {
          for (let i = 0; i < measures.length; i++) {
            const m = measures[i]
            if (m.attached && m.binding.appliedVersion !== condenseVersion) {
              applyCondensationToMeasure(m.binding, condenseLayout, condenseVersion)
            }
          }
          for (let i = 0; i < motifItems.length; i++) {
            const item = motifItems[i]
            if (item.attached && item.appliedVersion !== condenseVersion) {
              applyCondensationToMotifItem(item, condenseLayout, condenseVersion)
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
      const { layout, timemap, noteIndex, colorMap, gutter } = scene
      if (layout.hostW <= 0 || layout.scale <= 0) return

      if (deterministic || isCaptureSurface) {
        // Strict canonical deterministic commit order for capture frames:
        // 1. Sample condensation weights & CompactedVerticalLayout
        // 2. Compute CanonicalFrameProjection (scale, svgH, offsetY, scrollTop, playheadX, tx)
        // 3. Update stageEl, stripSvg height/viewBox (4-decimal) & comment-anchored SVG virtualization + bindings
        // 4. Update gutter via scale-aware placement & sync fixed playhead, set host.scrollTop = projection.scrollTop
        clearZoomSettleTimer()
        scene.bakedStrip.initialized = false
        const effectiveTimeSec = timeSec ?? controller.getFrame().timeSec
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

        if (scrollFraming === 'directed' && scene.directedPlan) {
          const sampled = samplePresentationPlan(scene.directedPlan, effectiveTimeSec)
          // Exact reference check preserves 100% history-independent determinism on transition frames
          // while skipping redundant vertical re-application across stationary shot bodies.
          if (sampled.layout !== scene.condenseLayout) {
            scene.condenseVersion += 1
            scene.condenseLayout = sampled.layout
          }
          directedOmissions = sampled.omissions
          const tx = sampled.playheadX - worldX * sampled.scale
          projection = {
            scale: sampled.scale,
            svgH: sampled.svgH,
            offsetY: sampled.offsetY,
            scrollTop: 0,
            playheadX: sampled.playheadX,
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
          const svgH = Math.max(layout.hostH, Math.ceil(fullWorldH * scale + verticalPadPx))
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
        syncAnchoredVirtualList(
          scene.motifItems,
          (item) => item.right >= stripWorldLeft && item.left <= stripWorldRight,
          (item) => applyCondensationToMotifItem(item, condenseLayout, condenseVersion)
        )

        applyCondensationToSystem(scene.systemBinding, condenseLayout, condenseVersion)
        for (let i = 0; i < scene.measures.length; i++) {
          const m = scene.measures[i]
          if (m.attached) {
            applyCondensationToMeasure(m.binding, condenseLayout, condenseVersion)
          }
        }
        for (let i = 0; i < scene.motifItems.length; i++) {
          const item = scene.motifItems[i]
          if (item.attached) {
            applyCondensationToMotifItem(item, condenseLayout, condenseVersion)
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
      } else if (scrollFraming === 'directed' && scene.directedPlan) {
        if (interactionStateRef.current === 'drag') {
          // Freeze scale, vertical framing, and condensation mid-drag so pointer-locked scrubbing stays steady
          const tx = layout.playheadX - worldX * layout.scale
          layout.lastTx = tx
          syncStripWindow(
            scene,
            { scale: layout.scale, tx, offsetY: layout.offsetY, svgH: layout.svgH },
            forceCull
          )
          scene.lastWorldX = worldX
        } else {
          const effectiveTimeSec = timeSec ?? controller.getFrame().timeSec
          let condenseChanged = false
          const sampled = samplePresentationPlan(scene.directedPlan, effectiveTimeSec)
          const directedOmissions = sampled.omissions
          if (frameLayoutsDiffer(sampled.layout, scene.condenseLayout)) {
            scene.condenseVersion += 1
            scene.condenseLayout = sampled.layout
            condenseChanged = true
          }
          const tx = sampled.playheadX - worldX * sampled.scale
          const projection = {
            scale: sampled.scale,
            svgH: sampled.svgH,
            offsetY: sampled.offsetY,
            scrollTop: 0,
            playheadX: sampled.playheadX,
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

          if (svgHChanged) {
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
            for (let i = 0; i < scene.motifItems.length; i++) {
              const item = scene.motifItems[i]
              if (item.attached && item.appliedVersion !== condenseVersion) {
                applyCondensationToMotifItem(item, condenseLayout, condenseVersion)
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
        gutter.updateOmissions(undefined, layout.scale, layout.offsetY, layout.svgH, scene.condenseLayout)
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
          colorMap,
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
        if (nextM === undefined) return
        const passSuffix = formatPassBadge(occ?.passIndex ?? passIndex)
        const nextText = passSuffix ? `${nextM} · ${passSuffix}` : String(nextM)
        if (scene.lastBadgeText !== nextText) {
          scene.lastBadgeText = nextText
          badgeEl.textContent = nextText
        }
      }
    },
    [
      clearZoomSettleTimer,
      controller,
      isCaptureSurface,
      scheduleZoomSettle,
      scrollFraming,
      syncStripWindow,
    ]
  )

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
      const worldX = scene.worldCamera.xAtTick(frame.perfTick)
      renderVisualState(
        worldX,
        frame.perfTick,
        forceHighlightRefresh,
        controller.isDeterministic(),
        forceCull,
        frame.m,
        frame.timeSec,
        frame.passIndex,
        Boolean(frame.isTerminal)
      )
      if (activeRef.current && captureCoordinator && geometryRevisionRef.current > 0) {
        captureCoordinator.reportScoreAck({
          sequence: captureCoordinator.getCurrentSequence(),
          generation: engraveGenRef.current,
          mode: 'scroll',
          tick: frame.perfTick,
          measure: frame.m,
          geometryRevision: geometryRevisionRef.current,
        })
      }
    },
    [bundle.meter, captureCoordinator, clearZoomSettleTimer, controller, musicXml, renderVisualState]
  )

  // Stage 4 helper: Recompute viewport layout (invariant horizontal scale, clip, stripW, playhead, gutter)
  const updateViewportLayout = useCallback(() => {
    const host = hostRef.current
    const scene = sceneRef.current
    if (!host || !scene) return

    const hostW = Math.max(1, Math.floor(host.clientWidth))
    const hostH = Math.max(1, Math.floor(host.clientHeight))
    if (hostW <= 1 || hostH <= 1) return

    const baseGutterW = hostW < 520 ? 84 : hostW < 760 ? 152 : 192
    const gutterWidth =
      hostW < 520 ? baseGutterW : baseGutterW + scene.gutter.extraSignatureWidth
    const scoreAreaW = Math.max(80, hostW - gutterWidth)

    const verticalPadPx = PLAYHEAD_TOP_PAD_PX + PLAYHEAD_BOTTOM_PAD_PX
    const availH = Math.max(1, hostH - verticalPadPx)
    const fullWorldH = Math.max(1, scene.origWorldBottomY - scene.origWorldTopY)
    const safeMedianH = Math.max(1, scene.medianStaffHeight)
    const maxScale = Number((56 / safeMedianH).toFixed(6))
    const fitAllScale = Number(
      (Math.floor(Math.max(0.001, Math.min(maxScale, availH / fullWorldH)) * 1e6) / 1e6).toFixed(6)
    )

    let scale = fitAllScale
    let playheadX = computePlayheadXForScale(gutterWidth, scoreAreaW, scene.openingHeaderUnits, scale)
    let svgH = hostH
    let offsetY = 0

    if (scrollFraming === 'directed' && planAlignment) {
      const focusMeta = focusMetaRef.current
      let passageModel: OccurrencePassageModel
      const cached = scene.passageModelCache
      if (
        cached &&
        cached.motifs === focusMeta.motifs &&
        cached.commentary === focusMeta.commentary &&
        cached.partStaffMap === focusMeta.partStaffMap
      ) {
        if (
          cached.alignment === planAlignment &&
          cached.durationSec === planDurationSec &&
          cached.globalDelayMs === planGlobalDelayMs
        ) {
          passageModel = cached.model
        } else {
          passageModel = rebindPassageModelTiming(
            cached.model,
            planAlignment,
            planDurationSec,
            planGlobalDelayMs
          )
          scene.passageModelCache = {
            ...cached,
            alignment: planAlignment,
            durationSec: planDurationSec,
            globalDelayMs: planGlobalDelayMs,
            model: passageModel,
          }
        }
      } else {
        passageModel = buildOccurrencePassageModel({
          projection: scene.projection,
          staffGeoms: scene.staffGeoms,
          measureGeoms: scene.measureGeoms,
          inkTable: scene.inkTable,
          alignment: planAlignment,
          durationSec: planDurationSec,
          globalDelayMs: planGlobalDelayMs,
          meter: bundle.meter,
          rosterHash: scene.rosterHash,
          partStaffMap: focusMeta.partStaffMap,
          motifs: focusMeta.motifs,
          commentary: focusMeta.commentary,
          soundingStates: scene.timemap.soundingStates,
          noteToStaffIdx: scene.noteToStaffIdx,
        })
        scene.passageModelCache = {
          motifs: focusMeta.motifs,
          commentary: focusMeta.commentary,
          partStaffMap: focusMeta.partStaffMap,
          alignment: planAlignment,
          durationSec: planDurationSec,
          globalDelayMs: planGlobalDelayMs,
          model: passageModel,
        }
      }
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
      })
      for (const diag of directedPlan.diagnostics) {
        console.warn(`[ScoreDirector:${diag.code}] ${diag.message}`)
      }
      const initialSample = samplePresentationPlan(directedPlan, controller.getFrame().timeSec)
      scene.directedPlan = directedPlan
      scene.condenseVersion += 1
      scene.condenseLayout = initialSample.layout
      scale = initialSample.scale
      playheadX = directedPlan.playheadX
      svgH = initialSample.svgH
      offsetY = initialSample.offsetY
      scene.baseScale = scale
      scene.basePlayheadX = playheadX
    } else {
      scene.directedPlan = null
      if (!scene.condenseLayout.isIdentity) {
        scene.condenseVersion += 1
        scene.condenseLayout = buildIdentityFrameLayout(
          scene.staffGeoms.length,
          scene.origWorldTopY,
          scene.origWorldBottomY
        )
      }
      if (overviewStaffPx !== null && Number.isFinite(overviewStaffPx)) {
        const fixedScale = Math.max(0.001, Math.min(maxScale, overviewStaffPx / safeMedianH))
        scale = isCaptureSurface
          ? Math.min(fixedScale, fitAllScale)
          : Number(fixedScale.toFixed(6))
      } else {
        scale = fitAllScale
      }
      playheadX = computePlayheadXForScale(gutterWidth, scoreAreaW, scene.openingHeaderUnits, scale)
      svgH = Math.max(hostH, Math.ceil(fullWorldH * scale + verticalPadPx))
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

    // Apply current condensation layout (e.g. restoring full staves when switching Directed -> Overview)
    applyCondensationToSystem(scene.systemBinding, scene.condenseLayout, scene.condenseVersion)
    for (let i = 0; i < scene.measures.length; i++) {
      const m = scene.measures[i]
      if (m.attached) {
        applyCondensationToMeasure(m.binding, scene.condenseLayout, scene.condenseVersion)
      }
    }
    for (let i = 0; i < scene.motifItems.length; i++) {
      const item = scene.motifItems[i]
      if (item.attached) {
        applyCondensationToMotifItem(item, scene.condenseLayout, scene.condenseVersion)
      }
    }

    // Keep sliding SVG strip safely <= 10,240 device px and bounded forward slack for <3ms re-centers;
    // on the deterministic capture surface, size the strip directly to the visible viewport width.
    const stripW = isCaptureSurface
      ? Math.max(1, Math.round(scoreAreaW))
      : computeStripWidth(scoreAreaW, window.devicePixelRatio || 1)

    const topLineY = PLAYHEAD_LINE_TOP_PX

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

    scene.gutter.updateLayout(
      gutterWidth,
      svgH,
      scale,
      offsetY,
      scene.condenseLayout
    )

    geometryRevisionRef.current += 1
    captureCoordinator?.notifyLayoutInvalidated()

    const gx = gestureControlRef.current.getVisualWorldX()
    if (gx !== null && interactionStateRef.current !== 'idle') {
      const perfTick = scene.worldCamera.tickAtX(gx)
      const occ = findOccurrenceAtPerfTick(scene.projection, perfTick)
      renderVisualState(gx, perfTick, true, false, true, occ?.urtextM, undefined, occ?.passIndex ?? 1)
    } else {
      applyFrameToDom(controller.getFrame(), true, true)
    }
    if (activeRef.current) {
      window.__fermataScoreReady = true
    }
  }, [
    applyFrameToDom,
    bundle.direction,
    bundle.form,
    bundle.meter,
    captureCoordinator,
    clearZoomSettleTimer,
    controller,
    isCaptureSurface,
    overviewStaffPx,
    planAlignment,
    planDurationSec,
    planGlobalDelayMs,
    renderVisualState,
    scrollFraming,
  ])

  // Stage 1: Engrave MusicXML into single continuous Verovio system off the main thread (Web Worker)
  useLayoutEffect(() => {
    if (!active || !musicXml) return
    const { projection } = projectionState
    const prev = engravedScoreRef.current
    if (
      prev &&
      prev.sourceMusicXml === musicXml &&
      prev.sourceMeterKey === sourceMeterKey &&
      prev.segmentsKey === projection?.segmentsKey &&
      engravedRef.current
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
    engravedProjectionRef.current = null
    engravedScoreRef.current = null
    engravedRef.current = null
    sceneRef.current = null
    mountedVersionRef.current = 0
    mountRef.current?.replaceChildren()
    if (!projection) return

    void (async () => {
      try {
        const result = await engraveContinuousScore(projection.musicXml, projection.meter)

        if (!result || cancelled || engraveGenRef.current !== gen) return
        let rosterHash = ''
        if (bundle.direction && typeof crypto !== 'undefined' && crypto.subtle) {
          try {
            const rosterCanonical = extractScoreRosterFromXml(projection.musicXml).canonicalText
            rosterHash = (await sha256Text(rosterCanonical)).slice(0, 16)
          } catch {
            rosterHash = ''
          }
        }
        if (cancelled || engraveGenRef.current !== gen) return
        engravedRef.current = result
        engravedProjectionRef.current = projection
        engravedRosterHashRef.current = rosterHash
        engravedScoreRef.current = { sourceMusicXml: musicXml, sourceMeterKey, segmentsKey: projection.segmentsKey }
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
  }, [active, musicXml, sourceMeterKey, projectionState, clearZoomSettleTimer])

  useEffect(() => {
    if (!active) {
      clearZoomSettleTimer()
    }
  }, [active, clearZoomSettleTimer])

  // Unmount-only teardown so hiding the view preserves the keep-alive SVG & geometry cache
  useEffect(() => {
    return () => {
      clearZoomSettleTimer()
      sceneRef.current = null
      engravedRef.current = null
      engravedScoreRef.current = null
      engravedProjectionRef.current = null
      mountedVersionRef.current = 0
      if (activeRef.current) window.__fermataScoreReady = false
      mountRef.current?.replaceChildren()
    }
  }, [clearZoomSettleTimer])

  // Stage 2: Imperatively mount SVG once while visible & index all invariant world-space geometry
  useEffect(() => {
    if (!active || engraveVersion === 0) return
    const mount = mountRef.current
    const engraved = engravedRef.current
    const projection = engravedProjectionRef.current
    if (!mount || !engraved || !projection) return
    if (mountedVersionRef.current === engraveVersion && sceneRef.current) return

    mount.replaceChildren()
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

    const motifLayer = document.createElementNS(SVG_NS, 'g')
    motifLayer.setAttribute('class', 'fm-motif-layer')
    motifLayer.setAttribute('pointer-events', 'none')
    worldEl.appendChild(motifLayer)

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

    // Resolve g.dir label collisions BEFORE measuring final ink bounds
    resolveDirCollisions(worldEl)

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

    // 2. Measure musical boundaries, ink bounds, and index all notes + shared chords + condensation bindings
    const noteMap = new Map<string, SVGGElement>()
    const noteToChord = new Map<string, SVGGElement>()
    const chordToNoteIds = new Map<SVGGElement, string[]>()
    const noteToStaffIdx = new Map<string, number>()
    const restToStaffIdx = new Map<string, number>()
    const measureStaffNoteIds = new Map<number, string[][]>()
    const measures: MeasureCullItem[] = []
    const measureByNum = new Map<number, MeasureGeom>()
    const canonicalNums: number[] = []
    const stageRoster = extractScoreRosterFromXml(projection.musicXml, staffGeoms)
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
        needFallbackBounds || binding.attachedEls.length > 0 ? mapBBoxForEl(mEl) : null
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
      let staffUpperInkTopY: Float32Array | undefined
      if (binding.topPinnedEls.length > 0 && S > 0) {
        let maxPinH = 0
        let minTop = Number.POSITIVE_INFINITY
        let maxBot = Number.NEGATIVE_INFINITY
        for (const p of binding.topPinnedEls) {
          if (p.origHeight !== undefined && p.origHeight > maxPinH) maxPinH = p.origHeight
          if (p.origTopY !== undefined && p.origTopY < minTop) minTop = p.origTopY
          if (p.origBottomY !== undefined && p.origBottomY > maxBot) maxBot = p.origBottomY
        }
        const unionSpan =
          Number.isFinite(minTop) && Number.isFinite(maxBot) ? Math.max(0, maxBot - minTop) : 0
        inkTable.topPinnedHeight[seq] = Math.ceil(Math.max(maxPinH, unionSpan))
        staffUpperInkTopY = new Float32Array(S)
        for (let s = 0; s < S; s++) staffUpperInkTopY[s] = staffGeoms[s].topY
        binding.staffUpperInkTopY = staffUpperInkTopY
      }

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
        if (staffUpperInkTopY && box.top < staffUpperInkTopY[staffIdx]) {
          staffUpperInkTopY[staffIdx] = box.top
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
        if (staffUpperInkTopY && box.top < staffUpperInkTopY[staffIdx]) {
          staffUpperInkTopY[staffIdx] = box.top
        }
      }
    }

    const { blockTopPad, blockBotPad, blockSpanH } = buildCoarseBlockProjections(
      staffGeoms,
      stageRoster.blocks,
      inkTable
    )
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
    const attackTicks = new Set<number>()
    for (const o of rawOnsets) {
      if (o.hasRealAttack && o.x !== null && Number.isFinite(o.x)) {
        attackTicks.add(o.tick)
      }
    }
    // Zero-phase 0.35-bar Gaussian smoothing constrained by real attack columns keeps scroll
    // velocity silky across synthetic rest/barline gaps while tightly anchoring every notehead
    // (including dense 32nd-note ornaments after long sustains) under the fixed playhead.
    const worldCamera = createSmoothScrollCamera(
      exactCamera,
      0.35 * projection.nominalSmoothingBarTicks,
      {
        attacks: knots.filter((k) => attackTicks.has(k.tick)),
        maxSpacingFraction: 0.15,
      }
    )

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
        ? Math.max(0, worldCamera.xAtTick(0) - measures[0].geom.left)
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
      motifLayer,
      playheadLineEl,
      gutter,
      measures,
      motifItems: [],
      measureGeoms,
      measureByNum,
      measureStaffNoteIds,
      staffGeoms,
      inkTable,
      inkGeometry,
      rosterHash: engravedRosterHashRef.current,
      systemBinding,
      condenseLayout: initialCondenseLayout,
      condenseVersion: 0,
      directedPlan: null,
      passageModelCache: null,
      noteToStaffIdx,
      baseScale: 0.055,
      basePlayheadX: 400,
      medianStaffHeight,
      origWorldTopY,
      origWorldBottomY,
      openingHeaderUnits,
      worldCamera,
      timemap: engraved.timemap,
      noteIndex: { noteMap, noteToChord, chordToNoteIds },
      colorMap: new Map(),
      activeNoteIds: new Set(),
      lastStateIdx: -1,
      lastBadgeText: null,
      lastWorldX: Number.NaN,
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

  // Stage 3: Update motif background bands & note colors purely from cached geometry (no getBBox!)
  useEffect(() => {
    const scene = sceneRef.current
    if (!scene) return

    scene.motifLayer.replaceChildren()
    const nextColorMap = new Map<string, string>()
    const nextMotifItems: MotifCullItem[] = []

    if (ui.showMotifOverlay) {
      const noteOnsetTick = new Map<string, number>()
      for (const anchor of scene.timemap.onsetAnchors) {
        for (const nid of anchor.attackIds) {
          if (!noteOnsetTick.has(nid)) noteOnsetTick.set(nid, anchor.tick)
        }
      }

      for (const mItem of scene.measures) {
        const mGeom = mItem.geom
        const occ = findOccurrenceByLinearM(scene.projection, mGeom.mNum)
        if (!occ) continue
        const perStaffNotes = scene.measureStaffNoteIds.get(mGeom.mNum) ?? []

        for (const motif of bundle.motifs) {
          if (ui.activeMotifId && ui.activeMotifId !== motif.id) continue
          for (const motifOcc of motif.occurrences) {
            if (occ.urtextM < motifOcc.start.m || occ.urtextM > motifOcc.end.m) continue
            const isBoundaryBar = occ.urtextM === motifOcc.start.m || occ.urtextM === motifOcc.end.m
            const projected = isBoundaryBar
              ? projectScoreIntervalToOccurrence(motifOcc.tickStart, motifOcc.tickEnd, occ)
              : null
            if (isBoundaryBar && !projected) continue
            const staffIndices = resolveTargetStaffIndices(motifOcc.target, partStaffMap)
            for (const staffIdx of staffIndices) {
              const sg = scene.staffGeoms[staffIdx]
              if (!sg) continue
              const staffNotes = perStaffNotes[staffIdx] ?? []
              // Render-time guard: never paint a motif band over an all-rest staff measure
              if (staffNotes.length === 0) continue

              const rectLeft = mGeom.left + 12
              const rectW = Math.max(40, mGeom.right - mGeom.left - 24)
              const rect = document.createElementNS(SVG_NS, 'rect')
              rect.setAttribute('x', String(rectLeft))
              rect.setAttribute('y', String(sg.topY - 120))
              rect.setAttribute('width', String(rectW))
              rect.setAttribute('height', String(sg.height + 240))
              rect.setAttribute('rx', '60')
              rect.setAttribute('fill', motif.color)
              rect.setAttribute('fill-opacity', ui.activeMotifId === motif.id ? '0.18' : '0.11')
              // Inline style overrides Verovio's #<verovioId> rect { stroke: currentColor }
              rect.style.stroke = 'none'
              const anchor = document.createComment('')
              scene.motifLayer.appendChild(anchor)
              nextMotifItems.push({
                left: rectLeft,
                right: rectLeft + rectW,
                staffIdx,
                el: rect,
                parent: scene.motifLayer,
                anchor,
                attached: false,
                appliedVersion: -1,
              })

              for (const nid of staffNotes) {
                if (projected) {
                  const nTick = noteOnsetTick.get(nid)
                  if (nTick !== undefined && (nTick < projected.tickStart || nTick >= projected.tickEnd)) {
                    continue
                  }
                }
                if (!nextColorMap.has(nid) || ui.activeMotifId === motif.id) {
                  nextColorMap.set(nid, motif.color)
                }
              }
            }
          }
        }
      }
    }

    scene.motifItems = nextMotifItems
    scene.colorMap = nextColorMap
    applyFrameToDom(controller.getFrame(), true, true)
  }, [
    sceneVersion,
    bundle.motifs,
    partStaffMap,
    ui.showMotifOverlay,
    ui.activeMotifId,
    controller,
    applyFrameToDom,
  ])

  // Recompute viewport layout whenever framing mode or overview focal length changes
  useEffect(() => {
    if (!active || !sceneRef.current) return
    updateViewportLayout()
  }, [active, scrollFraming, overviewStaffPx, updateViewportLayout])

  // Stage 4: Viewport ResizeObserver (suspended while hidden; immediately syncs on re-activation)
  useEffect(() => {
    if (!active) return
    const host = hostRef.current
    if (!host || !sceneRef.current) return

    updateViewportLayout()
    const ro = new ResizeObserver(() => {
      updateViewportLayout()
    })
    ro.observe(host)
    return () => ro.disconnect()
  }, [active, sceneVersion, updateViewportLayout])

  // Stage 5: 60-120fps imperative playback subscription (suspended while hidden)
  useEffect(() => {
    if (!active) return
    return controller.subscribe((frame) => {
      if (gestureControlRef.current.isInternalSeek) return
      gestureControlRef.current.cancel()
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

  const isBroadcast = ui.mode === 'broadcast'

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
      const ks = cur.worldCamera.knots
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
      return cur.worldCamera.xAtTick(controller.getFrame().perfTick)
    }

    const commitAudioSeek = (cur: WorldScene, worldX: number, bias: 'earliest' | 'latest') => {
      const targetPerfTick = cur.worldCamera.tickAtX(worldX, bias)
      gestureControlRef.current.isInternalSeek = true
      try {
        actions.seekPerfTick(targetPerfTick)
      } finally {
        gestureControlRef.current.isInternalSeek = false
      }
      lastAudioSeekMs = performance.now()
    }

    const reconcileWithController = () => {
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
      const perfTick = cur.worldCamera.tickAtX(clamped, bias)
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
    const cancelAllGestures = () => {
      abortPointerOnly()
      clearWheelResumeTimer()
      wheelActive = false
      coastActive = false
      coastVelocityWorldPerSec = 0
      pausedByActiveGesture = false
      syncInteractionState()
      stopGestureLoop()
    }

    gestureControlRef.current.cancel = cancelAllGestures

    const pauseForGesture = () => {
      gestureControlRef.current.isInternalSeek = true
      try {
        controller.pause()
      } finally {
        gestureControlRef.current.isInternalSeek = false
      }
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
            reconcileWithController()
            if (pausedByActiveGesture) {
              clearWheelResumeTimer()
              wheelResumeTimer = window.setTimeout(() => {
                wheelResumeTimer = null
                if (pausedByActiveGesture && !wheelActive && !dragging) {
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
          // Process final pointer-up coordinates so short coalesced drags never drop their end delta
          if (e && allowInertia) {
            const finalDeltaX = e.clientX - startClientX
            const finalTargetX = startWorldX - finalDeltaX / cur.layout.scale
            const finalBias = finalDeltaX < 0 ? 'latest' : 'earliest'
            renderGestureWorldX(cur, finalTargetX, finalBias, null)
          }

          const bias = dragVelocityWorldPerSec >= 0 ? 'latest' : 'earliest'
          const releaseSpeedPx = Math.abs(dragVelocityWorldPerSec) * cur.layout.scale
          const isRecentMove = performance.now() - lastDragTimeMs < 80

          if (allowInertia && !shouldResume && isRecentMove && releaseSpeedPx > 140) {
            coastActive = true
            coastVelocityWorldPerSec = dragVelocityWorldPerSec
            syncInteractionState()
            startGestureLoop()
          } else {
            commitAudioSeek(cur, visualWorldX, bias)
            reconcileWithController()
            if (shouldResume) {
              pausedByActiveGesture = false
              void controller.play()
            }
          }
        } else if (shouldResume) {
          pausedByActiveGesture = false
          void controller.play()
        }
        return
      }

      // Click without dragging: restore gesture-paused playback if user merely tapped after wheeling
      if (allowClickSeek && e && cur && cur.layout.scale > 0) {
        const rect = stage.getBoundingClientRect()
        const localX = e.clientX - rect.left
        if (localX < cur.layout.gutterWidth) return
        const worldX = (localX - cur.layout.lastTx) / cur.layout.scale
        const targetMeasure = findMeasureAtMusicalX(cur.measureGeoms, worldX)
        if (targetMeasure) {
          const resumeAfterClick = pausedByActiveGesture
          pausedByActiveGesture = false
          const occ = findOccurrenceByLinearM(cur.projection, targetMeasure.mNum)
          if (occ) actions.seekPerfTick(occ.perfTickStart)
          if (resumeAfterClick) {
            void controller.play()
          }
        }
      } else if (shouldResume) {
        pausedByActiveGesture = false
        void controller.play()
      }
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
        // Freeze any pending zoom settle while pointer dragging so gestures stay calm
        clearZoomSettleTimer()
        // Subtract only the 6px deadzone so coalesced fast drags preserve their real movement
        startClientX = rawDownClientX + Math.sign(rawDelta) * 6
        lastDragClientX = startClientX
        lastDragTimeMs = performance.now()
        dragVelocityWorldPerSec = 0
        if (controller.getFrame().isPlaying) {
          pausedByActiveGesture = true
          pauseForGesture()
        }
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
      }

      if (controller.getFrame().isPlaying) {
        pausedByActiveGesture = true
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
        aria-hidden="true"
        className={`fm-playhead-ruler ${loading || displayError ? 'hidden' : ''}`}
      >
        <div
          ref={playheadBadgeRef}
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
        className="fermata-verovio-host relative min-h-0 flex-1 overflow-y-auto overflow-x-hidden"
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
