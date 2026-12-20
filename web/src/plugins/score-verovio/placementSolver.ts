import type { StaffGeom } from './staffGutter'
import type { MeasureGeom } from './scrollCamera'
import { findVisibleMeasureRange } from './staffActivity'
import {
  buildCoarseBlockProjections,
  computeProfileMaxBottom,
  computeProfileMaxTop,
  computeProfilePairGap,
  worldXToBinRange,
  type SceneInkGeometry,
} from './staffInkProfiles'

export const DIRECTED_MIN_STAFF_PX = 24
export const DIRECTED_TARGET_STAFF_PX = 34
export const DIRECTED_MAX_STAFF_PX = 44
/** Minimum whitespace clearance between adjacent staves' local ink extents, normalized to a 720-unit staff. */
export const INK_CLEARANCE_RATIO = 160 / 720
/** Minimum perceptual breathing gap between bare adjacent staves, normalized to staff height. */
export const MIN_BLOCK_GAP_RATIO = 0.75
/** Modest screen-edge vertical breathing room when a top/bottom staff has zero protruding ink. */
export const EDGE_BREATHING_RATIO = 0.35
/** Subtle extra vertical separation between differing orchestral families (tofucurd 110/720 ≈ 0.153). */
export const FAMILY_BREAK_GAP_RATIO = 110 / 720
/** Cap for median-based local row-gap regularity floor (tofucurd 1800/720 = 2.5). */
export const REGULARITY_FLOOR_CAP_RATIO = 2.5
/** Fraction of median separation used as local row-gap regularity floor (tofucurd 0.90). */
export const REGULARITY_MEDIAN_FACTOR = 0.9
/** Additional optical breathing target per inter-block gap when spare vertical headroom exists. */
export const SPARSE_BREATHING_TARGET_RATIO = 0.95

/**
 * Minimal 9-field per-frame vertical layout consumed identically by SVG bindings,
 * pinned staff gutter, motif highlights, interactive playback, and deterministic capture.
 */
