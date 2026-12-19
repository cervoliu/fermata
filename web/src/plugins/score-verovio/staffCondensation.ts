import type { AlignmentPoint } from '../../core/types'
import { timeToTick } from '../../core/tickMapper'
import type { MeasureGeom } from './scrollCamera'
import type { StaffGeom } from './staffGutter'
import { queryActiveStavesInRange, StaffActivityIndex } from './staffActivity'

export const SMOOTH_CONDENSE_RISE_SEC = 0.24
export const SMOOTH_CONDENSE_HOLD_SEC = 0.60
export const SMOOTH_CONDENSE_FALL_SEC = 0.24

/**
 * Playhead-centered active condensation horizon as fractions of the visible left/right score area.
 * Keeping the horizon focused (~0.25 behind, ~0.30 ahead — roughly 1–1.5 bars ahead at 1080p)
 * hides instruments resting through long passages (e.g. percussion or brass entering 3–5 bars later
 * in slow symphonic Adagios) while still opening incoming staves smoothly well before the playhead.
 */
export const CONDENSE_LOOKBEHIND_RATIO = 0.25
export const CONDENSE_LOOKAHEAD_RATIO = 0.30
export const AGGRESSIVE_CONDENSE_STAFF_THRESHOLD = 12

export function computeCondensationWindowMargins(
  playheadX: number,
  gutterWidth: number,
  hostW: number,
  scale: number,
  aggressive = false
): { leftMarginWorld: number; rightMarginWorld: number } {
  const safeScale = Math.max(0.001, scale)
  const leftRatio = aggressive ? CONDENSE_LOOKBEHIND_RATIO : 1
  const rightRatio = aggressive ? CONDENSE_LOOKAHEAD_RATIO : 1
  return {
    leftMarginWorld: Math.max(0, ((playheadX - gutterWidth) * leftRatio) / safeScale),
    rightMarginWorld: Math.max(0, ((hostW - playheadX) * rightRatio) / safeScale),
  }
}

export interface TimeInterval {
  readonly startSec: number
  readonly endSec: number
}

export interface BuildDeterministicCondensationPlanInput {
  readonly staffGeoms: readonly StaffGeom[]
  readonly measureGeoms: readonly MeasureGeom[]
  readonly activityIndex: StaffActivityIndex
  readonly alignment: readonly AlignmentPoint[]
  readonly durationSec: number
  readonly globalDelayMs: number
  readonly worldXAtTick: (tick: number) => number
  readonly leftMarginWorld: number
  readonly rightMarginWorld: number
  readonly origWorldTopY: number
  readonly origWorldBottomY: number
  readonly inkEnvelopes?: readonly StaffInkEnvelope[]
}

export interface DeterministicCondensationPlan {
  readonly staffCount: number
  readonly groupCount: number
  readonly durationSec: number
  readonly staffGeoms: readonly StaffGeom[]
  readonly origWorldTopY: number
  readonly origWorldBottomY: number
  readonly inkEnvelopes?: readonly StaffInkEnvelope[]
  readonly staffGroups: readonly (readonly number[])[]
  readonly staffToGroupIdx: Int32Array
  /** Merged, sorted, non-overlapping active media-time intervals per group index */
  readonly groupActiveIntervals: readonly (readonly TimeInterval[])[]
  /** Visible media-time intervals per unfolded measure (empty when never visible) */
  readonly measureVisibleIntervals: readonly (readonly TimeInterval[])[]
  readonly riseSec: number
  readonly holdSec: number
  readonly fallSec: number
}

export interface MaxCondensedHeightInput {
  readonly staffGeoms: readonly StaffGeom[]
  readonly measureGeoms: readonly MeasureGeom[]
  readonly activityIndex: StaffActivityIndex
  readonly origWorldTopY: number
  readonly origWorldBottomY: number
  readonly inkEnvelopes?: readonly StaffInkEnvelope[]
}

export interface ContinuousScoreScaleParams {
  readonly hostH: number
  readonly scoreAreaW: number
  readonly verticalPadPx: number
  readonly medianStaffHeight: number
  readonly typicalRefWorldH: number
  readonly adaptiveCondense: boolean
  readonly isCaptureSurface: boolean
  readonly condensationInput: MaxCondensedHeightInput
}

export interface StaffInkEnvelope {
  /** Conservative ink headroom above staffGeoms[i].topY in Verovio world units */
  topPad: number
  /** Conservative ink footroom below staffGeoms[i].bottomY in Verovio world units */
  bottomPad: number
}

export interface CompactedVerticalLayout {
  readonly weights: Float32Array
  readonly compactedTopY: Float32Array
  readonly compactedBottomY: Float32Array
  readonly compactedCenterY: Float32Array
  readonly deltaY: Float32Array
  /** Contiguous rigid block index for each staff (staves sharing a coupled block have equal index) */
  readonly staffToBlockIdx: Int32Array
  /** Smoothly interpolated top-of-system deltaY for measure numbers, tempo, and rehearsal marks */
  readonly topAnchorDeltaY: number
  /** Continuous compacted bounds used for smooth vertical centering (zero step jumps) */
  readonly worldTopY: number
  readonly worldBottomY: number
  /** Clipping-safe union of continuous bounds and actual rigid translated ink extents of all visible blocks */
  readonly inkWorldTopY: number
  readonly inkWorldBottomY: number
  /** True when every staff has exact full weight 1 (exact identity with uncondensed Verovio layout) */
  readonly isIdentity: boolean
}

export interface CondensationUpdateOpts {
  enabled: boolean
  deterministic: boolean
  reducedMotion: boolean
  snapImmediate: boolean
}

