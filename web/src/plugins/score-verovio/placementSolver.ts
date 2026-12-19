import type { StaffGeom } from './staffGutter'
import type { MeasureGeom } from './scrollCamera'
import { findVisibleMeasureRange } from './staffActivity'

export const DIRECTED_MIN_STAFF_PX = 24
export const DIRECTED_TARGET_STAFF_PX = 34
export const DIRECTED_MAX_STAFF_PX = 44
/** Minimum whitespace clearance between adjacent staves' local ink extents, normalized to a 720-unit staff. */
export const INK_CLEARANCE_RATIO = 160 / 720
/** Minimum perceptual breathing gap between bare adjacent staves, normalized to staff height. */
export const MIN_BLOCK_GAP_RATIO = 0.75
/** Modest screen-edge vertical breathing room when a top/bottom staff has zero protruding ink. */
export const EDGE_BREATHING_RATIO = 0.35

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
}

export interface PlacementSolver {
  readonly playheadX: number
  readonly availH: number
  readonly medianStaffHeight: number
  readonly minFocusScale: number
  readonly targetFocusScale: number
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
  const targetFocusScale = quantizeScaleFloor(DIRECTED_TARGET_STAFF_PX / safeMedianH)
  const maxFocusScale = quantizeScaleFloor(DIRECTED_MAX_STAFF_PX / safeMedianH)

  const clearance = Math.round(safeMedianH * INK_CLEARANCE_RATIO)
  const minBlockGap = Math.round(safeMedianH * MIN_BLOCK_GAP_RATIO)
  const edgeBreath = Math.round(safeMedianH * EDGE_BREATHING_RATIO)

  // One fixed playheadX per plan (computed at maxFocusScale so opening header never collides with gutter)
  const scoreAreaW = Math.max(80, hostW - gutterWidth)
  const playheadX = computePlayheadXForScale(gutterWidth, scoreAreaW, openingHeaderUnits, maxFocusScale)
  const leftPx = Math.max(0, playheadX - gutterWidth)
  const rightPx = Math.max(0, hostW - playheadX)

  // Precompute block-projected per-measure ink pads once (O(M * S)):
  // Ensures internal staves of multi-staff grand-staff blocks never overflow their outer envelope.
  const blockTopPad = new Float32Array(measureCount * blockCount)
  const blockBotPad = new Float32Array(measureCount * blockCount)
  const blockSpanH = new Float64Array(blockCount)

  for (let b = 0; b < blockCount; b++) {
    const blk = blocks[b]
    const bTopY = staffGeoms[blk.startStaff]?.topY ?? 0
    const bBotY = staffGeoms[blk.endStaff]?.bottomY ?? 0
    blockSpanH[b] = Math.max(1, bBotY - bTopY)

    for (let seq = 0; seq < measureCount; seq++) {
      let maxTop = 0
      let maxBot = 0
      const base = seq * staffCount
      for (let s = blk.startStaff; s <= blk.endStaff; s++) {
        const sg = staffGeoms[s]
        if (!sg) continue
        const sTop = inkTable.topPad[base + s] ?? 0
        const sBot = inkTable.bottomPad[base + s] ?? 0
        const projTop = bTopY - (sg.topY - sTop)
        const projBot = sg.bottomY + sBot - bBotY
        if (projTop > maxTop) maxTop = projTop
        if (projBot > maxBot) maxBot = projBot
      }
      blockTopPad[seq * blockCount + b] = maxTop
      blockBotPad[seq * blockCount + b] = maxBot
    }
  }

