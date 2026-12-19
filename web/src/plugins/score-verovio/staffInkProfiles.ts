import type { StaffGeom } from './staffGutter'
import type { MeasureGeom } from './scrollCamera'
import type { MeasureInkTable, RigidBlock } from './placementSolver'

/** Horizontal bin resolution in native Verovio world units (~0.22 of a 720-unit staff height). */
export const DEFAULT_INK_BIN_WIDTH = 160
/** Horizontal side-bearing expansion in native Verovio world units (prevents tight corner grazes). */
export const INK_BIN_HORIZ_PAD = 25
/** Cap bin count on ultra-long scores (~4000+ bars) to keep Float32 profile memory strictly bounded. */
const MAX_INK_BIN_COUNT = 32768

/**
 * Per-block horizontal ink excursion profile over `[xOrigin, xOrigin + binCount * binWidth)`.
 * `top[k]` = upward excursion above `blockTopY` (>= 0).
 * `bottom[k]` = downward excursion below `blockBotY` (>= 0).
 */
export interface BlockInkProfile {
  readonly blockId: number
  readonly xOrigin: number
  readonly binWidth: number
  readonly binCount: number
  readonly top: Float32Array
  readonly bottom: Float32Array
}

/**
 * Local cross-staff engraving dependency (e.g. cross-staff slur/tie/hairpin connecting two
 * otherwise independent blocks). Active only when `[xLeft, xRight]` intersects the placement
 * or transition horizontal viewport — never locking the entire movement permanently.
 */
export interface StaffDependency {
  readonly firstBlock: number
  readonly lastBlock: number
  readonly xLeft: number
  readonly xRight: number
  readonly kind: 'slur' | 'tie' | 'hairpin' | 'other'
}

/**
 * Immutable engraving-generation ink geometry shared across resizes, timing rebinds,
 * planning passes, and deterministic capture with zero subsequent DOM `getBBox()` calls.
 */
export interface SceneInkGeometry {
  readonly generation: number
  readonly staffCount: number
  readonly blockCount: number
  readonly measureCount: number
  readonly coarse: MeasureInkTable
  readonly xOrigin: number
  readonly binWidth: number
  readonly binCount: number
  readonly profiles: readonly BlockInkProfile[]
  readonly dependencies: readonly StaffDependency[]
  /** First dot-segment of MusicXML `instrument-sound` per block, or `null` if unknown/conflicting. */
  readonly familyByBlock: readonly (string | null)[]
  /** Viewport-independent coarse per-measure block top/bottom pads `[seq * blockCount + b]`. */
  readonly blockTopPad: Float32Array
  readonly blockBotPad: Float32Array
  /** Native rigid block height (`bottomY[endStaff] - topY[startStaff]`). */
  readonly blockSpanH: Float64Array
}

export interface WorldBox {
  readonly left: number
  readonly right: number
  readonly top: number
  readonly bottom: number
}

const clampInt = (v: number, lo: number, hi: number): number =>
  v < lo ? lo : v > hi ? hi : v

/**
 * Convert a horizontal world interval `[xLeft, xRight]` to clamped inclusive bin indices `[lo, hi]`.
 */
export function worldXToBinRange(
  xOrigin: number,
  binWidth: number,
  binCount: number,
  xLeft: number,
  xRight: number
): readonly [number, number] {
  if (binCount <= 0 || binWidth <= 0) return [0, -1]
  const lo = clampInt(Math.floor((xLeft - xOrigin) / binWidth), 0, binCount - 1)
  const hi = clampInt(Math.floor((xRight - xOrigin) / binWidth), lo, binCount - 1)
  return [lo, hi]
}

/**
 * Stamp one measured world bounding box into a rigid block's horizontal ink profile.
 */
