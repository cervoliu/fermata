/**
 * Screen-space staff reservation and quintic-integral continuous projection,
 * ported from score-sync-video's `staff_motion.prepare` and `ink_layout.compile_layout` / `project`
 * (tofucurd, MIT, see NOTICE).
 *
 * Keeps Fermata's voice-focused shot selection as input, while driving every non-cut transition
 * through one collision-free, C2-continuous, strictly vertically centered layout timeline.
 */
import type { OccurrencePassageModel } from './occurrencePassageModel'
import { DIRECTED_TARGET_STAFF_PX, type FrameLayout, type Placement, type PlacementSolver } from './placementSolver'
import type { DirectedFrame, PlannedShot, PresentationPlan } from './trajectorySampler'
import { computeOmittedGapsForMask, smootherstep } from './trajectorySampler'

/** Full quintic layout-blend duration in seconds (tofucurd `lead = 4.0`). */
export const MOTION_LEAD_SEC = 4.0
/** Ink fade-in / fade-out duration in seconds (tofucurd `settle = 0.90`). */
export const MOTION_SETTLE_SEC = 0.9
/** Layout reservation margin on each side of a sounding span (`lead / 2 + settle = 2.9s`). */
export const MOTION_GUARD_SEC = MOTION_LEAD_SEC / 2 + MOTION_SETTLE_SEC
/** Minimum silent gap before retracting a staff (`2 * (lead + settle) = 9.8s`). */
export const MOTION_MERGE_GAP_SEC = 2 * (MOTION_LEAD_SEC + MOTION_SETTLE_SEC)

export interface MotionCell {
  readonly at: number
  readonly until: number
  readonly placement: Placement
  /** Precomputed screen-space center Y per staff (hidden staves linearly interpolated via `np.interp`). */
  readonly screenY: Float64Array
  readonly screenTopY: number
  readonly screenBottomY: number
  readonly screenTopAnchorY: number
  /** Earliest audio time a staff's ink may begin fading in (`at + half`, or `-Infinity` for opening cell). */
  readonly enter: Float64Array
  /** Latest audio time a staff's ink must finish fading out (`until - half`, or `+Infinity` for final cell). */
  readonly exit: Float64Array
}

export interface MotionRun {
  readonly startSec: number
  readonly endSec: number
  readonly half: number
  readonly settle: number
  readonly firstShot: number
  readonly lastShot: number
  /** Sorted interior cell boundary times (`cells[0..n-2].until`), length `cells.length - 1`. */
  readonly edges: Float64Array
  readonly cells: readonly MotionCell[]
}

interface TimeSpan {
  start: number
  end: number
}

function bisectRight(arr: Float64Array, x: number): number {
  let lo = 0
  let hi = arr.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (arr[mid] <= x) lo = mid + 1
    else hi = mid
  }
  return lo
}

function bisectLeft(arr: Float64Array, x: number): number {
  let lo = 0
  let hi = arr.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (arr[mid] < x) lo = mid + 1
    else hi = mid
  }
  return lo
}

