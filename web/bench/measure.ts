import { planDirectedPresentation, type PlanDirectedPresentationInput } from '../src/plugins/score-verovio/directorPlanner'
import { samplePresentationPlan, type PresentationPlan, type PlannedShot } from '../src/plugins/score-verovio/trajectorySampler'
import { projectScoreSpanToOccurrences } from '../src/plugins/score-verovio/occurrencePassageModel'
import type { RecordingSlot, MovementBundle } from '../src/core/types'
import { measureRowChange } from './rowChange'
import { analyzeExchange } from './exchangeBounds'
import { instantExchangeRows, readCutAudit, chooseAlternative, without } from './cutAudit'

type Input = PlanDirectedPresentationInput
type Scene = { input: Input, plan: PresentationPlan, recording: RecordingSlot, musicXml: string, bundle: MovementBundle }
const round = (n: number) => Math.round(n * 1000) / 1000

// This is duration-weighted coverage of written lines, not a proxy for
// musical importance. Concurrent notes on one staff count only once.
function intervals(input: Input) {
  const { model } = input
  const byStaff = Array.from({ length: model.staffCount }, () => [] as [number, number][])
  model.soundingIntervals.forEach((cell, i) => {
    for (const [on, off] of cell) {
      const start = model.secAtPerfTick(on), end = model.secAtPerfTick(off)
      if (end > start) byStaff[i % model.staffCount].push([start, end])
    }
  })
  return byStaff
}