export function stampBlockInkRange(
  profile: BlockInkProfile,
  blockTopY: number,
  blockBotY: number,
  boxTop: number,
  boxBottom: number,
  boxLeft: number,
  boxRight: number,
  horizPad = INK_BIN_HORIZ_PAD
): void {
  if (
    profile.binCount <= 0 ||
    !Number.isFinite(boxTop) ||
    !Number.isFinite(boxBottom) ||
    !Number.isFinite(boxLeft) ||
    !Number.isFinite(boxRight)
  ) {
    return
  }
  const topEx = Math.max(0, Math.ceil(blockTopY - boxTop))
  const botEx = Math.max(0, Math.ceil(boxBottom - blockBotY))
  if (topEx <= 0 && botEx <= 0) return

  const [lo, hi] = worldXToBinRange(
    profile.xOrigin,
    profile.binWidth,
    profile.binCount,
    boxLeft - horizPad,
    boxRight + horizPad
  )
  const topArr = profile.top
  const botArr = profile.bottom
  for (let k = lo; k <= hi; k++) {
    if (topEx > topArr[k]) topArr[k] = topEx
    if (botEx > botArr[k]) botArr[k] = botEx
  }
}

/**
 * Matching-X vertical clearance between adjacent visible blocks `A` (above) and `B` (below)
 * over horizontal bin range `[binLo..binHi]`.
 * Strictly satisfies `max_x(b_A(x) + t_B(x)) <= max_x b_A(x) + max_x t_B(x)`.
 */
export function computeProfilePairGap(
  profileA: BlockInkProfile,
  profileB: BlockInkProfile,
  binLo: number,
  binHi: number,
  minBlockGap: number,
  clearance: number
): number {
  const n = Math.min(profileA.binCount, profileB.binCount)
  if (n <= 0) return minBlockGap
  const lo = clampInt(binLo, 0, n - 1)
  const hi = clampInt(binHi, lo, n - 1)
  const botA = profileA.bottom
  const topB = profileB.top
  let maxSum = 0
  for (let k = lo; k <= hi; k++) {
    const sum = botA[k] + topB[k]
    if (sum > maxSum) maxSum = sum
  }
  return Math.max(minBlockGap, maxSum + clearance)
}

export function computeProfileMaxTop(
  profile: BlockInkProfile,
  binLo: number,
  binHi: number
): number {
  if (profile.binCount <= 0) return 0
  const lo = clampInt(binLo, 0, profile.binCount - 1)
  const hi = clampInt(binHi, lo, profile.binCount - 1)
  const arr = profile.top
  let best = 0
  for (let k = lo; k <= hi; k++) {
    if (arr[k] > best) best = arr[k]
  }
  return best
}

export function computeProfileMaxBottom(
  profile: BlockInkProfile,
  binLo: number,
  binHi: number
): number {
  if (profile.binCount <= 0) return 0
  const lo = clampInt(binLo, 0, profile.binCount - 1)
  const hi = clampInt(binHi, lo, profile.binCount - 1)
  const arr = profile.bottom
  let best = 0
  for (let k = lo; k <= hi; k++) {
    if (arr[k] > best) best = arr[k]
  }
  return best
}

/**
 * Compute viewport-independent coarse per-block ink pads and native span heights once.
 */
export function buildCoarseBlockProjections(
  staffGeoms: readonly StaffGeom[],
  blocks: readonly RigidBlock[],
  inkTable: MeasureInkTable
): {
  blockTopPad: Float32Array
  blockBotPad: Float32Array
  blockSpanH: Float64Array
} {
  const measureCount = Math.max(1, inkTable.measureCount)
  const staffCount = staffGeoms.length
  const blockCount = blocks.length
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

  return { blockTopPad, blockBotPad, blockSpanH }
}

/**
 * Allocate empty per-block horizontal ink profiles spanning all measures cleanly.
 */
