import type { AlignmentPoint, AppUIState, MovementBundle } from '../core/types'
import { tickToTime } from '../core/tickMapper'
import { buildPerformanceTimeline, type PerformanceTimeline } from '../core/performanceTimeline'
import { projectScoreIntervalToTimeline } from './score-verovio/continuousScoreProjection'

/** Time window of the analysis column's strips around "now". */
export const LANE_PAST_SEC = 4.5
export const LANE_FUTURE_SEC = 2.5

export const LANE_INK = {
  ink: '#1e2024',
  ink2: '#545861',
  faint: '#b9bbc0',
  accent: '#2b7a9b',
} as const

/** The active recording's alignment and performance timeline, as the other plugins resolve it. */
export function activePerformance(bundle: MovementBundle, ui: AppUIState): {
  alignment: AlignmentPoint[]
  timeline: PerformanceTimeline
} {
  const rec = ui.recordings.find((r) => r.id === ui.activeRecordingId)
  return {
    alignment: rec?.alignment ?? bundle.defaultAlignment.points,
    timeline: buildPerformanceTimeline(bundle.meter, rec?.segments ?? bundle.defaultAlignment.segments),
  }
}

/** Score-tick spans projected onto every performed pass, as alignment seconds, sorted by start. */
export function spansToSeconds(
  spans: readonly (readonly [number, number])[],
  timeline: PerformanceTimeline,
  alignment: AlignmentPoint[]
): Array<[number, number]> {
  const out: Array<[number, number]> = []
  for (const [tickStart, tickEnd] of spans) {
    for (const p of projectScoreIntervalToTimeline({ tickStart, tickEnd }, timeline)) {
      out.push([tickToTime(p.tickStart, alignment), tickToTime(p.tickEnd, alignment)])
    }
  }
  return out.sort((a, b) => a[0] - b[0])
}

/** Size a canvas to its CSS box at device pixel ratio; returns a context in CSS pixels. */
export function prepareCanvas(canvas: HTMLCanvasElement, width: number, height: number): CanvasRenderingContext2D | null {
  const dpr = window.devicePixelRatio || 1
  const w = Math.round(width * dpr)
  const h = Math.round(height * dpr)
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w
    canvas.height = h
  }
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, width, height)
  return ctx
}
