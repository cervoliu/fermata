import type { ExchangeStack, Placement, PlacementSolver } from '../src/plugins/score-verovio/placementSolver'
import type { PresentationPlan } from '../src/plugins/score-verovio/trajectorySampler'

const EPS = 1e-5 // CSS px. Packed staff coordinates are stored as Float32.

interface Stack {
  ids: readonly number[]
  // Distances between consecutive retained rows, including the two viewport margins.
  gaps: number[]
  rigid: boolean[]
}

interface Row {
  block: number
  a: number
  b: number
  at: number
  // Additional screen offset of each staff relative to its block at the handoff scale.
  offsets: [number, number][]
}

type Witness = { kind: 'top' | 'bottom' | 'separation' | 'rigid', from: number, to: number, deficitPx: number }

/**
 * Subtract packed Y. Spare space must be nondecreasing, equal inside a
 * rigid group, and in [0, room]. A row can reverse by at most r iff that
 * space is in [lo-r, hi+r]. A wall conflict costs its whole deficit.
 * Two conflicting rows can each absorb half. All pairwise inequalities
 * suffice, by taking the running maximum of the lower bounds.
 */
function fixed(rows: Row[], stack: Stack, top: number, bottom: number) {
  const room = bottom - top - stack.gaps.reduce((a, b) => a + b, 0)
  let packed = top
  const intervals = rows.map((row, i) => {
    packed += stack.gaps[i]
    return {
      lo: Math.max(...row.offsets.map(([a, b]) => Math.min(row.a + a, row.b + b))) - packed,
      hi: Math.min(...row.offsets.map(([a, b]) => Math.max(row.a + a, row.b + b))) - packed,
    }
  })
  let minPx = 0
  let fixedWitness: Witness | null = null
  function check(kind: Witness['kind'], i: number, j: number, deficitPx: number, divisor = 1) {
    if (deficitPx / divisor <= minPx + EPS) return
    minPx = deficitPx / divisor
    fixedWitness = { kind, from: rows[i].block, to: rows[j].block, deficitPx }
  }
  for (let i = 0; i < rows.length; i++) {
    check('top', i, i, -intervals[i].hi)
    check('bottom', i, i, intervals[i].lo - room)
    for (let j = i; j < rows.length; j++) {
      check('separation', i, j, intervals[i].lo - intervals[j].hi, 2)
      if (j > i && stack.rigid.slice(i + 1, j + 1).every(Boolean))
        check('rigid', j, i, intervals[j].lo - intervals[i].hi, 2)
    }
  }
  return { minPx, fixedWitness: fixedWitness as Witness | null }
}

interface Limit {
  side: 'a' | 'b'
  block: number
  staff: number
  via: number
  outer: number
  lower?: number
  upper?: number
}

// Each edge encodes Y[to] >= Y[from] + gap. Node 0 is the fixed screen origin.
type Edge = [from: number, to: number, gap: number]

/**
 * Local counterfactual. Allow the two stationary layouts to move without
 * changing their rosters, scales, ink windows or rigid gaps. Optional limits
 * protect the previous and next handoff. Keep even the nonshared rows of
 * each body since some of them are shared at a neighbouring boundary.
 */
