import type { DirectionShotIntent } from '../../core/types'
import type { StaffGeom } from './staffGutter'
import type { FrameLayout, Placement, RigidBlock } from './placementSolver'
import { sampleMotionRun, type MotionRun } from './staffMotion'

/** One contiguous run of hidden staves containing >=1 sounding staff during a shot. */
export interface OmittedStaffGap {
  readonly position: 'above' | 'between' | 'below'
  readonly hiddenStaffIndices: readonly number[]
  readonly soundingCount: number
  readonly soundingLabels: readonly string[]
  readonly prevVisibleStaffIdx: number
  readonly nextVisibleStaffIdx: number
  readonly opacity: number
}

export type PlannedTransitionKind = 'none' | 'move' | 'cut'

export interface PlannedTransition {
  readonly kind: PlannedTransitionKind
  readonly startSec: number
  readonly endSec: number
  readonly outgoing: readonly number[]
  readonly retained: readonly number[]
  readonly incoming: readonly number[]
}

export interface PlannedShot {
  readonly id: string
  readonly intent: DirectionShotIntent
  readonly source: 'authored' | 'auto'
  readonly seqStart: number
  readonly seqEnd: number
  readonly perfTickStart: number
  readonly perfTickEnd: number
  readonly startSec: number
  readonly endSec: number
  readonly placement: Placement
  readonly primaryMask: Uint8Array
  readonly sounding?: Uint8Array
  readonly omissions: readonly OmittedStaffGap[]
  readonly transition: PlannedTransition
}

export type DirectionDiagnosticCode =
  | 'DIRECTION_ROSTER_HASH_MISMATCH'
  | 'DIRECTION_PRIMARY_BELOW_MIN'
  | 'DIRECTION_UNKNOWN_REF'
  | 'DIRECTION_PASS_UNUSED'
  | 'INFEASIBLE_REQUIREMENTS'
  | 'NO_FEASIBLE_TRANSITION'
  | 'SEARCH_LIMIT_REACHED'

export interface DirectionDiagnostic {
  readonly code: DirectionDiagnosticCode
  readonly severity: 'warning'
  readonly message: string
  readonly shotId?: string
  readonly fittedStaffPx?: number
  readonly minimumStaffPx?: number
  readonly suggestedDropRefs?: readonly string[]
  readonly mucRefs?: readonly string[]
  readonly conflictTickRange?: readonly [number, number]
  readonly conflictSecRange?: readonly [number, number]
  readonly requiredPx?: number
  readonly availablePx?: number
}

export interface PresentationPlan {
  readonly durationSec: number
  readonly hostW: number
  readonly hostH: number
  readonly topPadPx: number
  readonly bottomPadPx: number
  readonly playheadX: number
  readonly staffCount: number
  readonly staffGeoms: readonly StaffGeom[]
  readonly blocks: readonly RigidBlock[]
  readonly origWorldTopY: number
  readonly origWorldBottomY: number
  readonly shots: readonly PlannedShot[]
  readonly motion?: readonly MotionRun[]
  readonly diagnostics: readonly DirectionDiagnostic[]
  readonly authored: boolean
}

export interface DirectedFrame {
  readonly layout: FrameLayout
  readonly scale: number
  readonly offsetY: number
  readonly svgH: number
  readonly playheadX: number
  readonly omissions: readonly OmittedStaffGap[]
  readonly activeShotId: string
  readonly intent: DirectionShotIntent
  readonly inTransition: boolean
}

const clamp = (v: number, lo: number, hi: number): number => (v <= lo ? lo : v >= hi ? hi : v)

/** C2-continuous quintic smootherstep (zero velocity and zero acceleration at 0 and 1). */
export function smootherstep(u: number): number {
  const x = clamp(u, 0, 1)
  return x * x * x * (x * (x * 6 - 15) + 10)
}

/**
 * Partition hidden staves into contiguous runs and report those containing >=1 sounding staff
 * so the gutter can display honest, quiet Urtext omission markers (`⋮ +N`).
 */
