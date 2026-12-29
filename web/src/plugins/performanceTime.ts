import type { AlignmentPoint, AppUIState, MovementBundle } from '../core/types'
import { tickToTime } from '../core/tickMapper'
import { buildPerformanceTimeline, type PerformanceTimeline } from '../core/performanceTimeline'
import { projectScoreIntervalToTimeline } from './score-verovio/continuousScoreProjection'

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