// The playhead sits at ~30% from the left, so the visible right edge (visLast) already gives
// 4-8 bars of natural sight-reading lead time. Trigger staff entry right as an active measure
// reaches the visible viewport (0 extra bars past visLast) and fold cleanly once off the left edge.
const ENTER_LOOKBEHIND_BARS = 0
const ENTER_LOOKAHEAD_BARS = 0
const EXIT_LOOKBEHIND_BARS = 0
const EXIT_LOOKAHEAD_BARS = 1
const GROUP_RELEASE_HOLD_MS = 600
const ANIM_DURATION_MS = 240

function fillAllOne(len: number): Uint8Array {
  const arr = new Uint8Array(len)
  arr.fill(1)
  return arr
}

function hasAnyActive(mask: Uint8Array): boolean {
  for (let i = 0; i < mask.length; i++) {
    if (mask[i]) return true
  }
  return false
}

function masksEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/**
 * Stateless, history-independent active staff selection for deterministic rendering (`__renderAt`)
 * and post-seek snap baselines. Guarantees identical output regardless of how the tick was reached.
 *
 * When a visible window is completely silent (e.g. a grand pause wider than the viewport), falls
 * back deterministically to the nearest preceding active measure (or nearest following active
 * measure during a silent intro), and only shows all staves when the entire movement is silent.
 * This keeps grand pauses consistent with interactive retention and prevents full-ensemble bloat
 * or vertical cropping under capture scaling.
 */
export function deriveDeterministicActiveMask(
  index: StaffActivityIndex,
  visFirst: number,
  visLast: number
): Uint8Array {
  if (index.staffCount <= 1 || index.measureCount === 0) {
    return fillAllOne(index.staffCount)
  }
  const lo = Math.max(0, Math.min(index.measureCount - 1, visFirst - ENTER_LOOKBEHIND_BARS))
  const hi = Math.max(lo, Math.min(index.measureCount - 1, visLast + ENTER_LOOKAHEAD_BARS))
  const mask = queryActiveStavesInRange(index, lo, hi)
  if (hasAnyActive(mask)) {
    return mask
  }
  for (let m = lo - 1; m >= 0; m--) {
    const row = index.measureActivity[m]
    if (hasAnyActive(row)) {
      return new Uint8Array(row)
    }
  }
  for (let m = hi + 1; m < index.measureCount; m++) {
    const row = index.measureActivity[m]
    if (hasAnyActive(row)) {
      return new Uint8Array(row)
    }
  }
  // Entire movement is silent: show all staves so empty scores remain legible and deterministic
  return fillAllOne(index.staffCount)
}

/**
 * Compute compacted vertical positions for all staves given presence weights in [0, 1].
 *
 * Guarantees:
 * - Exact identity (`deltaY[i] === 0`, original `worldTopY`/`worldBottomY`) when all `weights[i] === 1`.
 * - Smooth C1 vertical displacement with ink-aware gaps when intermediate staves collapse.
 * - Smoothly interpolated `topAnchorDeltaY` so measure numbers & tempo markings glide with the
 *   topmost active staff without discrete jumps.
 */
