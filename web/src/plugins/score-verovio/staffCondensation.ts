import type { StaffGeom } from './staffGutter'

export interface StaffInkEnvelope {
  /** Conservative ink headroom above staffGeoms[i].topY in Verovio world units */
  topPad: number
  /** Conservative ink footroom below staffGeoms[i].bottomY in Verovio world units */
  bottomPad: number
}

export interface CompactedVerticalLayout {
  /** Layout presence weights in [0, 1] governing vertical compaction geometry. */
  readonly weights: Float32Array
  /** Visual opacity weights in [0, 1] (decoupled from layout weights so exiting staves fade out before space collapses). */
  readonly opacities: Float32Array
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

function clamp01(v: number): number {
  if (v <= 0) return 0
  if (v >= 1) return 1
  return v
}

function clamp(v: number, lo: number, hi: number): number {
  return v <= lo ? lo : v >= hi ? hi : v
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
 * Compute total vertical world span required to display all visible ink without clipping.
 */
export function computeLayoutRequiredWorldH(layout: CompactedVerticalLayout): number {
  return Math.max(
    1,
    Math.max(layout.worldBottomY, layout.inkWorldBottomY) -
      Math.min(layout.worldTopY, layout.inkWorldTopY)
  )
}

/**
 * Center a compacted layout vertically inside `svgH` while guaranteeing zero clipping of
 * top/bottom ink envelopes.
 */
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

/**
 * Compute compacted vertical positions for all staves given presence weights in [0, 1].
 *
 * Guarantees:
 * - Exact identity (`deltaY[i] === 0`, original `worldTopY`/`worldBottomY`) when all `weights[i] === 1`.
 * - Smooth C1 vertical displacement with ink-aware gaps when intermediate staves collapse.
 * - Rigid vertical blocks for coupled grand staves (piano/harp) so braces never distort mid-transition.
 * - Smoothly interpolated `topAnchorDeltaY` so measure numbers & tempo markings glide with the
 *   topmost active staff without discrete jumps.
 */
export function computeCompactedVerticalLayout(
  staffGeoms: readonly StaffGeom[],
  origWorldTopY: number,
  origWorldBottomY: number,
  weights: Float32Array,
  inkEnvelopes?: readonly StaffInkEnvelope[],
  staffToGroupIdx?: Int32Array,
  opacities?: Float32Array
): CompactedVerticalLayout {
  const weightSnapshot = new Float32Array(weights)
  const opacitySnapshot = opacities ? new Float32Array(opacities) : weightSnapshot
  const n = staffGeoms.length
  const compactedTopY = new Float32Array(n)
  const compactedBottomY = new Float32Array(n)
  const compactedCenterY = new Float32Array(n)
  const deltaY = new Float32Array(n)

  if (n === 0) {
    return {
      weights: weightSnapshot,
      opacities: opacitySnapshot,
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

  // Partition contiguous coupled staves (e.g. Harp/Piano grand staff) into rigid vertical blocks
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

  let isIdentity = true
  for (let i = 0; i < n; i++) {
    if (weightSnapshot[i] !== 1 || opacitySnapshot[i] !== 1) {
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
      opacities: opacitySnapshot,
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

    if (blockW > 0.002) {
      for (let s = start; s <= end; s++) {
        const sg = staffGeoms[s]
        const sPadTop = inkEnvelopes?.[s]?.topPad ?? 520
        const sPadBot = inkEnvelopes?.[s]?.bottomPad ?? 520
        minInkTop = Math.min(minInkTop, sg.topY + blockDeltaY - sPadTop)
        maxInkBot = Math.max(maxInkBot, sg.bottomY + blockDeltaY + sPadBot)
      }
    }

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

  const topCollapsedFrac = blockCount > 0 ? 1 - blockWeights[0] : 0
  if (topCollapsedFrac > 0) {
    const reservedTop = smoothTopY - origHeadroom - 480 * topCollapsedFrac
    minVisTop = Math.min(minVisTop, reservedTop)
    minInkTop = Math.min(minInkTop, reservedTop)
  }

  const rawWorldBottomY = Math.max(maxVisBot, cursorY + origFootroom)
  const origBlend = Math.max(minWeight, 1 - maxWeight)
  const worldTopY = minVisTop + (origWorldTopY - minVisTop) * origBlend
  const worldBottomY = rawWorldBottomY + (origWorldBottomY - rawWorldBottomY) * origBlend
  const inkWorldTopY = Math.min(worldTopY, minInkTop)
  const inkWorldBottomY = Math.max(worldBottomY, maxInkBot)

  return {
    weights: weightSnapshot,
    opacities: opacitySnapshot,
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