function adjustable(rows: Row[], stacks: (Stack | null)[], top: number, bottom: number, upper: number, limits: Limit[] = []) {
  const edges: Edge[] = []
  const n = rows.length
  let size = 3 * n + 1
  for (const [k, stack] of stacks.entries()) {
    const first = k * n + 1
    if (!stack) {
      // Overview retains native placement.
      rows.forEach((row, i) => {
        const y = k === 0 ? row.a : row.b
        edges.push([0, first + i, y], [first + i, 0, -y])
      })
      continue
    }
    const variables = stack.ids.map(id => {
      const i = rows.findIndex(row => row.block === id)
      return i < 0 ? size++ : first + i
    })
    edges.push([0, variables[0], top + stack.gaps[0]], [variables.at(-1)!, 0, stack.gaps.at(-1)! - bottom])
    for (let i = 1; i < variables.length; i++) {
      edges.push([variables[i - 1], variables[i], stack.gaps[i]])
      if (stack.rigid[i]) edges.push([variables[i], variables[i - 1], -stack.gaps[i]])
    }
    for (const limit of limits) {
      if (k !== (limit.side === 'a' ? 0 : 2)) continue
      const v = variables[stack.ids.indexOf(limit.block)]
      if (limit.lower !== undefined) edges.push([0, v, limit.lower])
      if (limit.upper !== undefined) edges.push([v, 0, -limit.upper])
    }
  }

  function solve(r: number, constraints: Edge[]): number[] | null {
    const y = Array(size).fill(0) as number[]
    for (let pass = 0; pass < y.length; pass++) {
      let changed = false
      for (const [from, to, gap] of constraints) {
        if (y[to] + EPS >= y[from] + gap) continue
        if (!to || pass === y.length - 1) return null // wall violation or positive cycle
        y[to] = y[from] + gap
        changed = true
      }
      if (!changed) break
    }
    // Branch only on a violated disjunction. The handoff must lie between
    // the endpoints (in either direction), up to the allowed excursion.
    for (let i = 0; i < n; i++) {
      const a = i + 1, at = a + n, b = at + n
      for (const [da, db] of rows[i].offsets) {
        const low = Math.min(y[a] + da, y[b] + db)
        const high = Math.max(y[a] + da, y[b] + db)
        if (low - r <= y[at] + 2 * EPS && y[at] <= high + r + 2 * EPS) continue
        return solve(r, [...constraints, [a, at, da - r], [at, b, -db - r]]) ??
          solve(r, [...constraints, [b, at, db - r], [at, a, -da - r]])
      }
    }
    return y
  }

  let y = solve(0, edges)
  let low = 0, high = y ? 0 : upper
  if (!y) y = solve(high, edges)
  if (!y) return null
  while (high - low > 0.001) {
    const mid = (low + high) / 2
    const candidate = solve(mid, edges)
    if (candidate) { high = mid; y = candidate }
    else low = mid
  }
  return {
    px: high,
    witness: rows.map(({ block }, i) => ({
      block, a: y[i + 1], at: y[i + 1 + n], b: y[i + 1 + n * 2],
    })),
  }
}