export function computeCompactedVerticalLayout(
  staffGeoms: readonly StaffGeom[],
  origWorldTopY: number,
  origWorldBottomY: number,
  weights: Float32Array,
  inkEnvelopes?: readonly StaffInkEnvelope[],
  staffToGroupIdx?: Int32Array
): CompactedVerticalLayout {
  // M-R5: Always snapshot weights so committed layouts are immutable even if the controller updates later
  const weightSnapshot = new Float32Array(weights)
  const n = staffGeoms.length
  const compactedTopY = new Float32Array(n)
  const compactedBottomY = new Float32Array(n)
  const compactedCenterY = new Float32Array(n)
  const deltaY = new Float32Array(n)

  if (n === 0) {
    return {
      weights: weightSnapshot,
      compactedTopY,
      compactedBottomY,
      compactedCenterY,
      deltaY,
      staffToBlockIdx: new Int32Array(0),
      topAnchorDeltaY: 0,
      worldTopY: origWorldTopY,
      worldBottomY: origWorldBottomY,
      inkWorldTopY: origWorldTopY,
      inkWorldBottomY: origWorldBottomY,
      isIdentity: true,
    }
  }

  // M-R4: Partition contiguous coupled staves (e.g. Harp I grand staff) into rigid vertical blocks.
  // Every staff inside a coupled block receives the EXACT SAME deltaY at ALL animation weights (0..1),
  // so internal grand-staff spacing and opening braces NEVER distort or overlap mid-animation!
  const blocks: Array<{ start: number; end: number }> = []
  const staffToBlockIdx = new Int32Array(n)
  let bStart = 0
  while (bStart < n) {
    let bEnd = bStart
    if (staffToGroupIdx) {
      const gId = staffToGroupIdx[bStart]
      while (bEnd + 1 < n && staffToGroupIdx[bEnd + 1] === gId) {
        bEnd++
      }
    }
    const bi = blocks.length
    for (let s = bStart; s <= bEnd; s++) {
      staffToBlockIdx[s] = bi
    }
    blocks.push({ start: bStart, end: bEnd })
    bStart = bEnd + 1
  }

  // Restrict identity shortcut strictly to exact w === 1 for all staves (zero discontinuity near 1)
  let isIdentity = true
  for (let i = 0; i < n; i++) {
    if (weightSnapshot[i] !== 1) {
      isIdentity = false
      break
    }
  }

  if (isIdentity) {
    for (let i = 0; i < n; i++) {
      compactedTopY[i] = staffGeoms[i].topY
      compactedBottomY[i] = staffGeoms[i].bottomY
      compactedCenterY[i] = staffGeoms[i].centerY
      deltaY[i] = 0
    }
    return {
      weights: weightSnapshot,
      compactedTopY,
      compactedBottomY,
      compactedCenterY,
      deltaY,
      staffToBlockIdx,
      topAnchorDeltaY: 0,
      worldTopY: origWorldTopY,
      worldBottomY: origWorldBottomY,
      inkWorldTopY: origWorldTopY,
      inkWorldBottomY: origWorldBottomY,
      isIdentity: true,
    }
  }

  // Compute median natural inter-staff gap from Verovio's own layout
  const finiteGaps: number[] = []
  for (let i = 0; i < n - 1; i++) {
    finiteGaps.push(Math.max(240, staffGeoms[i + 1].topY - staffGeoms[i].bottomY))
  }
  finiteGaps.sort((a, b) => a - b)
  const medianGap = finiteGaps.length > 0 ? finiteGaps[finiteGaps.length >>> 1] : 1100

  let minWeight = 1
  let maxWeight = 0
  const blockCount = blocks.length
  const blockWeights = new Float32Array(blockCount)
  for (let bi = 0; bi < blockCount; bi++) {
    const { start, end } = blocks[bi]
    let bw = 0
    for (let s = start; s <= end; s++) {
      const w = clamp01(weightSnapshot[s])
      if (w < minWeight) minWeight = w
      if (w > maxWeight) maxWeight = w
      if (w > bw) bw = w
    }
    blockWeights[bi] = bw
  }

  const suffixMaxBlockW = new Float32Array(blockCount)
  for (let bi = blockCount - 2; bi >= 0; bi--) {
    suffixMaxBlockW[bi] = Math.max(blockWeights[bi + 1], suffixMaxBlockW[bi + 1])
  }

  const topOrigin = staffGeoms[0].topY
  const origHeadroom = Math.max(320, staffGeoms[0].topY - origWorldTopY)
  const origFootroom = Math.max(320, origWorldBottomY - staffGeoms[n - 1].bottomY)

  let cursorY = topOrigin
  let minVisTop = topOrigin - origHeadroom
  let maxVisBot = topOrigin + origFootroom
  let minInkTop = Number.POSITIVE_INFINITY
  let maxInkBot = Number.NEGATIVE_INFINITY

  let remainingAbove = 1
  let smoothTopY = topOrigin
  let smoothTopWeightSum = 0
  let weightedTopAccum = 0

  for (let bi = 0; bi < blockCount; bi++) {
    const { start, end } = blocks[bi]
    const blockW = blockWeights[bi]

    const blockOrigTop = staffGeoms[start].topY
    const blockOrigBot = staffGeoms[end].bottomY
    const blockSpan = blockOrigBot - blockOrigTop
    const blockDeltaY = cursorY - blockOrigTop

    for (let s = start; s <= end; s++) {
      const sg = staffGeoms[s]
      const placedTop = sg.topY + blockDeltaY
      const placedBot = sg.bottomY + blockDeltaY
      compactedTopY[s] = placedTop
      compactedBottomY[s] = placedBot
      compactedCenterY[s] = placedTop + sg.height * 0.5
      deltaY[s] = blockDeltaY
    }

    const padTop = inkEnvelopes?.[start]?.topPad ?? 520
    const padBot = inkEnvelopes?.[end]?.bottomPad ?? 520

    if (blockW > 0) {
      minVisTop = Math.min(minVisTop, cursorY - padTop * blockW)
      maxVisBot = Math.max(maxVisBot, cursorY + (blockSpan + padBot) * blockW)

      const share = Math.min(remainingAbove, blockW)
      if (share > 0) {
        weightedTopAccum += cursorY * share
        smoothTopWeightSum += share
        remainingAbove -= share
      }
    }

    // Track actual rigid translated ink extents across EVERY staff in the block (matches visibility threshold 0.002)
    if (blockW > 0.002) {
      for (let s = start; s <= end; s++) {
        const sg = staffGeoms[s]
        const sPadTop = inkEnvelopes?.[s]?.topPad ?? 520
        const sPadBot = inkEnvelopes?.[s]?.bottomPad ?? 520
        minInkTop = Math.min(minInkTop, sg.topY + blockDeltaY - sPadTop)
        maxInkBot = Math.max(maxInkBot, sg.bottomY + blockDeltaY + sPadBot)
      }
    }

    // Inter-block gap: continuous blend from rawOrigGaps[end] (when next block is fully visible)
    // toward full ink-safe clearance against the ACTUAL next visible block below (never a collapsed
    // intervening staff) as intervening blocks collapse — guaranteeing zero discontinuity at 0 or 1
    // and zero dynamic/tempo text overlap across collapsed staves.
    let effectiveGap = 0
    if (bi < blockCount - 1) {
      const nextVisibleWeight = suffixMaxBlockW[bi]
      const gapWeight = Math.min(blockW, nextVisibleWeight)
      if (gapWeight > 0) {
        const nextDirectW = blockWeights[bi + 1]
        const skipBlend = 1 - nextDirectW
        const env = inkEnvelopes?.[end]
        let nextTopPad = 360
        if (inkEnvelopes) {
          let rem = 1
          let topPadSum = 0
          let topPadW = 0
          for (let k = bi + 1; k < blockCount && rem > 1e-6; k++) {
            const kw = blockWeights[k]
            if (kw <= 0) continue
            const share = Math.min(rem, kw)
            topPadSum += (inkEnvelopes[blocks[k].start]?.topPad ?? 360) * share
            topPadW += share
            rem -= share
          }
          if (topPadW > 0) nextTopPad = topPadSum / topPadW
        }
        const safeGap = env
          ? Math.max(medianGap, env.bottomPad + nextTopPad + 160)
          : medianGap
        const rawGap = Math.max(0, staffGeoms[end + 1].topY - staffGeoms[end].bottomY)
        const targetGap = rawGap + (Math.max(rawGap, Math.max(240, safeGap)) - rawGap) * skipBlend
        effectiveGap = targetGap * gapWeight
      }
    }

    cursorY += blockSpan * blockW + effectiveGap
  }

  if (smoothTopWeightSum > 0) {
    smoothTopY = weightedTopAccum / smoothTopWeightSum
  }

  // Reserve extra top headroom when staff 0 collapses so top-pinned tempo/rehearsal markings
  // lifted above the newly exposed top staff's local upper ink never clip against the top edge.
  const topCollapsedFrac = blockCount > 0 ? 1 - blockWeights[0] : 0
  if (topCollapsedFrac > 0) {
    const reservedTop = smoothTopY - origHeadroom - 480 * topCollapsedFrac
    minVisTop = Math.min(minVisTop, reservedTop)
    minInkTop = Math.min(minInkTop, reservedTop)
  }

  // Smoothly blend bounds to original system extents at both identity (minWeight -> 1) and all-zero (maxWeight -> 0)
  const rawWorldBottomY = Math.max(maxVisBot, cursorY + origFootroom)
  const origBlend = Math.max(minWeight, 1 - maxWeight)
  const worldTopY = minVisTop + (origWorldTopY - minVisTop) * origBlend
  const worldBottomY = rawWorldBottomY + (origWorldBottomY - rawWorldBottomY) * origBlend
  const inkWorldTopY = Math.min(worldTopY, minInkTop)
  const inkWorldBottomY = Math.max(worldBottomY, maxInkBot)

  return {
    weights: weightSnapshot,
    compactedTopY,
    compactedBottomY,
    compactedCenterY,
    deltaY,
    staffToBlockIdx,
    topAnchorDeltaY: smoothTopY - staffGeoms[0].topY,
    worldTopY,
    worldBottomY,
    inkWorldTopY,
    inkWorldBottomY,
    isIdentity: false,
  }
}