export function allocateBlockInkProfiles(
  blocks: readonly RigidBlock[],
  measureGeoms: readonly MeasureGeom[],
  medianStaffHeight: number
): {
  xOrigin: number
  binWidth: number
  binCount: number
  profiles: BlockInkProfile[]
} {
  let minX = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  for (let i = 0; i < measureGeoms.length; i++) {
    const m = measureGeoms[i]
    const l = Math.min(m.left, m.inkLeft)
    const r = Math.max(m.right, m.inkRight)
    if (Number.isFinite(l) && l < minX) minX = l
    if (Number.isFinite(r) && r > maxX) maxX = r
  }
  if (!Number.isFinite(minX) || !Number.isFinite(maxX) || maxX <= minX) {
    minX = 0
    maxX = Math.max(1000, measureGeoms.length * 4000)
  }

  const baseBin = Math.max(
    64,
    Math.round(Math.max(1, medianStaffHeight) * (DEFAULT_INK_BIN_WIDTH / 720))
  )
  const padX = baseBin * 2
  const xOrigin = Math.floor(minX - padX)
  const totalSpan = Math.max(baseBin, Math.ceil(maxX + padX) - xOrigin)
  let binWidth = baseBin
  let binCount = Math.ceil(totalSpan / binWidth) + 1
  if (binCount > MAX_INK_BIN_COUNT) {
    binWidth = Math.ceil(totalSpan / (MAX_INK_BIN_COUNT - 1))
    binCount = Math.ceil(totalSpan / binWidth) + 1
  }

  const profiles: BlockInkProfile[] = blocks.map((blk) => ({
    blockId: blk.id,
    xOrigin,
    binWidth,
    binCount,
    top: new Float32Array(binCount),
    bottom: new Float32Array(binCount),
  }))

  return { xOrigin, binWidth, binCount, profiles }
}

/**
 * Refine a protruding `<g class="staff">` cell horizontally by measuring its direct notation
 * groups (`<g class="layer">` direct children: notes, chords, beams, tuplets, rests, clefs, etc.).
 * Only called when the coarse staff `getBBox()` actually extends outside `[blockTopY, blockBotY]`.
 * Falls back conservatively to the full staff box if any non-layer child or unexpected structure
 * accounts for the excursion.
 */
export function stampRefinedStaffInk(
  staffEl: SVGGElement,
  coarseBox: WorldBox,
  profile: BlockInkProfile,
  blockTopY: number,
  blockBotY: number,
  mapBBox: (el: SVGGraphicsElement) => WorldBox | null
): void {
  const coarseTopEx = Math.max(0, Math.ceil(blockTopY - coarseBox.top))
  const coarseBotEx = Math.max(0, Math.ceil(coarseBox.bottom - blockBotY))
  if (coarseTopEx <= 0 && coarseBotEx <= 0) return

  let maxMeasuredTopEx = 0
  let maxMeasuredBotEx = 0
  let childCount = 0

  for (const child of Array.from(staffEl.children)) {
    const tag = child.tagName.toLowerCase()
    if (tag === 'path') continue
    if (tag === 'g' && child.classList.contains('layer')) {
      for (const item of Array.from(child.children)) {
        const box = mapBBox(item as SVGGraphicsElement)
        if (!box) continue
        childCount++
        const tEx = Math.max(0, Math.ceil(blockTopY - box.top))
        const bEx = Math.max(0, Math.ceil(box.bottom - blockBotY))
        if (tEx > maxMeasuredTopEx) maxMeasuredTopEx = tEx
        if (bEx > maxMeasuredBotEx) maxMeasuredBotEx = bEx
        if (tEx > 0 || bEx > 0) {
          stampBlockInkRange(profile, blockTopY, blockBotY, box.top, box.bottom, box.left, box.right)
        }
      }
    } else if (tag === 'g') {
      const box = mapBBox(child as SVGGraphicsElement)
      if (!box) continue
      childCount++
      const tEx = Math.max(0, Math.ceil(blockTopY - box.top))
      const bEx = Math.max(0, Math.ceil(box.bottom - blockBotY))
      if (tEx > maxMeasuredTopEx) maxMeasuredTopEx = tEx
      if (bEx > maxMeasuredBotEx) maxMeasuredBotEx = bEx
      if (tEx > 0 || bEx > 0) {
        stampBlockInkRange(profile, blockTopY, blockBotY, box.top, box.bottom, box.left, box.right)
      }
    }
  }

  // Conservative safety net: if some unexplained ink wasn't captured by child measurement,
  // stamp the coarse box so we NEVER under-measure vertical clearance.
  if (
    childCount === 0 ||
    maxMeasuredTopEx + 40 < coarseTopEx ||
    maxMeasuredBotEx + 40 < coarseBotEx
  ) {
    stampBlockInkRange(
      profile,
      blockTopY,
      blockBotY,
      coarseBox.top,
      coarseBox.bottom,
      coarseBox.left,
      coarseBox.right
    )
  }
}