/** Compute analytical excursion in screen pixels, independent of the frame sampler. */
export function analyzeExchange(plan: PresentationPlan, shotIndex: number, solver?: Pick<PlacementSolver, 'exchangeStack'>) {
  const tr = plan.shots[shotIndex]?.transition
  const ex = tr?.exchange
  if (!ex || !shotIndex || !tr.retained.length) return null
  const { staffGeoms, blocks, topPadPx: top } = plan
  const bottom = plan.hostH - plan.bottomPadPx
  const a = plan.shots[shotIndex - 1].placement
  const b = plan.shots[shotIndex].placement
  const rows = tr.retained.map(block => {
    const { startStaff: s, endStaff } = blocks[block]
    const screen = (p: Placement) => (staffGeoms[s].topY + p.layout.deltaY[s]) * p.scale + p.offsetY
    const offsets: Row['offsets'] = []
    for (let j = s; j <= endStaff; j++) {
      const d = staffGeoms[j].topY - staffGeoms[s].topY
      offsets.push([d * (a.scale - ex.scale), d * (b.scale - ex.scale)])
    }
    return { block, a: screen(a), b: screen(b), at: ex.before.positions[s], offsets }
  })
  const actualPx = Math.max(0, ...rows.flatMap(row => row.offsets.map(([da, db]) =>
    Math.max(Math.min(row.a + da, row.b + db) - row.at, row.at - Math.max(row.a + da, row.b + db))
  )))
  const stack = (s: ExchangeStack, scale: number, ids = tr.retained): Stack => {
    const edges = [s.worldTopY]
    let previous = -1
    const rigid = ids.map(block => {
      const j = blocks[block].startStaff
      edges.push(staffGeoms[j].topY + s.deltaY[j])
      const index = s.resolvedBlocks.indexOf(block)
      if (index <= previous) throw new Error('Retained blocks missing or out of order')
      const locked = previous >= 0 && s.rigidGapFlags.slice(previous, index).every(Boolean)
      previous = index
      return locked
    })
    edges.push(s.worldBottomY)
    return { ids, gaps: edges.slice(1).map((edge, i) => (edge - edges[i]) * scale), rigid }
  }
  const left = stack(ex.before, ex.scale)
  const right = stack(ex.after, ex.scale)
  const joint = {
    ids: tr.retained,
    gaps: left.gaps.map((v, i) => Math.max(v, right.gaps[i])),
    rigid: left.rigid.map((v, i) => v || right.rigid[i]),
  }
  const feasible = joint.gaps.reduce((a, b) => a + b, 0) <= bottom - top + EPS &&
    [left, right].every(s => s.rigid.every((locked, i) => !locked || s.gaps[i] + EPS >= joint.gaps[i]))
  const exact = feasible ? fixed(rows, joint, top, bottom) : null
  // For an adjacent shared row let q be the fixed outer position and v
  // the fixed anchor. Keep its original excursion r. For q > v+r, the other
  // endpoint must be <= v+r. For q < v-r it must be >= v-r.
  const limits: Limit[] = []
  const local = (p: Placement) => p.isOverviewIdentity || !solver || !exact?.minPx ? null :
    stack(solver.exchangeStack(p.blocks, p.worldWindow), p.scale, p.blocks)
  const bodies = { a: local(a), b: local(b) }
  const body = (side: 'a' | 'b', p: Placement, neighbour: number) => {
    if (!bodies[side]) return null
    const outer = plan.shots[side === 'a' ? neighbour - 1 : neighbour]?.placement
    const adj = plan.shots[neighbour]?.transition
    if (outer && adj?.kind === 'none') return null // Identical shot, no room to move.
    if (outer && adj?.exchange) for (const id of adj.retained) {
      const { startStaff: s, endStaff } = blocks[id]
      for (let j = s; j <= endStaff; j++) {
        const d = staffGeoms[j].topY - staffGeoms[s].topY
        const via = adj.exchange.before.positions[s] + d * adj.exchange.scale
        const y = (q: Placement) => (staffGeoms[j].topY + q.layout.deltaY[j]) * q.scale + q.offsetY
        const q = y(outer), u = y(p)
        const r = Math.max(0, via - Math.max(q, u), Math.min(q, u) - via)
        const info = { side, block: id, staff: j, via, outer: q }
        if (q < via - r - EPS) limits.push({ ...info, lower: via - r - d * p.scale })
        if (q > via + r + EPS) limits.push({ ...info, upper: via + r - d * p.scale })
      }
    }
    return bodies[side]
  }
  const free = solver && exact && exact.minPx > 0 ?
    adjustable(rows, [bodies.a, joint, bodies.b], top, bottom, exact.minPx) : null
  const adjacent = solver && exact && exact.minPx > 0 ?
    adjustable(rows, [body('a', a, shotIndex - 1), joint, body('b', b, shotIndex + 1)],
      top, bottom, Math.max(actualPx, exact.minPx), limits) : null
  return {
    actualPx, feasible, rigid: joint.rigid.some(Boolean),
    minPx: exact?.minPx ?? null, fixedWitness: exact?.fixedWitness ?? null,
    adjustablePx: free?.px ?? (exact?.minPx === 0 ? 0 : null),
    adjustableWitness: free?.witness ?? null,
    adjacentPx: adjacent?.px ?? (exact?.minPx === 0 ? 0 : null),
    adjacentWitness: adjacent?.witness ?? null,
    adjacentLimits: limits,
  }
}