export function computeOmittedGapsForMask(
  visibleMask: Uint8Array,
  soundingMask: Uint8Array,
  staffGeoms: readonly StaffGeom[]
): OmittedStaffGap[] {
  const n = staffGeoms.length
  const gaps: OmittedStaffGap[] = []
  let i = 0
  while (i < n) {
    if (visibleMask[i] > 0) {
      i++
      continue
    }
    const runStart = i
    const hiddenStaffIndices: number[] = []
    const soundingLabels: string[] = []
    while (i < n && visibleMask[i] === 0) {
      hiddenStaffIndices.push(i)
      if (soundingMask[i] > 0) {
        soundingLabels.push(staffGeoms[i].label)
      }
      i++
    }
    if (soundingLabels.length > 0) {
      const prevVis = runStart - 1
      const nextVis = i < n ? i : -1
      const position: 'above' | 'between' | 'below' =
        prevVis < 0 ? 'above' : nextVis < 0 ? 'below' : 'between'
      gaps.push({
        position,
        hiddenStaffIndices,
        soundingCount: soundingLabels.length,
        soundingLabels,
        prevVisibleStaffIdx: prevVis,
        nextVisibleStaffIdx: nextVis,
        opacity: 1,
      })
    }
  }
  return gaps
}

/**
 * Pure, stateless O(log N) random-access sampler for `PresentationPlan`.
 * - Smooth runs are driven directly by tofucurd's quintic-integral `sampleMotionRun`.
 * - Explicit editorial `cut` / `fade-cut` boundaries and single-shot plans are served statically.
 */
export function samplePresentationPlan(
  plan: PresentationPlan,
  timeSec: number
): DirectedFrame {
  const t = clamp(Number.isFinite(timeSec) ? timeSec : 0, 0, plan.durationSec)
  const shots = plan.shots
  if (shots.length === 0) {
    const emptyLayout: FrameLayout = {
      deltaY: new Float32Array(plan.staffCount),
      opacity: new Float32Array(plan.staffCount).fill(1),
      visible: new Uint8Array(plan.staffCount).fill(1),
      topAnchorDeltaY: 0,
      topAnchorStaffIdx: plan.staffCount > 0 ? 0 : -1,
      topAnchorOpacity: plan.staffCount > 0 ? 1 : 0,
      worldTopY: plan.origWorldTopY,
      worldBottomY: plan.origWorldBottomY,
      inkWorldTopY: plan.origWorldTopY,
      inkWorldBottomY: plan.origWorldBottomY,
      isIdentity: true,
    }
    const availH = Math.max(1, plan.hostH - plan.topPadPx - plan.bottomPadPx)
    const scale = Math.max(0.001, availH / Math.max(1, plan.origWorldBottomY - plan.origWorldTopY))
    return {
      layout: emptyLayout,
      scale,
      offsetY: plan.topPadPx - plan.origWorldTopY * scale,
      svgH: plan.hostH,
      playheadX: plan.playheadX,
      omissions: [],
      activeShotId: 'fallback',
      intent: 'overview',
      inTransition: false,
    }
  }

  // Smooth motion run lookup (O(log R) binary search)
  const runs = plan.motion
  if (runs && runs.length > 0) {
    let rLo = 0
    let rHi = runs.length - 1
    let rIdx = -1
    while (rLo <= rHi) {
      const mid = (rLo + rHi) >>> 1
      if (runs[mid].startSec <= t) {
        rIdx = mid
        rLo = mid + 1
      } else {
        rHi = mid - 1
      }
    }
    if (rIdx >= 0) {
      const run = runs[rIdx]
      if (t < run.endSec || (t === run.endSec && t === plan.durationSec)) {
        return sampleMotionRun(plan, run, t)
      }
    }
  }

  // Binary search for latest shot whose `transition.startSec <= t`
  let lo = 0
  let hi = shots.length - 1
  let idx = 0
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (shots[mid].transition.startSec <= t) {
      idx = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }

  const shot = shots[idx]

  // Stationary shot body (or instantaneous explicit cut)
  return {
    layout: shot.placement.layout,
    scale: shot.placement.scale,
    offsetY: shot.placement.offsetY,
    svgH: shot.placement.svgH,
    playheadX: plan.playheadX,
    omissions: shot.omissions,
    activeShotId: shot.id,
    intent: shot.intent,
    inTransition: false,
  }
}

export interface PlanJumpEvent {
  readonly kind: 'pos-jump' | 'opacity-snap' | 'scale-jump' | 'collision' | 'clip'
  readonly startSec: number
  readonly endSec: number
  readonly peakSec: number
  readonly peakValue: number
  readonly detail: string
}

export interface PlanHotspot {
  readonly startSec: number
  readonly endSec: number
  readonly peakSec: number
  readonly peakVelPxPerSec: number
  readonly minStaffPx: number
  readonly added: readonly string[]
  readonly removed: readonly string[]
}