export interface FrameLayout {
  readonly deltaY: Float32Array
  readonly opacity: Float32Array
  readonly visible: Uint8Array
  readonly topAnchorDeltaY: number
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

export interface PlacementSolverInput {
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
  readonly hostW: number
  readonly hostH: number
  readonly gutterWidth: number
  readonly topPadPx: number
  readonly bottomPadPx: number
  readonly openingHeaderUnits: number
}

export interface FitPlacementOptions {
  /** Desired readability size in CSS px (typically 24, 34, or 44). */
  readonly targetStaffPx?: number
  /** Maximum permitted scale (defaults to MAX_STAFF_PX / medianStaffHeight). */
  readonly maxScale?: number
  /** When false (default), returns null if fitted staff height < DIRECTED_MIN_STAFF_PX. */
  readonly allowBelowMin?: boolean
  /** Optional previous placement to anchor retained staves' screen Y smoothly. */
  readonly anchorTo?: Placement
  /** Optional primary staff mask prioritized during retained-staff anchoring. */
  readonly primaryMask?: Uint8Array
  /** Explicit scale override (used for scale reuse when it fits cleanly). */
  readonly preferredScale?: number
  /** Optional extra horizontal world window (e.g. full transition viewport) unioned into ink checks. */
  readonly extraWorldWindow?: readonly [number, number]
}

export interface ExchangeStack extends Pick<FrameLayout, 'deltaY' | 'worldTopY' | 'worldBottomY'> {
  readonly resolvedBlocks: readonly number[]
  readonly rigidGapFlags: readonly boolean[]
  readonly topHead: number
  readonly botFoot: number
}

export interface PlacementSolver {
  exchangeStack(ids: readonly number[], window: readonly [number, number]): ExchangeStack
  readonly playheadX: number
  readonly topPadPx: number
  readonly availH: number
  readonly medianStaffHeight: number
  readonly minFocusScale: number
  readonly maxFocusScale: number
  /** Solve a local collision-free directed placement over `[seqStart, seqEnd]`. */
  fit(
    seqStart: number,
    seqEnd: number,
    blockIds: readonly number[],
    options?: FitPlacementOptions
  ): Placement | null
  /** Build an explicit native Verovio identity placement for `intent: 'overview'`. */
  fitOverview(seqStart: number, seqEnd: number): Placement
  /** Fast required world height query for greedy candidate admission over a precomputed seq window. */
  measureBlocksHeight(
    visStartSeq: number,
    visEndSeq: number,
    blockIds: readonly number[]
  ): number
  /** Compute conservative horizontal visible measure range `[visStart, visEnd]` for `[seqStart, seqEnd]` at scale `s`. */
  visibleSeqRangeForScale(seqStart: number, seqEnd: number, scale: number): readonly [number, number]
  /** Compute conservative horizontal world window `[visLeft, visRight]` for `[seqStart, seqEnd]` at scale `s`. */
  visibleWorldBoundsForScale(seqStart: number, seqEnd: number, scale: number): readonly [number, number]
  /** Compute hard collision-safe gap between two ordered blocks over a world X interval. */
  measurePairGapForWorldWindow(
    bA: number,
    bB: number,
    worldWindow: readonly [number, number]
  ): number
}

const clamp = (v: number, lo: number, hi: number): number => (v <= lo ? lo : v >= hi ? hi : v)

export function quantizeScaleFloor(s: number): number {
  return Number((Math.floor(Math.max(0.001, s) * 1e6 + 1e-9) / 1e6).toFixed(6))
}

/**
 * Compute horizontal playhead anchor X for a given viewport and scale, ensuring the opening
 * measure header (clefs, key signature, meter) never collides with the pinned left gutter.
 */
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

export function clampOffsetYToInkBounds(
  desiredOffsetY: number,
  layout: Pick<FrameLayout, 'worldTopY' | 'worldBottomY' | 'inkWorldTopY' | 'inkWorldBottomY'>,
  scale: number,
  svgH: number,
  topPadPx: number,
  bottomPadPx: number
): number {
  const topY = Math.min(layout.worldTopY, layout.inkWorldTopY)
  const botY = Math.max(layout.worldBottomY, layout.inkWorldBottomY)
  const minY = topPadPx - topY * scale
  const maxY = svgH - bottomPadPx - botY * scale
  if (minY <= maxY) {
    return clamp(desiredOffsetY, minY, maxY)
  }
  return computeCenteredOffsetY(layout, scale, svgH, topPadPx, bottomPadPx)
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
    hostW,
    hostH,
    gutterWidth,
    topPadPx,
    bottomPadPx,
    openingHeaderUnits,
  } = input

  const staffCount = staffGeoms.length
  const blockCount = blocks.length
  const measureCount = Math.max(1, inkTable.measureCount)
  const safeMedianH = Math.max(1, input.medianStaffHeight)
  const availH = Math.max(1, hostH - topPadPx - bottomPadPx)

  const minFocusScale = quantizeScaleFloor(DIRECTED_MIN_STAFF_PX / safeMedianH)
  const maxFocusScale = quantizeScaleFloor(DIRECTED_MAX_STAFF_PX / safeMedianH)

  const clearance = Math.round(safeMedianH * INK_CLEARANCE_RATIO)
  const minBlockGap = Math.round(safeMedianH * MIN_BLOCK_GAP_RATIO)
  const edgeBreath = Math.round(safeMedianH * EDGE_BREATHING_RATIO)
  const familyBreakGap = Math.round(safeMedianH * FAMILY_BREAK_GAP_RATIO)
  const regularityCap = Math.round(safeMedianH * REGULARITY_FLOOR_CAP_RATIO)
  const sparseBreathBonus = Math.round(safeMedianH * SPARSE_BREATHING_TARGET_RATIO)

  // One fixed playheadX per plan (computed at maxFocusScale so opening header never collides with gutter)
  const scoreAreaW = Math.max(80, hostW - gutterWidth)
  const playheadX = computePlayheadXForScale(gutterWidth, scoreAreaW, openingHeaderUnits, maxFocusScale)
  const leftPx = Math.max(0, playheadX - gutterWidth)
  const rightPx = Math.max(0, hostW - playheadX)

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

  const dependencies = inkGeometry?.dependencies ?? []
  const pairGapCache = new Map<string, number>()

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