/**
 * Pure finite-duration condensation controller with per-group hysteresis, release hold timers,
 * stateless deterministic override, and interruptible cubic ease-out transitions.
 */
export class StaffCondensationController {
  private readonly staffCount: number
  private readonly groupCount: number
  private readonly currentWeights: Float32Array
  private readonly startWeights: Float32Array
  private targetMask: Uint8Array
  private readonly groupHoldUntilMs: Float64Array
  private animStartMs = 0
  private animDurationMs = 0
  private animating = false
  private initialized = false
  private version = 0

  constructor(private readonly index: StaffActivityIndex) {
    this.staffCount = index.staffCount
    this.groupCount = index.staffGroups.length
    this.currentWeights = new Float32Array(this.staffCount).fill(1)
    this.startWeights = new Float32Array(this.staffCount).fill(1)
    this.targetMask = fillAllOne(this.staffCount)
    this.groupHoldUntilMs = new Float64Array(this.groupCount)
  }

  getVersion(): number {
    return this.version
  }

  isAnimating(): boolean {
    return this.animating
  }

  getCurrentWeights(): Float32Array {
    return this.currentWeights
  }

  /**
   * Freeze an in-flight animation at the ALREADY-COMMITTED weights without advancing/mutating them
   * (used when pointer drag begins so already-attached and newly-reattached virtualized measures
   * share 100% consistent weights & displacements mid-drag — M-R5).
   */
  freezeAnimation(): void {
    if (!this.animating) return
    this.startWeights.set(this.currentWeights)
    this.animating = false
    this.animDurationMs = 0
  }

  /**
   * Recompute target active staves for the visible measure range and start/snap transitions.
   * Returns true if weights changed or an animation is in flight.
   */
  updateTarget(
    visFirst: number,
    visLast: number,
    nowMs: number,
    opts: CondensationUpdateOpts
  ): boolean {
    if (this.staffCount <= 1 || this.index.measureCount === 0) {
      return false
    }

    // Sample current animated weights before changing targets so mid-flight interruptions stay smooth
    if (this.animating) {
      this.sample(nowMs)
    }

    let nextMask: Uint8Array
    const shouldSnap =
      opts.deterministic || opts.reducedMotion || opts.snapImmediate || !this.initialized

    if (!opts.enabled) {
      nextMask = fillAllOne(this.staffCount)
      this.groupHoldUntilMs.fill(0)
    } else if (opts.deterministic) {
      // Strictly stateless deterministic layout (H7)
      nextMask = deriveDeterministicActiveMask(this.index, visFirst, visLast)
      this.groupHoldUntilMs.fill(0)
    } else if (opts.snapImmediate || !this.initialized) {
      nextMask = deriveDeterministicActiveMask(this.index, visFirst, visLast)
      this.groupHoldUntilMs.fill(0)
      for (let g = 0; g < this.groupCount; g++) {
        const rep = this.index.staffGroups[g][0]
        if (nextMask[rep]) {
          this.groupHoldUntilMs[g] = nowMs + GROUP_RELEASE_HOLD_MS
        }
      }
    } else {
      const enterMask = queryActiveStavesInRange(
        this.index,
        visFirst - ENTER_LOOKBEHIND_BARS,
        visLast + ENTER_LOOKAHEAD_BARS
      )
      const exitMask = queryActiveStavesInRange(
        this.index,
        visFirst - EXIT_LOOKBEHIND_BARS,
        visLast + EXIT_LOOKAHEAD_BARS
      )

      nextMask = new Uint8Array(this.staffCount)
      for (let g = 0; g < this.groupCount; g++) {
        const grp = this.index.staffGroups[g]
        const rep = grp[0]
        const wasActive = this.targetMask[rep] === 1
        const inEnter = enterMask[rep] === 1
        const inExit = exitMask[rep] === 1

        let keep = false
        if (inEnter) {
          keep = true
          this.groupHoldUntilMs[g] = nowMs + GROUP_RELEASE_HOLD_MS
        } else if (wasActive && (inExit || nowMs < this.groupHoldUntilMs[g])) {
          keep = true
        }

        if (keep) {
          for (const s of grp) nextMask[s] = 1
        }
      }

      if (!hasAnyActive(nextMask)) {
        // Silent passage: retain previous active set so the score never collapses to empty space
        nextMask = hasAnyActive(this.targetMask)
          ? new Uint8Array(this.targetMask)
          : fillAllOne(this.staffCount)
      }
    }

    this.initialized = true

    if (shouldSnap) {
      const changed =
        !masksEqual(nextMask, this.targetMask) ||
        this.animating ||
        this.weightsDifferFromMask(nextMask)
      this.targetMask = nextMask
      for (let i = 0; i < this.staffCount; i++) {
        const v = nextMask[i] ? 1 : 0
        this.currentWeights[i] = v
        this.startWeights[i] = v
      }
      this.animating = false
      this.animDurationMs = 0
      if (changed) this.version++
      return changed
    }

    if (
      !masksEqual(nextMask, this.targetMask) ||
      (!this.animating && this.weightsDifferFromMask(nextMask))
    ) {
      this.targetMask = nextMask
      this.startWeights.set(this.currentWeights)
      this.animStartMs = nowMs
      this.animDurationMs = ANIM_DURATION_MS
      this.animating = true
      this.version++
      return true
    }

    return this.animating
  }

