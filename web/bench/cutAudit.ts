/**
 * Benchmark-only probes for the planner's unmerged Viterbi lattice.
 * The auto gap (including its two terminal costs) is the optimization domain.
 * A forced pair still has to pass merging, refits and actual transition timing.
 */
import type { Placement } from '../src/plugins/score-verovio/placementSolver'
import type { PlannedTransition, PresentationPlan } from '../src/plugins/score-verovio/trajectorySampler'

interface Pair {
  blocks: [readonly number[], readonly number[]]
  staffPx: [number, number]
  coverage: [number, number]
  kind: PlannedTransition['kind']
  shared: number[]
  handoffPx: number | null
  reversalPx: number
  instantRows: number | null
}
type Alternative = Pair & { deltaCost: number, changedSpans: number, changedRosters: number }
export interface CutAudit {
  t: number
  tick: number
  reason: 'policy' | 'disjoint' | 'silent-too-short' | 'too-short' | 'move'
  shared: number[]
  activeShared: number[]
  candidatePairs: number
  sharedPairs: number
  // Null means this handoff lies outside an automatic DP gap.
  instant?: {
    selectedRows: number | null
    minRows: number | null
    eligiblePairs: number
    lowerPairs: number
  } | null
  selected: Pair | null
  bestAlt: Alternative | null
  missingCandidate: (Alternative & { forcedBlock: number }) | null
}

type Candidate = { placement: Placement, nodeCost: number, intent: string }
type Path = { chosen: Candidate[], cost: number }
type EdgeFilter = (i: number, a: number, b: number) => boolean
export type Trial = { filter?: EdgeFilter, lock?: { i: number, left: Candidate, right: Candidate } }
interface Gap {
  spans: { perfTickStart: number }[]
  candidates: Candidate[][]
  path: Path
  solve: (trial: Trial) => Path | undefined
  preview: (i: number, a: Placement, b: Placement) => PlannedTransition
  medianHeight: number
  context: (i: number) => {
    active: readonly number[]
    coverage: (p: Placement) => number
    force: (id: number) => Candidate | undefined
  }
}

const gaps = new Map<number, { gap: Gap, i: number }>()
const alternatives = new Map<number, Trial>()
const policies = new Map<number, string>()
// One-variable ablations on the same candidates. No effect on the live planner.
export type Omit = 'handoff' | 'shrink' | 'reversal'
export let omit: Omit | null = null
export function without<T>(term: Omit, run: () => T) {
  omit = term
  try { return run() } finally { omit = null }
}
let trial: number | null = null
let silence: (tick: number) => boolean
let active: (id: number, lo: number, hi: number) => boolean

export function begin(isSilent: typeof silence, isActive: typeof active) {
  if (trial !== null) return
  gaps.clear()
  alternatives.clear()
  policies.clear()
  silence = isSilent
  active = isActive
}
export function recordPolicy(segments: { perfTickStart: number, transitionPolicy: string }[]) {
  if (trial === null) for (const s of segments) policies.set(s.perfTickStart, s.transitionPolicy)
}
export function capture(gap: Gap) {
  if (trial === null) gap.spans.forEach((span, i) => {
    if (i > 0) gaps.set(span.perfTickStart, { gap, i })
  })
}

/** Set only after readCutAudit on the baseline. Restore null after each independent experiment. */
export function chooseAlternative(tick: number | null) {
  if (tick !== null && !alternatives.has(tick)) throw Error('No eligible DP alternative for tick ' + tick)
  trial = tick
}
export function trialFor(spans: Gap['spans']) {
  return trial !== null && spans.some(s => s.perfTickStart === trial) ? alternatives.get(trial) : undefined
}

function common(a: readonly number[], b: readonly number[]) {
  return a.filter(id => b.includes(id))
}

// Only the two stacks present at the handoff can switch instantly. The
// stationary rosters may also include staves that fade outside this window.
export function instantExchangeRows(blocks: PresentationPlan['blocks'], tr: PlannedTransition) {
  if (tr.kind === 'cut') return null
  if (!tr.exchange) return 0
  const left = tr.exchange.before.resolvedBlocks, right = tr.exchange.after.resolvedBlocks
  const removed = (a: readonly number[], b: readonly number[]) =>
    a.reduce((n, id) => b.includes(id) ? n : n + blocks[id].endStaff - blocks[id].startStaff + 1, 0)
  return removed(left, right) + removed(right, left)
}

