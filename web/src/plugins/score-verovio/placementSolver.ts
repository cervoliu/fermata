import type { StaffGeom } from './staffGutter'
import { FIXED_PLAYHEAD_MAX_DRIFT_PX, type MeasureGeom } from './scrollCamera'
import { findVisibleMeasureRange } from './staffActivity'
import {
  buildCoarseBlockProjections,
  createInkProfileRangeIndex,
  TOP_PINNED_CLEARANCE_WORLD,
  worldXToBinRange,
  type InkProfileRangeIndex,
  type SceneInkGeometry,
} from './staffInkProfiles'

export const DIRECTED_MIN_STAFF_PX = 18
export const DIRECTED_TIER_STAFF_PX = [18, 24, 32] as const
export const DIRECTED_MAX_STAFF_PX = 44
/** Minimum whitespace clearance between adjacent staves' local ink extents (tofucurd 142/720). */
const INK_CLEARANCE_RATIO = 142 / 720
/** Minimum edge-to-edge gap between bare adjacent staves (tofucurd 1296/720 = 1.80 center-to-center => 0.80 edge gap). */
const MIN_BLOCK_GAP_RATIO = 576 / 720
/** Minimum vertical margin above top / below bottom staff edge (tofucurd (530-360)/720 ≈ 0.236). */
const EDGE_BREATHING_RATIO = 170 / 720
/** Vertical ink safety pad above top / below bottom extreme ink (tofucurd 85/720). */
const EDGE_INK_PAD_RATIO = 85 / 720
/** Subtle extra vertical separation between differing orchestral families (tofucurd 110/720). */
const FAMILY_BREAK_GAP_RATIO = 110 / 720
/** Cap for median-based local row-gap regularity floor (tofucurd 1800/720 = 2.5 center-to-center). */
const REGULARITY_FLOOR_CAP_RATIO = 2.5
/** Fraction of median center-to-center separation used as local regularity floor (tofucurd 0.90). */
const REGULARITY_MEDIAN_FACTOR = 0.9
/** Natural inter-row breathing padding when returning spare headroom (tofucurd 240/720). */
const PREFERRED_GAP_PAD_RATIO = 240 / 720
/** Default conservative per-staff natural margin floor (tofucurd 450/720). */
const NATURAL_MARGIN_FLOOR_RATIO = 450 / 720

/**
 * Minimal 9-field per-frame vertical layout consumed identically by SVG bindings,
 * pinned staff gutter, motif highlights, interactive playback, and deterministic capture.
 */
export interface FrameLayout {
  readonly deltaY: Float32Array
  readonly opacity: Float32Array
  readonly visible: Uint8Array
  readonly topAnchorDeltaY: number
  readonly topAnchorStaffIdx?: number
  readonly topAnchorOpacity?: number
  readonly worldTopY: number
  readonly worldBottomY: number
  readonly inkWorldTopY: number
  readonly inkWorldBottomY: number
  readonly isIdentity: boolean
}

export type StaffTopology = 'single' | 'grand' | 'divisi'

export interface RigidBlock {
  readonly id: number
  readonly startStaff: number
  readonly endStaff: number // inclusive
  readonly topology: StaffTopology
  readonly partId: string
  /** Canonical MusicXML StaffRef (`P12` for single/grand, `P12#k` for divisi). */
  readonly canonicalRef: string
}

/**
 * Per-occurrence 2D ink excursion table built in one Stage 2 pass with X-interval spanner stamping.
 * Indexed as `seq * staffCount + staffIdx`.
 */
export interface MeasureInkTable {
  readonly measureCount: number
  readonly staffCount: number
  readonly topPad: Float32Array
  readonly bottomPad: Float32Array
  /** Per-occurrence max vertical extent of top-pinned markings (`data-staff == null || 1`), 0 if none. */
  readonly topPinnedHeight: Float32Array
}

export interface Placement {
  /** Sorted ascending rigid block indices visible in this placement. */
  readonly blocks: readonly number[]
  readonly visibleMask: Uint8Array
  readonly scale: number
  readonly offsetY: number
  readonly svgH: number
  readonly staffPx: number
  readonly layout: FrameLayout
  readonly requiredHeight: number
  readonly worldWindow: readonly [number, number]
  readonly seqRange: readonly [number, number]
  readonly isOverviewIdentity: boolean
}

interface PlacementSolverInput {
  readonly staffGeoms: readonly StaffGeom[]
  readonly blocks: readonly RigidBlock[]
  readonly measureGeoms: readonly MeasureGeom[]
  readonly inkTable: MeasureInkTable
  /** Optional fine horizontal ink profiles, local cross-staff dependencies, and family metadata. */
  readonly inkGeometry?: SceneInkGeometry
  /** Optional per-block orchestral family prefix (`wind`, `brass`, `strings`, ...), overridden by `inkGeometry`. */
  readonly familyByBlock?: readonly (string | null)[]
  readonly medianStaffHeight: number
  readonly origWorldTopY: number
  readonly origWorldBottomY: number
  readonly hostH: number
  readonly topPadPx: number
  readonly bottomPadPx: number
  readonly percussionReserve?: PercussionReserve
  readonly openingHeaderUnits: number
}

/**
 * Room kept for unpitched percussion rows, added to the bottom pad of any placement whose playhead
 * span crosses one of `worldXSpans` (sorted, disjoint world-x spans where percussion sounds).
 * Elsewhere pitched staves may use it.
 */
export interface PercussionReserve {
  readonly bottomPx: number
  readonly worldXSpans: readonly (readonly [number, number])[]
}

/** Vertical room of one placement. */
interface Room {
  readonly topPadPx: number
  readonly bottomPadPx: number
  readonly availH: number
}

interface FitPlacementOptions {
  /** Desired readability size in CSS px (typically 18, 34, or 44). */
  readonly targetStaffPx?: number
  /** Maximum permitted scale (defaults to MAX_STAFF_PX / medianStaffHeight). */
  readonly maxScale?: number
  /** When false (default), returns null if fitted staff height < DIRECTED_MIN_STAFF_PX. */
  readonly allowBelowMin?: boolean
  /** Explicit scale override (used for scale reuse when it fits cleanly). */
  readonly preferredScale?: number
  /** Optional extra horizontal world window unioned into ink checks. */
  readonly extraWorldWindow?: readonly [number, number]
}

interface WindowGapContext {
  readonly worldWindow: readonly [number, number]
  readonly hasActiveDeps: boolean
  readonly blockSpanH: Float64Array
  readonly pairGapWithFamily: (bA: number, bB: number) => number
  readonly topHead: (bFirst: number) => number
  readonly botFoot: (bLast: number) => number
}