  /**
   * Advance the finite-duration cubic ease-out transition to `nowMs`.
   * Returns true if weights mutated on this tick.
   */
  sample(nowMs: number): boolean {
    if (!this.animating) return false
    const elapsed = Math.max(0, nowMs - this.animStartMs)
    const t = this.animDurationMs > 0 ? Math.min(1, elapsed / this.animDurationMs) : 1
    // Smooth cubic ease-out: crisp immediate response, gentle settle to exact 0/1 at t = 1
    const eased = 1 - (1 - t) * (1 - t) * (1 - t)

    for (let i = 0; i < this.staffCount; i++) {
      const target = this.targetMask[i] ? 1 : 0
      this.currentWeights[i] =
        t >= 1 ? target : this.startWeights[i] + (target - this.startWeights[i]) * eased
    }

    if (t >= 1) {
      this.animating = false
    }
    this.version++
    return true
  }

  private weightsDifferFromMask(mask: Uint8Array): boolean {
    for (let i = 0; i < this.staffCount; i++) {
      const target = mask[i] ? 1 : 0
      if (Math.abs(this.currentWeights[i] - target) > 1e-4) return true
    }
    return false
  }
}

function quantizeScaleFloor(scale: number): number {
  const clamped = Math.max(0.001, scale)
  return Number((Math.floor(clamped * 1e6) / 1e6).toFixed(6))
}

function requiredSpanWorldH(layout: CompactedVerticalLayout): number {
  return Math.max(
    1,
    Math.max(layout.worldBottomY, layout.inkWorldBottomY) -
      Math.min(layout.worldTopY, layout.inkWorldTopY)
  )
}

/**
 * Compute the peak compacted vertical world height across EVERY reachable contiguous measure
 * sub-window `[first, last]` that can intersect a score viewport of width `visibleWorldWidth`.
 *
 * Enumerates non-maximal sub-windows as well as maximal ones (because non-uniform inter-staff gaps
 * can make a condensed subset slightly taller than its superset when a collapsed staff widens a
 * neighbor gap to `medianGap`), and resolves silent windows in O(1) via precomputed nearest active
 * measure indices so long silent passages or all-silent movements run in linear time.
 */