/**
 * Deduplicate and merge overlapping identical-span `StaffDependency` entries for fast queries.
 */
export function normalizeStaffDependencies(
  raw: readonly StaffDependency[]
): StaffDependency[] {
  if (raw.length <= 1) return [...raw]
  const sorted = [...raw].sort(
    (a, b) =>
      a.firstBlock - b.firstBlock ||
      a.lastBlock - b.lastBlock ||
      a.xLeft - b.xLeft ||
      a.xRight - b.xRight
  )
  const merged: StaffDependency[] = []
  for (const dep of sorted) {
    const prev = merged[merged.length - 1]
    if (
      prev &&
      prev.firstBlock === dep.firstBlock &&
      prev.lastBlock === dep.lastBlock &&
      dep.xLeft <= prev.xRight + 64
    ) {
      merged[merged.length - 1] = {
        ...prev,
        xRight: Math.max(prev.xRight, dep.xRight),
      }
    } else {
      merged.push(dep)
    }
  }
  return merged
}

/**
 * Build a synthetic `SceneInkGeometry` directly from a coarse `MeasureInkTable` (plus optional
 * custom profiles, dependencies, or families) for unit tests and non-DOM environments.
 */
export function buildSyntheticSceneInkGeometry(input: {
  readonly staffGeoms: readonly StaffGeom[]
  readonly blocks: readonly RigidBlock[]
  readonly measureGeoms: readonly MeasureGeom[]
  readonly coarse: MeasureInkTable
  readonly medianStaffHeight: number
  readonly familyByBlock?: readonly (string | null)[]
  readonly dependencies?: readonly StaffDependency[]
  readonly generation?: number
}): SceneInkGeometry {
  const { staffGeoms, blocks, measureGeoms, coarse, medianStaffHeight } = input
  const { blockTopPad, blockBotPad, blockSpanH } = buildCoarseBlockProjections(
    staffGeoms,
    blocks,
    coarse
  )
  const { xOrigin, binWidth, binCount, profiles } = allocateBlockInkProfiles(
    blocks,
    measureGeoms,
    medianStaffHeight
  )

  const M = Math.min(measureGeoms.length, coarse.measureCount)
  const B = blocks.length
  for (let seq = 0; seq < M; seq++) {
    const mg = measureGeoms[seq]
    for (let b = 0; b < B; b++) {
      const blk = blocks[b]
      const bTopY = staffGeoms[blk.startStaff]?.topY ?? 0
      const bBotY = staffGeoms[blk.endStaff]?.bottomY ?? 0
      const topEx = blockTopPad[seq * B + b]
      const botEx = blockBotPad[seq * B + b]
      if (topEx > 0 || botEx > 0) {
        stampBlockInkRange(
          profiles[b],
          bTopY,
          bBotY,
          bTopY - topEx,
          bBotY + botEx,
          mg.left,
          mg.right,
          0
        )
      }
    }
  }

  return {
    generation: input.generation ?? 1,
    staffCount: staffGeoms.length,
    blockCount: B,
    measureCount: Math.max(1, coarse.measureCount),
    coarse,
    xOrigin,
    binWidth,
    binCount,
    profiles,
    dependencies: normalizeStaffDependencies(input.dependencies ?? []),
    familyByBlock:
      input.familyByBlock && input.familyByBlock.length === B
        ? input.familyByBlock
        : new Array<string | null>(B).fill(null),
    blockTopPad,
    blockBotPad,
    blockSpanH,
  }
}
