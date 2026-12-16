import type { StaffGeom } from './staffGutter'
import { queryActiveStavesInRange, StaffActivityIndex } from './staffActivity'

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
  /** Smoothly interpolated top-of-system deltaY for measure numbers, tempo, and rehearsal marks */
  readonly topAnchorDeltaY: number
  readonly worldTopY: number
  readonly worldBottomY: number
  /** True when every staff has full weight 1 (exact identity with uncondensed Verovio layout) */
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
 */
export function deriveDeterministicActiveMask(
  index: StaffActivityIndex,
  visFirst: number,
  visLast: number
): Uint8Array {
  if (index.staffCount <= 1 || index.measureCount === 0) {
    return fillAllOne(index.staffCount)
  }
  const mask = queryActiveStavesInRange(
    index,
    visFirst - ENTER_LOOKBEHIND_BARS,
    visLast + ENTER_LOOKAHEAD_BARS
  )
  // Fixed silent-passage policy: show all staves so grand pauses remain legible and deterministic
  if (!hasAnyActive(mask)) {
    return fillAllOne(index.staffCount)
  }
  return mask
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
      topAnchorDeltaY: 0,
      worldTopY: origWorldTopY,
      worldBottomY: origWorldBottomY,
      isIdentity: true,
    }
  }

  let isIdentity = true
  for (let i = 0; i < n; i++) {
    if (weightSnapshot[i] < 0.9999) {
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
      topAnchorDeltaY: 0,
      worldTopY: origWorldTopY,
      worldBottomY: origWorldBottomY,
      isIdentity: true,
    }
  }

  // Compute natural inter-staff gaps from Verovio's own layout
  const origGaps = new Float32Array(Math.max(0, n - 1))
  const finiteGaps: number[] = []
  for (let i = 0; i < n - 1; i++) {
    const g = Math.max(240, staffGeoms[i + 1].topY - staffGeoms[i].bottomY)
    origGaps[i] = g
    finiteGaps.push(g)
  }
  finiteGaps.sort((a, b) => a - b)
  const medianGap =
    finiteGaps.length > 0 ? finiteGaps[finiteGaps.length >>> 1] : 1100

  // M-R4: Partition contiguous coupled staves (e.g. Harp I grand staff) into rigid vertical blocks.
  // Every staff inside a coupled block receives the EXACT SAME deltaY at ALL animation weights (0..1),
  // so internal grand-staff spacing and opening braces NEVER distort or overlap mid-animation!
  const blocks: Array<{ start: number; end: number }> = []
  let bStart = 0
  while (bStart < n) {
    let bEnd = bStart
    if (staffToGroupIdx) {
      const gId = staffToGroupIdx[bStart]
      while (bEnd + 1 < n && staffToGroupIdx[bEnd + 1] === gId) {
        bEnd++
      }
    }
    blocks.push({ start: bStart, end: bEnd })
    bStart = bEnd + 1
  }

  const topOrigin = staffGeoms[0].topY
  let cursorY = topOrigin
  let anyVisible = false
  let minVisTop = Number.POSITIVE_INFINITY
  let maxVisBot = Number.NEGATIVE_INFINITY

  let remainingAbove = 1
  let smoothTopY = topOrigin
  let smoothTopWeightSum = 0
  let weightedTopAccum = 0

  for (let bi = 0; bi < blocks.length; bi++) {
    const { start, end } = blocks[bi]
    let blockW = 0
    for (let s = start; s <= end; s++) {
      const w = Math.max(0, Math.min(1, weightSnapshot[s]))
      if (w > blockW) blockW = w
    }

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

    if (blockW > 0.001) {
      anyVisible = true
      const padTop = inkEnvelopes?.[start]?.topPad ?? 520
      const padBot = inkEnvelopes?.[end]?.bottomPad ?? 520
      minVisTop = Math.min(minVisTop, cursorY - padTop * blockW)
      maxVisBot = Math.max(maxVisBot, cursorY + blockSpan + padBot * blockW)

      const share = Math.min(remainingAbove, blockW)
      if (share > 0) {
        weightedTopAccum += cursorY * share
        smoothTopWeightSum += share
        remainingAbove -= share
      }
    }

    // Inter-block gap: continuous blend from origGaps[end] (when next block is fully visible)
    // toward ink-safe gap only as intervening blocks collapse (zero discontinuity at identity!)
    let effectiveGap = 0
    if (bi < blocks.length - 1) {
      let nextVisibleWeight = 0
      for (let bj = bi + 1; bj < blocks.length; bj++) {
        for (let s = blocks[bj].start; s <= blocks[bj].end; s++) {
          const w = Math.max(0, Math.min(1, weightSnapshot[s]))
          if (w > nextVisibleWeight) nextVisibleWeight = w
        }
      }
      if (nextVisibleWeight > 0.001) {
        const nextDirectW = Math.max(0, Math.min(1, weightSnapshot[end + 1]))
        const skipBlend = 1 - nextDirectW
        const env = inkEnvelopes?.[end]
        const safeGap = env
          ? Math.max(medianGap, (env.bottomPad + (inkEnvelopes?.[end + 1]?.topPad ?? 360)) * 0.85)
          : medianGap
        const targetGap = origGaps[end] + (Math.max(origGaps[end], safeGap) - origGaps[end]) * skipBlend
        effectiveGap = targetGap * Math.min(blockW, nextVisibleWeight)
      }
    }

    cursorY += blockSpan * blockW + effectiveGap
  }

  if (smoothTopWeightSum > 0) {
    smoothTopY = weightedTopAccum / smoothTopWeightSum
  }

  const origHeadroom = Math.max(320, staffGeoms[0].topY - origWorldTopY)
  const origFootroom = Math.max(320, origWorldBottomY - staffGeoms[n - 1].bottomY)
  const worldTopY = anyVisible ? Math.min(minVisTop, topOrigin - origHeadroom) : origWorldTopY
  const worldBottomY = anyVisible
    ? Math.max(maxVisBot, cursorY + origFootroom)
    : origWorldBottomY

  return {
    weights: weightSnapshot,
    compactedTopY,
    compactedBottomY,
    compactedCenterY,
    deltaY,
    topAnchorDeltaY: smoothTopY - staffGeoms[0].topY,
    worldTopY,
    worldBottomY,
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