export interface PlacementSolver {
  /** The smallest pads (no percussion reserve): every placement stays inside them. */
  readonly topPadPx: number
  readonly bottomPadPx: number
  readonly hostH: number
  readonly availH: number
  /** Room for a placement over `worldWindow` built at `scale` (see `percussionReserve`). */
  readonly roomFor: (worldWindow: readonly [number, number], scale: number) => Room
  readonly leftPx: number
  readonly rightPx: number
  readonly medianStaffHeight: number
  readonly minFocusScale: number
  readonly maxFocusScale: number
  /** Present only when the floor depends on the visible blocks. */
  readonly visibleFloor?: (ids: readonly number[]) => number
  readonly hasDependencies: boolean
  readonly scaleForTier: (tierPx: number) => number
  readonly worldWindowForXSpan: (x0: number, x1: number, scale: number) => readonly [number, number]
  readonly depClose: (
    sortedBlocks: readonly number[],
    worldWindow: readonly [number, number]
  ) => { blocks: number[]; rigidNext: Set<number> }
  /** Strictly monotone hard collision-free world height (no median-regularity inside hard feasibility). */
  readonly hardHeightForWindow: (
    sortedBlocks: readonly number[],
    worldWindow: readonly [number, number]
  ) => number
  /** Test the requested scale subject to the visible-row floor. */
  readonly fitsFixed: (
    sortedBlocks: readonly number[],
    scale: number,
    worldWindow: readonly [number, number]
  ) => boolean
  /** Apply the visible-row floor and reject overflow without downgrading. */
  readonly placeFixed: (
    blockIds: readonly number[],
    scale: number,
    worldWindow: readonly [number, number],
    seqRange?: readonly [number, number]
  ) => Placement | null
  readonly placeFixedAnchored?: (
    blockIds: readonly number[],
    scale: number,
    worldWindow: readonly [number, number],
    anchor: Placement,
    seqRange?: readonly [number, number]
  ) => Placement | null
  readonly topHeadroomForWindow: (bFirst: number, worldWindow: readonly [number, number]) => number
  readonly botFootroomForWindow: (bLast: number, worldWindow: readonly [number, number]) => number
  readonly prepareWindowContext: (worldWindow: readonly [number, number]) => WindowGapContext
  /** Solve a local collision-free directed placement over `[seqStart, seqEnd]`. */
  fit(
    seqStart: number,
    seqEnd: number,
    blockIds: readonly number[],
    options?: FitPlacementOptions
  ): Placement | null
  /** Build an explicit native Verovio identity placement for `intent: 'overview'`. */
  fitOverview(seqStart: number, seqEnd: number): Placement
  /** Fast required world height query over a precomputed seq window. */
  measureBlocksHeight(
    visStartSeq: number,
    visEndSeq: number,
    blockIds: readonly number[]
  ): number
  /** Compute conservative horizontal visible measure range `[visStart, visEnd]` for `[seqStart, seqEnd]` at scale `s`. */
  visibleSeqRangeForScale(seqStart: number, seqEnd: number, scale: number): readonly [number, number]
  /** Compute conservative horizontal world window `[visLeft, visRight]` for `[seqStart, seqEnd]` at scale `s`. */
  visibleWorldBoundsForScale(seqStart: number, seqEnd: number, scale: number): readonly [number, number]
  /** Compute hard collision-safe ink gap between two ordered blocks over a world X interval. */
  measurePairGapForWorldWindow(
    bA: number,
    bB: number,
    worldWindow: readonly [number, number]
  ): number
  /** Compute hard spacing gap including cross-family break increment (matches `computeHardGaps` / `placeFixed`). */
  measurePairGapWithFamilyForWorldWindow(
    bA: number,
    bB: number,
    worldWindow: readonly [number, number]
  ): number
}

const clamp = (v: number, lo: number, hi: number): number => (v <= lo ? lo : v >= hi ? hi : v)

function quantizeScaleFloor(s: number): number {
  return Number((Math.floor(Math.max(0.001, s) * 1e6 + 1e-9) / 1e6).toFixed(6))
}

/**
 * Score-area width the director plans for: the export stage (1920) minus the narrowest gutter (132).
 * Every rendered directed view is at most this wide, so plans never depend on host width, gutter,
 * locale or sidebar.
 */
export const PLAN_VIEW_W = 1920 - 132

/**
 * Playhead offset from the score area's left edge: 30% in, pushed right (up to 45%) when the
 * opening header (clefs, key, meter) at `scale` would otherwise reach under the gutter.
 */
export function playheadOffsetPx(viewW: number, openingHeaderUnits: number, scale: number): number {
  return Math.max(viewW * 0.3, Math.min(viewW * 0.45, Math.max(0, openingHeaderUnits) * scale + 14))
}

/** Largest directed scale; also sizes the playhead offset so the opening header always clears. */
export function directedMaxScale(medianStaffHeight: number): number {
  return quantizeScaleFloor(DIRECTED_MAX_STAFF_PX / Math.max(1, medianStaffHeight))
}

/**
 * Center a layout vertically inside `svgH` while guaranteeing zero clipping of top/bottom ink bounds.
 */