export function readCutAudit(
  plan: PresentationPlan, reversalTicks: readonly number[] = [],
  instantRows: ReadonlyMap<number, number> = new Map()
): CutAudit[] {
  if (trial !== null) throw Error('Read the baseline before choosing alternatives')
  alternatives.clear()
  const rows: CutAudit[] = []
  for (let k = 1; k < plan.shots.length; k++) {
    const prev = plan.shots[k - 1], next = plan.shots[k]
    const tick = next.perfTickStart
    const cut = next.transition.kind === 'cut'
    const reversal = reversalTicks.includes(tick)
    const sampled = instantRows.get(tick)
    if (!cut && !reversal && sampled === undefined) continue
    if (!policies.has(tick)) throw Error('Missing benchmark capture at ' + tick)
    const shared = common(prev.placement.blocks, next.placement.blocks)
    const row: CutAudit = {
      t: next.startSec, tick, shared,
      reason: !cut ? 'move' : policies.get(tick) === 'cut' ? 'policy' : shared.length ? 'too-short'
        : silence(tick) ? 'silent-too-short' : 'disjoint',
      activeShared: plan.blocks.map((_, id) => id).filter(id =>
        active(id, prev.seqStart, prev.seqEnd) && active(id, next.seqStart, next.seqEnd)),
      candidatePairs: 0, sharedPairs: 0, selected: null, bestAlt: null, missingCandidate: null,
    }
    if (sampled !== undefined) row.instant = null
    rows.push(row)
    const entry = gaps.get(tick)
    if (!entry) continue // authored shots and gap endpoints are outside the internal DP edges
    const { gap, i } = entry
    const a = gap.context(i - 1), b = gap.context(i)
    const pair = (p: Placement, q: Placement): Pair => {
      const tr = gap.preview(i, p, q)
      const shared = common(p.blocks, q.blocks)
      let reversalPx = 0
      if (tr.exchange) for (const id of shared) {
        const j = plan.blocks[id].startStaff
        const y = (v: Placement) => (plan.staffGeoms[j].topY + v.layout.deltaY[j]) * v.scale + v.offsetY
        const x = tr.exchange.before.positions[j]
        reversalPx = Math.max(reversalPx, Math.min(y(p), y(q)) - x, x - Math.max(y(p), y(q)))
      }
      return {
        blocks: [p.blocks, q.blocks], shared, kind: tr.kind, reversalPx,
        instantRows: instantExchangeRows(plan.blocks, tr),
        staffPx: [p.staffPx, q.staffPx], coverage: [a.coverage(p), b.coverage(q)],
        handoffPx: tr.exchange ? tr.exchange.scale * gap.medianHeight : null,
      }
    }
    const at = (path: Path) => pair(path.chosen[i - 1].placement, path.chosen[i].placement)
    row.selected = at(gap.path)
    const left = gap.candidates[i - 1], right = gap.candidates[i]
    row.candidatePairs = left.length * right.length
    if (sampled !== undefined) {
      row.instant = { selectedRows: row.selected.instantRows, minRows: null, eligiblePairs: 0, lowerPairs: 0 }
    }
    const eligible = left.map(p => right.map(q => {
      if (!common(p.placement.blocks, q.placement.blocks).length) return false
      row.sharedPairs++
      const selected = p === gap.path.chosen[i - 1] && q === gap.path.chosen[i]
      const tr = gap.preview(i, p.placement, q.placement)
      if (tr.kind !== 'none' && tr.kind !== 'move') return false
      if (row.instant && sampled !== undefined) {
        const n = instantExchangeRows(plan.blocks, tr)!
        row.instant.eligiblePairs++
        row.instant.minRows = Math.min(row.instant.minRows ?? n, n)
        if (n < sampled) row.instant.lowerPairs++
        // Preserve the original reversal experiment on overlapping ticks.
        if (!cut && !reversal && n >= sampled) return false
      }
      return !selected
    }))
    const evaluate = (trial: Trial) => {
      const alt = gap.solve(trial)
      if (!alt) return null
      // Count changes to the DP states, not object identities. A regenerated
      // candidate can equal an original. Strict '<' in the production
      // backtrace selects the first optimum when paths tie.
      let changedSpans = 0, changedRosters = 0
      alt.chosen.forEach((v, j) => {
        const u = gap.path.chosen[j]
        if (v === u) return
        const p = v.placement, q = u.placement
        const roster = p.blocks.length !== q.blocks.length || p.blocks.some((b, k) => b !== q.blocks[k])
        if (roster) changedRosters++
        if (roster || v.intent !== u.intent || p.scale !== q.scale || p.offsetY !== q.offsetY ||
            v.nodeCost !== u.nodeCost) changedSpans++
      })
      return { ...at(alt), deltaCost: alt.cost - gap.path.cost, changedSpans, changedRosters }
    }
    if (eligible.some(line => line.some(Boolean))) {
      const trial: Trial = { filter: (j, p, q) => i !== j || eligible[p][q] }
      const alt = evaluate(trial)
      if (alt) {
        if (alt.deltaCost < -1e-7) throw Error('Constrained path beat the unconstrained optimum')
        row.bestAlt = alt
        alternatives.set(tick, trial)
      }
    } else if (!row.sharedPairs && (cut || reversal)) {
      // Explore one mandatory active block at a time using the production
      // generator. A negative delta is possible in this expanded search.
      for (const id of common(a.active, b.active)) {
        const p = a.force(id), q = b.force(id)
        if (!p || !q) continue
        const trial: Trial = { lock: { i, left: p, right: q } }
        const alt = evaluate(trial)
        if (!alt || (alt.kind !== 'none' && alt.kind !== 'move')) continue
        if (!row.missingCandidate || alt.deltaCost < row.missingCandidate.deltaCost) {
          row.missingCandidate = { ...alt, forcedBlock: id }
          alternatives.set(tick, trial)
        }
      }
    }
  }
  return rows
}

