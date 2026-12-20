import { describe, expect, it } from 'vitest'
import { analyzeExchange } from '../../bench/exchangeBounds'
import type { ExchangeStack } from '../plugins/score-verovio/placementSolver'
import type { PresentationPlan } from '../plugins/score-verovio/trajectorySampler'

// Synthetic CSS pixels. A packed stack is specified by its anchors and total
// height. Each call keeps screen offsets and scale explicit for the oracle.
function stack(y: number[], height: number, rigid = false): ExchangeStack {
  return {
    resolvedBlocks: y.map((_, i) => i), deltaY: Float32Array.from(y),
    rigidGapFlags: y.slice(1).map(() => rigid), worldTopY: 0, worldBottomY: height,
    topHead: y[0], botFoot: height - y[y.length - 1],
  }
}

function fixture(a: number[], b: number[], at: number[], left: ExchangeStack, right = left) {
  const placement = (y: number[]) => ({
    scale: 1, offsetY: 0, layout: { deltaY: Float32Array.from(y) }, blocks: left.resolvedBlocks,
  })
  const transition = {
    retained: left.resolvedBlocks,
    exchange: {
      scale: 1,
      before: { ...left, positions: at },
      after: { ...right, positions: at },
    },
  }
  return {
    hostH: 100, topPadPx: 0, bottomPadPx: 0,
    blocks: a.map((_, i) => ({ startStaff: i, endStaff: i })),
    staffGeoms: a.map(() => ({ topY: 0 })),
    shots: [{ placement: placement(a) }, { placement: placement(b), transition }],
  } as unknown as PresentationPlan
}

describe('exchange geometry oracle', () => {
  it('separates an avoidable choice from the minimum using both endpoint intervals', () => {
    const plan = fixture([20], [40], [60], stack([10], 20))
    expect(analyzeExchange(plan, 0)).toBeNull()
    expect(analyzeExchange(plan, 1)).toMatchObject({ actualPx: 20, minPx: 0, fixedWitness: null })
  })

  it('charges a wall deficit in full and constructs a zero-reversal alternative', () => {
    const plan = fixture([10], [20], [50], stack([50], 60))
    const result = analyzeExchange(plan, 1, { exchangeStack: () => stack([10], 20) })!
    expect(result).toMatchObject({
      actualPx: 30, minPx: 30, fixedWitness: { kind: 'top', deficitPx: 30 }, adjustablePx: 0,
    })
    const [w] = result.adjustableWitness!
    expect(Math.min(w.a, w.b)).toBeLessThanOrEqual(w.at)
    expect(Math.max(w.a, w.b)).toBeGreaterThanOrEqual(w.at)
    expect(w.at).toBeGreaterThanOrEqual(50)
  })

  it('uses the larger gap per interval and splits the deficit optimally', () => {
    const plan = fixture([30, 55], [35, 60], [25, 65], stack([15, 25], 40), stack([5, 45], 55))
    expect(analyzeExchange(plan, 1)).toMatchObject({
      minPx: 5, fixedWitness: { kind: 'separation', from: 0, to: 1, deficitPx: 10 },
    })
  })

  it('distinguishes an unavoidable reversal even when both shots may move', () => {
    const plan = fixture([60], [70], [30], stack([10], 80))
    expect(analyzeExchange(plan, 1, { exchangeStack: () => stack([55], 70) })).toMatchObject({
      minPx: 30, fixedWitness: { kind: 'bottom' }, adjustablePx: expect.closeTo(25, 2),
    })
  })

  it('does not transfer a reversal to the next handoff', () => {
    // A and B each need Y <= 40 to avoid reversal at their outer
    // neighbours. Without those neighbours either could reach Y = 60.
    const pair = fixture([30], [30], [60], stack([60], 70))
    const outer = fixture([70], [30], [40], stack([10], 20))
    const plan = { ...pair, shots: [
      outer.shots[0], outer.shots[1], pair.shots[1],
      { ...outer.shots[0], transition: outer.shots[1].transition },
    ] }
    const result = analyzeExchange(plan, 2, { exchangeStack: () => stack([10], 20) })!
    expect(result.adjustablePx).toBe(0)
    expect(result.adjacentPx).toBeCloseTo(20, 2)
    expect(result.adjacentLimits.map(l => l.upper)).toEqual([40, 40])
    const [w] = result.adjacentWitness!
    expect(Math.max(w.a, w.b)).toBeLessThanOrEqual(40)
  })

  it('respects exact rigid gaps and rejects incompatible joint stacks', () => {
    const a = stack([10, 30], 40, true)
    expect(analyzeExchange(fixture([10, 60], [15, 65], [27.5, 47.5], a), 1)).toMatchObject({
      minPx: 12.5, rigid: true, fixedWitness: { kind: 'rigid' },
    })
    expect(analyzeExchange(fixture([10, 60], [15, 65], [20, 50], a, stack([10, 40], 50)), 1))
      .toMatchObject({ feasible: false, minPx: null })
  })

  it('matches exhaustive integer-pixel search for even-coordinate stacks', () => {
    for (const gap of [10, 20, 40]) {
      const packed = stack([10, 10 + gap], gap + 20)
      for (const first of [0, 16, 40]) {
        const second = first + 10
        let best = Infinity
        for (let y = 10; y <= 90 - gap; y++) {
          for (let z = y + gap; z <= 90; z++) {
            best = Math.min(best, Math.max(Math.abs(y - first), Math.abs(z - second)))
          }
        }
        const p = fixture([first, second], [first, second], [10, 10 + gap], packed)
        expect(analyzeExchange(p, 1)?.minPx).toBe(best)
      }
    }
  })
})
