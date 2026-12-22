import type { StaffGeom } from './staffGutter'
import { FIXED_PLAYHEAD_MAX_DRIFT_PX, type MeasureGeom } from './scrollCamera'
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
/** Minimum whitespace clearance between adjacent staves' local ink extents (tofucurd 142/720). */
export const INK_CLEARANCE_RATIO = 142 / 720
/** Minimum edge-to-edge gap between bare adjacent staves (tofucurd 1296/720 = 1.80 center-to-center => 0.80 edge gap). */
export const MIN_BLOCK_GAP_RATIO = 576 / 720
/** Minimum vertical margin above top / below bottom staff edge (tofucurd (530-360)/720 ≈ 0.236). */
export const EDGE_BREATHING_RATIO = 170 / 720
/** Vertical ink safety pad above top / below bottom extreme ink (tofucurd 85/720). */
export const EDGE_INK_PAD_RATIO = 85 / 720
/** Subtle extra vertical separation between differing orchestral families (tofucurd 110/720). */
export const FAMILY_BREAK_GAP_RATIO = 110 / 720
/** Cap for median-based local row-gap regularity floor (tofucurd 1800/720 = 2.5 center-to-center). */
export const REGULARITY_FLOOR_CAP_RATIO = 2.5
/** Fraction of median center-to-center separation used as local regularity floor (tofucurd 0.90). */
export const REGULARITY_MEDIAN_FACTOR = 0.9
/** Natural inter-row breathing padding when returning spare headroom (tofucurd 240/720). */
export const PREFERRED_GAP_PAD_RATIO = 240 / 720
/** Default conservative per-staff natural margin floor (tofucurd 450/720). */
export const NATURAL_MARGIN_FLOOR_RATIO = 450 / 720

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
  /** Explicit scale override (used for scale reuse when it fits cleanly). */
  readonly preferredScale?: number
  /** Optional extra horizontal world window unioned into ink checks. */
  readonly extraWorldWindow?: readonly [number, number]
}

export interface PlacementSolver {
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
  const edgeInkPad = Math.round(safeMedianH * EDGE_INK_PAD_RATIO)
  const familyBreakGap = Math.round(safeMedianH * FAMILY_BREAK_GAP_RATIO)
  const regularityCap = Math.round(safeMedianH * REGULARITY_FLOOR_CAP_RATIO)
  const preferredGapPad = Math.round(safeMedianH * PREFERRED_GAP_PAD_RATIO)
  const naturalMarginFloor = Math.round(safeMedianH * NATURAL_MARGIN_FLOOR_RATIO)
  const naturalMarginCap = Math.round(safeMedianH * 1.5)

  // One fixed playheadX per plan (computed at maxFocusScale so opening header never collides with gutter).
  // Widen visible horizontal window by the fixed-playhead camera drift slack so every measure visible
  // under any valid camera offset C(t) in [E(t) - B/s(t), E(t) + B/s(t)] is included in ink clearance.
  const scoreAreaW = Math.max(80, hostW - gutterWidth)
  const playheadX = computePlayheadXForScale(gutterWidth, scoreAreaW, openingHeaderUnits, maxFocusScale)
  const playheadSlackPx = FIXED_PLAYHEAD_MAX_DRIFT_PX
  const leftPx = Math.max(0, playheadX - gutterWidth) + playheadSlackPx
  const rightPx = Math.max(0, hostW - playheadX) + playheadSlackPx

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