function inspect(input: Input, plan: PresentationPlan, notes: ReturnType<typeof intervals>, detailed: boolean) {
  const { shots, staffGeoms, hostH } = plan
  let selected = 0, sounding = 0
  const shotsReport = shots.map(s => {
    notes.forEach((staff, j) => {
      for (const [on, off] of staff) {
        if (on >= s.endSec) break
        const dt = Math.max(0, Math.min(off, s.endSec) - Math.max(on, s.startSec))
        sounding += dt
        if (s.placement.visibleMask[j]) selected += dt
      }
    })
    return { t: s.startSec, start: s.perfTickStart, end: s.perfTickEnd, source: s.source,
      intent: s.intent, px: round(s.placement.staffPx), blocks: s.placement.blocks }
  })

  const boundaries = shots.slice(1).map((b, j) => {
    const a = shots[j], tr = b.transition, t = b.startSec
    // emptyCut() clears all transition sets. Always compare actual rosters.
    const shared = a.placement.blocks.filter(id => b.placement.blocks.includes(id))
    const bounds = analyzeExchange(plan, j + 1)
    const reversal = bounds?.actualPx ?? 0
    const anomaly = reversal > 10
    const geometry = detailed && anomaly ? analyzeExchange(plan, j + 1, input.solver) : undefined
    // Sound on both sides of the beat does not necessarily imply a tie.
    const across = shared.filter(id => {
      const block = plan.blocks[id]
      for (let k = block.startStaff; k <= block.endStaff; k++) {
        if (notes[k].some(([l, r]) => l < t && r >= t) && notes[k].some(([l, r]) => l <= t && r > t)) return true
      }
      return false
    })
    const at = (s: PlannedShot, k: number) =>
      (staffGeoms[k].topY + s.placement.layout.deltaY[k]) * s.placement.scale + s.placement.offsetY
    let rigidError = 0
    if (tr.exchange) for (const side of [tr.exchange.before, tr.exchange.after]) {
      const staff = (i: number) => plan.blocks[side.resolvedBlocks[i]].startStaff
      side.rigidGapFlags.forEach((rigid, i) => {
        if (!rigid) return
        const x = staff(i), y = staff(i + 1)
        const gap = (staffGeoms[y].topY - staffGeoms[x].topY) * tr.exchange!.scale
        rigidError = Math.max(rigidError, Math.abs(side.positions[y] - side.positions[x] - gap))
      })
    }
    const rows = geometry && tr.exchange ? shared.map(id => {
      const k = plan.blocks[id].startStaff
      return { id, label: staffGeoms[k].label, from: at(a, k), to: at(b, k), via: tr.exchange!.before.positions[k],
        previous: a.transition.retained.includes(id) ? a.transition.exchange?.after.positions[k] : undefined,
        next: shots[j + 2]?.transition.retained.includes(id) ? shots[j + 2].transition.exchange?.before.positions[k] : undefined }
    }) : undefined
    let early = false, late = false, clip = false, peak = 0, sampled = 0
    if (detailed) {
      const lo = Math.min(t, tr.startSec), hi = Math.max(t, tr.endSec)
      const active = notes.map(staff => staff.filter(([on, off]) => on <= hi && off >= lo))
      const last = new Map<number, number>()
      const travel = new Float64Array(plan.staffCount)
      // Include both endpoints and the exact handoff, in addition to 60 Hz.
      const grid = new Set([lo, hi, t, Math.max(lo, t - 1e-6)])
      for (let h = lo; h < hi; h += 1 / 60) grid.add(h)
      for (const h of [...grid].sort((x, y) => x - y)) {
        const f = samplePresentationPlan(plan, h)
        const expected = h < t ? a : b
        for (let k = 0; k < plan.staffCount; k++) {
          if (!expected.placement.visibleMask[k]) continue
          const y = (staffGeoms[k].topY + f.layout.deltaY[k]) * f.scale + f.offsetY
          if (a.placement.visibleMask[k] && b.placement.visibleMask[k]) {
            const dy = Math.abs(y - (last.get(k) ?? at(a, k)))
            peak = Math.max(peak, dy)
            travel[k] += dy
            last.set(k, y)
          }
          if (!active[k].some(([on, off]) => on <= h && h < off)) continue
          if (f.layout.opacity[k] < 0.99) {
            if (h < t) early = true
            else late = true
          } else if (y < 0 || y + staffGeoms[k].height * f.scale > hostH) clip = true
        }
      }
      for (const [k, y] of last) sampled = Math.max(sampled, (travel[k] - Math.abs(y - at(a, k))) / 2)
    }
    const snap = detailed ? measureRowChange(plan, j + 1, input.model, input.solver) : undefined
    return { t, snap, handoffRows: instantExchangeRows(plan.blocks, tr), tick: b.perfTickStart, m: input.model.occurrences[b.seqStart].urtextM,
      kind: tr.kind, shared, across, rigidError: round(rigidError), reversePx: round(reversal), geometry, rows,
      sample: detailed ? { reversePx: round(sampled), peak: round(peak), early, late, clip } : undefined }
  })
  const focus = shotsReport.filter(r => r.intent === 'focus')
  const snaps = boundaries.flatMap(r => r.snap ? [r.snap] : [])
  const multi = snaps.filter(s => s.rows >= 2)
  const summary = {
    shots: shots.length, boundaries: boundaries.length, authored: plan.authored,
    cuts: boundaries.filter(r => r.kind === 'cut').length,
    reversals: boundaries.filter(r => r.reversePx > 10).length,
    worst: Math.max(0, ...boundaries.map(r => r.reversePx)),
    minFocus: focus.length ? Math.min(...focus.map(s => s.px)) : null,
    rigidViolations: boundaries.filter(r => r.rigidError > 0.01).length,
    smallFocus: focus.filter(s => s.px < 20).length,
    coverage: sounding ? round(100 * selected / sounding) : null,
    ...(detailed ? {
      multiRow: multi.length,
      maxRows: Math.max(0, ...snaps.map(s => s.rows)),
      instantRows: snaps.reduce((n, s) => n + s.rows, 0),
      acrossExits: multi.reduce((n, s) => n + (s.soundingOut?.length ?? 0), 0),
      acrossEntries: multi.reduce((n, s) => n + (s.soundingIn?.length ?? 0), 0),
      early: boundaries.filter(r => r.sample?.early).length,
      late: boundaries.filter(r => r.sample?.late).length,
      clip: boundaries.filter(r => r.sample?.clip).length,
      maxError: round(Math.max(0, ...boundaries.map(r => Math.abs(r.reversePx - r.sample!.reversePx)))),
    } : {}),
  }
  return { shots: shotsReport, boundaries, summary }
}