export function computeMaxActiveCondensedWorldH(
  input: MaxCondensedHeightInput,
  visibleWorldWidth: number
): number {
  const {
    staffGeoms,
    measureGeoms,
    activityIndex,
    origWorldTopY,
    origWorldBottomY,
    inkEnvelopes,
  } = input
  const fullWorldH = Math.max(1, origWorldBottomY - origWorldTopY)
  const staffCount = staffGeoms.length
  const measureCount = Math.min(measureGeoms.length, activityIndex.measureCount)

  if (
    staffCount <= 1 ||
    measureCount === 0 ||
    Number.isNaN(visibleWorldWidth) ||
    visibleWorldWidth <= 0
  ) {
    return fullWorldH
  }

  // Single O(M) backward pass: mark active measures, next active index, and suffix active staff counts
  const measureHasActive = new Uint8Array(measureCount)
  const nextActiveAtOrAfter = new Int32Array(measureCount)
  const suffixActiveCount = new Int32Array(measureCount)
  const suffixSeen = new Uint8Array(staffCount)
  let totalSuffixActive = 0
  let nextActive = -1

  for (let m = measureCount - 1; m >= 0; m--) {
    const row = activityIndex.measureActivity[m]
    let active = 0
    for (let s = 0; s < staffCount; s++) {
      if (row[s]) {
        active = 1
        if (!suffixSeen[s]) {
          suffixSeen[s] = 1
          totalSuffixActive++
        }
      }
    }
    measureHasActive[m] = active
    if (active) nextActive = m
    nextActiveAtOrAfter[m] = nextActive
    suffixActiveCount[m] = totalSuffixActive
  }

  const firstActiveIdx = nextActiveAtOrAfter[0]
  if (firstActiveIdx === -1) {
    // Entire movement is silent: deriveDeterministicActiveMask returns all staves
    return fullWorldH
  }

  const weights = new Float32Array(staffCount)
  const curMask = new Uint8Array(staffCount)
  const seenMasks = new Set<string>()
  let maxWorldH = 0

  const recordMaskHeight = (mask: Uint8Array) => {
    let key = ''
    for (let s = 0; s < staffCount; s++) {
      const active = mask[s] > 0
      key += active ? '1' : '0'
      weights[s] = active ? 1 : 0
    }
    if (seenMasks.has(key)) return
    seenMasks.add(key)
    const layout = computeCompactedVerticalLayout(
      staffGeoms,
      origWorldTopY,
      origWorldBottomY,
      weights,
      inkEnvelopes,
      activityIndex.staffToGroupIdx
    )
    const h = requiredSpanWorldH(layout)
    if (h > maxWorldH) maxWorldH = h
  }

  let lastActiveBefore = -1
  for (let first = 0; first < measureCount; first++) {
    const maxRight =
      visibleWorldWidth === Number.POSITIVE_INFINITY
        ? Number.POSITIVE_INFINITY
        : measureGeoms[first].right + visibleWorldWidth

    let last: number
    if (measureHasActive[first] === 0) {
      // Any silent sub-window starting at `first` resolves in O(1) to preceding (or first) active bar
      const fallbackIdx = lastActiveBefore >= 0 ? lastActiveBefore : firstActiveIdx
      recordMaskHeight(activityIndex.measureActivity[fallbackIdx])
      last = nextActiveAtOrAfter[first]
    } else {
      last = first
    }

    if (last !== -1 && (last === first || measureGeoms[last].left <= maxRight)) {
      curMask.fill(0)
      let activeCount = 0
      const targetSuffixCount = suffixActiveCount[first]

      while (last !== -1 && (last === first || measureGeoms[last].left <= maxRight)) {
        const row = activityIndex.measureActivity[last]
        let changed = false
        for (let s = 0; s < staffCount; s++) {
          if (row[s] && !curMask[s]) {
            curMask[s] = 1
            activeCount++
            changed = true
          }
        }
        if (changed) {
          recordMaskHeight(curMask)
          if (activeCount >= targetSuffixCount) break
        }
        last = last + 1 < measureCount ? nextActiveAtOrAfter[last + 1] : -1
      }
    }

    if (measureHasActive[first] === 1) {
      lastActiveBefore = first
    }
  }

  return maxWorldH > 0 ? maxWorldH : fullWorldH
}

/**
 * Compute the invariant horizontal/vertical zoom scale for ContinuousScoreView.
 *
 * - Interactive mode: unchanged (uses `typicalRefWorldH` for tall scores under adaptiveCondense
 *   with a 22px minimum staff-height readability floor).
 * - Capture mode without adaptiveCondense: fits the full ensemble height into `hostH - verticalPadPx`
 *   so dense orchestral full scores never clip below the viewport when `scrollTop === 0`.
 * - Capture mode with adaptiveCondense: starts from the interactive preview scale and iterates on
 *   quantized scales until the final returned scale satisfies `peakWorldH * scale <= availH`,
 *   falling back to the verified global active-union scale if an adversarial cascade reaches the
 *   iteration cap.
 */
export function computeContinuousScoreScale(params: ContinuousScoreScaleParams): number {
  const {
    hostH,
    scoreAreaW,
    verticalPadPx,
    medianStaffHeight,
    typicalRefWorldH,
    adaptiveCondense,
    isCaptureSurface,
    condensationInput,
  } = params

  const availH = Math.max(1, hostH - verticalPadPx)
  const fullWorldH = Math.max(
    1,
    condensationInput.origWorldBottomY - condensationInput.origWorldTopY
  )
  const safeMedianStaffH = Math.max(1, medianStaffHeight)
  const interactiveMinScale = 22 / safeMedianStaffH
  const maxScale = 56 / safeMedianStaffH

  const interactiveRefWorldH =
    adaptiveCondense && condensationInput.staffGeoms.length > 8
      ? Math.min(fullWorldH, Math.max(1, typicalRefWorldH))
      : fullWorldH
  const interactiveFitScale = Math.max(0.001, availH / interactiveRefWorldH)
  const interactiveScale = Math.max(
    interactiveMinScale,
    Math.min(maxScale, interactiveFitScale)
  )

  if (!isCaptureSurface) {
    return Number(interactiveScale.toFixed(6))
  }

  if (!adaptiveCondense) {
    const fullFitScale = Math.max(0.001, availH / fullWorldH)
    const minScale = Math.min(fullFitScale, interactiveMinScale)
    return quantizeScaleFloor(Math.max(minScale, Math.min(maxScale, fullFitScale)))
  }

  // Capture mode + adaptiveCondense: iterate on final 6-decimal quantized scales until the
  // returned scale itself satisfies the vertical-fit invariant across all reachable windows.
  let candidateScale = Number(interactiveScale.toFixed(6))
  const maxIters = Math.max(32, condensationInput.staffGeoms.length + 8)
  let converged = false

  for (let iter = 0; iter < maxIters; iter++) {
    const visWorldW = Math.max(1, scoreAreaW / candidateScale)
    const peakWorldH = computeMaxActiveCondensedWorldH(condensationInput, visWorldW)
    if (peakWorldH * candidateScale <= availH + 1e-6) {
      converged = true
      break
    }
    if (candidateScale <= 0.001) {
      converged = true
      break
    }
    const neededScale = quantizeScaleFloor(availH / peakWorldH)
    const nextScale =
      neededScale < candidateScale
        ? neededScale
        : Math.max(0.001, Number((candidateScale - 1e-6).toFixed(6)))
    candidateScale = nextScale
  }

  if (!converged) {
    // Verified conservative fallback: global active union across the entire movement cannot grow
    // further at any wider viewport width.
    const globalPeakWorldH = computeMaxActiveCondensedWorldH(
      condensationInput,
      Number.POSITIVE_INFINITY
    )
    const safeFallback = quantizeScaleFloor(availH / globalPeakWorldH)
    candidateScale = Math.min(candidateScale, safeFallback)
  }

  return Number(Math.max(0.001, Math.min(maxScale, candidateScale)).toFixed(6))
}