  // Local top/bottom headroom matching tofucurd `max(530, maxInk + 85)` plus top-pinned safety.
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
        const profileTop = computeProfileMaxTop(inkGeometry.profiles[bFirst], binLo, binHi) + edgeInkPad
        if (profileTop > maxTop) maxTop = profileTop
      }
    }
    for (let seq = w0; seq <= w1; seq++) {
      const pinH = inkTable.topPinnedHeight[seq] ?? 0
      // Top-pinned markings in staffSceneBindings lift against the whole measure's upper ink
      // (`staffUpperInkTopY`), so measures containing pinned markings MUST reserve whole-measure topPad.
      const topInk =
        pinH > 0 || !hasFineProfiles
          ? blockTopPad[seq * blockCount + bFirst] + edgeInkPad
          : Math.min(blockTopPad[seq * blockCount + bFirst] + edgeInkPad, maxTop)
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
   * Solve tofucurd's row spacing BEFORE scale selection (`ink_layout.py:55-67`):
   *   1. Matching-X ink clearance (`gap = max_x(bot[i] + top[i+1]) + 142/720`) with `1296/720` center floor
   *   2. Local regularity floor (`floor = min(1800/720, median(sep) * 0.90)`)
   *   3. Family break separation (`+ 110/720` between differing orchestral families)
   *   4. Rigid cross-staff dependency spans preserve exact native spacing
   */
  const computeStyledGaps = (
    resolvedBlocks: readonly number[],
    rigidNext: ReadonlySet<number>,
    w0: number,
    w1: number,
    worldWindow: readonly [number, number] | null
  ): { gaps: number[]; rigidGapFlags: boolean[] } => {
    const nGaps = Math.max(0, resolvedBlocks.length - 1)
    const gaps = new Array<number>(nGaps)
    const rigidGapFlags = new Array<boolean>(nGaps)
    const nonRigidCenterSeps: number[] = []

    for (let i = 0; i < nGaps; i++) {
      const bA = resolvedBlocks[i]
      const bB = resolvedBlocks[i + 1]
      const isRigid = bB === bA + 1 && rigidNext.has(bA)
      rigidGapFlags[i] = isRigid
      if (isRigid) {
        gaps[i] = nativeGapBetweenBlocks(bA, bB)
      } else {
        const edgeGap = computePairGap(bA, bB, w0, w1, worldWindow)
        gaps[i] = edgeGap
        nonRigidCenterSeps.push(0.5 * blockSpanH[bA] + edgeGap + 0.5 * blockSpanH[bB])
      }
    }

    if (nonRigidCenterSeps.length > 0) {
      const sortedSeps = [...nonRigidCenterSeps].sort((a, b) => a - b)
      const mid = sortedSeps.length >>> 1
      const medianSep =
        sortedSeps.length % 2 === 1
          ? sortedSeps[mid]
          : 0.5 * (sortedSeps[mid - 1] + sortedSeps[mid])
      const floorCenter = Math.min(regularityCap, medianSep * REGULARITY_MEDIAN_FACTOR)

      for (let i = 0; i < nGaps; i++) {
        if (rigidGapFlags[i]) continue
        const bA = resolvedBlocks[i]
        const bB = resolvedBlocks[i + 1]
        const halfSum = 0.5 * blockSpanH[bA] + 0.5 * blockSpanH[bB]
        const centerSep = Math.max(halfSum + gaps[i], floorCenter)
        const fA = familyByBlock.length === blockCount ? familyByBlock[bA] : null
        const fB = familyByBlock.length === blockCount ? familyByBlock[bB] : null
        const extra = fA && fB && fA !== fB ? familyBreakGap : 0
        gaps[i] = Math.max(gaps[i], centerSep + extra - halfSum)
      }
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
    const { gaps, rigidGapFlags } = computeStyledGaps(resolvedBlocks, rigidNext, w0, w1, worldWindow)

    return buildStackFromGaps(resolvedBlocks, gaps, rigidGapFlags, topHead, botFoot)
  }

  /**
   * Return unused vertical room proportionally toward natural full-score margins (`ink_layout.py:73-82`)
   * when `requiredHeight * scale < availH`, never reducing scale or breaking rigid spans.
   */
  const expandSpareHeadroom = (
    stack: VerticalStackSolution,
    scale: number
  ): VerticalStackSolution => {
    const rBlocks = stack.resolvedBlocks
    if (rBlocks.length === 0) return stack
    const maxWorldH = availH / Math.max(1e-6, scale)
    const spare = maxWorldH - stack.requiredHeight
    if (spare <= 1) return stack

    const nGaps = stack.gaps.length
    const rigidFlags = stack.rigidGapFlags
    const preferredTop = naturalTopMargin[rBlocks[0]]
    const preferredBot = naturalBotMargin[rBlocks[rBlocks.length - 1]] + preferredGapPad

    const padTop = Math.max(0, preferredTop - stack.topHead)
    const padBot = Math.max(0, preferredBot - stack.botFoot)
    const padGaps = new Float64Array(nGaps)
    let padSum = padTop + padBot
    for (let i = 0; i < nGaps; i++) {
      if (rigidFlags[i]) continue
      const bA = rBlocks[i]
      const bB = rBlocks[i + 1]
      const fA = familyByBlock.length === blockCount ? familyByBlock[bA] : null
      const fB = familyByBlock.length === blockCount ? familyByBlock[bB] : null
      const extra = fA && fB && fA !== fB ? familyBreakGap : 0
      const preferredGap =
        naturalBotMargin[bA] + preferredGapPad + naturalTopMargin[bB] + extra
      const p = Math.max(0, preferredGap - stack.gaps[i])
      padGaps[i] = p
      padSum += p
    }
    if (padSum <= 1e-6) return stack

    const ratio = Math.min(1, spare / padSum)
    const nextGaps = stack.gaps.map((g, i) => g + padGaps[i] * ratio)
    return buildStackFromGaps(
      rBlocks,
      nextGaps,
      rigidFlags,
      stack.topHead + padTop * ratio,
      stack.botFoot + padBot * ratio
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
    if (resolved.length === 0) return Math.max(1, origWorldBottomY - origWorldTopY)
    const { gaps } = computeStyledGaps(resolved, rigidNext, w0, w1, win)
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

    // Return spare vertical headroom proportionally toward natural full-score margins (`ink_layout.py:73-82`)
    const finalStack = expandSpareHeadroom(hardStack, scale)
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

    // Strict vertical centering (tofucurd `ink_layout.py:84`)
    const offsetY = computeCenteredOffsetY(layout, scale, hostH, topPadPx, bottomPadPx)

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
  }
}