export function computeCenteredOffsetY(
  layout: Pick<FrameLayout, 'worldTopY' | 'worldBottomY' | 'inkWorldTopY' | 'inkWorldBottomY'>,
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

/**
 * Exact native Verovio identity FrameLayout (all staves visible, `deltaY = 0`, `opacity = 1`).
 * Used exclusively by explicit Overview presentation mode and `intent: 'overview'` shots.
 */
export function buildIdentityFrameLayout(
  staffCount: number,
  origWorldTopY: number,
  origWorldBottomY: number
): FrameLayout {
  return {
    deltaY: new Float32Array(staffCount),
    opacity: new Float32Array(staffCount).fill(1),
    visible: new Uint8Array(staffCount).fill(1),
    topAnchorDeltaY: 0,
    topAnchorStaffIdx: staffCount > 0 ? 0 : -1,
    topAnchorOpacity: staffCount > 0 ? 1 : 0,
    worldTopY: origWorldTopY,
    worldBottomY: origWorldBottomY,
    inkWorldTopY: origWorldTopY,
    inkWorldBottomY: origWorldBottomY,
    isIdentity: true,
  }
}

/**
 * Exact DOM-parity dirty check used by interactive playback so interactive rendering and
 * deterministic capture apply identical geometry/opacity mutations.
 */
export function frameLayoutsDiffer(next: FrameLayout, prev: FrameLayout): boolean {
  if (next === prev) return false
  if (next.isIdentity !== prev.isIdentity) return true
  if ((next.topAnchorStaffIdx ?? -1) !== (prev.topAnchorStaffIdx ?? -1)) return true
  if (Math.abs((next.topAnchorOpacity ?? 1) - (prev.topAnchorOpacity ?? 1)) > 1e-4) return true
  if (Math.abs(next.topAnchorDeltaY - prev.topAnchorDeltaY) > 1e-3) return true
  if (
    Math.abs(next.worldTopY - prev.worldTopY) > 1e-3 ||
    Math.abs(next.worldBottomY - prev.worldBottomY) > 1e-3 ||
    Math.abs(next.inkWorldTopY - prev.inkWorldTopY) > 1e-3 ||
    Math.abs(next.inkWorldBottomY - prev.inkWorldBottomY) > 1e-3
  ) {
    return true
  }
  const n = next.deltaY.length
  if (prev.deltaY.length !== n || next.opacity.length !== n || next.visible.length !== n) {
    return true
  }
  for (let s = 0; s < n; s++) {
    if (next.visible[s] !== prev.visible[s]) return true
    if (Math.abs(next.opacity[s] - prev.opacity[s]) > 1e-4) return true
    if (Math.abs(next.deltaY[s] - prev.deltaY[s]) > 1e-3) return true
  }
  return false
}

/**
 * Build a synthetic default MeasureInkTable when DOM measurements are unavailable (e.g. unit tests).
 */
export function buildDefaultMeasureInkTable(
  staffGeoms: readonly StaffGeom[],
  measureCount: number
): MeasureInkTable {
  const staffCount = staffGeoms.length
  const safeM = Math.max(1, measureCount)
  const topPad = new Float32Array(safeM * staffCount)
  const bottomPad = new Float32Array(safeM * staffCount)
  const topPinnedHeight = new Float32Array(safeM)
  for (let s = 0; s < staffCount; s++) {
    const pad = Math.round(Math.max(360, staffGeoms[s].height) * 0.55)
    for (let seq = 0; seq < safeM; seq++) {
      topPad[seq * staffCount + s] = pad
      bottomPad[seq * staffCount + s] = pad
    }
  }
  return { measureCount: safeM, staffCount, topPad, bottomPad, topPinnedHeight }
}

/**
 * Create the single shared Layer 2 local placement solver used by both planning (Layer 3)
 * and final shot compilation (so candidate geometry === rendered geometry).
 */
export function createPlacementSolver(input: PlacementSolverInput): PlacementSolver {
  const {
    staffGeoms,
    blocks,
    measureGeoms,
    inkTable,
    inkGeometry,
    origWorldTopY,
    origWorldBottomY,
    hostH,
    topPadPx,
    bottomPadPx,
    openingHeaderUnits,
  } = input

  const staffCount = staffGeoms.length
  const blockCount = blocks.length
  const measureCount = Math.max(1, inkTable.measureCount)
  const safeMedianH = Math.max(1, input.medianStaffHeight)
  const roomOf = (top: number, bottom: number): Room => ({ topPadPx: top, bottomPadPx: bottom, availH: Math.max(1, hostH - top - bottom) })
  const freeRoom = roomOf(topPadPx, bottomPadPx)
  const reserve = input.percussionReserve
  const reservedRoom = reserve ? roomOf(topPadPx, bottomPadPx + reserve.bottomPx) : freeRoom

  // A downward scale grid cannot enforce a literal lower bound. Leave
  // several ulps for smootherstep overshoot and the final pixel product.
  const scaleForTier = (px: number) => px / safeMedianH * (1 + 32 * Number.EPSILON)
  const minFocusScale = scaleForTier(DIRECTED_MIN_STAFF_PX)
  const maxFocusScale = directedMaxScale(safeMedianH)
  // Tiers refer to a standard staff. Only shorter rows actually in the
  // dependency-closed stack can raise its physical readability floor. A 1-line
  // staff is thin, but its noteheads are standard size, so it never raises it.
  const shortRow = (s: StaffGeom) => s.lineCount > 1 && s.height > 0 && s.height < safeMedianH
  const shortFloors = staffGeoms.some(shortRow)
    ? blocks.map(block => {
        let h = safeMedianH
        for (let s = block.startStaff; s <= block.endStaff; s++) {
          if (shortRow(staffGeoms[s])) h = Math.min(h, staffGeoms[s].height)
        }
        return DIRECTED_MIN_STAFF_PX / h * (1 + 32 * Number.EPSILON)
      })
    : null
  function visibleFloor(ids: readonly number[]) {
    let floor = minFocusScale
    if (shortFloors) for (const b of ids) floor = Math.max(floor, shortFloors[b])
    return floor
  }

  const clearance = Math.round(safeMedianH * INK_CLEARANCE_RATIO)
  const minBlockGap = Math.round(safeMedianH * MIN_BLOCK_GAP_RATIO)
  // A 1-line staff (unpitched percussion) is a thin row: only ink sets its gaps, with no bare-staff
  // floor and no family break, so it costs little more than its own strokes.
  const oneLineBlock = blocks.map((blk) => blk.startStaff === blk.endStaff && staffGeoms[blk.startStaff]?.lineCount === 1)
  const edgeBreath = Math.round(safeMedianH * EDGE_BREATHING_RATIO)
  const edgeInkPad = Math.round(safeMedianH * EDGE_INK_PAD_RATIO)
  const familyBreakGap = Math.round(safeMedianH * FAMILY_BREAK_GAP_RATIO)
  const regularityCap = Math.round(safeMedianH * REGULARITY_FLOOR_CAP_RATIO)
  const preferredGapPad = Math.round(safeMedianH * PREFERRED_GAP_PAD_RATIO)
  const naturalMarginFloor = Math.round(safeMedianH * NATURAL_MARGIN_FLOOR_RATIO)
  const naturalMarginCap = Math.round(safeMedianH * 1.5)

  // Horizontal window around the playhead, in screen px, for the fixed plan view. The camera's
  // drift slack widens it so every measure visible under any camera offset is cleared.
  const playheadOffset = playheadOffsetPx(PLAN_VIEW_W, openingHeaderUnits, maxFocusScale)
  const leftPx = playheadOffset + FIXED_PLAYHEAD_MAX_DRIFT_PX
  const rightPx = PLAN_VIEW_W - playheadOffset + FIXED_PLAYHEAD_MAX_DRIFT_PX

  // Reuse immutable SceneInkGeometry projections when supplied (zero work on resize);
  // otherwise compute coarse per-block projections once for this solver instance.
  const hasFineProfiles = Boolean(
    inkGeometry &&
      inkGeometry.profiles.length === blockCount &&
      inkGeometry.binCount > 0 &&
      inkGeometry.binWidth > 0
  )
  const { blockTopPad, blockBotPad, blockSpanH } =
    inkGeometry && inkGeometry.blockCount === blockCount
      ? inkGeometry
      : buildCoarseBlockProjections(staffGeoms, blocks, inkTable)

  const familyByBlock: readonly (string | null)[] =
    inkGeometry && inkGeometry.familyByBlock.length === blockCount
      ? inkGeometry.familyByBlock
      : input.familyByBlock && input.familyByBlock.length === blockCount
        ? input.familyByBlock
        : []

  const familyGap = (bA: number, bB: number): number => {
    if (familyByBlock.length !== blockCount || oneLineBlock[bA] || oneLineBlock[bB]) return 0
    const fA = familyByBlock[bA]
    const fB = familyByBlock[bB]
    return fA && fB && fA !== fB ? familyBreakGap : 0
  }

  const dependencies = inkGeometry?.dependencies ?? []
  const rangeIndex: InkProfileRangeIndex | null =
    hasFineProfiles && inkGeometry ? createInkProfileRangeIndex(inkGeometry) : null
  const blockPinTopHead =
    inkGeometry?.blockPinTopHead &&
    inkGeometry.blockPinTopHead.length === measureCount * blockCount
      ? inkGeometry.blockPinTopHead
      : null
  const pinnedSeqs: number[] = []
  for (let seq = 0; seq < measureCount; seq++) {
    if ((inkTable.topPinnedHeight[seq] ?? 0) > 0) pinnedSeqs.push(seq)
  }

  // Per-block natural full-score vertical margins (tofucurd `plan['margins']`), used only when
  // spare vertical headroom exists at the chosen scale (`ink_layout.py:73-82`).
  const naturalTopMargin = new Float64Array(blockCount)
  const naturalBotMargin = new Float64Array(blockCount)
  for (let b = 0; b < blockCount; b++) {
    let maxTop = naturalMarginFloor
    let maxBot = naturalMarginFloor
    if (hasFineProfiles && inkGeometry) {
      const prof = inkGeometry.profiles[b]
      for (let k = 0; k < prof.binCount; k++) {
        if (prof.top[k] > maxTop) maxTop = prof.top[k]
        if (prof.bottom[k] > maxBot) maxBot = prof.bottom[k]
      }
    } else {
      for (let seq = 0; seq < measureCount; seq++) {
        const idx = seq * blockCount + b
        if (blockTopPad[idx] > maxTop) maxTop = blockTopPad[idx]
        if (blockBotPad[idx] > maxBot) maxBot = blockBotPad[idx]
      }
    }
    naturalTopMargin[b] = Math.min(naturalMarginCap, maxTop)
    naturalBotMargin[b] = Math.min(naturalMarginCap, maxBot)
  }

  const nativeGapBetweenBlocks = (bA: number, bB: number): number => {
    const blkA = blocks[bA]
    const blkB = blocks[bB]
    if (!blkA || !blkB) return minBlockGap
    const botA = staffGeoms[blkA.endStaff]?.bottomY ?? 0
    const topB = staffGeoms[blkB.startStaff]?.topY ?? 0
    // Preserve exact native Verovio separation inside rigid cross-staff dependency spans
    return Math.max(0, topB - botA)
  }

  /**
   * Local cross-staff dependency closure over `worldWindow`:
   * pulls in spanned blocks only when an active cross-staff engraving dependency intersects the
   * horizontal viewport, and marks adjacent pairs inside each dependency span as rigid native gaps.
   */
  const expandDependenciesForWindow = (
    sortedBlocks: readonly number[],
    worldWindow: readonly [number, number] | null
  ): { blocks: number[]; rigidNext: Set<number> } => {
    const rigidNext = new Set<number>()
    if (dependencies.length === 0 || !worldWindow || worldWindow[1] <= worldWindow[0]) {
      return { blocks: [...sortedBlocks], rigidNext }
    }
    const [wLeft, wRight] = worldWindow
    const activeDeps = dependencies.filter((d) => d.xRight >= wLeft && d.xLeft <= wRight)
    if (activeDeps.length === 0) {
      return { blocks: [...sortedBlocks], rigidNext }
    }

    const set = new Set<number>(sortedBlocks)
    let changed = true
    while (changed) {
      changed = false
      for (const dep of activeDeps) {
        let touches = false
        for (let b = dep.firstBlock; b <= dep.lastBlock; b++) {
          if (set.has(b)) {
            touches = true
            break
          }
        }
        if (touches) {
          for (let b = dep.firstBlock; b <= dep.lastBlock; b++) {
            if (b >= 0 && b < blockCount && !set.has(b)) {
              set.add(b)
              changed = true
            }
            if (b < dep.lastBlock) rigidNext.add(b)
          }
        }
      }
    }
    return {
      blocks: Array.from(set).sort((a, b) => a - b),
      rigidNext,
    }
  }

  const visibleWorldWindowForScale = (
    seqStart: number,
    seqEnd: number,
    scale: number,
    extraWorldWindow?: readonly [number, number]
  ): { visStart: number; visEnd: number; worldWindow: readonly [number, number] } => {
    const clampedStart = clamp(seqStart, 0, measureCount - 1)
    const clampedEnd = clamp(Math.max(clampedStart, seqEnd), 0, measureCount - 1)
    if (measureGeoms.length === 0) {
      return {
        visStart: Math.max(0, clampedStart - 1),
        visEnd: Math.min(measureCount - 1, clampedEnd + 3),
        worldWindow: extraWorldWindow ?? [0, 0],
      }
    }
    const safeScale = Math.max(0.001, scale)
    const xStart = measureGeoms[clamp(clampedStart, 0, measureGeoms.length - 1)].left
    const xEnd = measureGeoms[clamp(clampedEnd, 0, measureGeoms.length - 1)].right
    let visLeft = xStart - leftPx / safeScale
    let visRight = xEnd + rightPx / safeScale
    if (extraWorldWindow && extraWorldWindow[1] > extraWorldWindow[0]) {
      if (extraWorldWindow[0] < visLeft) visLeft = extraWorldWindow[0]
      if (extraWorldWindow[1] > visRight) visRight = extraWorldWindow[1]
    }
    const range = findVisibleMeasureRange(measureGeoms, visLeft, visRight)
    const visStart = clamp(Math.min(clampedStart, range.first), 0, measureCount - 1)
    const visEnd = clamp(Math.max(clampedEnd, range.last), visStart, measureCount - 1)
    return { visStart, visEnd, worldWindow: [visLeft, visRight] }
  }

  const visibleSeqRangeForScale = (
    seqStart: number,
    seqEnd: number,
    scale: number
  ): readonly [number, number] => {
    const { visStart, visEnd } = visibleWorldWindowForScale(seqStart, seqEnd, scale)
    return [visStart, visEnd]
  }

  const visibleWorldBoundsForScale = (
    seqStart: number,
    seqEnd: number,
    scale: number
  ): readonly [number, number] => {
    return visibleWorldWindowForScale(seqStart, seqEnd, scale).worldWindow
  }

  const worldWindowForSeqRange = (w0: number, w1: number): readonly [number, number] | null => {
    if (measureGeoms.length === 0) return null
    const lo = clamp(w0, 0, measureGeoms.length - 1)
    const hi = clamp(w1, lo, measureGeoms.length - 1)
    return [measureGeoms[lo].left, measureGeoms[hi].right]
  }

  // Matching-X horizontal-profile pair clearance via 3-level dense super-chunk index (zero string/Map GC);
  // otherwise conservative 2-bar sliding window over MeasureInkTable.
  const computePairGap = (
    bA: number,
    bB: number,
    w0: number,
    w1: number,
    worldWindow?: readonly [number, number] | null
  ): number => {
    if (rangeIndex && inkGeometry) {
      const win = worldWindow ?? worldWindowForSeqRange(w0, w1)
      if (win && win[1] > win[0]) {
        const [binLo, binHi] = worldXToBinRange(
          inkGeometry.xOrigin,
          inkGeometry.binWidth,
          inkGeometry.binCount,
          win[0],
          win[1]
        )
        return rangeIndex.queryPairGap(bA, bB, binLo, binHi, oneLineBlock[bA] || oneLineBlock[bB] ? 0 : minBlockGap, clearance)
      }
    }

    let maxSum = 0
    for (let seq = w0; seq <= w1; seq++) {
      const idx0 = seq * blockCount
      let botA = blockBotPad[idx0 + bA]
      let topB = blockTopPad[idx0 + bB]
      if (seq < w1) {
        const idx1 = (seq + 1) * blockCount
        const botA1 = blockBotPad[idx1 + bA]
        const topB1 = blockTopPad[idx1 + bB]
        if (botA1 > botA) botA = botA1
        if (topB1 > topB) topB = topB1
      }
      const sum = botA + topB
      if (sum > maxSum) maxSum = sum
    }
    return Math.max(oneLineBlock[bA] || oneLineBlock[bB] ? 0 : minBlockGap, maxSum + clearance)
  }

  const measurePairGapForWorldWindow = (
    bA: number,
    bB: number,
    worldWindow: readonly [number, number]
  ): number => {
    const range =
      measureGeoms.length > 0
        ? findVisibleMeasureRange(measureGeoms, worldWindow[0], worldWindow[1])
        : { first: 0, last: measureCount - 1 }
    const w0 = clamp(range.first, 0, measureCount - 1)
    const w1 = clamp(Math.max(w0, range.last), 0, measureCount - 1)
    return computePairGap(bA, bB, w0, w1, worldWindow)
  }

  const measurePairGapWithFamilyForWorldWindow = (
    bA: number,
    bB: number,
    worldWindow: readonly [number, number]
  ): number => measurePairGapForWorldWindow(bA, bB, worldWindow) + familyGap(bA, bB)

  // Local top/bottom headroom matching tofucurd `max(530, maxInk + 85)` plus top-pinned safety.
  const computeTopHeadroom = (
    bFirst: number,
    w0: number,
    w1: number,
    worldWindow?: readonly [number, number] | null
  ): number => {
    let maxTop = edgeBreath
    if (rangeIndex && inkGeometry) {
      const win = worldWindow ?? worldWindowForSeqRange(w0, w1)
      if (win && win[1] > win[0]) {
        const [binLo, binHi] = worldXToBinRange(
          inkGeometry.xOrigin,
          inkGeometry.binWidth,
          inkGeometry.binCount,
          win[0],
          win[1]
        )
        const profileTop = Math.ceil(rangeIndex.queryMaxTop(bFirst, binLo, binHi)) + edgeInkPad
        if (profileTop > maxTop) maxTop = profileTop
      }
      if (pinnedSeqs.length > 0) {
        for (let i = 0; i < pinnedSeqs.length; i++) {
          const seq = pinnedSeqs[i]
          if (seq < w0) continue
          if (seq > w1) break
          const pinHead = blockPinTopHead ? blockPinTopHead[seq * blockCount + bFirst] : 0
          const need =
            pinHead > 0
              ? pinHead + edgeInkPad
              : blockTopPad[seq * blockCount + bFirst] +
                edgeInkPad +
                inkTable.topPinnedHeight[seq] +
                TOP_PINNED_CLEARANCE_WORLD
          if (need > maxTop) maxTop = need
        }
      }
      return maxTop
    }
    for (let seq = w0; seq <= w1; seq++) {
      const pinHead = blockPinTopHead ? blockPinTopHead[seq * blockCount + bFirst] : 0
      const pinH = inkTable.topPinnedHeight[seq] ?? 0
      const need =
        pinHead > 0
          ? pinHead + edgeInkPad
          : blockTopPad[seq * blockCount + bFirst] +
            edgeInkPad +
            (pinH > 0 ? pinH + TOP_PINNED_CLEARANCE_WORLD : 0)
      if (need > maxTop) maxTop = need
    }
    return maxTop
  }

  const computeBotFootroom = (
    bLast: number,
    w0: number,
    w1: number,
    worldWindow?: readonly [number, number] | null
  ): number => {
    let maxBot = edgeBreath
    if (rangeIndex && inkGeometry) {
      const win = worldWindow ?? worldWindowForSeqRange(w0, w1)
      if (win && win[1] > win[0]) {
        const [binLo, binHi] = worldXToBinRange(
          inkGeometry.xOrigin,
          inkGeometry.binWidth,
          inkGeometry.binCount,
          win[0],
          win[1]
        )
        const profileBot = Math.ceil(rangeIndex.queryMaxBottom(bLast, binLo, binHi))
        return Math.max(edgeBreath, profileBot + edgeInkPad)
      }
    }
    for (let seq = w0; seq <= w1; seq++) {
      const botInk = blockBotPad[seq * blockCount + bLast] + edgeInkPad
      if (botInk > maxBot) maxBot = botInk
    }
    return maxBot
  }

  interface VerticalStackSolution {
    readonly resolvedBlocks: readonly number[]
    readonly requiredHeight: number
    readonly gaps: readonly number[]
    readonly rigidGapFlags: readonly boolean[]
    readonly topHead: number
    readonly botFoot: number
    readonly deltaY: Float32Array
    readonly worldTopY: number
    readonly worldBottomY: number
    readonly topAnchorDeltaY: number
  }

  const buildStackFromGaps = (
    resolvedBlocks: readonly number[],
    gaps: readonly number[],
    rigidGapFlags: readonly boolean[],
    topHead: number,
    botFoot: number
  ): VerticalStackSolution => {
    const deltaY = new Float32Array(staffCount)
    if (resolvedBlocks.length === 0 || staffCount === 0) {
      return {
        resolvedBlocks,
        requiredHeight: Math.max(1, origWorldBottomY - origWorldTopY),
        gaps,
        rigidGapFlags,
        topHead: 0,
        botFoot: 0,
        deltaY,
        worldTopY: origWorldTopY,
        worldBottomY: origWorldBottomY,
        topAnchorDeltaY: 0,
      }
    }

    const topOrigin = staffGeoms[0].topY
    const visIndices: number[] = []
    const visCenters: number[] = []

    let cursorY = topOrigin
    for (let i = 0; i < resolvedBlocks.length; i++) {
      const bIdx = resolvedBlocks[i]
      const blk = blocks[bIdx]
      const origTop = staffGeoms[blk.startStaff].topY
      const bDelta = cursorY - origTop
      for (let s = blk.startStaff; s <= blk.endStaff; s++) {
        deltaY[s] = bDelta
        visIndices.push(s)
        visCenters.push(staffGeoms[s].centerY + bDelta)
      }
      cursorY += blockSpanH[bIdx]
      if (i < resolvedBlocks.length - 1) {
        cursorY += gaps[i]
      }
    }

    // Interpolate hidden staves' centers linearly between neighboring visible staves (tofucurd `np.interp`).
    const visibleMask = new Uint8Array(staffCount)
    for (const s of visIndices) visibleMask[s] = 1
    let vi = 0
    for (let s = 0; s < staffCount; s++) {
      if (visibleMask[s]) {
        while (vi + 1 < visIndices.length && visIndices[vi] < s) vi++
        continue
      }
      let targetCenter: number
      if (s < visIndices[0]) {
        targetCenter = visCenters[0]
      } else if (s > visIndices[visIndices.length - 1]) {
        targetCenter = visCenters[visCenters.length - 1]
      } else {
        while (vi + 1 < visIndices.length && visIndices[vi + 1] < s) vi++
        const s0 = visIndices[vi]
        const s1 = visIndices[vi + 1]
        const frac = (s - s0) / Math.max(1, s1 - s0)
        targetCenter = visCenters[vi] + (visCenters[vi + 1] - visCenters[vi]) * frac
      }
      deltaY[s] = targetCenter - staffGeoms[s].centerY
    }

    const worldTopY = topOrigin - topHead
    const worldBottomY = cursorY + botFoot
    const requiredHeight = Math.max(1, worldBottomY - worldTopY)
    const topAnchorDeltaY = topOrigin - staffGeoms[0].topY

    return {
      resolvedBlocks,
      requiredHeight,
      gaps,
      rigidGapFlags,
      topHead,
      botFoot,
      deltaY,
      worldTopY,
      worldBottomY,
      topAnchorDeltaY,
    }
  }

  /**
   * Strictly monotone hard collision-free row spacing (ADR-5):
   *   1. Matching-X ink clearance (`gap = max_x(bot[i] + top[i+1]) + 142/720`) with `1296/720` center floor
   *   2. Family break separation (`+ 110/720` between differing orchestral families)
   *   3. Rigid cross-staff dependency spans floor native spacing at `max(nativeGap, inkGap + familyExtra)`
   *      so hard feasibility is strictly monotone under BOTH subset addition AND window expansion.
   *   (Aesthetic `REGULARITY_MEDIAN_FACTOR` is applied strictly inside `expandSpareHeadroom` after scale lock.)
   */
  const computeHardGaps = (
    resolvedBlocks: readonly number[],
    rigidNext: ReadonlySet<number>,
    w0: number,
    w1: number,
    worldWindow: readonly [number, number] | null
  ): { gaps: number[]; rigidGapFlags: boolean[] } => {
    const nGaps = Math.max(0, resolvedBlocks.length - 1)
    const gaps = new Array<number>(nGaps)
    const rigidGapFlags = new Array<boolean>(nGaps)

    for (let i = 0; i < nGaps; i++) {
      const bA = resolvedBlocks[i]
      const bB = resolvedBlocks[i + 1]
      const isRigid = bB === bA + 1 && rigidNext.has(bA)
      rigidGapFlags[i] = isRigid
      const edgeGap = computePairGap(bA, bB, w0, w1, worldWindow)
      const extra = familyGap(bA, bB)
      const inkGap = edgeGap + extra
      gaps[i] = isRigid ? Math.max(nativeGapBetweenBlocks(bA, bB), inkGap) : inkGap
    }

    return { gaps, rigidGapFlags }
  }

  const solveHardVerticalStack = (
    sortedBlocks: readonly number[],
    w0: number,
    w1: number,
    worldWindow: readonly [number, number] | null
  ): VerticalStackSolution => {
    const { blocks: resolvedBlocks, rigidNext } = expandDependenciesForWindow(
      sortedBlocks,
      worldWindow
    )
    if (resolvedBlocks.length === 0 || staffCount === 0) {
      return buildStackFromGaps([], [], [], 0, 0)
    }

    const topHead = computeTopHeadroom(resolvedBlocks[0], w0, w1, worldWindow)
    const botFoot = computeBotFootroom(resolvedBlocks[resolvedBlocks.length - 1], w0, w1, worldWindow)
    const { gaps, rigidGapFlags } = computeHardGaps(resolvedBlocks, rigidNext, w0, w1, worldWindow)

    return buildStackFromGaps(resolvedBlocks, gaps, rigidGapFlags, topHead, botFoot)
  }

  /**
   * Return unused vertical room proportionally after scale is locked (never altering hard feasibility):
   *   Pass 1: Aesthetic local regularity floor (`min(1800/720, median(sep) * 0.90)`) from spare headroom only.
   *   Pass 2: Remaining spare headroom distributed toward natural full-score breathing margins (`ink_layout.py:73-82`).
   */
  const expandSpareHeadroom = (
    stack: VerticalStackSolution,
    scale: number,
    room: Room
  ): VerticalStackSolution => {
    const rBlocks = stack.resolvedBlocks
    if (rBlocks.length === 0) return stack
    const maxWorldH = room.availH / Math.max(1e-6, scale)
    let rem = maxWorldH - stack.requiredHeight
    if (rem <= 1) return stack

    const nGaps = stack.gaps.length
    const rigidFlags = stack.rigidGapFlags
    const curGaps = [...stack.gaps]
    let curTop = stack.topHead
    let curBot = stack.botFoot

    // Pass 1: Aesthetic regularity floor strictly out of spare headroom
    if (rem > 1 && nGaps >= 2) {
      const seps: number[] = []
      for (let i = 0; i < nGaps; i++) {
        if (rigidFlags[i]) continue
        const bA = rBlocks[i], bB = rBlocks[i + 1]
        seps.push(curGaps[i] + 0.5 * (blockSpanH[bA] + blockSpanH[bB]))
      }
      if (seps.length >= 2) {
        seps.sort((a, b) => a - b)
        const mid = seps.length >>> 1
        const med = seps.length % 2 === 1 ? seps[mid] : 0.5 * (seps[mid - 1] + seps[mid])
        const floorCenter = Math.min(regularityCap, med * REGULARITY_MEDIAN_FACTOR)
        const regWants = new Float64Array(nGaps)
        let regSum = 0
        for (let i = 0; i < nGaps; i++) {
          if (rigidFlags[i]) continue
          const bA = rBlocks[i], bB = rBlocks[i + 1]
          const target = Math.max(0, floorCenter - 0.5 * (blockSpanH[bA] + blockSpanH[bB]))
          const w = Math.max(0, target - curGaps[i])
          regWants[i] = w
          regSum += w
        }
        if (regSum > 1e-6) {
          const frac = Math.min(1, rem / regSum)
          for (let i = 0; i < nGaps; i++) curGaps[i] += regWants[i] * frac
          rem = Math.max(0, rem - regSum * frac)
        }
      }
    }

    // Pass 2: Distribute remaining spare headroom toward natural inter-staff gaps
    // (top/bottom margins are already centered symmetrically by `buildPlacementFromStack`,
    // so dedicating Pass 2 to inter-staff gaps maximizes hold stability across measures).
    if (rem > 1 && nGaps > 0) {
      const padGaps = new Float64Array(nGaps)
      let padSum = 0
      for (let i = 0; i < nGaps; i++) {
        if (rigidFlags[i]) continue
        const bA = rBlocks[i]
        const bB = rBlocks[i + 1]
        const extra = familyGap(bA, bB)
        const preferredGap = naturalBotMargin[bA] + preferredGapPad + naturalTopMargin[bB] + extra
        const p = Math.max(0, preferredGap - curGaps[i])
        padGaps[i] = p
        padSum += p
      }
      if (padSum > 1e-6) {
        const ratio = Math.min(1, rem / padSum)
        for (let i = 0; i < nGaps; i++) curGaps[i] += padGaps[i] * ratio
      }
    }

    return buildStackFromGaps(rBlocks, curGaps, rigidFlags, curTop, curBot)
  }

  const seqBoundsForWorldWindow = (worldWindow: readonly [number, number]): readonly [number, number] => {
    if (measureGeoms.length === 0) return [0, measureCount - 1]
    const rg = findVisibleMeasureRange(measureGeoms, worldWindow[0], worldWindow[1])
    const w0 = clamp(rg.first, 0, measureCount - 1)
    const w1 = clamp(Math.max(w0, rg.last), 0, measureCount - 1)
    return [w0, w1]
  }

  const worldWindowForXSpan = (x0: number, x1: number, scale: number): readonly [number, number] => {
    const s = Math.max(0.001, scale)
    return [x0 - leftPx / s, x1 + rightPx / s]
  }

  const roomFor = (worldWindow: readonly [number, number], scale: number): Room => {
    const spans = reserve?.worldXSpans
    if (!spans?.length) return freeRoom
    // Invert `worldWindowForXSpan` to the playhead span, then find the first percussion span ending in it.
    const s = Math.max(0.001, scale)
    const x0 = worldWindow[0] + leftPx / s
    const x1 = worldWindow[1] - rightPx / s
    let lo = 0, hi = spans.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (spans[mid][1] < x0) lo = mid + 1
      else hi = mid
    }
    return lo < spans.length && spans[lo][0] <= x1 ? reservedRoom : freeRoom
  }

  const hardHeightForWindow = (
    sortedBlocks: readonly number[],
    worldWindow: readonly [number, number]
  ): number => {
    const n = sortedBlocks.length
    if (n === 0) return 0
    const [w0, w1] =
      pinnedSeqs.length > 0 || !rangeIndex ? seqBoundsForWorldWindow(worldWindow) : [0, 0]
    if (dependencies.length === 0) {
      let total =
        computeTopHeadroom(sortedBlocks[0], w0, w1, worldWindow) +
        computeBotFootroom(sortedBlocks[n - 1], w0, w1, worldWindow)
      for (let i = 0; i < n; i++) {
        const bA = sortedBlocks[i]
        total += blockSpanH[bA]
        if (i + 1 < n) {
          const bB = sortedBlocks[i + 1]
          total += computePairGap(bA, bB, w0, w1, worldWindow) + familyGap(bA, bB)
        }
      }
      return Math.max(1, total)
    }
    const { blocks: resolved, rigidNext } = expandDependenciesForWindow(sortedBlocks, worldWindow)
    if (resolved.length === 0) return 0
    const { gaps } = computeHardGaps(resolved, rigidNext, w0, w1, worldWindow)
    let total =
      computeTopHeadroom(resolved[0], w0, w1, worldWindow) +
      computeBotFootroom(resolved[resolved.length - 1], w0, w1, worldWindow)
    for (let i = 0; i < resolved.length; i++) {
      total += blockSpanH[resolved[i]]
      if (i < gaps.length) total += gaps[i]
    }
    return Math.max(1, total)
  }

  const fitsFixed = (
    sortedBlocks: readonly number[],
    scale: number,
    worldWindow: readonly [number, number]
  ): boolean => {
    if (sortedBlocks.length === 0) return false
    const room = roomFor(worldWindow, scale)
    if (shortFloors) {
      const ids = dependencies.length ? expandDependenciesForWindow(sortedBlocks, worldWindow).blocks : sortedBlocks
      scale = Math.max(scale, visibleFloor(ids))
    }
    return hardHeightForWindow(sortedBlocks, worldWindow) * scale <= room.availH + 1e-6
  }

  const buildPlacementFromStack = (
    finalStack: VerticalStackSolution,
    scale: number,
    room: Room,
    worldWindow: readonly [number, number],
    seqRange: readonly [number, number]
  ): Placement => {
    const finalBlocks = finalStack.resolvedBlocks
    const visibleMask = new Uint8Array(staffCount)
    const opacity = new Float32Array(staffCount)
    const visible = new Uint8Array(staffCount)
    for (const bIdx of finalBlocks) {
      const blk = blocks[bIdx]
      for (let s = blk.startStaff; s <= blk.endStaff; s++) {
        visibleMask[s] = 1
        opacity[s] = 1
        visible[s] = 1
      }
    }
    const topStaffIdx = finalBlocks.length > 0 ? blocks[finalBlocks[0]].startStaff : -1
    const layout: FrameLayout = {
      deltaY: finalStack.deltaY,
      opacity,
      visible,
      topAnchorDeltaY: finalStack.topAnchorDeltaY,
      topAnchorStaffIdx: topStaffIdx,
      topAnchorOpacity: topStaffIdx >= 0 ? 1 : 0,
      worldTopY: finalStack.worldTopY,
      worldBottomY: finalStack.worldBottomY,
      inkWorldTopY: finalStack.worldTopY,
      inkWorldBottomY: finalStack.worldBottomY,
      isIdentity: false,
    }
    const offsetY = computeCenteredOffsetY(layout, scale, hostH, room.topPadPx, room.bottomPadPx)
    return {
      blocks: finalBlocks,
      visibleMask,
      scale,
      offsetY,
      svgH: hostH,
      staffPx: scale * safeMedianH,
      layout,
      requiredHeight: finalStack.requiredHeight,
      worldWindow,
      seqRange,
      isOverviewIdentity: false,
    }
  }

  // Both the per-measure table and the X-indexed ink and dependency
  // queries must cover the full range advertised by the placement.
  function fixedWindow(world: readonly [number, number], seq?: readonly [number, number]) {
    const [first, last] = seqBoundsForWorldWindow(world)
    const w0 = seq ? clamp(Math.min(first, seq[0]), 0, measureCount - 1) : first
    const w1 = seq ? clamp(Math.max(last, seq[1]), w0, measureCount - 1) : last
    const span = seq && worldWindowForSeqRange(w0, w1)
    const window = span ? [Math.min(world[0], span[0]), Math.max(world[1], span[1])] as const : world
    if (span) {
      // Inclusive X bounds also cover measures touching the expanded endpoints.
      const [left, right] = seqBoundsForWorldWindow(window)
      return { w0: Math.min(w0, left), w1: Math.max(w1, right), window }
    }
    return { w0, w1, window }
  }

  const placeFixed = (
    blockIds: readonly number[],
    scale: number,
    worldWindow: readonly [number, number],
    seqRange?: readonly [number, number]
  ): Placement | null => {
    if (blockIds.length === 0 || staffCount === 0 || scale <= 0) return null
    const sorted = Array.from(new Set(blockIds))
      .filter((b) => b >= 0 && b < blockCount)
      .sort((a, b) => a - b)
    if (sorted.length === 0) return null
    const room = roomFor(worldWindow, scale)
    const { w0, w1, window } = fixedWindow(worldWindow, seqRange)
    worldWindow = window
    const hardStack = solveHardVerticalStack(sorted, w0, w1, worldWindow)
    if (shortFloors) scale = Math.max(scale, visibleFloor(hardStack.resolvedBlocks))
    if (hardStack.requiredHeight * scale > room.availH + 1e-6) return null
    const finalStack = expandSpareHeadroom(hardStack, scale, room)
    return buildPlacementFromStack(finalStack, scale, room, worldWindow, [w0, w1])
  }

  // Subtract the hard stack prefix from each block top. Feasibility
  // reduces to nondecreasing slack, constant across every rigid chain.
  // Keep the old offset and copy the exact Float32 translations of survivors.
  const placeFixedAnchored: NonNullable<PlacementSolver['placeFixedAnchored']> = (
    blockIds, scale, worldWindow, anchor, seqRange
  ) => {
    if (scale <= 0 || !blockIds.length) return null
    const sorted = [...new Set(blockIds)].sort((a,b) => a-b)
    if (sorted[0] < 0 || sorted[sorted.length-1] >= blockCount) return null
    const room = roomFor(worldWindow, scale)
    const { w0, w1, window } = fixedWindow(worldWindow, seqRange)
    worldWindow = window
    const { blocks: ids, rigidNext } = expandDependenciesForWindow(sorted, worldWindow)
    if (shortFloors) scale = Math.max(scale, visibleFloor(ids))
    if (scale !== anchor.scale) return null
    const { gaps, rigidGapFlags } = computeHardGaps(ids, rigidNext, w0, w1, worldWindow)
    const topHead = computeTopHeadroom(ids[0], w0, w1, worldWindow)
    const botFoot = computeBotFootroom(ids[ids.length-1], w0, w1, worldWindow)
    const prefix = new Float64Array(ids.length)
    const chain = new Int32Array(ids.length)
    const slack: number[] = []
    let cursor = (room.topPadPx - anchor.offsetY) / scale + topHead
    let group = 0, found = false
    const tolerance = .001 / scale
    for (let i = 0; i < ids.length; i++) {
      const b = ids[i], staff = blocks[b].startStaff
      prefix[i] = cursor
      if (i && !rigidGapFlags[i-1]) group++
      chain[i] = group
      if (anchor.visibleMask[staff]) {
        const fixed = staffGeoms[staff].topY + anchor.layout.deltaY[staff] - cursor
        if (slack[group] !== undefined && Math.abs(fixed - slack[group]) > tolerance) return null
        slack[group] = fixed
        found = true
      }
      cursor += blockSpanH[b] + (gaps[i] ?? 0)
    }
    if (!found) return null
    const spare = (hostH - room.bottomPadPx - anchor.offsetY) / scale - botFoot - cursor
    if (spare < -1e-6 / scale) return null
    slack[group+1] = spare
    let last = -1, prev = 0
    for (let j = 0; j <= group+1; j++) {
      if (slack[j] === undefined) continue
      if (slack[j] < prev - tolerance) return null
      for (let k = last+1; k < j; k++) slack[k] = prev + (slack[j]-prev) * (k-last) / (j-last)
      prev = slack[j]
      last = j
    }
    for (let i = 0; i < gaps.length; i++) gaps[i] += slack[chain[i+1]] - slack[chain[i]]
    const stack = buildStackFromGaps(ids,gaps,rigidGapFlags,topHead,botFoot)
    const shift = prefix[0] + slack[0] - staffGeoms[0].topY
    for (let i = 0; i < staffCount; i++) stack.deltaY[i] += shift
    for (let i = 0; i < ids.length; i++) {
      const { startStaff, endStaff } = blocks[ids[i]]
      const delta = prefix[i] + slack[chain[i]] - staffGeoms[startStaff].topY
      for (let j = startStaff; j <= endStaff; j++) {
        stack.deltaY[j] = anchor.visibleMask[j] ? anchor.layout.deltaY[j] : delta
      }
    }
    const p = buildPlacementFromStack({
      ...stack, worldTopY: stack.worldTopY + shift, worldBottomY: stack.worldBottomY + shift,
      topAnchorDeltaY: shift,
    }, scale, room, worldWindow, [w0,w1])
    return { ...p, offsetY: anchor.offsetY }
  }

  const topHeadroomForWindow = (bFirst: number, worldWindow: readonly [number, number]): number => {
    const [w0, w1] =
      pinnedSeqs.length > 0 || !rangeIndex ? seqBoundsForWorldWindow(worldWindow) : [0, 0]
    return computeTopHeadroom(bFirst, w0, w1, worldWindow)
  }

  const botFootroomForWindow = (bLast: number, worldWindow: readonly [number, number]): number => {
    const [w0, w1] = !rangeIndex ? seqBoundsForWorldWindow(worldWindow) : [0, 0]
    return computeBotFootroom(bLast, w0, w1, worldWindow)
  }

  const prepareWindowContext = (worldWindow: readonly [number, number]): WindowGapContext => {
    const [w0, w1] =
      pinnedSeqs.length > 0 || !rangeIndex ? seqBoundsForWorldWindow(worldWindow) : [0, 0]
    const [wL, wR] = worldWindow
    const hasActiveDeps = dependencies.some((d) => d.xRight >= wL && d.xLeft <= wR)
    const localPair = new Float64Array(blockCount * blockCount).fill(-1)
    const localTop = new Float64Array(blockCount).fill(-1)
    const localBot = new Float64Array(blockCount).fill(-1)
    return {
      worldWindow,
      hasActiveDeps,
      blockSpanH,
      pairGapWithFamily(bA: number, bB: number): number {
        const idx = bA * blockCount + bB
        const cached = localPair[idx]
        if (cached >= 0) return cached
        const g = computePairGap(bA, bB, w0, w1, worldWindow) + familyGap(bA, bB)
        localPair[idx] = g
        return g
      },
      topHead(bFirst: number): number {
        const cached = localTop[bFirst]
        if (cached >= 0) return cached
        const v = computeTopHeadroom(bFirst, w0, w1, worldWindow)
        localTop[bFirst] = v
        return v
      },
      botFoot(bLast: number): number {
        const cached = localBot[bLast]
        if (cached >= 0) return cached
        const v = computeBotFootroom(bLast, w0, w1, worldWindow)
        localBot[bLast] = v
        return v
      },
    }
  }

  const measureBlocksHeight = (
    visStartSeq: number,
    visEndSeq: number,
    blockIds: readonly number[]
  ): number => {
    if (blockIds.length === 0) return Math.max(1, origWorldBottomY - origWorldTopY)
    const sorted = [...blockIds].sort((a, b) => a - b)
    const w0 = clamp(visStartSeq, 0, measureCount - 1)
    const w1 = clamp(Math.max(w0, visEndSeq), 0, measureCount - 1)
    const win = worldWindowForSeqRange(w0, w1)
    const { blocks: resolved, rigidNext } = expandDependenciesForWindow(sorted, win)
    if (resolved.length === 0) return Math.max(1, origWorldBottomY - origWorldTopY)
    const { gaps } = computeHardGaps(resolved, rigidNext, w0, w1, win)
    let total =
      computeTopHeadroom(resolved[0], w0, w1, win) +
      computeBotFootroom(resolved[resolved.length - 1], w0, w1, win)
    for (let i = 0; i < resolved.length; i++) {
      total += blockSpanH[resolved[i]]
      if (i < gaps.length) total += gaps[i]
    }
    return Math.max(1, total)
  }

  const fit = (
    seqStart: number,
    seqEnd: number,
    blockIds: readonly number[],
    options?: FitPlacementOptions
  ): Placement | null => {
    if (blockIds.length === 0 || staffCount === 0) return null
    const sortedBlocks = Array.from(new Set(blockIds))
      .filter((b) => b >= 0 && b < blockCount)
      .sort((a, b) => a - b)
    if (sortedBlocks.length === 0) return null

    const targetPx = options?.targetStaffPx ?? DIRECTED_TIER_STAFF_PX[2]
    const targetScale = scaleForTier(targetPx)
    let capScale = options?.maxScale ?? maxFocusScale
    const allowBelowMin = Boolean(options?.allowBelowMin)
    const extraWin = options?.extraWorldWindow

    const requestedFloor = visibleFloor(sortedBlocks)
    if (!allowBelowMin && options?.maxScale === undefined) capScale = Math.max(capScale, requestedFloor)
    let evalScale = Math.min(capScale, requestedFloor)
    let win = visibleWorldWindowForScale(seqStart, seqEnd, evalScale, extraWin)
    let room = roomFor(win.worldWindow, evalScale)
    let hardStack = solveHardVerticalStack(sortedBlocks, win.visStart, win.visEnd, win.worldWindow)
    let fitScale = quantizeScaleFloor(room.availH / hardStack.requiredHeight)

    let guard = 0
    while (fitScale < evalScale - 1e-6 && guard < 8) {
      evalScale = Math.max(0.001, fitScale)
      win = visibleWorldWindowForScale(seqStart, seqEnd, evalScale, extraWin)
      room = roomFor(win.worldWindow, evalScale)
      hardStack = solveHardVerticalStack(sortedBlocks, win.visStart, win.visEnd, win.worldWindow)
      fitScale = quantizeScaleFloor(room.availH / hardStack.requiredHeight)
      guard++
    }

    const floor = visibleFloor(hardStack.resolvedBlocks)
    if (!allowBelowMin && options?.maxScale === undefined) capScale = Math.max(capScale, floor)
    // A physical fit on the boundary can fall just below the upward-biased
    // floor when rounded down to the optional scale grid.
    if (hardStack.requiredHeight * floor <= room.availH + 1e-6) fitScale = Math.max(fitScale, floor)
    if (!allowBelowMin && Math.min(capScale, fitScale) < floor) {
      return null
    }

    let scale = Math.min(capScale, fitScale, Math.max(floor, targetScale))
    if (
      options?.preferredScale !== undefined &&
      Number.isFinite(options.preferredScale) &&
      options.preferredScale * hardStack.requiredHeight <= room.availH + 1e-6 &&
      options.preferredScale <= capScale &&
      options.preferredScale >= floor
    ) {
      scale = options.preferredScale
    }
    scale = Math.max(0.001, scale)

    const finalStack = expandSpareHeadroom(hardStack, scale, room)
    return buildPlacementFromStack(finalStack, scale, room, win.worldWindow, [win.visStart, win.visEnd])
  }

  const fitOverview = (seqStart: number, seqEnd: number): Placement => {
    const allBlocks: number[] = []
    for (let b = 0; b < blockCount; b++) allBlocks.push(b)
    const layout = buildIdentityFrameLayout(staffCount, origWorldTopY, origWorldBottomY)
    const requiredHeight = Math.max(1, origWorldBottomY - origWorldTopY)
    const scale = Math.max(
      0.001,
      Math.min(maxFocusScale, quantizeScaleFloor(reservedRoom.availH / requiredHeight))
    )
    const win = visibleWorldWindowForScale(seqStart, seqEnd, scale)
    const offsetY = computeCenteredOffsetY(layout, scale, hostH, reservedRoom.topPadPx, reservedRoom.bottomPadPx)
    return {
      blocks: allBlocks,
      visibleMask: new Uint8Array(staffCount).fill(1),
      scale,
      offsetY,
      svgH: hostH,
      staffPx: scale * safeMedianH,
      layout,
      requiredHeight,
      worldWindow: win.worldWindow,
      seqRange: [win.visStart, win.visEnd],
      isOverviewIdentity: true,
    }
  }

  return {
    topPadPx,
    bottomPadPx,
    hostH,
    availH: freeRoom.availH,
    roomFor,
    leftPx,
    rightPx,
    medianStaffHeight: safeMedianH,
    minFocusScale,
    maxFocusScale,
    visibleFloor: shortFloors ? visibleFloor : undefined,
    hasDependencies: dependencies.length > 0,
    scaleForTier,
    worldWindowForXSpan,
    depClose: expandDependenciesForWindow,
    hardHeightForWindow,
    fitsFixed,
    placeFixed,
    placeFixedAnchored,
    topHeadroomForWindow,
    botFootroomForWindow,
    prepareWindowContext,
    fit,
    fitOverview,
    measureBlocksHeight,
    visibleSeqRangeForScale,
    visibleWorldBoundsForScale,
    measurePairGapForWorldWindow,
    measurePairGapWithFamilyForWorldWindow,
  }
}
