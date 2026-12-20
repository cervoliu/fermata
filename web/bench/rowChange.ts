import type { OccurrencePassageModel } from '../src/plugins/score-verovio/occurrencePassageModel'
import type { PlacementSolver } from '../src/plugins/score-verovio/placementSolver'
import { samplePresentationPlan, type PresentationPlan } from '../src/plugins/score-verovio/trajectorySampler'

// Compare actual neighbouring export frames. Inserting the exact beat or
// interpolated samples into this grid would split a single-frame change.
const fps = 60
function frameAtOrAfter(t: number) {
  const n = Math.floor(t * fps)
  return n / fps < t ? n + 1 : n
}

export function measureRowChange(
  plan: PresentationPlan, index: number, model: OccurrencePassageModel, solver: PlacementSolver
) {
  const a = plan.shots[index - 1], b = plan.shots[index]
  const tr = b.transition
  if (!a || tr.kind === 'cut') return null
  const beatFrame = frameAtOrAfter(b.startSec)
  const first = Math.max(1, frameAtOrAfter(tr.startSec))
  const last = frameAtOrAfter(tr.endSec)
  // Adjacent transitions may touch. A frame straddling an explicit cut
  // belongs to that cut even when the next glide starts at the same time.
  const cuts = [a, plan.shots[index + 1]].filter(s => s?.transition.kind === 'cut')
    .map(s => frameAtOrAfter(s.startSec))
  const opacity = (frame: number) => samplePresentationPlan(plan, frame / fps).layout.opacity
  let peak: { frame: number, out: number[], in: number[], visible: number[] } | undefined
  function compare(frame: number, left: Float32Array, right: Float32Array) {
    if (cuts.includes(frame)) return
    const out: number[] = [], incoming: number[] = [], visible: number[] = []
    for (let j = 0; j < plan.staffCount; j++) {
      if (left[j] >= 0.99 || right[j] >= 0.99) visible.push(j)
      if (left[j] >= 0.99 && right[j] <= 0.01) out.push(j)
      if (right[j] >= 0.99 && left[j] <= 0.01) incoming.push(j)
    }
    const n = out.length + incoming.length
    if (n && (!peak || n > peak.out.length + peak.in.length)) peak = { frame, out, in: incoming, visible }
  }
  let left = opacity(first - 1)
  for (let frame = first; frame <= last; frame++) {
    const right = opacity(frame)
    compare(frame, left, right)
    left = right
  }
  if (beatFrame < first || beatFrame > last) compare(beatFrame, opacity(beatFrame - 1), opacity(beatFrame))
  if (!peak) return null

  const tick = b.perfTickStart
  const before = (j: number) => model.latestReleaseInInterval(j, tick - 1, tick) !== null
  const after = (j: number) => model.earliestAttackInInterval(j, tick, tick + 1) !== null
  const across = (j: number) => before(j) && after(j)
  const ref = (j: number) => model.roster.staves[j].ref
  const blocks = (ids: number[]) => [...new Set(ids.map(j => model.roster.staves[j].blockId))]
  const { frame, out, in: incoming, visible } = peak
  const rows = out.length + incoming.length
  // Local capacity probes only. Retain shared anchors. Also ask what fits
  // if rows already silent on their own side need not occupy the handoff.
  const fit = (ids: number[]) => {
    const p = solver.fit(a.seqEnd, b.seqStart, blocks(ids), { allowBelowMin: true })
    return p ? Math.round(p.staffPx * 1000) / 1000 : null
  }
  const atBeat = frame === beatFrame
  return {
    frame, atBeat, rows, blocks: blocks([...out, ...incoming]).length,
    fraction: rows / visible.length,
    out: out.map(ref), in: incoming.map(ref),
    soundingOut: atBeat ? out.filter(across).map(ref) : null,
    soundingIn: atBeat ? incoming.filter(across).map(ref) : null,
    silentOut: atBeat ? out.filter(j => !before(j)).map(ref) : null,
    silentIn: atBeat ? incoming.filter(j => !after(j)).map(ref) : null,
    unionPx: atBeat ? fit(visible) : null,
    activeUnionPx: atBeat ? fit(visible.filter(j =>
      out.includes(j) ? before(j) : incoming.includes(j) ? after(j) : true)) : null,
  }
}