function sameBlockList(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function buildScreenCoords(
  placement: Placement,
  model: OccurrencePassageModel
): {
  screenY: Float64Array
  screenTopY: number
  screenBottomY: number
  screenTopAnchorY: number
} {
  const { staffGeoms, staffCount } = model
  const { scale, offsetY, layout } = placement
  const screenY = new Float64Array(staffCount)
  for (let j = 0; j < staffCount; j++) {
    screenY[j] = (staffGeoms[j].centerY + layout.deltaY[j]) * scale + offsetY
  }
  const topAnchorWorld = (staffGeoms[0]?.topY ?? 0) + layout.topAnchorDeltaY
  return {
    screenY,
    screenTopY: layout.worldTopY * scale + offsetY,
    screenBottomY: layout.worldBottomY * scale + offsetY,
    screenTopAnchorY: topAnchorWorld * scale + offsetY,
  }
}

/**
 * Compile contiguous runs of non-cut shots into collision-free tofucurd `MotionRun` timelines.
 * Works identically for auto-selected focus shots, authored `direction.json` shots, and overview shots.
 */
export function compileMotionRuns(
  shots: readonly PlannedShot[],
  model: OccurrencePassageModel,
  solver: PlacementSolver,
  seqAtSec: (sec: number) => number
): MotionRun[] {
  const runs: MotionRun[] = []
  const nShots = shots.length
  if (nShots <= 1) return runs

  const half = MOTION_LEAD_SEC / 2
  const settle = MOTION_SETTLE_SEC
  const guard = MOTION_GUARD_SEC
  const mergeGap = MOTION_MERGE_GAP_SEC
  const blockCount = model.roster.blocks.length
  const staffCount = model.staffCount

  let i = 1
  while (i < nShots) {
    if (shots[i].transition.kind !== 'move') {
      i++
      continue
    }
    const firstShot = i - 1
    while (i + 1 < nShots && shots[i + 1].transition.kind === 'move') i++
    const lastShot = i
    i++

    const runStart = shots[firstShot].startSec
    const runEnd = shots[lastShot].endSec
    if (runEnd <= runStart + 1e-6) continue

    // 1. Per-block reservation intervals: merge across gaps shorter than 2*(lead + settle) = 9.8s.
    const intervals: TimeSpan[][] = Array.from({ length: blockCount }, () => [])
    for (let k = firstShot; k <= lastShot; k++) {
      const shot = shots[k]
      const sStart = Math.max(runStart, shot.startSec)
      const sEnd = Math.min(runEnd, shot.endSec)
      if (sEnd <= sStart) continue
      for (const bId of shot.placement.blocks) {
        const list = intervals[bId]
        const prev = list.length > 0 ? list[list.length - 1] : undefined
        if (prev && sStart - prev.end < mergeGap - 1e-8) {
          prev.end = Math.max(prev.end, sEnd)
        } else {
          list.push({ start: sStart, end: sEnd })
        }
      }
    }

    // 2. Expand each reserved interval by guard = lead/2 + settle on both sides and slice into cells.
    const timeSet = new Set<number>([runStart, runEnd])
    const expanded: TimeSpan[][] = intervals.map((list) =>
      list.map((sp) => {
        const lo = Math.max(runStart, sp.start - guard)
        const hi = Math.min(runEnd, sp.end + guard)
        timeSet.add(lo)
        timeSet.add(hi)
        return { start: lo, end: hi }
      })
    )
    const times = Array.from(timeSet).sort((a, b) => a - b)

    const rawCells: Array<{ at: number; until: number; blocks: number[] }> = []
    for (let tIdx = 0; tIdx + 1 < times.length; tIdx++) {
      const at = times[tIdx]
      const until = times[tIdx + 1]
      if (until <= at + 1e-6) continue
      const mid = 0.5 * (at + until)
      const live: number[] = []
      for (let b = 0; b < blockCount; b++) {
        for (const sp of expanded[b]) {
          if (sp.start <= mid && mid <= sp.end) {
            live.push(b)
            break
          }
        }
      }
      if (live.length === 0) continue
      const prevCell = rawCells[rawCells.length - 1]
      if (prevCell && sameBlockList(prevCell.blocks, live)) {
        rawCells[rawCells.length - 1] = { at: prevCell.at, until, blocks: prevCell.blocks }
      } else {
        rawCells.push({ at, until, blocks: live })
      }
    }
    if (rawCells.length === 0) continue

    // 3. Solve each cell strictly vertically centered, then iterate to horizontal-window fixed point
    //    (tofucurd `ink_layout.py:88-97`) so every convex blend across adjacent cells stays collision-free.
    const cellSeqRanges = rawCells.map((c) => [seqAtSec(c.at - half), seqAtSec(c.until + half)] as const)
    const cellOverview = rawCells.map((c) => {
      if (c.blocks.length !== blockCount) return false
      let anyOverlap = false
      for (let k = firstShot; k <= lastShot; k++) {
        if (shots[k].endSec <= c.at || shots[k].startSec >= c.until) continue
        anyOverlap = true
        if (shots[k].intent !== 'overview') return false
      }
      return anyOverlap
    })

    const placements: Placement[] = rawCells.map((c, idx) => {
      const [s0, s1] = cellSeqRanges[idx]
      if (cellOverview[idx]) return solver.fitOverview(s0, s1)
      return (
        solver.fit(s0, s1, c.blocks, {
          targetStaffPx: DIRECTED_TARGET_STAFF_PX,
          allowBelowMin: true,
        }) ?? solver.fitOverview(s0, s1)
      )
    })

    for (let iter = 0; iter < 24; iter++) {
      let changed = false
      for (let idx = 0; idx < rawCells.length; idx++) {
        if (cellOverview[idx]) continue
        const c = rawCells[idx]
        const cur = placements[idx]
        let minScale = cur.scale
        for (let j = idx - 1; j >= 0 && rawCells[j].until >= c.at - 2 * half; j--) {
          if (placements[j].scale < minScale) minScale = placements[j].scale
        }
        for (let j = idx + 1; j < rawCells.length && rawCells[j].at <= c.until + 2 * half; j++) {
          if (placements[j].scale < minScale) minScale = placements[j].scale
        }
        if (minScale >= cur.scale - 1e-6) continue
        const [s0, s1] = cellSeqRanges[idx]
        const w = solver.visibleWorldBoundsForScale(s0, s1, minScale)
        if (w[0] >= cur.worldWindow[0] - 1 && w[1] <= cur.worldWindow[1] + 1) continue
        const extraWorldWindow: [number, number] = [
          Math.min(w[0], cur.worldWindow[0]),
          Math.max(w[1], cur.worldWindow[1]),
        ]
        const refit = solver.fit(s0, s1, c.blocks, {
          targetStaffPx: DIRECTED_TARGET_STAFF_PX,
          allowBelowMin: true,
          extraWorldWindow,
        })
        if (refit) {
          if (
            refit.scale < cur.scale - 1e-6 ||
            refit.worldWindow[0] < cur.worldWindow[0] - 1 ||
            refit.worldWindow[1] > cur.worldWindow[1] + 1
          ) {
            changed = true
          }
          placements[idx] = refit
        }
      }
      if (!changed) break
    }

    // 4. Precompute screen-space Y coordinates and safe reveal/hide windows (`ink_layout.py:126-137`).
    const cells: MotionCell[] = rawCells.map((c, idx) => {
      const p = placements[idx]
      const coords = buildScreenCoords(p, model)
      return {
        at: c.at,
        until: c.until,
        placement: p,
        ...coords,
        enter: new Float64Array(staffCount),
        exit: new Float64Array(staffCount),
      }
    })

    for (let j = 0; j < staffCount; j++) {
      let k = 0
      while (k < cells.length) {
        if (!cells[k].placement.visibleMask[j]) {
          k++
          continue
        }
        const runFirst = k
        while (k < cells.length && cells[k].placement.visibleMask[j]) k++
        const lo = runFirst === 0 ? -Infinity : cells[runFirst].at + half
        const hi = k === cells.length ? Infinity : cells[k - 1].until - half
        for (let m = runFirst; m < k; m++) {
          cells[m].enter[j] = lo
          cells[m].exit[j] = hi
        }
      }
    }

    const edges = new Float64Array(Math.max(0, cells.length - 1))
    for (let k = 0; k + 1 < cells.length; k++) {
      edges[k] = cells[k].until
    }

    runs.push({
      startSec: runStart,
      endSec: runEnd,
      half,
      settle,
      firstShot,
      lastShot,
      edges,
      cells,
    })
  }

  return runs
}

/**
 * Exact quintic crossfade integral (`tofucurd/ink_layout.py:140-171`).
 * Stateless, O(log N), frame-rate independent, and identical across interactive playback & video export.
 */
export function sampleMotionRun(plan: PresentationPlan, run: MotionRun, t: number): DirectedFrame {
  const { cells, edges, half, settle } = run
  const curIdx = Math.min(cells.length - 1, bisectRight(edges, t))
  const cell = cells[curIdx]

  // Locate active shot inside [firstShot..lastShot] for metadata & omission reporting.
  let sLo = run.firstShot
  let sHi = run.lastShot
  let shotIdx = run.firstShot
  while (sLo <= sHi) {
    const mid = (sLo + sHi) >>> 1
    if (plan.shots[mid].startSec <= t) {
      shotIdx = mid
      sLo = mid + 1
    } else {
      sHi = mid - 1
    }
  }
  const shot = plan.shots[shotIdx]

  const a = Math.min(cells.length - 1, bisectRight(edges, t - half))
  const b = Math.min(cells.length - 1, bisectLeft(edges, t + half))

  const p = cell.placement
  let layout: FrameLayout = p.layout
  let scale = p.scale
  let offsetY = p.offsetY
  const moving = a < b

  if (moving) {
    let num = 0
    let den = 0
    let previous = 0
    const positions = new Float64Array(plan.staffCount)
    let topScreenSum = 0
    let botScreenSum = 0
    let anchorScreenSum = 0

    for (let k = a; k <= b; k++) {
      const z = k === b ? 1 : smootherstep((edges[k] - t + half) / (2 * half))
      const item = cells[k]
      const s = item.placement.scale
      // Split perspective factor between occupied vertical space and magnification (`ink_layout.py:167`)
      const unit = Math.max(0, z - previous) / Math.sqrt(s)
      num += unit * s
      den += unit
      for (let j = 0; j < plan.staffCount; j++) {
        positions[j] += unit * item.screenY[j]
      }
      topScreenSum += unit * item.screenTopY
      botScreenSum += unit * item.screenBottomY
      anchorScreenSum += unit * item.screenTopAnchorY
      previous = z
    }

    if (den > 1e-12 && num > 1e-12) {
      scale = num / den
      offsetY = 0
      const invScale = 1 / scale
      const deltaY = new Float32Array(plan.staffCount)
      for (let j = 0; j < plan.staffCount; j++) {
        deltaY[j] = (positions[j] / den) * invScale - plan.staffGeoms[j].centerY
      }
      const worldTopY = (topScreenSum / den) * invScale
      const worldBottomY = (botScreenSum / den) * invScale
      const topAnchorDeltaY = (anchorScreenSum / den) * invScale - (plan.staffGeoms[0]?.topY ?? 0)
      layout = {
        ...layout,
        deltaY,
        topAnchorDeltaY,
        worldTopY,
        worldBottomY,
        inkWorldTopY: worldTopY,
        inkWorldBottomY: worldBottomY,
        isIdentity: false,
      }
    }
  }

  // Per-staff ink fade strictly inside space-reserved window (`ink_layout.py:140-151`)
  let fading = false
  for (let j = 0; j < plan.staffCount; j++) {
    if (!p.visibleMask[j]) continue
    const d = Math.min(t - cell.enter[j], cell.exit[j] - t)
    if (d >= settle) continue
    if (!fading) {
      layout = {
        ...layout,
        opacity: layout.opacity.slice(),
        visible: layout.visible.slice(),
        isIdentity: false,
      }
      fading = true
    }
    const op = d <= 0 ? 0 : settle > 1e-6 ? smootherstep(d / settle) : 1
    layout.opacity[j] = op
    layout.visible[j] = op > 0.002 ? 1 : 0
  }

  return {
    layout,
    scale,
    offsetY,
    svgH: plan.hostH,
    playheadX: plan.playheadX,
    omissions: shot.sounding
      ? computeOmittedGapsForMask(layout.visible, shot.sounding, plan.staffGeoms)
      : shot.omissions,
    activeShotId: shot.id,
    intent: shot.intent,
    inTransition: moving || fading,
  }
}