export interface PlanAuditReport {
  readonly durationSec: number
  readonly fps: number
  readonly totalFrames: number
  readonly shotCount: number
  readonly motionRunCount: number
  readonly authored: boolean
  readonly minStaffPx: number
  readonly medianStaffPx: number
  readonly pctBelow20Px: number
  readonly jumpEvents: readonly PlanJumpEvent[]
  readonly hotspots: readonly PlanHotspot[]
}

/**
 * Scan a compiled `PresentationPlan` at `fps` (default 60) to automatically locate:
 *  - Hard frame-to-frame anomalies (position jumps, opacity snaps, scale jumps, collisions, clipping)
 *  - Top transition hotspots ranked by peak motion / roster churn for targeted visual review.
 */
export function auditPresentationPlan(plan: PresentationPlan, fps = 60): PlanAuditReport {
  const safeFps = Math.max(1, Math.round(fps))
  const totalFrames = Math.max(1, Math.ceil(plan.durationSec * safeFps) + 1)
  const staffCount = plan.staffCount
  const medianH =
    staffCount > 0
      ? [...plan.staffGeoms].map((s) => s.height).sort((a, b) => a - b)[staffCount >>> 1]
      : 720

  const staffPxs = new Float32Array(totalFrames)
  let minStaffPx = Infinity
  let below20Count = 0

  const prevY = new Float64Array(staffCount)
  const prevOp = new Float32Array(staffCount)
  const prevVis = new Uint8Array(staffCount)
  let prevScale = 0
  let hasPrev = false

  const rawAnomalies: Array<{
    kind: PlanJumpEvent['kind']
    t: number
    val: number
    detail: string
  }> = []

  // Track per-second peak velocity & min staffPx for hotspot ranking
  const secBuckets = Math.max(1, Math.ceil(plan.durationSec))
  const secPeakVel = new Float64Array(secBuckets)
  const secMinPx = new Float64Array(secBuckets).fill(Infinity)
  const secActiveMotion = new Uint8Array(secBuckets)

  for (let k = 0; k < totalFrames; k++) {
    const t = Math.min(plan.durationSec, k / safeFps)
    const f = samplePresentationPlan(plan, t)
    const px = f.scale * medianH
    staffPxs[k] = px
    if (px < minStaffPx) minStaffPx = px
    if (px < 20) below20Count++

    const sb = Math.min(secBuckets - 1, Math.floor(t))
    if (px < secMinPx[sb]) secMinPx[sb] = px
    if (f.inTransition) secActiveMotion[sb] = 1

    let prevBot = -Infinity
    let prevLabel = ''
    let maxFrameVel = 0

    for (let j = 0; j < staffCount; j++) {
      const vis = f.layout.visible[j] > 0
      const op = vis ? f.layout.opacity[j] : 0
      const sg = plan.staffGeoms[j]
      const yTop = (sg.topY + f.layout.deltaY[j]) * f.scale + f.offsetY
      const yBot = (sg.bottomY + f.layout.deltaY[j]) * f.scale + f.offsetY
      const yMid = 0.5 * (yTop + yBot)

      if (vis && op > 0.05) {
        if (yTop < -1.5 || yBot > plan.hostH + 1.5) {
          rawAnomalies.push({
            kind: 'clip',
            t,
            val: yTop < 0 ? -yTop : yBot - plan.hostH,
            detail: `${sg.label} out of viewport [${yTop.toFixed(1)}, ${yBot.toFixed(1)}] (hostH=${plan.hostH})`,
          })
        }
        if (prevBot > -Infinity && yTop < prevBot - 0.5) {
          rawAnomalies.push({
            kind: 'collision',
            t,
            val: prevBot - yTop,
            detail: `${prevLabel} / ${sg.label} overlap by ${(prevBot - yTop).toFixed(1)}px`,
          })
        }
        prevBot = yBot
        prevLabel = sg.label
      }

      if (hasPrev) {
        const dop = Math.abs(op - prevOp[j])
        if (dop > 0.08) {
          rawAnomalies.push({
            kind: 'opacity-snap',
            t,
            val: dop,
            detail: `${sg.label} opacity ${prevOp[j].toFixed(2)} -> ${op.toFixed(2)}`,
          })
        }
        if (vis && prevVis[j] && op > 0.05 && prevOp[j] > 0.05) {
          const dy = Math.abs(yMid - prevY[j])
          const vel = dy * safeFps
          if (vel > maxFrameVel) maxFrameVel = vel
          if (dy > 8) {
            rawAnomalies.push({
              kind: 'pos-jump',
              t,
              val: dy,
              detail: `${sg.label} jumped ${dy.toFixed(1)}px (${vel.toFixed(0)}px/s)`,
            })
          }
        }
      }

      prevY[j] = yMid
      prevOp[j] = op
      prevVis[j] = vis ? 1 : 0
    }

    if (hasPrev && prevScale > 0) {
      const ds = Math.abs(f.scale - prevScale) / prevScale
      if (ds > 0.02) {
        rawAnomalies.push({
          kind: 'scale-jump',
          t,
          val: ds * 100,
          detail: `scale ${(prevScale * medianH).toFixed(1)}px -> ${px.toFixed(1)}px (${(ds * 100).toFixed(1)}%)`,
        })
      }
    }

    if (maxFrameVel > secPeakVel[sb]) secPeakVel[sb] = maxFrameVel
    prevScale = f.scale
    hasPrev = true
  }

  // Merge consecutive anomalies of the same kind within 1.5s into distinct jump events
  const jumpEvents: PlanJumpEvent[] = []
  for (const a of rawAnomalies) {
    const prev = jumpEvents.length > 0 ? jumpEvents[jumpEvents.length - 1] : undefined
    if (prev && prev.kind === a.kind && a.t - prev.endSec <= 1.5) {
      const nextPeak = a.val > prev.peakValue
      jumpEvents[jumpEvents.length - 1] = {
        ...prev,
        endSec: a.t,
        peakSec: nextPeak ? a.t : prev.peakSec,
        peakValue: nextPeak ? a.val : prev.peakValue,
        detail: nextPeak ? a.detail : prev.detail,
      }
    } else {
      jumpEvents.push({
        kind: a.kind,
        startSec: a.t,
        endSec: a.t,
        peakSec: a.t,
        peakValue: a.val,
        detail: a.detail,
      })
    }
  }

  // Group contiguous motion windows into top review hotspots
  const hotspots: PlanHotspot[] = []
  let s = 0
  while (s < secBuckets) {
    if (!secActiveMotion[s]) {
      s++
      continue
    }
    const winStart = s
    let peakSec = s
    let peakVel = secPeakVel[s]
    let winMinPx = secMinPx[s]
    while (s < secBuckets && secActiveMotion[s]) {
      if (secPeakVel[s] > peakVel) {
        peakVel = secPeakVel[s]
        peakSec = s
      }
      if (secMinPx[s] < winMinPx) winMinPx = secMinPx[s]
      s++
    }
    const winEnd = Math.min(plan.durationSec, s)
    const before = samplePresentationPlan(plan, Math.max(0, winStart - 0.1))
    const after = samplePresentationPlan(plan, Math.min(plan.durationSec, winEnd + 0.1))
    const added: string[] = []
    const removed: string[] = []
    for (let j = 0; j < staffCount; j++) {
      const bVis = before.layout.visible[j] > 0 && before.layout.opacity[j] > 0.5
      const aVis = after.layout.visible[j] > 0 && after.layout.opacity[j] > 0.5
      if (!bVis && aVis) added.push(plan.staffGeoms[j].label)
      if (bVis && !aVis) removed.push(plan.staffGeoms[j].label)
    }
    hotspots.push({
      startSec: winStart,
      endSec: Number(winEnd.toFixed(1)),
      peakSec,
      peakVelPxPerSec: Number(peakVel.toFixed(1)),
      minStaffPx: Number(winMinPx.toFixed(1)),
      added,
      removed,
    })
  }
  hotspots.sort(
    (a, b) =>
      b.peakVelPxPerSec + (b.added.length + b.removed.length) * 12 -
      (a.peakVelPxPerSec + (a.added.length + a.removed.length) * 12)
  )

  const sortedPxs = Array.from(staffPxs).sort((a, b) => a - b)
  const medianStaffPx = sortedPxs[sortedPxs.length >>> 1] ?? 0

  return {
    durationSec: Number(plan.durationSec.toFixed(2)),
    fps: safeFps,
    totalFrames,
    shotCount: plan.shots.length,
    motionRunCount: plan.motion?.length ?? 0,
    authored: plan.authored,
    minStaffPx: Number((Number.isFinite(minStaffPx) ? minStaffPx : 0).toFixed(1)),
    medianStaffPx: Number(medianStaffPx.toFixed(1)),
    pctBelow20Px: Number(((below20Count / totalFrames) * 100).toFixed(2)),
    jumpEvents,
    hotspots: hotspots.slice(0, 6),
  }
}