function audit(input: Input, bundle: MovementBundle, live: PresentationPlan | undefined, replay: boolean) {
  const plan = planDirectedPresentation(input)
  if (live && JSON.stringify(plan.shots) !== JSON.stringify(live.shots)) {
    throw new Error('Observed planner diverged from live plan')
  }
  const notes = intervals(input)
  const result = inspect(input, plan, notes, true)
  const reversals = result.boundaries.filter(b => b.reversePx > 10).map(b => b.tick)
  const instant = new Map(result.boundaries.flatMap(b =>
    b.snap && b.snap.atBeat && b.snap.rows >= 2 ? [[b.tick, b.snap.rows] as const] : []))
  const decisions = readCutAudit(plan, reversals, instant)
  const alternatives = []
  if (replay) for (const d of decisions) {
    if (!d.bestAlt && !d.missingCandidate) continue
    chooseAlternative(d.tick)
    try {
      const next = planDirectedPresentation(input)
      const alt = inspect(input, next, notes, true)
      const guide = guideEvidence({ input, bundle, plan: next })
      alternatives.push({ tick: d.tick, summary: alt.summary, guideShown: guide?.shown,
        boundary: alt.boundaries.find(b => b.tick === d.tick) ?? null,
        multiRow: alt.boundaries.filter(b => b.snap && b.snap.rows >= 2).map(b => b.tick),
        cuts: alt.boundaries.filter(b => b.kind === 'cut').map(b => b.tick),
        reversals: alt.boundaries.filter(b => b.reversePx > 10).map(b => b.tick) })
    } finally { chooseAlternative(null) }
  }
  const ablations = replay ? (['handoff', 'shrink', 'reversal'] as const).map(term => {
    const alt = without(term, () => inspect(input, planDirectedPresentation(input), notes, false))
    return { term, summary: alt.summary, cuts: alt.boundaries.filter(b => b.kind === 'cut').map(b => b.t) }
  }) : undefined
  return { ...result, guide: guideEvidence({ input, bundle, plan }), decisions, alternatives, ablations }
}

// Measure the guide's own physical targets, independently of which blocks
// survived cue projection or camera planning. Repeats count once per pass.
function guideEvidence({ input: { model }, plan, bundle }: Pick<Scene, 'input' | 'plan' | 'bundle'>) {
  if (!bundle.motifs.length) return undefined
  const hash = bundle.motifStaffRosterHash
  if (!hash || hash !== model.rosterHash) return { verified: false }
  const rows = new Map(model.roster.staves.map(s => [s.ref, s]))
  const entries = []
  for (const motif of bundle.motifs) for (const occ of motif.occurrences) {
    for (const span of projectScoreSpanToOccurrences(occ.tickStart, occ.tickEnd, model.occurrences)) {
      const cue = model.cues.find(c => c.id === `${motif.id}:${occ.id}:p${span.passIndex}` &&
        c.perfTickStart === span.perfTickStart && c.perfTickEnd === span.perfTickEnd)
      const targets = (occ.staves ?? []).map(ref => {
        const row = rows.get(ref)
        if (!row) return { ref, bound: false }
        const bound = cue?.requirementBlockSets.some(set => set.length === 1 && set[0] === row.blockId) ?? false
        const tick = model.earliestAttackInInterval(row.flatIndex, span.perfTickStart, span.perfTickEnd)
        if (tick === null) return { ref, bound }
        const time = model.secAtPerfTick(tick)
        const frame = samplePresentationPlan(plan, time)
        return { ref, bound, tick, time, shown: frame.layout.opacity[row.flatIndex] >= 0.99 }
      })
      entries.push({ id: occ.id, pass: span.passIndex, start: span.perfTickStart, end: span.perfTickEnd, targets })
    }
  }
  const targets = entries.flatMap(e => e.targets)
  return {
    verified: true, targets: targets.length, bound: targets.filter(t => t.bound).length,
    sounding: targets.filter(t => t.tick !== undefined).length,
    shown: targets.filter(t => t.shown).length, entries,
  }
}

export async function measure(scene: Scene, replay: boolean) {
  const { input, plan, recording, musicXml } = scene
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(musicXml))
  return {
    scoreHash: Array.from(new Uint8Array(hash), v => v.toString(16).padStart(2, '0')).join(''),
    recording: recording?.fileName, host: [plan.hostW, plan.hostH], staves: plan.staffCount,
    duration: plan.durationSec, measures: input.model.measureCount,
    ...audit(input, scene.bundle, plan, replay),
    automatic: input.direction ? audit({ ...input, direction: undefined }, scene.bundle, undefined, replay) : undefined,
  }
}