  // Matching-X horizontal-profile pair clearance when fine profiles exist (with solver-scoped
  // exact-interval memoization); otherwise conservative 2-bar sliding window over MeasureInkTable.
  const computePairGap = (
    bA: number,
    bB: number,
    w0: number,
    w1: number,
    worldWindow?: readonly [number, number] | null
  ): number => {
    if (hasFineProfiles && inkGeometry) {
      const win = worldWindow ?? worldWindowForSeqRange(w0, w1)
      if (win && win[1] > win[0]) {
        const [binLo, binHi] = worldXToBinRange(
          inkGeometry.xOrigin,
          inkGeometry.binWidth,
          inkGeometry.binCount,
          win[0],
          win[1]
        )
        const key = `${bA}:${bB}:${binLo}:${binHi}`
        const cached = pairGapCache.get(key)
        if (cached !== undefined) return cached
        const gap = computeProfilePairGap(
          inkGeometry.profiles[bA],
          inkGeometry.profiles[bB],
          binLo,
          binHi,
          minBlockGap,
          clearance
        )
        pairGapCache.set(key, gap)
        return gap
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
    return Math.max(minBlockGap, maxSum + clearance)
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

  // Zero-cost local top/bottom headroom: only pays for topPinnedHeight when markings actually exist in W
  const computeTopHeadroom = (
    bFirst: number,
    w0: number,
    w1: number,
    worldWindow?: readonly [number, number] | null
  ): number => {
    let maxTop = edgeBreath
    if (hasFineProfiles && inkGeometry) {
      const win = worldWindow ?? worldWindowForSeqRange(w0, w1)
      if (win && win[1] > win[0]) {
        const [binLo, binHi] = worldXToBinRange(
          inkGeometry.xOrigin,
          inkGeometry.binWidth,
          inkGeometry.binCount,
          win[0],
          win[1]
        )
        const profileTop = computeProfileMaxTop(inkGeometry.profiles[bFirst], binLo, binHi)
        if (profileTop > maxTop) maxTop = profileTop
      }
    }
    for (let seq = w0; seq <= w1; seq++) {
      const pinH = inkTable.topPinnedHeight[seq] ?? 0
      // Top-pinned markings in staffSceneBindings lift against the whole measure's upper ink
      // (`staffUpperInkTopY`), so measures containing pinned markings MUST reserve whole-measure topPad.
      const topInk =
        pinH > 0 || !hasFineProfiles
          ? blockTopPad[seq * blockCount + bFirst]
          : Math.min(blockTopPad[seq * blockCount + bFirst], maxTop)
      const need = topInk + (pinH > 0 ? pinH + clearance : 0)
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
    if (hasFineProfiles && inkGeometry) {
      const win = worldWindow ?? worldWindowForSeqRange(w0, w1)
      if (win && win[1] > win[0]) {
        const [binLo, binHi] = worldXToBinRange(
          inkGeometry.xOrigin,
          inkGeometry.binWidth,
          inkGeometry.binCount,
          win[0],
          win[1]
        )
        const profileBot = computeProfileMaxBottom(inkGeometry.profiles[bLast], binLo, binHi)
        return Math.max(edgeBreath, profileBot)
      }
    }
    for (let seq = w0; seq <= w1; seq++) {
      const botInk = blockBotPad[seq * blockCount + bLast]
      if (botInk > maxBot) maxBot = botInk
    }
    return maxBot
  }

  interface VerticalStackSolution extends ExchangeStack {
    readonly requiredHeight: number
    readonly hardGaps: readonly number[]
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
        hardGaps: gaps,
        rigidGapFlags,
        topHead: 0,
        botFoot: 0,
        deltaY,
        worldTopY: origWorldTopY,
        worldBottomY: origWorldBottomY,
        topAnchorDeltaY: 0,
      }
    }

    const firstBlk = blocks[resolvedBlocks[0]]
    const topOrigin = staffGeoms[0].topY

    let cursorY = topOrigin
    for (let i = 0; i < resolvedBlocks.length; i++) {
      const bIdx = resolvedBlocks[i]
      const blk = blocks[bIdx]
      const origTop = staffGeoms[blk.startStaff].topY
      const bDelta = cursorY - origTop
      for (let s = blk.startStaff; s <= blk.endStaff; s++) {
        deltaY[s] = bDelta
      }
      cursorY += blockSpanH[bIdx]
      if (i < resolvedBlocks.length - 1) {
        cursorY += gaps[i]
      }
    }

    // Place hidden staves at their nearest visible neighbor's deltaY so they stay inertly out of bounds
    const visibleSet = new Uint8Array(blockCount)
    for (const bIdx of resolvedBlocks) visibleSet[bIdx] = 1
    let lastVisDelta = deltaY[firstBlk.startStaff]
    for (let b = 0; b < blockCount; b++) {
      const blk = blocks[b]
      if (visibleSet[b]) {
        lastVisDelta = deltaY[blk.startStaff]
      } else {
        for (let s = blk.startStaff; s <= blk.endStaff; s++) {
          deltaY[s] = lastVisDelta
        }
      }
    }

    const worldTopY = topOrigin - topHead
    const worldBottomY = cursorY + botFoot
    const requiredHeight = Math.max(1, worldBottomY - worldTopY)
    const topAnchorDeltaY = topOrigin - staffGeoms[0].topY

    return {
      resolvedBlocks,
      requiredHeight,
      hardGaps: gaps,
      rigidGapFlags,
      topHead,
      botFoot,
      deltaY,
      worldTopY,
      worldBottomY,
      topAnchorDeltaY,
    }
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
    const hardGaps: number[] = []
    const rigidGapFlags: boolean[] = []

    for (let i = 0; i < resolvedBlocks.length - 1; i++) {
      const bA = resolvedBlocks[i]
      const bB = resolvedBlocks[i + 1]
      const isRigid = bB === bA + 1 && rigidNext.has(bA)
      rigidGapFlags.push(isRigid)
      hardGaps.push(
        isRigid ? nativeGapBetweenBlocks(bA, bB) : computePairGap(bA, bB, w0, w1, worldWindow)
      )
    }

    return buildStackFromGaps(resolvedBlocks, hardGaps, rigidGapFlags, topHead, botFoot)
  }

  /**
   * Optical spacing pass executed strictly AFTER hard collision safety & scale selection:
   * distributes remaining vertical headroom (`availH / scale - hardRequiredHeight`) without ever
   * reducing scale or breaking rigid spans:
   *   1) Orchestral family break bonus between differing non-null `instrument-sound` families
   *   2) Median-based local regularity floor (eliminates squeezed pairs beside wide pairs)
   *   3) Generous sparse-passage breathing (uses up to 65% of remaining spare height so 2–4 staves
   *      open comfortably instead of clumping tightly in the middle of empty paper)
   */
  const applyOpticalSpacing = (
    hardStack: VerticalStackSolution,
    scale: number
  ): VerticalStackSolution => {
    const nGaps = hardStack.hardGaps.length
    if (nGaps === 0) return hardStack
    const maxWorldH = availH / Math.max(1e-6, scale)
    let spare = maxWorldH - hardStack.requiredHeight
    if (spare <= 1) return hardStack

    const gaps = [...hardStack.hardGaps]
    const rBlocks = hardStack.resolvedBlocks
    const rigidFlags = hardStack.rigidGapFlags

    // Pass 1: Family break separation (only between distinct declared non-null families)
    if (familyByBlock.length === blockCount && familyBreakGap > 0) {
      const famWant = new Float64Array(nGaps)
      let famSum = 0
      for (let i = 0; i < nGaps; i++) {
        if (rigidFlags[i]) continue
        const fA = familyByBlock[rBlocks[i]]
        const fB = familyByBlock[rBlocks[i + 1]]
        if (fA && fB && fA !== fB) {
          famWant[i] = familyBreakGap
          famSum += familyBreakGap
        }
      }
      if (famSum > 0 && spare > 0) {
        const k = Math.min(1, spare / famSum)
        for (let i = 0; i < nGaps; i++) {
          if (famWant[i] > 0) {
            const add = famWant[i] * k
            gaps[i] += add
            spare -= add
          }
        }
      }
    }

    // Pass 2: Local regularity floor (tofucurd `min(1800, quantile(sep, 0.5) * 0.90)`)
    if (spare > 1) {
      const nonRigidGaps: number[] = []
      for (let i = 0; i < nGaps; i++) {
        if (!rigidFlags[i]) nonRigidGaps.push(hardStack.hardGaps[i])
      }
      if (nonRigidGaps.length >= 2) {
        nonRigidGaps.sort((a, b) => a - b)
        const mid = nonRigidGaps.length >>> 1
        const med =
          nonRigidGaps.length % 2 === 1
            ? nonRigidGaps[mid]
            : 0.5 * (nonRigidGaps[mid - 1] + nonRigidGaps[mid])
        const floor = Math.min(regularityCap, med * REGULARITY_MEDIAN_FACTOR)
        const regWant = new Float64Array(nGaps)
        let regSum = 0
        for (let i = 0; i < nGaps; i++) {
          if (rigidFlags[i]) continue
          const delta = Math.max(0, floor - hardStack.hardGaps[i])
          if (delta > 0) {
            regWant[i] = delta
            regSum += delta
          }
        }
        if (regSum > 0) {
          const k = Math.min(1, spare / regSum)
          for (let i = 0; i < nGaps; i++) {
            if (regWant[i] > 0) {
              const add = regWant[i] * k
              gaps[i] += add
              spare -= add
            }
          }
        }
      }
    }

    // Pass 3: Sparse-passage breathing room (return up to 65% of remaining spare height to gaps,
    // preserving calm top/bottom archival paper margins)
    if (spare > 1 && sparseBreathBonus > 0) {
      const breathBudget = spare * 0.65
      const breathWant = new Float64Array(nGaps)
      let breathSum = 0
      for (let i = 0; i < nGaps; i++) {
        if (rigidFlags[i]) continue
        const fA = familyByBlock.length === blockCount ? familyByBlock[rBlocks[i]] : null
        const fB = familyByBlock.length === blockCount ? familyByBlock[rBlocks[i + 1]] : null
        const famMult = fA && fB && fA !== fB ? 1.25 : 1.0
        const want = sparseBreathBonus * famMult
        breathWant[i] = want
        breathSum += want
      }
      if (breathSum > 0) {
        const k = Math.min(1, breathBudget / breathSum)
        for (let i = 0; i < nGaps; i++) {
          if (breathWant[i] > 0) {
            gaps[i] += breathWant[i] * k
          }
        }
      }
    }

    return buildStackFromGaps(
      rBlocks,
      gaps,
      rigidFlags,
      hardStack.topHead,
      hardStack.botFoot
    )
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
    let total =
      computeTopHeadroom(resolved[0], w0, w1, win) +
      computeBotFootroom(resolved[resolved.length - 1], w0, w1, win)
    for (let i = 0; i < resolved.length; i++) {
      total += blockSpanH[resolved[i]]
      if (i < resolved.length - 1) {
        const bA = resolved[i]
        const bB = resolved[i + 1]
        total +=
          bB === bA + 1 && rigidNext.has(bA)
            ? nativeGapBetweenBlocks(bA, bB)
            : computePairGap(bA, bB, w0, w1, win)
      }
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

    const targetPx = options?.targetStaffPx ?? DIRECTED_TARGET_STAFF_PX
    const targetScale = quantizeScaleFloor(targetPx / safeMedianH)
    const capScale = options?.maxScale ?? maxFocusScale
    const allowBelowMin = Boolean(options?.allowBelowMin)
    const extraWin = options?.extraWorldWindow

    // Start at conservative 24px viewport window; monotonically widen until fixed-point convergence
    let evalScale = Math.min(capScale, minFocusScale)
    let win = visibleWorldWindowForScale(seqStart, seqEnd, evalScale, extraWin)
    let hardStack = solveHardVerticalStack(sortedBlocks, win.visStart, win.visEnd, win.worldWindow)
    let fitScale = quantizeScaleFloor(availH / hardStack.requiredHeight)

    let guard = 0
    while (fitScale < evalScale - 1e-6 && guard < 8) {
      evalScale = Math.max(0.001, fitScale)
      win = visibleWorldWindowForScale(seqStart, seqEnd, evalScale, extraWin)
      hardStack = solveHardVerticalStack(sortedBlocks, win.visStart, win.visEnd, win.worldWindow)
      fitScale = quantizeScaleFloor(availH / hardStack.requiredHeight)
      guard++
    }

    const maxAchievablePx = fitScale * safeMedianH
    if (!allowBelowMin && maxAchievablePx < DIRECTED_MIN_STAFF_PX - 0.05) {
      return null
    }

    let scale = Math.min(capScale, fitScale, Math.max(minFocusScale, targetScale))
    if (fitScale < scale) scale = fitScale
    if (
      options?.preferredScale !== undefined &&
      Number.isFinite(options.preferredScale) &&
      options.preferredScale <= fitScale + 1e-6 &&
      options.preferredScale <= capScale + 1e-6 &&
      options.preferredScale >= minFocusScale - 1e-6
    ) {
      scale = options.preferredScale
    }
    scale = Math.max(0.001, quantizeScaleFloor(scale))

    // Apply optical spacing strictly inside remaining spare vertical headroom at the chosen scale
    const finalStack = applyOpticalSpacing(hardStack, scale)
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

    const layout: FrameLayout = {
      deltaY: finalStack.deltaY,
      opacity,
      visible,
      topAnchorDeltaY: finalStack.topAnchorDeltaY,
      worldTopY: finalStack.worldTopY,
      worldBottomY: finalStack.worldBottomY,
      inkWorldTopY: finalStack.worldTopY,
      inkWorldBottomY: finalStack.worldBottomY,
      isIdentity: false,
    }

    const centeredOffsetY = computeCenteredOffsetY(layout, scale, hostH, topPadPx, bottomPadPx)
    let offsetY = centeredOffsetY

    // Gently anchor retained staves to minimize vertical camera jumps across shots
    const anchorTo = options?.anchorTo
    if (anchorTo) {
      const primaryMask = options?.primaryMask
      let sum = 0
      let cnt = 0
      if (primaryMask) {
        for (let s = 0; s < staffCount; s++) {
          if (anchorTo.visibleMask[s] && visibleMask[s] && primaryMask[s]) {
            const prevScreenY =
              (staffGeoms[s].centerY + anchorTo.layout.deltaY[s]) * anchorTo.scale + anchorTo.offsetY
            const curWorldY = staffGeoms[s].centerY + layout.deltaY[s]
            sum += prevScreenY - curWorldY * scale
            cnt++
          }
        }
      }
      if (cnt === 0) {
        for (let s = 0; s < staffCount; s++) {
          if (anchorTo.visibleMask[s] && visibleMask[s]) {
            const prevScreenY =
              (staffGeoms[s].centerY + anchorTo.layout.deltaY[s]) * anchorTo.scale + anchorTo.offsetY
            const curWorldY = staffGeoms[s].centerY + layout.deltaY[s]
            sum += prevScreenY - curWorldY * scale
            cnt++
          }
        }
      }
      if (cnt > 0) {
        const blended = (sum / cnt) * 0.8 + centeredOffsetY * 0.2
        offsetY = clampOffsetYToInkBounds(blended, layout, scale, hostH, topPadPx, bottomPadPx)
      }
    }

    return {
      blocks: finalBlocks,
      visibleMask,
      scale,
      offsetY,
      svgH: hostH,
      staffPx: scale * safeMedianH,
      layout,
      requiredHeight: finalStack.requiredHeight,
      worldWindow: win.worldWindow,
      seqRange: [win.visStart, win.visEnd],
      isOverviewIdentity: false,
    }
  }

  const fitOverview = (seqStart: number, seqEnd: number): Placement => {
    const allBlocks: number[] = []
    for (let b = 0; b < blockCount; b++) allBlocks.push(b)
    const layout = buildIdentityFrameLayout(staffCount, origWorldTopY, origWorldBottomY)
    const requiredHeight = Math.max(1, origWorldBottomY - origWorldTopY)
    const scale = Math.max(
      0.001,
      Math.min(maxFocusScale, quantizeScaleFloor(availH / requiredHeight))
    )
    const win = visibleWorldWindowForScale(seqStart, seqEnd, scale)
    const offsetY = computeCenteredOffsetY(layout, scale, hostH, topPadPx, bottomPadPx)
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
    playheadX,
    topPadPx,
    availH,
    medianStaffHeight: safeMedianH,
    minFocusScale,
    maxFocusScale,
    fit,
    fitOverview,
    measureBlocksHeight,
    visibleSeqRangeForScale,
    visibleWorldBoundsForScale,
    measurePairGapForWorldWindow,
    exchangeStack(ids, window) {
      const { first, last } = findVisibleMeasureRange(measureGeoms, window[0], window[1])
      return solveHardVerticalStack(ids, first, last, window)
    },
  }
}