function clamp01(v: number): number {
  if (v <= 0) return 0
  if (v >= 1) return 1
  return v
}

function easeOutCubic(u: number): number {
  const inv = 1 - clamp01(u)
  return 1 - inv * inv * inv
}

function mergeTimeIntervals(raw: TimeInterval[]): TimeInterval[] {
  if (raw.length <= 1) return raw.slice()
  const sorted = raw
    .slice()
    .sort((a, b) => (a.startSec !== b.startSec ? a.startSec - b.startSec : a.endSec - b.endSec))
  const merged: TimeInterval[] = [sorted[0]]
  for (let i = 1; i < sorted.length; i++) {
    const next = sorted[i]
    const prev = merged[merged.length - 1]
    if (next.startSec <= prev.endSec + 1e-6) {
      if (next.endSec > prev.endSec) {
        merged[merged.length - 1] = { startSec: prev.startSec, endSec: next.endSec }
      }
    } else {
      merged.push(next)
    }
  }
  return merged
}

/**
 * Build a pure, history-independent time-domain condensation plan via exact forward-playback
 * preimages of each measure's visible media-time interval `[tEnter(m), tExit(m)]`.
 *
 * Silent passages inherit the active group mask from the nearest preceding sounding measure
 * (or nearest following sounding measure / all groups if the movement begins with silence)
 * BEFORE any release hold is applied, ensuring grand pauses never collapse to empty space or
 * bloat to the full ensemble.
 */
export function buildDeterministicCondensationPlan(
  input: BuildDeterministicCondensationPlanInput
): DeterministicCondensationPlan {
  const {
    staffGeoms,
    measureGeoms,
    activityIndex,
    alignment,
    durationSec,
    globalDelayMs,
    worldXAtTick,
    leftMarginWorld,
    rightMarginWorld,
    origWorldTopY,
    origWorldBottomY,
    inkEnvelopes,
  } = input

  const safeDuration = Math.max(0, Number.isFinite(durationSec) ? durationSec : 0)
  const staffCount = staffGeoms.length
  const groupCount = activityIndex.staffGroups.length
  const measureCount = Math.min(measureGeoms.length, activityIndex.measureCount)
  const delaySec = (Number.isFinite(globalDelayMs) ? globalDelayMs : 0) / 1000
  const alignPoints = alignment as AlignmentPoint[]
  const playheadXAtTime = (t: number): number =>
    worldXAtTick(timeToTick(Math.max(0, t + delaySec), alignPoints))

  const measureVisibleIntervals: TimeInterval[][] = Array.from({ length: measureCount }, () => [])
  let anyMeasureVisible = false

  if (measureCount > 0) {
    const xStart = playheadXAtTime(0)
    const xEnd = playheadXAtTime(safeDuration)

    for (let m = 0; m < measureCount; m++) {
      const geom = measureGeoms[m]
      const enterTargetX = geom.left - rightMarginWorld
      const exitTargetX = geom.right + leftMarginWorld

      if (xEnd < enterTargetX || xStart > exitTargetX) {
        continue
      }

      let tEnter: number
      if (xStart >= enterTargetX || safeDuration <= 0) {
        tEnter = 0
      } else {
        let lo = 0
        let hi = safeDuration
        for (let iter = 0; iter < 48; iter++) {
          const mid = (lo + hi) * 0.5
          if (playheadXAtTime(mid) >= enterTargetX) {
            hi = mid
          } else {
            lo = mid
          }
        }
        tEnter = hi
      }

      let tExit: number
      if (xEnd <= exitTargetX || safeDuration <= 0) {
        tExit = safeDuration
      } else {
        let lo = tEnter
        let hi = safeDuration
        for (let iter = 0; iter < 48; iter++) {
          const mid = (lo + hi) * 0.5
          if (playheadXAtTime(mid) <= exitTargetX) {
            lo = mid
          } else {
            hi = mid
          }
        }
        tExit = lo
      }

      if (tExit < tEnter) continue

      // Verify midpoint lies inside the visible window (rejects skipped measures on alignment jumps)
      const midX = playheadXAtTime((tEnter + tExit) * 0.5)
      if (midX < enterTargetX || midX > exitTargetX) continue

      measureVisibleIntervals[m].push({ startSec: tEnter, endSec: tExit })
      anyMeasureVisible = true
    }
  }

  const makePlan = (
    groupActiveIntervals: readonly (readonly TimeInterval[])[]
  ): DeterministicCondensationPlan => ({
    staffCount,
    groupCount,
    durationSec: safeDuration,
    staffGeoms,
    origWorldTopY,
    origWorldBottomY,
    inkEnvelopes,
    staffGroups: activityIndex.staffGroups,
    staffToGroupIdx: activityIndex.staffToGroupIdx,
    groupActiveIntervals,
    measureVisibleIntervals,
    riseSec: SMOOTH_CONDENSE_RISE_SEC,
    holdSec: SMOOTH_CONDENSE_HOLD_SEC,
    fallSec: SMOOTH_CONDENSE_FALL_SEC,
  })

  const fullRange: readonly TimeInterval[] = [{ startSec: 0, endSec: safeDuration }]

  // Non-condensable single-group / empty / all-silent / never-visible fallback: all groups always visible
  if (staffCount <= 1 || groupCount <= 1 || measureCount === 0 || !anyMeasureVisible) {
    return makePlan(Array.from({ length: groupCount }, () => fullRange))
  }

  let firstSoundingMeasure = -1
  for (let m = 0; m < measureCount; m++) {
    if (hasAnyActive(activityIndex.measureActivity[m])) {
      firstSoundingMeasure = m
      break
    }
  }

  if (firstSoundingMeasure === -1) {
    return makePlan(Array.from({ length: groupCount }, () => fullRange))
  }

  const rawGroupIntervals: TimeInterval[][] = Array.from({ length: groupCount }, () => [])
  let lastSoundingMeasure = -1

  for (let m = 0; m < measureCount; m++) {
    const row = activityIndex.measureActivity[m]
    let effectiveMask: Uint8Array
    if (hasAnyActive(row)) {
      lastSoundingMeasure = m
      effectiveMask = row
    } else {
      const fallbackIdx = lastSoundingMeasure >= 0 ? lastSoundingMeasure : firstSoundingMeasure
      effectiveMask = activityIndex.measureActivity[fallbackIdx]
    }

    const visList = measureVisibleIntervals[m]
    if (visList.length === 0) continue

    for (let g = 0; g < groupCount; g++) {
      const rep = activityIndex.staffGroups[g][0]
      if (effectiveMask[rep]) {
        for (const vis of visList) {
          rawGroupIntervals[g].push(vis)
        }
      }
    }
  }

  return makePlan(rawGroupIntervals.map((list) => mergeTimeIntervals(list)))
}