  const visibleWorldWindowForScale = (
    seqStart: number,
    seqEnd: number,
    scale: number
  ): { visStart: number; visEnd: number; worldWindow: readonly [number, number] } => {
    const clampedStart = clamp(seqStart, 0, measureCount - 1)
    const clampedEnd = clamp(Math.max(clampedStart, seqEnd), 0, measureCount - 1)
    if (measureGeoms.length === 0) {
      return {
        visStart: Math.max(0, clampedStart - 1),
        visEnd: Math.min(measureCount - 1, clampedEnd + 3),
        worldWindow: [0, 0],
      }
    }
    const safeScale = Math.max(0.001, scale)
    const xStart = measureGeoms[clamp(clampedStart, 0, measureGeoms.length - 1)].left
    const xEnd = measureGeoms[clamp(clampedEnd, 0, measureGeoms.length - 1)].right
    const visLeft = xStart - leftPx / safeScale
    const visRight = xEnd + rightPx / safeScale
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

  // Model (c): 2-bar sliding window pairwise clearance between ordered blocks A and B over [w0..w1]
  const computePairGap = (bA: number, bB: number, w0: number, w1: number): number => {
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

  // Zero-cost local top/bottom headroom: only pays for topPinnedHeight when markings actually exist in W
  const computeTopHeadroom = (bFirst: number, w0: number, w1: number): number => {
    let maxTop = edgeBreath
    for (let seq = w0; seq <= w1; seq++) {
      const topInk = blockTopPad[seq * blockCount + bFirst]
      const pinH = inkTable.topPinnedHeight[seq] ?? 0
      const need = topInk + (pinH > 0 ? pinH + clearance : 0)
      if (need > maxTop) maxTop = need
    }
    return maxTop
  }

  const computeBotFootroom = (bLast: number, w0: number, w1: number): number => {
    let maxBot = edgeBreath
    for (let seq = w0; seq <= w1; seq++) {
      const botInk = blockBotPad[seq * blockCount + bLast]
      if (botInk > maxBot) maxBot = botInk
    }
    return maxBot
  }

  const solveVerticalStack = (
    sortedBlocks: readonly number[],
    w0: number,
    w1: number
  ): {
    requiredHeight: number
    deltaY: Float32Array
    worldTopY: number
    worldBottomY: number
    topAnchorDeltaY: number
  } => {
    const deltaY = new Float32Array(staffCount)
    if (sortedBlocks.length === 0 || staffCount === 0) {
      return {
        requiredHeight: Math.max(1, origWorldBottomY - origWorldTopY),
        deltaY,
        worldTopY: origWorldTopY,
        worldBottomY: origWorldBottomY,
        topAnchorDeltaY: 0,
      }
    }

    const firstBlk = blocks[sortedBlocks[0]]
    const lastBlk = blocks[sortedBlocks[sortedBlocks.length - 1]]
    const topOrigin = staffGeoms[0].topY
    const topHead = computeTopHeadroom(sortedBlocks[0], w0, w1)
    const botFoot = computeBotFootroom(sortedBlocks[sortedBlocks.length - 1], w0, w1)

    let cursorY = topOrigin
    for (let i = 0; i < sortedBlocks.length; i++) {
      const bIdx = sortedBlocks[i]
      const blk = blocks[bIdx]
      const origTop = staffGeoms[blk.startStaff].topY
      const bDelta = cursorY - origTop
      for (let s = blk.startStaff; s <= blk.endStaff; s++) {
        deltaY[s] = bDelta
      }
      cursorY += blockSpanH[bIdx]
      if (i < sortedBlocks.length - 1) {
        cursorY += computePairGap(bIdx, sortedBlocks[i + 1], w0, w1)
      }
    }

    // Place hidden staves at their nearest visible neighbor's deltaY so they stay inertly out of bounds
    const visibleSet = new Uint8Array(blockCount)
    for (const bIdx of sortedBlocks) visibleSet[bIdx] = 1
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
    // Top-pinned markings track the topmost visible block's top line (same anchor as staffGeoms[0].topY -> topOrigin)
    const topAnchorDeltaY = topOrigin - staffGeoms[0].topY
    void lastBlk

    return { requiredHeight, deltaY, worldTopY, worldBottomY, topAnchorDeltaY }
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
    let total = computeTopHeadroom(sorted[0], w0, w1) + computeBotFootroom(sorted[sorted.length - 1], w0, w1)
    for (let i = 0; i < sorted.length; i++) {
      total += blockSpanH[sorted[i]]
      if (i < sorted.length - 1) {
        total += computePairGap(sorted[i], sorted[i + 1], w0, w1)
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

    // Start at conservative 24px viewport window; monotonically widen only if forced below minFocusScale
    let evalScale = minFocusScale
    let win = visibleWorldWindowForScale(seqStart, seqEnd, evalScale)
    let stack = solveVerticalStack(sortedBlocks, win.visStart, win.visEnd)
    let fitScale = quantizeScaleFloor(availH / stack.requiredHeight)

    let guard = 0
    while (fitScale < evalScale - 1e-6 && guard < 3) {
      evalScale = Math.max(0.001, fitScale)
      win = visibleWorldWindowForScale(seqStart, seqEnd, evalScale)
      stack = solveVerticalStack(sortedBlocks, win.visStart, win.visEnd)
      fitScale = quantizeScaleFloor(availH / stack.requiredHeight)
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

    const visibleMask = new Uint8Array(staffCount)
    const opacity = new Float32Array(staffCount)
    const visible = new Uint8Array(staffCount)
    for (const bIdx of sortedBlocks) {
      const blk = blocks[bIdx]
      for (let s = blk.startStaff; s <= blk.endStaff; s++) {
        visibleMask[s] = 1
        opacity[s] = 1
        visible[s] = 1
      }
    }

    const layout: FrameLayout = {
      deltaY: stack.deltaY,
      opacity,
      visible,
      topAnchorDeltaY: stack.topAnchorDeltaY,
      worldTopY: stack.worldTopY,
      worldBottomY: stack.worldBottomY,
      inkWorldTopY: stack.worldTopY,
      inkWorldBottomY: stack.worldBottomY,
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
      blocks: sortedBlocks,
      visibleMask,
      scale,
      offsetY,
      svgH: hostH,
      staffPx: scale * safeMedianH,
      layout,
      requiredHeight: stack.requiredHeight,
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
    availH,
    medianStaffHeight: safeMedianH,
    minFocusScale,
    targetFocusScale,
    maxFocusScale,
    fit,
    fitOverview,
    measureBlocksHeight,
    visibleSeqRangeForScale,
  }
}