/** Inject into raw directorPlanner.ts before esbuild. Do not instrument the shipped module. */
export function transform(source: string) {
  const inject = (key: string, before: string) => {
    if (source.split(key).length !== 2) throw Error('Planner probe mismatch: ' + key)
    source = source.replace(key, () => before + '\n' + key)
  }
  inject('  const { model, solver, meter, form } = input', `
  audit.begin(t => input.model.hasSilenceAround(t, 0.35, 0.35),
    (b, lo, hi) => blockActiveInRange(input.model, b, lo, hi))`)
  inject('  const N = rawSegments.length', '  audit.recordPolicy(rawSegments)')
  inject('): PlacementCandidate[] {', '  , forced?: number')
  inject('  // Candidate 1: All active blocks', `
  if (forced !== undefined) {
    const ids = selectBlocksLexicographically(model, solver, ctx, visStart, visEnd,
      solver.availH / solver.minFocusScale, [forced])
    pushCandidate(ids, DIRECTED_MIN_STAFF_PX, 'focus')
    return candidates
  }`)
  const cost = 'return focusCost(px) - focusCost(Math.min(a.staffPx, b.staffPx)) + reversal / px'
  if (source.split(cost).length !== 2) throw Error('Handoff cost changed')
  source = source.replace(cost, `if (audit.omit === 'handoff') return 0
    if (audit.omit === 'shrink') return reversal / px
    if (audit.omit === 'reversal') return focusCost(px) - focusCost(Math.min(a.staffPx, b.staffPx))
    ` + cost)
  inject('  const dpCost: number[][]', `
  const original = candsPerSpan
  const solve = ({ filter: allow, lock }: audit.Trial = {}) => {
    const candsPerSpan = lock ? original.map((cs, j) =>
      j === lock.i - 1 ? [lock.left] : j === lock.i ? [lock.right] : cs
    ) : original`)
  inject('        const prev = prevCs[p]', '        if (allow && !allow(i, p, c)) continue')
  inject('  const chosen: PlacementCandidate[]', '  if (!Number.isFinite(bestLastCost)) return undefined')
  inject('  // Merge adjacent spans with identical block sets', `
    return { chosen, cost: bestLastCost }
  }
  const path = solve(audit.trialFor(spans))
  if (!path) throw Error('No allowed path through planner graph')
  const { chosen } = path
  audit.capture({
    spans, candidates: candsPerSpan, path, solve, medianHeight: solver.medianStaffHeight,
    preview: (i, a, b) => planTransition(model, solver, { ...spans[i-1], placement:a }, spans[i], b, 'auto'),
    context: i => {
      const ctx = buildPassageScoringContext(model, spans[i])
      return {
        active: ctx.activeBlocks,
        coverage: p => clamp(evaluateMusicalCoverage(model, ctx, p.blocks) / ctx.maxObjective, 0, 1),
        force: id => buildAutoCandidatesForSpan(model, solver, spans[i], id)[0]
      }
    },
  })`)
  return "import * as audit from '../../../bench/cutAudit'\n" + source
}