/**
 * Pure, stateless random-access sampler for a `DeterministicCondensationPlan`.
 * Evaluating at any `timeSec` produces bit-identical per-staff weights regardless of frame order
 * or chunk boundaries.
 */
export function sampleDeterministicCondensation(
  plan: DeterministicCondensationPlan,
  timeSec: number
): Float32Array {
  const weights = new Float32Array(plan.staffCount)
  if (plan.staffCount === 0) return weights
  if (plan.staffCount === 1 || plan.groupCount <= 1) {
    weights.fill(1)
    return weights
  }

  const t = Math.max(0, Math.min(plan.durationSec, Number.isFinite(timeSec) ? timeSec : 0))
  const { riseSec, holdSec, fallSec, durationSec } = plan

  for (let g = 0; g < plan.groupCount; g++) {
    const intervals = plan.groupActiveIntervals[g]
    let w = 0

    for (let i = 0; i < intervals.length; i++) {
      const { startSec, endSec } = intervals[i]
      const isAtStart = startSec <= 1e-6
      if (!isAtStart && t <= startSec - riseSec) {
        // Intervals are sorted by startSec ascending, so no later interval can contribute
        break
      }

      const isAtEnd = endSec >= durationSec - 1e-6
      const holdEnd = endSec + holdSec
      const fallEnd = holdEnd + fallSec
      if (!isAtEnd && t >= fallEnd) {
        continue
      }

      let contrib = 0
      if (isAtStart && t <= startSec) {
        contrib = 1
      } else if (!isAtStart && t < startSec) {
        const rampStart = startSec - riseSec
        if (t > rampStart) {
          contrib = riseSec > 0 ? easeOutCubic((t - rampStart) / riseSec) : 1
        }
      } else if (isAtEnd || t <= holdEnd) {
        contrib = 1
      } else if (t < fallEnd) {
        contrib = fallSec > 0 ? 1 - easeOutCubic((t - holdEnd) / fallSec) : 0
      }

      if (contrib > w) w = contrib
      if (w >= 1) {
        w = 1
        break
      }
    }

    const grp = plan.staffGroups[g]
    for (let k = 0; k < grp.length; k++) {
      weights[grp[k]] = w
    }
  }

  return weights
}

/**
 * Evaluate the peak compacted vertical world height (including rigid translated ink extents) across
 * a uniform time lattice plus exact transition boundaries and midpoints of `plan`.
 */
export function computePeakCondensedWorldHForPlan(
  plan: DeterministicCondensationPlan,
  sampleFps = 30
): number {
  const fullWorldH = Math.max(1, plan.origWorldBottomY - plan.origWorldTopY)
  if (plan.staffCount <= 1 || plan.groupCount <= 1) {
    return fullWorldH
  }

  const fps = Number.isFinite(sampleFps) && sampleFps > 0 ? sampleFps : 30
  const duration = plan.durationSec
  const prevWeights = new Float32Array(plan.staffCount)
  let hasPrev = false
  let peakH = 1

  const evaluateAt = (rawT: number) => {
    const t = Math.max(0, Math.min(duration, rawT))
    const weights = sampleDeterministicCondensation(plan, t)
    if (hasPrev && weights.every((w, i) => w === prevWeights[i])) return
    prevWeights.set(weights)
    hasPrev = true
    const layout = computeCompactedVerticalLayout(
      plan.staffGeoms,
      plan.origWorldTopY,
      plan.origWorldBottomY,
      weights,
      plan.inkEnvelopes,
      plan.staffToGroupIdx
    )
    const h = requiredSpanWorldH(layout)
    if (h > peakH) peakH = h
  }

  const totalSteps = Math.max(1, Math.ceil(duration * fps))
  for (let k = 0; k <= totalSteps; k++) {
    evaluateAt(k === totalSteps ? duration : k / fps)
  }

  const { riseSec, holdSec, fallSec } = plan
  for (let g = 0; g < plan.groupCount; g++) {
    for (const { startSec, endSec } of plan.groupActiveIntervals[g]) {
      if (startSec > 1e-6) {
        evaluateAt(startSec - riseSec)
        evaluateAt(startSec - riseSec * 0.5)
      }
      evaluateAt(startSec)
      evaluateAt(endSec)
      if (endSec < duration - 1e-6) {
        const holdEnd = endSec + holdSec
        evaluateAt(holdEnd)
        evaluateAt(holdEnd + fallSec * 0.5)
        evaluateAt(holdEnd + fallSec)
      }
    }
  }

  return peakH
}
