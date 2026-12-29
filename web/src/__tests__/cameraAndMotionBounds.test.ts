import { describe, expect, it } from 'vitest'
import { tickToTime, timeToTick } from '../core/tickMapper'
import type { AlignmentPoint } from '../core/types'
import {
  createLinearScrollCamera,
  createPchipScrollCamera,
  createTimeScrollCamera,
  type TimeScrollCameraInput,
} from '../plugins/score-verovio/scrollCamera'
import {
  buildDefaultMeasureInkTable,
  createPlacementSolver,
  type Placement,
  type RigidBlock,
} from '../plugins/score-verovio/placementSolver'
import {
  certifyThreePhaseTransition,
  compileMotionRuns,
  MOTION_FADE_SEC,
  MOTION_MAX_VEL_PX_SEC,
  peakQuinticLogZoomFactor,
  sampleMotionRun,
} from '../plugins/score-verovio/staffMotion'
import {
  computeOmittedGapsForMask,
  samplePresentationPlan,
  smootherstep,
  type PlannedShot,
  type PresentationPlan,
} from '../plugins/score-verovio/trajectorySampler'

function neighbours(t: number) {
  if (t === 0) return [-Number.MIN_VALUE, 0, Number.MIN_VALUE]
  const value = new Float64Array([t])
  const bits = new BigUint64Array(value.buffer)
  bits[0]--
  const prev = value[0]
  bits[0] += 2n
  return [prev, t, value[0]]
}

function checkAdjacentPairs(at: (t: number) => number, center: number, count: number) {
  const value = new Float64Array([center])
  const bits = new BigUint64Array(value.buffer)
  // Positive binary64 values sort in bit order. Start at zero for the first knot.
  if (center > 0) bits[0] -= BigInt(count >> 1)
  let last = at(value[0])
  for (let i = 0; i < count; i++) {
    bits[0]++
    const x = at(value[0])
    if (!(last <= x)) throw new Error(`Reversal at ${value[0]} near ${center}: ${last} -> ${x}`)
    last = x
  }
}

const alignmentOf = (pairs: number[][]): AlignmentPoint[] =>
  pairs.map(([tick, timeSec], i) => ({ tick, timeSec, m: i + 1, beat: 1 }))
const cameraOf = (pairs: number[][]) =>
  createPchipScrollCamera(pairs.map(([tick, x], i) => ({ tick, x, mNum: i + 1 })))

function checkCamera(input: TimeScrollCameraInput, sweeps: number[][]) {
  const { durationSec, exactCamera, scaleAtTimeSec } = input
  const alignment = [...input.alignment]
  const delay = (input.globalDelayMs ?? 0) / 1000
  const camera = createTimeScrollCamera(input)
  expect(camera.dt).toBeGreaterThan(0)
  const exact = (t: number) => exactCamera.xAtTick(timeToTick(Math.max(0, t + delay), alignment))
  expect(camera.cameraXAtTime(0)).toBe(exact(0))
  expect(camera.cameraXAtTime(durationSec)).toBe(exact(durationSec))
  const times = [0, durationSec]
  for (let i = 0; i / 60 < durationSec; i++) times.push(i / 60)
  for (const k of exactCamera.knots) times.push(...neighbours(tickToTime(k.tick, alignment) - delay))
  for (const p of alignment) times.push(...neighbours(p.timeSec - delay))
  for (const [a, b] of sweeps) {
    for (let j = 0; j <= 4096; j++) times.push(a + (b - a) * j / 4096)
  }
  let last = -Infinity
  let backward = 0
  let drift = 0
  for (const t of times.sort((a, b) => a - b)) {
    if (!(t >= 0 && t <= durationSec)) continue
    const y = camera.cameraXAtTime(t)
    drift = Math.max(drift, Math.abs(exact(t) - y) * scaleAtTimeSec(t))
    backward = Math.max(backward, last - y)
    last = y
  }
  expect(backward).toBe(0)
  expect(drift).toBeLessThanOrEqual(input.maxDriftPx ?? 9.5)
  const probes = sweeps.flatMap(([a, b]) => [a, (a + b) / 2, b])
  expect(probes.map(camera.cameraXAtTime)).toEqual([...probes].reverse().map(camera.cameraXAtTime).reverse())
  return camera
}

const diff = (xs: number[]) => xs.slice(1).map((x, i) => (x - xs[i]) * 60)
const rms = (xs: number[]) => Math.sqrt(xs.reduce((sum, x) => sum + x * x, 0) / xs.length)

// One-sided four-point stencils are exact for cubics. Use binary steps
// to keep the samples equally spaced even at the end of long movements.
function velocityAt(x: (t: number) => number, t: number, h: number) {
  const y = x(t)
  const dx = (dt: number) => x(t + dt) - y
  return (18 * dx(h) - 9 * dx(2 * h) + 2 * dx(3 * h)) / (6 * h)
}

function spacingRms(base: number, inc: number, amp: number, durationSec = 12, knotMs = 75) {
  const intervals = durationSec * 1000 / knotMs
  const exactCamera = cameraOf(Array.from({ length: intervals + 1 }, (_, i) =>
    [60 * i, base + inc * i + amp * Math.sin(Math.PI * i / 2)]))
  const alignment = alignmentOf([[0, 0], [60 * intervals, durationSec]])
  const camera = createTimeScrollCamera({
    exactCamera, alignment, durationSec, scaleAtTimeSec: () => 0.05,
  })
  let drift = 0
  const px = Array.from({ length: durationSec * 60 + 1 }, (_, i) => {
    const t = i / 60
    const x = camera.cameraXAtTime(t)
    drift = Math.max(drift, 0.05 * Math.abs(x - exactCamera.xAtTick(timeToTick(t, alignment))))
    return 0.05 * x
  })
  expect(drift).toBeLessThanOrEqual(9.5)
  const accel = diff(diff(px))
  return { accel: rms(accel), jerk: rms(diff(accel)) }
}

describe('continuous camera corridor', () => {
  it('matches full-alignment grid ticks and inverse onset times across tempo changes and holds', () => {
    const alignment = alignmentOf([
      [0, 0], [103, 0.17], [260, 0.29], [260, 0.35], [350, 0.52], [610, 0.83], [700, 1],
    ])
    const exact = cameraOf([0, 41, 113, 259, 260, 302, 459, 653, 700].map(tick => [tick, tick * 20]))
    const ticks: number[] = []
    const probes = new Set<number>()
    const camera = createTimeScrollCamera({
      exactCamera: { ...exact, xAtTick(tick) {
        ticks.push(tick)
        return exact.xAtTick(tick)
      } },
      alignment, durationSec: 1, globalDelayMs: 7,
      scaleAtTimeSec: t => { probes.add(t); return 0.05 },
    })
    // The camera checks both endpoints before sampling the interior.
    for (let i = 1; i < 50; i++) {
      expect(ticks[i + 1]).toBe(timeToTick(i * camera.dt + 0.007, alignment))
    }
    for (const { tick } of exact.knots.slice(1, -1)) {
      expect(probes.has(tickToTime(tick, alignment) - 0.007)).toBe(true)
    }
    expect(probes.has(0.35 - 0.007)).toBe(true)
  })

  it.each([createLinearScrollCamera, createPchipScrollCamera])(
    'matches the custom xAtTick path for %s on a delayed nonlinear alignment', build => {
      const exactCamera = build([0, 15, 18, 210, 210, 415, 1200].map((x, i) =>
        ({ tick: 100 * i, x, mNum: 1 })))
      const input = {
        exactCamera, alignment: alignmentOf([[0, 0], [120, 0.32], [300, 0.48], [300, 0.72], [600, 1]]),
        durationSec: 1.2, globalDelayMs: -75, scaleAtTimeSec: () => 0.05,
      }
      const ordered = createTimeScrollCamera(input)
      let calls = 0
      const custom = createTimeScrollCamera({
        ...input, exactCamera: {
          ...exactCamera, xAtTick(tick) {
            calls++
            return exactCamera.xAtTick(tick)
          },
        },
      })
      expect(calls).toBeGreaterThanOrEqual(61)
      for (let i = 72; i >= 0; i--) {
        expect(ordered.cameraXAtTime(i / 60)).toBe(custom.cameraXAtTime(i / 60))
      }
    }
  )

  it('probes both delayed ends of a hold when its neighbouring cells need refinement', () => {
    const alignment = alignmentOf([
      [0, 0], [479, 0.501], [480, 0.502], [480, 0.7], [480, 0.915], [481, 0.916], [960, 1.2],
    ])
    const probes = new Set<number>()
    createTimeScrollCamera({
      exactCamera: cameraOf([[0, 0], [479, 0], [480, 3000], [481, 6000], [960, 6000]]),
      alignment, globalDelayMs: 125, durationSec: 1,
      scaleAtTimeSec: t => {
        probes.add(t)
        return 0.05
      },
    })
    expect(probes.has(0.502 - 0.125)).toBe(true)
    expect(probes.has(0.915 - 0.125)).toBe(true)
  })

  it('probes a six-millisecond cut starting at the inverse onset just inside a grid cell', () => {
    const alignment = alignmentOf([[0, 0], [3200, 2], [6400, 4]])
    const exactCamera = cameraOf([[0, 0], [1919, 0], [1920, 1000], [6400, 1000]])
    const onset = tickToTime(1920, alignment)
    const a = 60 * 0.02
    expect(timeToTick(a, alignment)).toBe(neighbours(1920)[2])
    expect(onset).toBeGreaterThan(a)
    const probes = new Set<number>()
    const camera = createTimeScrollCamera({
      alignment, exactCamera, durationSec: 4,
      scaleAtTimeSec: t => {
        probes.add(t)
        return (t >= onset && t < onset + 0.006 ? 32 : 18) / 720
      },
    })
    expect(probes.has(onset)).toBe(true)
    expect(Math.abs(camera.cameraXAtTime(onset) - 1000) * (32 / 720)).toBeLessThanOrEqual(9.5)
  })

  it('probes the inverse onset of a cut on a sparse 1,100 s alignment', () => {
    const alignment = alignmentOf([[0, 0], [960000, 959.999992], [1100000, 1100]])
    const exactCamera = cameraOf([[0, 0], [1919, 0], [1920, 1200], [1100000, 1200]])
    const onset = tickToTime(1920, alignment)
    // The upper bound after 32 bisections falls just inside the next cell.
    expect(onset).toBeGreaterThan(1.92)
    expect(timeToTick(1.92, alignment)).toBeGreaterThan(1920 + 1e-4)
    let probed = false
    const camera = createTimeScrollCamera({
      alignment, exactCamera, durationSec: 1100,
      scaleAtTimeSec: t => {
        if (t === onset) probed = true
        return (t >= onset && t < 1.93 ? 32 : 18) / 720
      },
    })
    expect(Math.abs(camera.cameraXAtTime(onset) - 1200) * (32 / 720)).toBeLessThanOrEqual(9.5)
    expect(probed).toBe(true)
  })

  it('keeps a delayed onset one ULP before the right grid boundary', () => {
    const alignment = alignmentOf([[0, 0], [3200, 4]])
    const b = 149 * 0.02
    const onset = tickToTime(1608, alignment) + 0.97
    expect(timeToTick(b - 0.97, alignment)).toBe(neighbours(1608)[0])
    expect(onset).toBe(neighbours(b)[0])
    const probes = new Set<number>()
    const camera = createTimeScrollCamera({
      exactCamera: cameraOf([[0, 0], [1607, 0], [1608, 1000], [3200, 1000]]),
      alignment, durationSec: 4, globalDelayMs: -970,
      scaleAtTimeSec: t => {
        probes.add(t)
        return (onset - 0.006 <= t && t < b ? 32 : 18) / 720
      },
    })
    expect(probes.has(onset)).toBe(true)
    expect(Math.abs(camera.cameraXAtTime(onset) - 1000) * (32 / 720)).toBeLessThanOrEqual(9.5)
  })

  it('uses the exact camera for two knots even with a nonlinear alignment', () => {
    const exactCamera = cameraOf([[0, 100], [1000, 4000]])
    const alignment = alignmentOf([[0, 0], [800, 0.3], [1000, 1]])
    const camera = createTimeScrollCamera({
      exactCamera, alignment, durationSec: 1, scaleAtTimeSec: () => 0.05,
    })
    expect(camera.dt).toBe(0)
    for (const t of [0, 0.125, 0.3, 0.9, 1]) {
      expect(camera.cameraXAtTime(t)).toBe(exactCamera.xAtTick(timeToTick(t, alignment)))
    }
    checkAdjacentPairs(t => {
      const x = camera.cameraXAtTime(t)
      expect(0.05 * Math.abs(x - exactCamera.xAtTick(timeToTick(t, alignment)))).toBeLessThan(1e-10)
      return x
    }, 0.00938, 2048)
  })

  it.each([2, 3])('has zero drift at every 60 Hz frame with %i knots and nonlinear alignment at X = 1e18', count => {
    const exactCamera = cameraOf(count === 2 ? [[0, 0], [1000, 1e18]] : [[0, 0], [800, 8e17], [1000, 1e18]])
    const alignment = alignmentOf([[0, 0], [800, 0.3], [1000, 1]])
    const camera = createTimeScrollCamera({
      exactCamera, alignment, durationSec: 1, scaleAtTimeSec: () => 0.05,
    })
    expect(camera.dt).toBe(0)
    for (const { tick, timeSec } of alignment) {
      expect(camera.cameraXAtTime(timeSec)).toBe(exactCamera.xAtTick(tick))
    }
    // At frame 15 (0.25 s), two ULPs of tick error can move the camera 12.8 px.
    for (let frame = 0; frame <= 60; frame++) {
      const t = frame / 60
      expect(camera.cameraXAtTime(t)).toBe(exactCamera.xAtTick(timeToTick(t, alignment)))
    }
  })

  it('has zero drift at every 60 Hz frame when a one-tick jump amplifies timeToTick rounding', () => {
    const exactCamera = cameraOf([[0, 0], [300033, 0], [300034, 1e13], [302000, 1e13]])
    const alignment = alignmentOf([[0, 0], [300000, 300], [301000, 301], [302000, 302]])
    const durationSec = 302
    const scale = 1 / 30
    const camera = createTimeScrollCamera({
      exactCamera, alignment, durationSec, scaleAtTimeSec: () => scale,
    })
    const driftPx = (frame: number) => {
      const t = frame / 60
      return scale * Math.abs(camera.cameraXAtTime(t) - exactCamera.xAtTick(timeToTick(t, alignment)))
    }
    expect(driftPx(18002)).toBe(0)
    expect(camera.dt).toBe(0)
    let maxDriftPx = 0
    for (let frame = 0; frame <= durationSec * 60; frame++) {
      maxDriftPx = Math.max(maxDriftPx, driftPx(frame))
    }
    expect(maxDriftPx).toBe(0)
  })

  it('preserves the exact delayed position above the precision limit on a sub-nanosecond grid', () => {
    const exactCamera = cameraOf([[0, 0], [800, 8e17], [1000, 1e18]])
    const alignment = alignmentOf([[0, 0], [800, 0.3], [1000, 1]])
    const camera = createTimeScrollCamera({
      exactCamera, alignment, durationSec: 5e-10, globalDelayMs: 250, scaleAtTimeSec: () => 0.05,
    })
    expect(camera.dt).toBe(0)
    for (const t of [0, 2.5e-10, 5e-10]) {
      expect(camera.cameraXAtTime(t)).toBe(exactCamera.xAtTick(timeToTick(0.25 + t, alignment)))
    }
  })

  it.each([
    [3 * Number.MIN_VALUE, 0, 500, 1000],
    [5 * Number.MIN_VALUE, 0, 500, 1000],
    [1e-170, 0, 150, 300],
    [1, 1e305, 2e305, 4e305],
    [1, 1e18, 1e18 + 1024, 1e18 + 3072],
  ])('falls back to exact motion over %s seconds starting at X = %s', (durationSec, a, b, c) => {
    const exactCamera = cameraOf([[0, a], [1, b], [2, c]])
    const alignment = alignmentOf([[0, 0], [2, durationSec]])
    const camera = createTimeScrollCamera({
      exactCamera, alignment,
      durationSec, scaleAtTimeSec: () => 0.05,
    })
    expect(camera.dt).toBe(0)
    expect(camera.cameraXAtTime(NaN)).toBe(a)
    expect(camera.cameraXAtTime(-1)).toBe(a)
    expect(camera.cameraXAtTime(durationSec + 1)).toBe(c)
    let last = a
    // Include every representable time in the three- and five-ULP cases.
    for (let i = 0; i <= 8; i++) {
      const t = durationSec * i / 8
      const x = camera.cameraXAtTime(t)
      expect(Number.isFinite(x)).toBe(true)
      expect(x).toBe(exactCamera.xAtTick(timeToTick(t, alignment)))
      expect(x).toBeGreaterThanOrEqual(last)
      last = x
    }
  })

  it('still refines a one-millisecond camera', () => {
    const durationSec = 0.001
    checkCamera({
      exactCamera: cameraOf([[0, 0], [1, 150], [2, 300]]),
      alignment: alignmentOf([[0, 0], [2, durationSec]]),
      durationSec, scaleAtTimeSec: () => 0.05,
    }, [[0, durationSec]])
  })

  it('keeps every 60 Hz frame monotone in the exact fallback at X = 1e18', () => {
    const exactCamera = cameraOf([[0, 1e18], [1, 1e18 + 1024], [2, 1e18 + 3072]])
    const alignment = alignmentOf([[0, 0], [2, 1]])
    const camera = createTimeScrollCamera({
      exactCamera, alignment, durationSec: 1, scaleAtTimeSec: () => 0.05,
    })
    expect(camera.dt).toBe(0)
    let last = camera.cameraXAtTime(0)
    let backward = 0
    for (let i = 1; i <= 60; i++) {
      const t = i / 60
      const x = camera.cameraXAtTime(t)
      expect(x).toBe(exactCamera.xAtTick(timeToTick(t, alignment)))
      backward = Math.max(backward, last - x)
      last = x
    }
    expect(backward).toBe(0)
  })

  it('keeps uniform 1e155 increments finite during refinement', () => {
    const camera = createTimeScrollCamera({
      exactCamera: cameraOf(Array.from({ length: 51 }, (_, i) => [i, i * 1e155])),
      alignment: alignmentOf([[0, 0], [50, 1]]),
      durationSec: 1, scaleAtTimeSec: () => 1, maxDriftPx: 5e154,
    })
    expect(camera.dt).toBeGreaterThan(0)
    for (let i = 0; i <= 60; i++) {
      const x = camera.cameraXAtTime(i / 60)
      expect(Number.isFinite(x)).toBe(true)
      expect(x / 1e155).toBeCloseTo(50 * i / 60, 10)
    }
  })

  it('preserves the delayed terminal value across a one-ULP rise', () => {
    const exactCamera = cameraOf([[0, 999000], [500, 1e6], [1000, 1000000.0000000001]])
    const alignment = alignmentOf([[0, 0], [1000, 1]])
    const exact = (t: number) => exactCamera.xAtTick(timeToTick(Math.max(0, t - 0.037), alignment))
    expect(exact(0.6)).toBeLessThanOrEqual(exact(0.62))
    const camera = createTimeScrollCamera({
      exactCamera, alignment, durationSec: 0.62, globalDelayMs: -37, scaleAtTimeSec: () => 0.05,
    })
    expect(camera.dt).toBeGreaterThan(0)
    expect(camera.cameraXAtTime(0)).toBe(exact(0))
    expect(camera.cameraXAtTime(0.6)).toBeLessThanOrEqual(exact(0.62))
    expect(camera.cameraXAtTime(0.62)).toBe(exact(0.62))
  })

  it('keeps the factorization finite for a very long smoothing time', () => {
    checkCamera({
      exactCamera: cameraOf([[0, 0], [500, 1500], [1000, 2000]]),
      alignment: alignmentOf([[0, 0], [1000, 1]]),
      durationSec: 1, tauSec: 10000, scaleAtTimeSec: () => 0.05,
    }, [[0, 1]])
  })

  it('falls back to clamped exact samples when refinement exceeds the knot budget', () => {
    const exactCamera = cameraOf([[0, 0], [500, 1500], [1000, 2000]])
    const alignment = alignmentOf([[0, 0], [1000, 1]])
    const camera = createTimeScrollCamera({
      exactCamera, alignment, durationSec: 0.8, maxDriftPx: 1e-5, scaleAtTimeSec: () => 0.05,
    })
    expect(camera.dt).toBe(0)
    for (const t of [NaN, -1, 0, 0.123, 0.5, 0.8, 1]) {
      const clamped = Number.isFinite(t) ? Math.max(0, Math.min(0.8, t)) : 0
      expect(camera.cameraXAtTime(t)).toBe(exactCamera.xAtTick(timeToTick(clamped, alignment)))
    }
  })

  it('keeps nonzero grid velocities on both sides of a one-tick jump', () => {
    const camera = checkCamera({
      exactCamera: cameraOf([[0, 0], [508, 508], [509, 1509], [1000, 2000]]),
      alignment: alignmentOf([[0, 0], [1000, 1]]), durationSec: 1, scaleAtTimeSec: () => 0.05,
    }, [[0.5, 0.52], [0.508, 0.509]])
    for (const t of [0.5, 0.52]) {
      const left = velocityAt(camera.cameraXAtTime, t, -(2 ** -18))
      const right = velocityAt(camera.cameraXAtTime, t, 2 ** -18)
      expect(left).toBeGreaterThan(0)
      expect(Math.abs(left - right)).toBeLessThan(1e-3)
    }
    for (const t of [0.5, 0.508, 0.5085, 0.509, 0.52]) checkAdjacentPairs(camera.cameraXAtTime, t, 1024)
  })

  it('joins an over-budget bridge at zero velocity without easing the whole jump', () => {
    // This linear jump needs more than 4096 rectangles even at constant zoom.
    const exactCamera = createLinearScrollCamera([0, 508, 509, 1000].map(tick => ({
      tick, x: tick + (tick >= 509 ? 1_000_000 : 0), mNum: 1,
    })))
    const camera = checkCamera({
      exactCamera, alignment: alignmentOf([[0, 0], [1000, 1]]), durationSec: 1, scaleAtTimeSec: () => 0.05,
    }, [[0.5, 0.52], [0.508, 0.509]])
    for (const t of [0.5, 0.52]) {
      for (const h of [2 ** -16, -(2 ** -16)]) {
        expect(0.05 * Math.abs(velocityAt(camera.cameraXAtTime, t, h))).toBeLessThan(1e-3)
      }
    }
  })

  it('preserves the alignment cubic and both end caps on an over-budget header', () => {
    // Both adjacent alignment segments are much faster. The middle
    // segment's two interior Bézier controls cross despite monotone ticks.
    const alignment = alignmentOf([[0, 0], [1000, 0.14], [1001, 0.16], [2001, 0.3]])
    const exactCamera = createLinearScrollCamera([0, 1000, 1001, 2001].map(tick => ({
      tick, x: tick + (tick >= 1001 ? 2_000_000 : 0), mNum: 1,
    })))
    const camera = checkCamera({
      exactCamera, alignment, durationSec: 0.3, scaleAtTimeSec: () => 0.05,
    }, [[0.14, 0.16]])
    for (const t of [0.14, 0.140002, 0.15, 0.159998, 0.16]) {
      checkAdjacentPairs(camera.cameraXAtTime, t, 2048)
    }
  })

  it('preserves crossing alignment controls at the rounded midpoint of frame 60,000', () => {
    const frame = 60_000 / 60
    const a = frame - 0.5e-6
    const b = neighbours(frame + 0.5e-6)[2]
    const width = b - a
    // An odd number of ULPs puts the rounded midpoint on the frame.
    expect(width).toBeGreaterThan(1e-6)
    expect(a + width / 2).toBe(frame)
    expect((frame - a) / width).not.toBe(0.5)
    const dq = 75_000_000_000
    const alignment = alignmentOf([
      [0, a - width], [10 * dq, a], [11 * dq, b], [21 * dq, b + width],
    ])
    const exactCamera = cameraOf([[0, 0], [21 * dq, 21 * dq]])
    const scale = 0.05
    const camera = createTimeScrollCamera({
      exactCamera, alignment, durationSec: 1001, scaleAtTimeSec: () => scale,
    })
    for (const t of [frame, a + width / 4, b - width / 4]) {
      const exact = exactCamera.xAtTick(timeToTick(t, alignment))
      expect(Math.abs(camera.cameraXAtTime(t) - exact) * scale).toBeLessThanOrEqual(9.5)
      checkAdjacentPairs(camera.cameraXAtTime, t, 2048)
    }
  })

  it.each([1, 3])('preserves crossing controls across a %i-ULP segment at a large delay', ulps => {
    const delay = 1e12
    const step = neighbours(delay)[2] - delay
    const a = delay + 2 * step
    const b = a + ulps * step
    // The midpoint either rounds to an endpoint or leaves one half unordered.
    const alignment = alignmentOf([[0, a - step], [100000, a], [110000, b], [210000, b + step]])
    const exactCamera = cameraOf([[0, 0], [210000, 210000]])
    const camera = createTimeScrollCamera({
      exactCamera, alignment, globalDelayMs: delay * 1000, durationSec: 0.01, scaleAtTimeSec: () => 0.05,
    })
    let last = -Infinity
    for (let i = 0; i <= ulps; i++) {
      const time = a + i * step
      const x = camera.cameraXAtTime(time - delay)
      expect(x).toBeGreaterThanOrEqual(last)
      expect(Math.abs(x - exactCamera.xAtTick(timeToTick(time, alignment))) * 0.05).toBeLessThanOrEqual(9.5)
      last = x
    }
  })

  it('keeps drift bounded at 2/60 s when a cell two intervals later splits', () => {
    checkCamera({
      exactCamera: cameraOf([
        [0, 0], [20, 1080], [40, 1740], [60, 4250],
        [78, 5780], [80, 6650], [100, 7330], [60000, 79680],
      ]),
      alignment: alignmentOf([[0, 0], [60000, 60]]),
      durationSec: 60, scaleAtTimeSec: () => 0.05,
    }, [[0, 0.2]])
  })

  it.each([60, 1800])('preserves opening smoothing with repeated headers over %s s', durationSec => {
    const scale = 1 / 30
    const positions = Array.from({ length: 161 }, (_, i) =>
      [75 * i, 500 + 600 * i + 120 * Math.sin(Math.PI * i / 2)])
    // Continue at the opening's mean speed between one-tick header jumps.
    for (let s = 14; s <= durationSec; s += 2) {
      const [start, x] = positions[positions.length - 1]
      for (let ms = 100; ms < 2000; ms += 100) positions.push([start + ms, x + 8 * ms])
      const before = x + 8 * 1999
      positions.push([s * 1000 - 1, before], [s * 1000, before + 12689])
    }
    const exactCamera = cameraOf(positions)
    const alignment = alignmentOf([[0, 0], [1000 * durationSec, durationSec]])
    const camera = createTimeScrollCamera({
      exactCamera, alignment, durationSec, scaleAtTimeSec: () => scale,
    })
    expect(camera.dt).toBeGreaterThan(0)
    const opening = Array.from({ length: 601 }, (_, i) => scale * camera.cameraXAtTime((60 + i) / 60))
    expect(rms(diff(diff(opening)))).toBeLessThan(0.5)

    let drift = 0
    for (let s = 14; s <= durationSec; s += 2) {
      // Sample the full one-tick rise, including both endpoints.
      for (let j = 0; j <= 128; j++) {
        const t = s - (j / 128) / 1000
        const exact = exactCamera.xAtTick(timeToTick(t, alignment))
        drift = Math.max(drift, scale * Math.abs(camera.cameraXAtTime(t) - exact))
      }
    }
    expect(drift).toBeLessThanOrEqual(9.5)
  })

  it.each([1, 1.15])('tracks the Tchaikovsky 6/I header at %sx', rate => {
    const alignment = alignmentOf([
      [340800, 492.2937], [342720, 493.8321], [344640, 495.3706], [346560, 496.9091],
    ])
    for (const p of alignment) p.timeSec /= rate
    const exactCamera = cameraOf([
      [342840, 1095908], [344639, 1095908], [344640, 1108597], [344760, 1108597],
    ])
    const start = tickToTime(344639, alignment)
    const end = 495.3706 / rate
    const worst = rate === 1 ? 495.3706 : 430.75
    checkCamera({
      exactCamera, alignment, durationSec: 890.9457764631292 / rate, scaleAtTimeSec: () => 1 / 30,
    }, [[start, end], [worst - 0.01, worst + 0.01]])
  })

  // A large header is anchored exactly. The smaller jump needs the hidden
  // frame's scale to tighten the corridor before refinement.
  it.each([[2, 12689], [3.74, 1200]])('bounds drift at frame 112 over %s s with a %s-unit jump', (durationSec, jump) => {
    const base = 1095908
    const exactCamera = cameraOf([
      [0, base], [1919, base], [1920, base + jump], [2000, base + jump],
    ])
    const alignment = alignmentOf([[0, 0], [1920, 1.88], [2000, 2]])
    const scaleAtTimeSec = (t: number) => t >= 1.8612 && t < 1.8690 ? 32 / 720 : 18 / 720
    const camera = createTimeScrollCamera({ exactCamera, alignment, durationSec, scaleAtTimeSec })
    expect(camera.dt).toBe(0.02)
    const t = 112 / 60
    const exact = exactCamera.xAtTick(timeToTick(t, alignment))
    expect(Math.abs(camera.cameraXAtTime(t) - exact) * scaleAtTimeSec(t)).toBeLessThanOrEqual(9.5)
  })

  it.each([
    [0.067, 0.079], // Includes the attack at tick 74.
    [1.861, 1.869], // Includes frame 112.
  ])('bounds drift during a directed cut from %s to %s s inside one grid cell', (start, end) => {
    const durationSec = 3
    const shots = [0, start, end].map((startSec, i, starts): PlannedShot => {
      const base = shot((i === 1 ? 32 : 18) / 720, 100, startSec)
      return {
        ...base, endSec: starts[i + 1] ?? durationSec,
        transition: { ...base.transition, kind: i ? 'cut' : 'none' },
      }
    })
    const plan: PresentationPlan = {
      ...geometry, durationSec, staffCount: 1, shots, diagnostics: [], authored: true,
    }
    const scaleAtTimeSec = (t: number) => samplePresentationPlan(plan, t).scale
    const alignment = alignmentOf([[0, 0], [3000, durationSec]])
    const exactCamera = cameraOf([[0, 410], [74, 510], [94, 1164.55], [1000, 2030], [3000, 3011]])
    expect(scaleAtTimeSec(start)).toBe(32 / 720)
    expect(scaleAtTimeSec(end)).toBe(18 / 720)
    const camera = checkCamera({ exactCamera, alignment, durationSec, scaleAtTimeSec }, [[start, end]])
    // Both curves are monotone. Cross their endpoint values to bound the
    // entire interval, splitting at cuts so each interval has one scale.
    let bound = 0
    for (const { startSec, endSec, placement } of shots) {
      let x = exactCamera.xAtTick(timeToTick(startSec, alignment))
      let y = camera.cameraXAtTime(startSec)
      const steps = Math.ceil((endSec - startSec) * 10_000)
      for (let i = 1; i <= steps; i++) {
        const t = i === steps ? endSec : startSec + i / 10_000
        const nextX = exactCamera.xAtTick(timeToTick(t, alignment))
        const nextY = camera.cameraXAtTime(t)
        bound = Math.max(bound, placement.scale * Math.max(nextX - y, nextY - x))
        x = nextX
        y = nextY
      }
    }
    expect(bound).toBeLessThanOrEqual(9.5)
  })

  it.each([3, 181])('only probes the frame and onset inside a high-drift cell over %s s', durationSec => {
    const alignment = alignmentOf([[0, 0], [1000 * durationSec, durationSec]])
    const probes: number[] = []
    createTimeScrollCamera({
      exactCamera: cameraOf([[0, 410], [74, 510], [94, 1164.55], [1000, 2030], [3000, 3011]]),
      alignment, durationSec,
      scaleAtTimeSec: t => {
        if (0.06 < t && t < 0.08) probes.push(t)
        return (0.067 <= t && t < 0.079 ? 32 : 18) / 720
      },
    })
    expect(probes).toEqual([4 / 60, tickToTime(74, alignment)])
  })

  it.each([
    [58, 1, 0.006, false], [59, 1, 0.006, true], // 8 × the boundary scale
    [51, 5, 0.006, false], [52, 5, 0.006, true], // 1.8 × the maximum grid scale
    [64, 1, 6 / 720, false], [65, 1, 6 / 720, true], // 0.06 / (6 / 720) = 7.2
    [259, 1, 32 / 720, false], [260, 1, 32 / 720, true], // 1.8 × fixed focus
  ] as const)('probes at %s px/s with a grid maximum of %s× scale %s', (speed, peak, base, probe) => {
    const alignment = alignmentOf([[0, 0], [1000, 1]])
    const probes = new Set<number>()
    createTimeScrollCamera({
      exactCamera: cameraOf([0, 74, 1000].map(tick => [tick, tick * speed / (1000 * base)])),
      alignment, durationSec: 1,
      scaleAtTimeSec: t => {
        probes.add(t)
        if (t >= 0.5) return peak * base
        if (t >= 0.067 && t < 0.079) return base < 6 / 720 ? base * Math.max(8, 1.8 * peak) : 32 / 720
        return base
      },
    })
    expect(probes.has(0.08)).toBe(true)
    expect(probes.has(4 / 60)).toBe(probe)
    expect(probes.has(tickToTime(74, alignment))).toBe(probe)
  })

  it.each([32 / 6, 8, 9.85])('covers a sub-frame %s× zoom at an onset during sustained fast travel', ratio => {
    const durationSec = 181
    const alignment = alignmentOf([[0, 0], [181000, durationSec]])
    const exactCamera = cameraOf([
      [0, 410], [74, 510], [94, 1164.55], [1000, 2030], [181000, 902030],
    ])
    const scaleAtTimeSec = (t: number) => (0.067 <= t && t < 0.079 ? ratio : 1) * (6 / 720)
    checkCamera({ exactCamera, alignment, durationSec, scaleAtTimeSec }, [[0.067, 0.079]])
  })

  it.each([1, 5])('bounds a hidden cut inside a changing scale interval with grid peak %s×', peak => {
    const alignment = alignmentOf([[0, 0], [181000, 181]])
    const exactCamera = cameraOf([[0, 410], [74, 510], [94, 1164.55], [1000, 2030], [181000, 902030]])
    const scaleAtTimeSec = (t: number) => {
      if (0.073 <= t && t < 0.079) return Math.max(8, 1.8 * peak) * (6 / 720)
      return (t <= 0.08 ? 0.92 + t : peak) * (6 / 720)
    }
    checkCamera({ exactCamera, alignment, durationSec: 181, scaleAtTimeSec }, [[0.073, 0.079]])
  })

  // The earlier cut hides the zoom from both grid boundaries and 60 Hz
  // frames. The cell exceeds the probe threshold but not the refinement threshold.
  it.each([0.097, 0.079])('samples tick 74 and the 80 ms boundary with a zoom ending at %s s', end => {
    const durationSec = 181
    const alignment = alignmentOf([[0, 0], [181000, durationSec]])
    const exactCamera = cameraOf([[0, 410], [74, 510], [94, 1030], [1000, 2030], [181000, 181011]])
    const probes = new Map<number, number>()
    const camera = createTimeScrollCamera({
      exactCamera, alignment, durationSec,
      scaleAtTimeSec: t => {
        const scale = (t >= 0.067 && t < end ? 32 : 18) / 720
        probes.set(t, scale)
        return scale
      },
    })
    expect(camera.dt).toBe(0.02)
    // The 60 ms grid point is inside a stride. A risky cell must still check it.
    expect(probes.get(0.06)).toBe(18 / 720)
    expect(probes.get(0.08)).toBe((end > 0.08 ? 32 : 18) / 720)
    expect(probes.get(tickToTime(74, alignment))).toBe(32 / 720)
    expect(Math.abs(camera.cameraXAtTime(0.074) - 510) * (32 / 720)).toBeLessThanOrEqual(9.5)
  })

  it.each([
    { scenario: 'two cuts at normal scale', base: 18, jump: 600, end: 1300, glide: false },
    // The late header is already pinned, so its higher scale needs no new solve.
    // The early cell must be revisited or have its grouped envelope raised.
    { scenario: 'quiet stride', base: 3, jump: 250, end: 10250, glide: false },
    { scenario: 'grouped glide', base: 3, jump: 250, end: 10250, glide: true },
  ])('bounds the cut at tick 66 and frame 4 after a 3.02 s cut ($scenario)', ({ base, jump, end, glide }) => {
    const durationSec = 181
    const alignment = alignmentOf([[0, 0], [181000, durationSec]])
    const exactCamera = cameraOf([
      [0, 0], [65, 0], [66, jump], [3019, jump], [3020, end], [181000, end],
    ])
    const scaleAtTimeSec = (t: number) => {
      // Only the skipped grid boundary samples the late cut.
      if ((0.066 <= t && t < 0.067) || (3.02 <= t && t < 3.021)) return 32 / 720
      const zoom = glide ? 1 + 0.25 * Math.max(0, 0.04 - Math.abs(t - 0.08)) : 1
      return zoom * base / 720
    }
    const camera = createTimeScrollCamera({ exactCamera, alignment, durationSec, scaleAtTimeSec })
    expect(camera.dt).toBe(0.02)
    for (const t of [0.066, 4 / 60, 3.02]) {
      const exact = exactCamera.xAtTick(timeToTick(t, alignment))
      expect(Math.abs(camera.cameraXAtTime(t) - exact) * scaleAtTimeSec(t)).toBeLessThanOrEqual(9.5)
    }
  })

  // With a long tail, frame 39 initially falls below the probe threshold.
  // It only needs probing after the other two pulses move the spline.
  it.each([3, 181])('bounds drift at frame 39 after zoom pulses at frames 27 and 57 over %s s', durationSec => {
    const pulses = [0.45, 0.65, 0.95]
    checkCamera({
      exactCamera: cameraOf([
        [0, 0], [250, 1217], [500, 2846], [750, 2866],
        [1000, 3340], [1250, 3417], [3000, 5354],
      ]),
      alignment: alignmentOf([[0, 0], [durationSec * 1000, durationSec]]),
      durationSec,
      scaleAtTimeSec: t => pulses.some(center => Math.abs(t - center) <= 0.009) ? 32 / 720 : 18 / 720,
    }, [])
  })

  it.each([12689, 1200])('bounds drift at frame 73 one ULP before a grid boundary with a %s-unit jump', jump => {
    const durationSec = 3.65
    const t = 73 / 60
    // The cut is after frame 73, but multiplying its time by 60 rounds back to 73.
    const cut = 61 * (durationSec / 183)
    const scaleAtTimeSec = (time: number) => time >= 1.21 && time < cut ? 32 / 720 : 18 / 720
    const exactCamera = cameraOf([[0, 0], [1229, 0], [1230, jump], [3650, jump]])
    const alignment = alignmentOf([[0, 0], [3650, durationSec]])
    const camera = createTimeScrollCamera({ exactCamera, alignment, durationSec, scaleAtTimeSec })
    expect(camera.dt).toBe(durationSec / 183)
    const exact = exactCamera.xAtTick(timeToTick(t, alignment))
    expect(Math.abs(camera.cameraXAtTime(t) - exact) * scaleAtTimeSec(t)).toBeLessThanOrEqual(9.5)
  })

  it('handles several headers, held ticks, a delay and a cut inside a grid cell', () => {
    const alignment = alignmentOf([
      [0, 0], [479, 0.501], [480, 0.502], [480, 0.915], [481, 0.916],
      [960, 1.111], [961, 1.112], [1920, 2.2],
    ])
    const exactCamera = cameraOf([
      [0, 0], [479, 800], [480, 1200], [481, 9000], [960, 9900], [961, 13200], [1920, 15000],
    ])
    checkCamera({
      exactCamera, alignment, globalDelayMs: 125, durationSec: 2,
      scaleAtTimeSec: t => t < 0.375 ? 0.02 : t < 0.791 ? 0.08 : 0.03 + 0.01 * t,
    }, [[0.35, 0.4], [0.77, 0.81], [0.97, 1.01]])
  })

  it('follows a discontinuous sub-microsecond alignment down to adjacent floats', () => {
    checkCamera({
      exactCamera: cameraOf([[0, 0], [100, 100], [101, 12789], [200, 12800]]),
      alignment: alignmentOf([[0, 0], [100, 0.2], [101, 0.2000005], [200, 1]]),
      durationSec: 1, scaleAtTimeSec: () => 0.05,
    }, [[0.199, 0.201]])
  })

  it('shares velocity at every grid and refined knot during uneven 50 ms passagework', () => {
    let x = 0
    const exact = cameraOf(Array.from({ length: 41 }, (_, i) => {
      x += (420 * i) % 1800
      return [50 * i + 7, x]
    }))
    // This linear alignment maps seconds to milliseconds. Every subdivision
    // samples exact X, so this records a superset of all spline boundaries.
    const times = new Set<number>()
    const camera = createTimeScrollCamera({
      exactCamera: { ...exact, xAtTick(tick) {
        times.add(tick / 1000)
        return exact.xAtTick(tick)
      } },
      alignment: alignmentOf([[0, 0], [2000, 2]]), durationSec: 2, scaleAtTimeSec: () => 0.05,
    })
    expect(camera.dt).toBe(0.02)
    const sorted = [...times].sort((a, b) => a - b)
    const probes = sorted.filter((t, i) => !i || t - sorted[i - 1] > 1e-12)
    expect(probes.length).toBeGreaterThan(101)
    let maxJump = 0
    for (let i = 1; i < probes.length - 1; i++) {
      const t = probes[i]
      const h = Math.min(1e-5, (t - probes[i - 1]) / 4, (probes[i + 1] - t) / 4)
      const slope = (dt: number) => velocityAt(camera.cameraXAtTime, t, dt)
      maxJump = Math.max(maxJump, 0.05 * Math.abs(slope(h) - slope(-h)))
    }
    expect(maxJump).toBeLessThan(1e-4)
  })

  it('reduces acceleration and jerk for alternating note spacing', () => {
    const exactCamera = cameraOf(Array.from({ length: 121 }, (_, i) =>
      [100 * i, 500 + 160 * i + 20 * Math.sin(2.6 * i)]))
    const camera = createTimeScrollCamera({
      exactCamera, durationSec: 12, scaleAtTimeSec: () => 0.05,
      alignment: alignmentOf([[0, 0], [12000, 12]]),
    })
    const frames = Array.from({ length: 721 }, (_, i) => i / 60)
    const raw = diff(diff(frames.map(t => exactCamera.xAtTick(1000 * t))))
    const smooth = diff(diff(frames.map(camera.cameraXAtTime)))
    expect(rms(raw) / rms(smooth)).toBeGreaterThan(1.75)
    expect(rms(diff(raw)) / rms(diff(smooth))).toBeGreaterThan(1.1)
  })

  it.each([100, 200, 400])('keeps interior 60 Hz jerk continuous across 20,000 grid points at %s ms spacing', knotMs => {
    // Keep the same oscillation and mean speed as we extend the passage.
    const jerks = [399.6, 400, 400.4].map(durationSec => {
      const intervals = Math.round(durationSec * 1000 / knotMs)
      const exactCamera = cameraOf(Array.from({ length: intervals + 1 }, (_, i) => {
        const ms = i * knotMs
        return [ms, 500 + 1.5 * ms + 200 * Math.sin(Math.PI * ms / 800)]
      }))
      const camera = createTimeScrollCamera({
        exactCamera, durationSec, scaleAtTimeSec: () => 0.05,
        alignment: alignmentOf([[0, 0], [knotMs * intervals, durationSec]]),
      })
      expect(camera.dt).toBe(0.02)
      // Let the effects of the fixed endpoints decay before measuring jerk.
      const trim = 5 * 60
      const px = Array.from({ length: durationSec * 60 + 1 - 2 * trim }, (_, i) =>
        0.05 * camera.cameraXAtTime((i + trim) / 60))
      return rms(diff(diff(diff(px))))
    })
    expect(Math.max(...jerks)).toBeLessThan(200)
    expect(Math.max(...jerks) - Math.min(...jerks)).toBeLessThan(1)
  })

  // At amplitude 4 the primal residuals alone pass on the first iteration.
  it.each([40, 4])('smooths quarter-second spacing with amplitude %s at 60 Hz', amplitude => {
    const exactCamera = cameraOf(Array.from({ length: 97 }, (_, i) =>
      [250 * i, 500 + 400 * i + amplitude * Math.sin(Math.PI * i / 2)]))
    const camera = createTimeScrollCamera({
      exactCamera, durationSec: 24, scaleAtTimeSec: () => 0.05,
      alignment: alignmentOf([[0, 0], [24000, 24]]),
    })
    const px = Array.from({ length: 24 * 60 + 1 }, (_, i) => 0.05 * camera.cameraXAtTime(i / 60))
    const accel = diff(diff(px))
    expect(rms(accel)).toBeLessThan(10)
    expect(rms(diff(accel))).toBeLessThan(200)
  })

  it.each([600, 300])('avoids a 60 Hz projection cliff at spacing %s', inc => {
    let last = { accel: 0, jerk: 0 }
    for (let amp = 0; amp <= 200; amp++) {
      const current = spacingRms(500, inc, amp)
      // Spacing 600 at amplitude 93 used to spike to 107.45 px/s².
      if (amp <= 160) {
        expect(current.accel, `amplitude ${amp}`).toBeLessThan(2)
        expect(current.jerk, `amplitude ${amp}`).toBeLessThan(80)
      }
      // Larger oscillations force the camera to move within the drift
      // corridor. Bound the change between consecutive amplitudes.
      expect(Math.abs(current.accel - last.accel), `amplitude ${amp}`).toBeLessThan(25)
      expect(Math.abs(current.jerk - last.jerk), `amplitude ${amp}`).toBeLessThan(1000)
      last = current
    }
  })

  it.each([145, 160])('smooths 641 knots over 48 seconds at amplitude %s', amp => {
    const { accel, jerk } = spacingRms(500, 600, amp, 48)
    expect(accel).toBeLessThan(2)
    expect(jerk).toBeLessThan(80)
  })

  it('keeps 60 Hz acceleration smooth as 600 ms knots first reach the drift bound', () => {
    const before = spacingRms(500, 360, 169, 48, 600)
    const after = spacingRms(500, 360, 170, 48, 600)
    expect(before.accel).toBeLessThan(3)
    expect(after.accel).toBeLessThan(3)
    expect(Math.abs(after.accel - before.accel)).toBeLessThan(0.1)
  })

  it('smooths off-grid anchors at 60 Hz even at large score coordinates', () => {
    for (const [inc, amp] of [[600, 80], [300, 120]]) {
      const { accel, jerk } = spacingRms(1_100_000, inc, amp)
      expect(accel).toBeLessThan(2)
      expect(jerk).toBeLessThan(80)
    }
  })

  // The 10 ms anchor is one ULP from a subdivision. The first case
  // needs 16 rectangles to certify the line, the second needs 64.
  it.each([[300, 265], [400, 365]])('preserves a straight line with %s units per cell', (dx, x) => {
    const base = 1_100_000
    for (const perturbation of [0, 0.0001]) {
      const exactCamera = cameraOf([
        [0, base], [10, base + x], [20, base + dx],
        [40, base + 2 * dx + perturbation], [60, base + 3 * dx],
      ])
      const camera = createTimeScrollCamera({
        exactCamera, durationSec: 0.06, scaleAtTimeSec: () => 0.05,
        alignment: alignmentOf([[0, 0], [60, 0.06]]),
      })
      for (let ms = 0; ms <= 60; ms++) {
        expect(Math.abs(camera.cameraXAtTime(ms / 1000) - (base + dx * ms / 20))).toBeLessThan(0.001)
      }
    }
  })

  it('avoids a 60 Hz pulse when the 15 ms anchor moves by one world unit', () => {
    const base = 1_100_000
    const scale = 0.05
    const durationSec = 0.06
    const alignment = alignmentOf([[0, 0], [60, durationSec]])
    const cameras = [8, 9].map(offset => {
      const exactCamera = cameraOf([
        [0, base], [15, base + offset], [20, base + 250], [40, base + 500], [60, base + 750],
      ])
      return checkCamera({ exactCamera, alignment, durationSec, scaleAtTimeSec: () => scale }, [[0, durationSec]])
    })
    for (let frame = 1; frame / 60 < durationSec; frame++) {
      const t = frame / 60
      const [a, b] = cameras.map(camera => scale * (camera.cameraXAtTime(t) - base))
      expect(Math.abs(a - b)).toBeLessThan(0.1)
      const linearPx = 750 * scale * t / durationSec
      expect(Math.abs(a - linearPx)).toBeLessThan(0.1)
      expect(Math.abs(b - linearPx)).toBeLessThan(0.1)
    }
  })

  it('does not reverse by one ULP just before the 20 ms header', () => {
    const camera = createTimeScrollCamera({
      exactCamera: cameraOf([[0, 586], [20, 739], [21, 12357], [1000, 21849]]),
      alignment: alignmentOf([[0, 0], [1000, 1]]),
      durationSec: 1, scaleAtTimeSec: () => 0.05,
    })
    expect(camera.dt).toBe(0.02)
    const t1 = 0.019999999999999764
    const t2 = 0.019999999999999768
    expect(neighbours(t1)[2]).toBe(t2)
    expect(camera.cameraXAtTime(t1)).toBeLessThanOrEqual(camera.cameraXAtTime(t2))
  })

  it('shares the original PCHIP tangents even when the interior controls cross', () => {
    const { xAtTick } = cameraOf([[0, 0], [1, 100], [2, 101], [3, 201]])
    for (const tick of [1, 2]) {
      for (const h of [1 / 16, -1 / 16]) {
        expect(velocityAt(xAtTick, tick, h)).toBeCloseTo(200 / 101, 10)
      }
    }
  })

  it('preserves the Fritsch-Carlson polynomial between two steep one-tick headers', () => {
    const { xAtTick, tickAtX } = cameraOf([[0, 0], [1, 12689], [160, 13089], [161, 21089]])
    const slope = (h0: number, h1: number, v0: number, v1: number) =>
      3 * (h0 + h1) / ((2 * h1 + h0) / v0 + (h1 + 2 * h0) / v1)
    const l = slope(1, 159, 12689, 400 / 159)
    const r = slope(159, 1, 400 / 159, 8000)
    expect(l + r).toBeGreaterThan(3 * 400 / 159)
    for (let j = 0; j <= 256; j++) {
      const u = j / 256
      const tick = 1 + 159 * u
      const expected = (2 * u ** 3 - 3 * u ** 2 + 1) * 12689 + (u ** 3 - 2 * u ** 2 + u) * 159 * l
        + (3 * u ** 2 - 2 * u ** 3) * 13089 + (u ** 3 - u ** 2) * 159 * r
      expect(Math.abs(xAtTick(tick) - expected)).toBeLessThan(1e-9)
      // Every interior dyadic sample is an exact bisection tie. The
      // original 28-step inverse returns the center of the lower bracket.
      expect(tickAtX(expected)).toBe(j === 0 || j === 256 ? tick : tick - 159 / 2 ** 29)
      checkAdjacentPairs(xAtTick, tick, 64)
    }
  })

  it('never reverses across adjacent floats at either endpoint, the midpoint or inside either half', () => {
    let seed = 42
    function sweep(at: (t: number) => number, a: number, b: number) {
      // Straddle the midpoint handover and both changes of formula for u(1-u).
      const quarter = (b - a) / 4
      for (const t of [a, a + quarter, (a + b) / 2, b - quarter, b]) checkAdjacentPairs(at, t, 1024)
      for (let i = 0; i < 512; i++) {
        seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
        checkAdjacentPairs(at, a + (b - a) * (seed / 2 ** 32), 1)
      }
    }
    for (const knots of [
      [[0, 586], [20, 739], [21, 12357], [1000, 21849]],
      [[0, 0], [10, 0], [503, 3000], [1000, 3000]],
      [[0, -1000], [300, -1], [700, 1], [1000, 2000]],
      [[0, 999000], [500, 1e6], [1000, 1000000.0000000001]],
    ]) {
      const exactCamera = cameraOf(knots)
      for (let i = 1; i < knots.length; i++) sweep(exactCamera.xAtTick, knots[i - 1][0], knots[i][0])
      const camera = createTimeScrollCamera({
        exactCamera, alignment: alignmentOf([[0, 0], [1000, 1]]),
        durationSec: 1, scaleAtTimeSec: () => 0.05,
      })
      expect(camera.dt).toBe(0.02)
      for (const i of [0, 1, 24, 25, 49]) sweep(camera.cameraXAtTime, i * camera.dt, (i + 1) * camera.dt)
    }
  })

  it('stays monotone across adjacent binary64 times around the 18 ms onset', () => {
    const camera = checkCamera({
      exactCamera: cameraOf([[0, 457], [18, 707], [1000, 1454]]),
      alignment: alignmentOf([[0, 0], [1000, 1]]),
      durationSec: 1, scaleAtTimeSec: () => 0.05,
    }, [[0.016, 0.020]])
    checkAdjacentPairs(camera.cameraXAtTime, 0.018, 8192)
  })

  it.each([50_000, 4_000_000_000])('never reverses at adjacent times inside a %s-unit header', jump => {
    // The larger jump exceeds 4096 subdivisions even with the cubic certificate.
    const alignment = alignmentOf([[0, 0], [150, 0.1], [200, 0.4]])
    const exactCamera = cameraOf([[0, 0], [166, 500], [167, 500 + jump], [200, 600 + jump]])
    const t1 = 0.15210847948970085
    const t2 = 0.15210847948970088
    expect(neighbours(t1)[2]).toBe(t2)
    const camera = checkCamera({
      exactCamera, alignment, durationSec: 0.4, scaleAtTimeSec: () => 0.05,
    }, [[0.14, 0.16]])
    expect(camera.cameraXAtTime(t1)).toBeLessThanOrEqual(camera.cameraXAtTime(t2))
    checkAdjacentPairs(camera.cameraXAtTime, t1, 8192)
  })

  it('stays monotone across adjacent floats at a one-tick header', () => {
    const alignment = alignmentOf([930, 933, 936, 939].map(t => [640 * t, t]))
    const exactCamera = cameraOf([
      [597120, 1598285], [599039, 1599352], [599040, 1607352], [600960, 1608516],
    ])
    // The alignment rounds down by one ULP at the start of this 400 px jump.
    const start = 599039 / 640
    const camera = checkCamera({
      exactCamera, alignment, durationSec: 939, scaleAtTimeSec: () => 0.05,
    }, [[start, 936]])
    const [before, at, after] = neighbours(start).map(camera.cameraXAtTime)
    expect(before).toBeLessThanOrEqual(at)
    expect(at).toBeLessThanOrEqual(after)
  })

  it.each([9000, 12689])('shares velocity across 559 one-tick headers of %s units during a 28-minute zoom', jump => {
    const durationSec = 1680
    const alignment = alignmentOf(Array.from({ length: 561 }, (_, m) => [1920 * m, 3 * m]))
    const positions = [[0, 500]]
    let x = 500
    for (let m = 1; m <= 560; m++) {
      x += 900 + ((m - 1) * 97) % 500
      if (m < 560) {
        positions.push([1920 * m - 1, x])
        x += jump
      }
      positions.push([1920 * m, x])
    }
    const scaleAtTimeSec = (t: number) => (31 + t / durationSec) / 720
    const exactCamera = cameraOf(positions)
    const camera = createTimeScrollCamera({ durationSec, alignment, exactCamera, scaleAtTimeSec })
    expect(camera.dt).toBe(durationSec / 60000)
    const h = 2 ** -18
    const slope = (t: number, step: number) => scaleAtTimeSec(t) * velocityAt(camera.cameraXAtTime, t, step)
    const velocityJump = (t: number) => Math.abs(slope(t, h) - slope(t, -h))
    const lastBoundary = Math.round(1677.004 / camera.dt) * camera.dt
    expect(velocityJump(lastBoundary)).toBeLessThan(1e-3)
    // A bridge would bring the camera to a stop at this boundary.
    expect(slope(lastBoundary, h)).toBeGreaterThan(0.1)
    let worst = 0
    for (let i = 1; i < 60000; i++) worst = Math.max(worst, velocityJump(i * camera.dt))
    let drift = 0
    for (let m = 1; m < 560; m++) {
      const end = m * 3
      worst = Math.max(worst, velocityJump(tickToTime(m * 1920 - 1, alignment)), velocityJump(end))
      for (let j = 0; j <= 128; j++) {
        const t = end - j / (128 * 640)
        const exact = exactCamera.xAtTick(timeToTick(t, alignment))
        drift = Math.max(drift, scaleAtTimeSec(t) * Math.abs(camera.cameraXAtTime(t) - exact))
      }
    }
    expect(worst).toBeLessThan(1e-3)
    expect(drift).toBeLessThanOrEqual(9.5)
  })

  it('matches fresh cameras after changes to the sampled grid or solver settings', () => {
    const positions = [[0, 500], [480, 2500], [960, 2750], [1440, 5000]]
    const exactCamera = cameraOf(positions)
    const alignment = alignmentOf([[0, 0], [1440, 3]])
    let scale = 0.025
    const input = {
      exactCamera, alignment, durationSec: 3, globalDelayMs: 0,
      scaleAtTimeSec: () => scale, maxDriftPx: 9.5, tauSec: 0.85,
    }
    const samples = (camera: ReturnType<typeof createTimeScrollCamera>) =>
      Array.from({ length: 181 }, (_, i) => camera.cameraXAtTime(i / 60))
    const initial = createTimeScrollCamera(input)
    const before = samples(initial)
    const compare = () => {
      const rebuilt = samples(createTimeScrollCamera(input))
      expect(rebuilt).toEqual(samples(createTimeScrollCamera({ ...input, exactCamera: cameraOf(positions) })))
      return rebuilt
    }
    expect(compare()).toEqual(before)
    scale = 0.05
    expect(compare()).not.toEqual(before)
    input.tauSec = 0.2
    compare()
    input.maxDriftPx = 4
    compare()
    input.globalDelayMs = 125
    compare()
    input.durationSec = 2.8
    compare()
    alignment[1].timeSec = 3.5
    compare()
    expect(samples(initial)).toEqual(before)
  })

  // Azure CI ran ~2.5× slower per core. Time-slicing with parallel workers and ffmpeg
  // pushed wall-clock times to ~8.2× local, so allow 10× for timing alone.
  const isCI = process.env.CI === 'true' || process.env.CI === '1'
  const ciWallClockFactor = isCI ? 10 : 1

  it.each([
    { scenario: 'ordinary measures', extra: (_m: number) => 0, budget: 25, samples: 5 },
    { scenario: 'measure 280 widened', extra: (m: number) => m + 1 === 280 ? 3000 : 0, budget: 25, samples: 5 },
    // Sample expensive solves long enough to span contention from parallel test workers.
    { scenario: '280 alternating wide measures', extra: (m: number) => m % 2 === 1 ? 8000 : 0, budget: 22, samples: 61 },
    { scenario: '24 staves and 112 directed shots', extra: (_m: number) => 0, budget: 28, samples: 61, scaleBudget: 80_000 },
    {
      scenario: '280 alternating wide measures, 24 staves and 112 directed shots',
      extra: (m: number) => m % 2 === 1 ? 8000 : 0, budget: 26, samples: 61, scaleBudget: 170_000,
    },
    {
      scenario: '13,440 knots, 280 alternating wide measures, 24 staves and 112 directed shots',
      extra: (m: number) => m % 2 === 1 ? 8000 : 0, budget: 26, samples: 61, scaleBudget: 175_000, onsets: 24,
    },
    {
      scenario: '224 directed shots with sounding masks, 24 staves, 13,440 knots and 280 alternating wide measures',
      extra: (m: number) => m % 2 === 1 ? 8000 : 0, budget: 24, samples: 61, scaleBudget: 175_000, onsets: 24, shotCount: 224,
    },
    {
      scenario: '224 overview/focus shots with cuts, sounding masks, 24 staves, 13,440 knots and 280 alternating wide measures',
      extra: (m: number) => m % 2 === 1 ? 8000 : 0, budget: 24, samples: 61, scaleBudget: 175_000,
      onsets: 24, shotCount: 224, overview: true, cuts: true,
    },
    {
      scenario: '224 overview/focus shots with glides, sounding masks, 24 staves, 13,440 knots and 280 alternating wide measures',
      extra: (m: number) => m % 2 === 1 ? 8000 : 0, budget: 24, samples: 61, scaleBudget: 12_000,
      onsets: 24, shotCount: 224, overview: true,
    },
    {
      scenario: '±40% uneven onsets, 13,440 knots, 224 overview/focus glides and 24 staves',
      extra: (m: number) => m % 2 === 1 ? 8000 : 0, budget: 26, samples: 61, scaleBudget: 12_000,
      onsets: 24, shotCount: 224, overview: true, uneven: true,
    },
    {
      scenario: 'rubato, ±40% uneven onsets, 13,440 knots, 224 overview/focus glides and 24 staves',
      extra: (m: number) => m % 2 === 1 ? 8000 : 0, budget: 26, samples: 61, scaleBudget: 12_000,
      onsets: 24, shotCount: 224, overview: true, uneven: true, rubato: true,
    },
    {
      scenario: 'quarter-note rubato, 559 one-tick headers, 13,440 uneven knots, 224 overview/focus glides and 24 staves',
      extra: () => 0, budget: 24, samples: 61, scaleBudget: 12_000,
      onsets: 24, shotCount: 224, overview: true, uneven: true, quarterHeaders: true, rubato: true,
    },
    {
      scenario: 'quarter-note rubato, 560 wide measures, 559 one-tick headers, 13,440 uneven knots, 224 overview/focus glides and 24 staves',
      extra: () => 8000, budget: 26, samples: 61, scaleBudget: 12_000,
      onsets: 24, shotCount: 224, overview: true, uneven: true, quarterHeaders: true, rubato: true,
    },
    {
      scenario: 'alternating 10/150 ticks, uniform tempo, 13,440 knots, 559 headers and 224 shots across 24 staves',
      extra: () => 8000, budget: 26, samples: 61, scaleBudget: 12_000,
      onsets: 24, shotCount: 224, overview: true, uneven: true, quarterHeaders: true, short: 10,
    },
    {
      scenario: 'alternating 10/150 ticks, quarter-note rubato, 13,440 knots, 559 headers and 224 shots across 24 staves',
      extra: () => 8000, budget: 26, samples: 61, scaleBudget: 12_000,
      onsets: 24, shotCount: 224, overview: true, uneven: true, quarterHeaders: true, short: 10, rubato: true,
    },
    {
      scenario: 'alternating 1/159 ticks, uniform tempo, 13,440 knots, 559 headers and 224 shots across 24 staves',
      extra: () => 8000, budget: 26, samples: 61, scaleBudget: 12_000,
      onsets: 24, shotCount: 224, overview: true, uneven: true, quarterHeaders: true, short: 1,
    },
    {
      scenario: 'alternating 1/159 ticks, quarter-note rubato, 13,440 knots, 559 headers and 224 shots across 24 staves',
      extra: () => 8000, budget: 26, samples: 61, scaleBudget: 12_000,
      onsets: 24, shotCount: 224, overview: true, uneven: true, quarterHeaders: true, short: 1, rubato: true,
    },
    {
      scenario: 'fixed 32 px, quarter-note rubato, 4,999 knots, 559 headers and 224 shots across 24 staves',
      extra: () => 8000, budget: 24, samples: 61, scaleBudget: 12_000,
      knotCount: 4999, shotCount: 224, uneven: true, quarterHeaders: true, fixedStaffPx: 32, rubato: true,
    },
    {
      scenario: 'fixed 32 px, quarter-note rubato, 2,000 knots, 559 headers and 224 shots across 24 staves',
      extra: () => 8000, budget: 24, samples: 61, scaleBudget: 12_000,
      knotCount: 2000, shotCount: 224, uneven: true, quarterHeaders: true, fixedStaffPx: 32, rubato: true,
    },
    {
      scenario: 'fixed 32 px, uniform tempo, 559 headers and 224 alternating eight-staff shots',
      extra: () => 8000, budget: 26, samples: 61, scaleBudget: 12_000,
      onsets: 24, shotCount: 224, uneven: true, quarterHeaders: true, fixedStaffPx: 32,
    },
    {
      scenario: 'fixed 32 px, quarter-note rubato, 559 headers and 224 alternating eight-staff shots',
      extra: () => 8000, budget: 26, samples: 61, scaleBudget: 12_000,
      onsets: 24, shotCount: 224, uneven: true, quarterHeaders: true, fixedStaffPx: 32, rubato: true,
    },
    {
      scenario: 'fixed 18 px, uniform tempo, 559 headers and 224 alternating eight-staff shots',
      extra: () => 8000, budget: 24, samples: 61, scaleBudget: 12_000,
      onsets: 24, shotCount: 224, uneven: true, quarterHeaders: true, fixedStaffPx: 18,
    },
    {
      scenario: 'fixed 18 px, quarter-note rubato, 559 headers and 224 alternating eight-staff shots',
      extra: () => 8000, budget: 24, samples: 61, scaleBudget: 12_000,
      onsets: 24, shotCount: 224, uneven: true, quarterHeaders: true, fixedStaffPx: 18, rubato: true,
    },
    {
      scenario: 'fixed 18 px, 800-unit headers, quarter-note rubato and 224 alternating eight-staff shots',
      extra: () => 0, budget: 25, samples: 61, scaleBudget: 12_000, headerUnits: 800,
      onsets: 24, shotCount: 224, uneven: true, quarterHeaders: true, fixedStaffPx: 18, rubato: true,
    },
  ])('builds a fresh 28-minute camera with $scenario (local budget $budget ms)', ({
    extra, budget, samples, scaleBudget, onsets = 1, shotCount = 112, overview = false, cuts = false, uneven = false,
    rubato = false, quarterHeaders = false, headerUnits = 12_689, fixedStaffPx = 0, knotCount, short = 0,
  }) => {
    const durationSec = 1680
    const measures = 560
    const knots = []
    const alignment: AlignmentPoint[] = []
    const quarterTime = (i: number) => 0.75 * i + (rubato ? 0.25 * Math.sin(1.4 * i) : 0)
    const timeScale = durationSec / quarterTime(4 * measures)
    let curX = 500
    for (let m = 0; m < measures; m++) {
      const tick = m * 1920
      if (quarterHeaders) {
        for (let q = 0; q < 4; q++) {
          alignment.push({ tick: tick + q * 480, m: m + 1, beat: q + 1, timeSec: quarterTime(4 * m + q) * timeScale })
        }
      } else {
        const timeSec = (m / measures) * durationSec + (rubato ? 0.2 * Math.sin(0.4 * m) : 0)
        alignment.push({ tick, m: m + 1, beat: 1, timeSec })
      }
      const width = 900 + ((m * 97) % 500) + extra(m)
      // Distribute any remainder across measures while retaining every one-tick header.
      const count = knotCount ? Math.floor((m + 1) * knotCount / measures) - Math.floor(m * knotCount / measures) : onsets
      for (let j = 0; j < count; j++) {
        if (quarterHeaders && j === count - 1 && m + 1 < measures) {
          knots.push({ tick: tick + 1919, x: curX, mNum: m + 1 })
          curX += headerUnits
          continue
        }
        const x = uneven ? curX : curX + width * j / count
        // Move the final pair together so the header keeps its own one-tick interval.
        const offset = !short ? Math.floor(1920 * j / count)
          : j === count - 2 && m + 1 < measures ? 1919 - short
          : 160 * Math.floor(j / 2) + (j % 2) * short
        knots.push({ tick: tick + offset, x, mNum: m + 1 })
        if (uneven) curX += width / count * (1 + 0.4 * Math.sin(2.6 * (knots.length - 1)))
      }
      if (!uneven) curX += width
    }
    alignment.push({ tick: measures * 1920, m: measures + 1, beat: 1, timeSec: durationSec })
    if (!knotCount && onsets === 1) knots.push({ tick: measures * 1920, x: curX, mNum: measures + 1 })
    const exactCamera = createPchipScrollCamera(knots)
    const makePlan = () => longPresentationPlan(durationSec, shotCount, { overview, cuts, fixedStaffPx })
    const plan = scaleBudget ? makePlan() : undefined
    const scaleAtTimeSec = plan ? (t: number) => samplePresentationPlan(plan, t).scale : () => 0.05
    if (overview) {
      expect(scaleAtTimeSec(0)).toBe(6 / 720)
      expect(scaleAtTimeSec(durationSec)).toBe(32 / 720)
    }
    if (fixedStaffPx) {
      expect(plan?.motion?.[0].transitions.every(t => t.mode === 'fixedZoomGlide')).toBe(true)
      expect(plan?.shots.every(s => s.placement.blocks.length === 8 && s.placement.staffPx === fixedStaffPx)).toBe(true)
    }
    const input = {
      exactCamera, alignment, durationSec, scaleAtTimeSec, maxDriftPx: 9.5, tauSec: 0.85,
    }
    expect(exactCamera.knots).toHaveLength(knotCount ?? (onsets === 24 ? 13_440 : 561))
    if (short) {
      const jumps = exactCamera.knots.filter((k, i, all) => i % 2 === 1 && k.tick - all[i - 1].tick === short)
      expect(jumps).toHaveLength(6720)
    }
    if (quarterHeaders) {
      expect(alignment).toHaveLength(2241)
      const headers = exactCamera.knots.filter((k, i, all) => i > 0 &&
        k.tick === all[i - 1].tick + 1 && k.x === all[i - 1].x + headerUnits)
      expect(headers).toHaveLength(559)
    }
    // Warm up the JIT. Give every timed solve fresh input identities.
    let scaleCalls = 0
    let camera = createTimeScrollCamera({
      ...input, scaleAtTimeSec: t => {
        scaleCalls++
        return scaleAtTimeSec(t)
      },
    })
    for (let i = 1; i < 5; i++) createTimeScrollCamera(input)
    const timings = []
    const sampleCount = isCI ? Math.min(samples, 9) : samples
    for (let i = 0; i < sampleCount; i++) {
      const fresh = { ...input, exactCamera: createPchipScrollCamera(knots), alignment: alignment.slice() }
      const freshPlan = plan && makePlan()
      const start = performance.now()
      if (freshPlan) fresh.scaleAtTimeSec = t => samplePresentationPlan(freshPlan, t).scale
      camera = createTimeScrollCamera(fresh)
      timings.push(performance.now() - start)
    }
    const median = timings.sort((a, b) => a - b)[timings.length >> 1]
    // At most one probe per grid point, frame and onset (60,001 + 100,800 + 13,440).
    if (fixedStaffPx) console.info(`Fixed ${fixedStaffPx} px (${rubato ? 'rubato' : 'uniform'}, ${knots.length} knots) ${median.toFixed(2)} ms median, ${scaleCalls} scale samples`)
    else if (uneven) console.info(`Uneven onsets: ${median.toFixed(2)} ms median, ${timings.at(-1)!.toFixed(2)} ms max`)
    else if (overview) console.info(`224 shots (${cuts ? 'cut' : 'move'}): ${median.toFixed(2)} ms, ${scaleCalls} scale samples`)
    if (fixedStaffPx) expect(scaleCalls).toBe(5001)
    else if (scaleBudget) expect(scaleCalls).toBeLessThan(scaleBudget)
    expect(median).toBeLessThan(budget * ciWallClockFactor)
    expect(camera.dt).toBe(durationSec / 60000)
    expect(camera.cameraXAtTime(0)).toBe(exactCamera.xAtTick(0))
    expect(camera.cameraXAtTime(durationSec)).toBe(exactCamera.xAtTick(measures * 1920))
    let last = camera.cameraXAtTime(0)
    let backward = 0
    let drift = 0
    const exact = (q: number) => exactCamera.xAtTick(timeToTick(q, alignment))
    const checkDrift = (q: number) => {
      const x = camera.cameraXAtTime(q)
      drift = Math.max(drift, scaleAtTimeSec(q) * Math.abs(x - exact(q)))
      return x
    }
    for (let frame = 1; frame <= durationSec * 60; frame++) {
      const x = checkDrift(frame / 60)
      backward = Math.max(backward, last - x)
      last = x
    }
    for (const { timeSec } of alignment) {
      const [before, at, after] = neighbours(timeSec).map(checkDrift)
      backward = Math.max(backward, before - at, at - after)
    }
    // Half of the dense onsets fall between 60 Hz frames. Check their
    // actual attack positions outside the timed build.
    for (const { tick, x } of exactCamera.knots) {
      const t = tickToTime(tick, alignment)
      const [before, at, after] = neighbours(t).map(checkDrift)
      backward = Math.max(backward, before - at, at - after)
      drift = Math.max(drift, scaleAtTimeSec(t) * Math.abs(at - x))
    }
    expect(backward).toBe(0)
    expect(drift).toBeLessThanOrEqual(9.5)
  })

  it('keeps a 28-minute constant-velocity passage smooth on the uniform grid', () => {
    const positions = Array.from({ length: 561 }, (_, i) => [1920 * i, 1200 * i])
    const durationSec = 1680
    const exactCamera = cameraOf(positions)
    const alignment = alignmentOf(positions.map(([tick], i) => [tick, 3 * i]))
    let scaleCalls = 0
    const input = { exactCamera, alignment, durationSec, scaleAtTimeSec: () => 0.05 }
    const camera = createTimeScrollCamera({
      ...input, scaleAtTimeSec: () => {
        scaleCalls++
        return 0.05
      },
    })
    for (let i = 1; i < 5; i++) createTimeScrollCamera(input)
    const timings = []
    for (let i = 0; i < 9; i++) {
      const fresh = { ...input, exactCamera: cameraOf(positions), alignment: alignment.slice() }
      const start = performance.now()
      createTimeScrollCamera(fresh)
      timings.push(performance.now() - start)
    }
    const median = timings.sort((a, b) => a - b)[timings.length >> 1]
    expect(median).toBeLessThan(30 * ciWallClockFactor)
    expect(camera.dt).toBe(durationSec / 60000)
    expect(scaleCalls).toBe(5_001)
    let error = 0
    for (let i = 0; i <= durationSec * 60; i++) {
      error = Math.max(error, Math.abs(camera.cameraXAtTime(i / 60) - 400 * i / 60))
    }
    expect(error).toBeLessThan(1e-5)
  })
})

// The retained horn in Bruckner 5/II has a large world offset. Storing
// deltaY as Float32 made the old frame 8038 -> 8039 exceed 180 px/s.
const centerY = 22875
const staffGeoms = [{
  staffIdx: 0, label: 'Horn', topY: centerY - 360, bottomY: centerY + 360,
  centerY, height: 720, lineCount: 5,
}]
const blocks: RigidBlock[] = [{
  id: 0, startStaff: 0, endStaff: 0, topology: 'single', partId: 'P1', canonicalRef: 'P1',
}]
const geometry = {
  staffGeoms, blocks, medianStaffHeight: 720, hostH: 960,
  origWorldTopY: 0, origWorldBottomY: 24000, topPadPx: 0, bottomPadPx: 0,
  openingHeaderUnits: 0, inkTable: buildDefaultMeasureInkTable(staffGeoms, 1),
  measureGeoms: [{
    mNum: 1, printedLabel: '1', svgId: 'm1', left: 0, contentLeft: 0,
    right: 1000, inkLeft: 0, inkRight: 1000,
  }],
}
const solver = createPlacementSolver(geometry)
const world = () => 0
const template = solver.placeFixed([0], 0.033333, [0, 1000], [0, 0])!

function shot(scale: number, y: number, startSec: number): PlannedShot {
  const placement: Placement = {
    ...template, scale, staffPx: 720 * scale, offsetY: y - centerY * scale,
    layout: { ...template.layout, deltaY: new Float32Array(1) },
  }
  return {
    id: String(startSec), source: 'auto', intent: 'focus', startSec, endSec: startSec + 1000,
    seqStart: 0, seqEnd: 0, perfTickStart: 0, perfTickEnd: 480, placement,
    primaryMask: placement.visibleMask, omissions: [],
    transition: { kind: 'move', startSec, endSec: startSec, outgoing: [], incoming: [], retained: [0] },
  }
}

function longPresentationPlan(durationSec: number, shotCount = 112, {
  overview = false, cuts = false, fixedStaffPx = 0,
} = {}): PresentationPlan {
  const staffCount = 24
  const staves = Array.from({ length: staffCount }, (_, staffIdx) => {
    const centerY = 1000 + staffIdx * 2000
    return { ...staffGeoms[0], staffIdx, centerY, topY: centerY - 360, bottomY: centerY + 360 }
  })
  const roster = staves.map(({ staffIdx: id }) => ({
    ...blocks[0], id, startStaff: id, endStaff: id, partId: `P${id}`, canonicalRef: `P${id}`,
  }))
  const scene = {
    ...geometry, staffGeoms: staves, blocks: roster, origWorldBottomY: 2000 * staffCount,
    inkTable: buildDefaultMeasureInkTable(staves, 1),
  }
  const placementSolver = createPlacementSolver(scene)
  const focus = [0, 1, 2, 3, 4, 5, 6, 7]
  const alternate = [4, 5, 6, 7, 8, 9, 10, 11]
  const all = roster.map(block => block.id)
  const visibleAt = (i: number) => {
    if (fixedStaffPx && i % 2) return alternate
    return overview && cuts && i % 2 === 0 ? all : focus
  }
  const shotSec = durationSec / shotCount
  const shots = Array.from({ length: shotCount }, (_, i): PlannedShot => {
    const startSec = i * shotSec
    const isOverview = overview && i % 2 === 0
    const scale = (fixedStaffPx || (i % 2 ? 32 : isOverview ? 6 : 18)) / 720
    const visible = visibleAt(i)
    const previous = visibleAt(Math.max(0, i - 1))
    const placement = placementSolver.placeFixed(visible, scale, [0, 1000])!
    const sounding = new Uint8Array(staffCount).fill(1)
    const omissions = computeOmittedGapsForMask(placement.visibleMask, sounding, staves)
    return {
      ...shot(scale, 0, startSec), intent: isOverview ? 'overview' : 'focus',
      endSec: startSec + shotSec, placement, primaryMask: placement.visibleMask, sounding, omissions,
      transition: {
        kind: i === 0 ? 'none' : cuts ? 'cut' : 'move', startSec, endSec: startSec,
        outgoing: previous.filter(id => !visible.includes(id)),
        incoming: visible.filter(id => !previous.includes(id)),
        retained: visible.filter(id => previous.includes(id)),
      },
    }
  })
  const { runs } = compileMotionRuns(shots, staves, roster, placementSolver, world)
  if (cuts) expect(runs).toHaveLength(0)
  else expect(runs[0].transitions).toHaveLength(shots.length - 1)
  return {
    ...scene, durationSec, staffCount, 
    shots, motion: runs, authored: false, diagnostics: [],
  }
}

function checkGlide(a: number, b: number, start: number, y0: number, y1: number) {
  const endSec = start + 10000
  const shots = [shot(a, y0, 0), { ...shot(b, y1, start), endSec }]
  const certify = (end: number) => certifyThreePhaseTransition(
    shots[0].placement, shots[1].placement, start, end, solver, staffGeoms, blocks, world,
    { skipGeometryCheck: true }
  )
  const cert = certify(endSec)
  expect(cert.valid).toBe(true)
  expect(certify(cert.t3 - 1e-6).valid).toBe(false)
  const { t1, t2 } = cert
  const duration = t2 - t1
  expect(1.875 * cert.maxRetainedDispPx / duration).toBeLessThanOrEqual(MOTION_MAX_VEL_PX_SEC)
  expect(peakQuinticLogZoomFactor(a, b) / duration).toBeLessThanOrEqual(0.45)
  const { runs } = compileMotionRuns(shots, staffGeoms, blocks, solver, world, new Map([[1, cert]]))
  const plan: PresentationPlan = {
    ...geometry, durationSec: endSec, staffCount: 1,
    shots, motion: runs, diagnostics: [], authored: false,
  }
  let lastScale = a
  let lastY = y0
  let speed = 0
  let zoom = 0
  let parity = true
  for (let i = Math.floor(60 * t1); i <= Math.ceil(60 * t2); i++) {
    const t = i / 60
    const frame = sampleMotionRun(plan, runs[0], t)
    const { scale, offsetY, layout } = frame
    const y = (centerY + layout.deltaY[0]) * scale + offsetY
    speed = Math.max(speed, Math.abs(y - lastY) * 60)
    zoom = Math.max(zoom, Math.abs(Math.log(scale / lastScale)) * 60)
    if (t > t1 && t < t2) {
      const u = smootherstep((t - t1) / duration)
      const tr = runs[0].transitions[0]
      const sy = tr.fromScreenY[0] * (1 - u) + tr.toScreenY[0] * u
      parity &&= scale === a * (1 - u) + b * u && offsetY === 0 &&
        layout.deltaY[0] === Math.fround(sy / Math.max(1e-6, scale) - centerY) &&
        layout.visible[0] === 1 && layout.opacity[0] === 1
    }
    lastY = y
    lastScale = scale
  }
  expect(parity).toBe(true)
  expect(speed).toBeLessThanOrEqual(MOTION_MAX_VEL_PX_SEC)
  expect(zoom).toBeLessThanOrEqual(0.45)
}

describe('affine quintic motion certificates', () => {
  it.each([false, true])('matches uncached omissions through fades and seeks (disjoint = %s)', disjoint => {
    const base = longPresentationPlan(30, 2)
    const sceneSolver = createPlacementSolver({
      ...geometry, staffGeoms: base.staffGeoms, blocks: base.blocks,
      origWorldBottomY: base.origWorldBottomY, inkTable: buildDefaultMeasureInkTable(base.staffGeoms, 1),
    })
    const shots = base.shots.map((s, i) => {
      const roster = i === 0 ? [1, 3, 5] : [disjoint ? 2 : 3, 6, 8]
      const placement = sceneSolver.placeFixed(roster, 0.025, [0, 1000])!
      const sounding = Uint8Array.from(base.staffGeoms, (_, staff) => (staff + i) % 2)
      return { ...s, placement, sounding }
    })
    const { runs } = compileMotionRuns(shots, base.staffGeoms, base.blocks, sceneSolver, world)
    const plan = { ...base, shots, motion: runs }
    const { t0, t1, t2, t3 } = runs[0].transitions[0]
    const times = [(t0 + t1) / 2, t1 - 1e-5, (t1 + t2) / 2, t2, t2 + 1e-5, (t2 + t3) / 2]
    const frames = times.map(t => samplePresentationPlan(plan, t))
    const snapshot = frames.map(({ layout }) => layout.deltaY.slice())
    for (let i = 1; i < 130; i++) samplePresentationPlan(plan, t0 + (t3 - t0) * i / 130)
    expect(frames.map(({ layout }) => layout.deltaY)).toEqual(snapshot)
    for (const t of times.reverse()) {
      const frame = samplePresentationPlan(plan, t)
      const active = shots[t < t2 ? 0 : 1]
      expect(frame.inTransition).toBe(true)
      expect(frame.omissions).toEqual(computeOmittedGapsForMask(frame.layout.visible, active.sounding, plan.staffGeoms))
      expect(samplePresentationPlan(plan, t).omissions).toBe(frame.omissions)
    }
    const silent = { ...plan, shots: shots.map(s => ({ ...s, sounding: new Uint8Array(plan.staffCount) })) }
    expect(samplePresentationPlan(silent, t2).omissions).toEqual([])
  })

  it('matches stationary frames with O(log S) lookup across 4,096 holds', () => {
    const holds = 4096
    const shots = Array.from({ length: holds + 3 }, (_, i) => ({
      ...shot(i === 0 || i === holds + 2 ? 0.025 : 0.04, 100, 10 * i),
      endSec: 10 * (i + 1),
    }))
    const { runs } = compileMotionRuns(shots, staffGeoms, blocks, solver, world)
    const run = runs[0]
    expect(run.transitions.map(tr => tr.toShotIndex)).toEqual([1, holds + 2])
    // Without motion runs, the presentation sampler resolves stationary shots independently.
    const stationary: PresentationPlan = {
      ...geometry, durationSec: 10 * shots.length, staffCount: 1,
      shots, diagnostics: [], authored: false,
    }
    let reads = 0
    const counted = new Proxy(shots, {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key)) reads++
        return Reflect.get(target, key, receiver)
      },
    })
    const plan = { ...stationary, shots: counted, motion: runs }
    for (let i = holds + 1; i >= 2; i--) {
      for (const t of neighbours(shots[i].startSec)) {
        const expected = samplePresentationPlan(stationary, t)
        reads = 0
        const frame = sampleMotionRun(plan, run, t)
        expect(reads).toBeLessThanOrEqual(20)
        expect(frame).toEqual(expected)
        expect(frame.layout).toBe(expected.layout)
      }
    }
  })

  // A later, unrelated transition makes binary search inspect the second
  // overlapping glide first. A cached next transition used to pick the first.
  it.each([2, 3])('samples a 0.5 ns overlap independently of seeks in a run of %i transitions', count => {
    const overlap = 1 + MOTION_FADE_SEC
    const starts = [0, 1 + 0.25e-9, overlap - 0.25e-9, 3].slice(0, count + 1)
    const shots = starts.map((start, i) => ({
      ...shot(0.025, 100 + i * 10, start), endSec: starts[i + 1] ?? 4,
    }))
    const { runs } = compileMotionRuns(shots, staffGeoms, blocks, solver, world)
    const plan: PresentationPlan = {
      ...geometry, durationSec: 4, staffCount: 1,
      shots, motion: runs, diagnostics: [], authored: false,
    }
    const run = runs[0]
    expect(run.transitions).toHaveLength(count)
    const [first, second] = run.transitions
    expect(first.t3 - second.t0).toBeCloseTo(0.5e-9, 14)
    const direct = sampleMotionRun(plan, run, overlap)
    expect(direct.inTransition).toBe(true)
    sampleMotionRun(plan, run, 0)
    const afterSeek = sampleMotionRun(plan, run, overlap)
    expect(afterSeek).toEqual(direct)
    for (const key of ['deltaY', 'opacity', 'visible'] as const) {
      expect(afterSeek.layout[key].buffer).not.toBe(direct.layout[key].buffer)
    }
  })

  it('advances over holds but stays on the outgoing shot at each transition start', () => {
    const shots = [0.025, 0.025, 0.04, 0.04, 0.04, 0.025, 0.025].map((scale, i) =>
      ({ ...shot(scale, 100, 10 * i), endSec: 10 * (i + 1) }))
    const { runs } = compileMotionRuns(shots, staffGeoms, blocks, solver, world)
    const plan: PresentationPlan = {
      ...geometry, durationSec: 70, staffCount: 1,
      shots, motion: runs, diagnostics: [], authored: false,
    }
    const run = runs[0]
    expect(run.transitions.map(tr => tr.toShotIndex)).toEqual([2, 5])
    const [first, second] = run.transitions
    for (const [t, index] of [
      [60, 6], [second.t0, 4], [10, 1], [first.t3, 2], [30, 3],
      [first.t0, 1], [0, 0], [second.t3, 5], [40, 4],
    ]) {
      const frame = sampleMotionRun(plan, run, t)
      expect(frame.inTransition).toBe(false)
      expect(frame.activeShotId).toBe(shots[index].id)
      expect(frame.layout).toBe(shots[index].placement.layout)
    }
  })

  it('defers staff work for scale reads and exposes enumerable, memoized transition data', () => {
    const plan = longPresentationPlan(1680, 224)
    const { t1, t2 } = plan.motion![0].transitions[0]
    const t = (t1 + t2) / 2
    let reads = 0
    const staffGeoms = new Proxy(plan.staffGeoms, {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key)) reads++
        return Reflect.get(target, key, receiver)
      },
    })
    const frame = samplePresentationPlan({ ...plan, staffGeoms }, t)
    expect(frame.inTransition).toBe(true)
    expect(frame.scale).toBeGreaterThan(0)
    expect(Object.keys(frame)).toEqual(Object.keys(samplePresentationPlan(plan, 0)))
    expect(reads).toBe(0)
    const omissions = frame.omissions
    const layout = frame.layout
    expect(reads).toBeGreaterThan(0)
    expect(frame.layout).toBe(layout)
    expect(frame.omissions).toBe(omissions)
    const head = { ...samplePresentationPlan(plan, t) }
    expect(frame).toEqual(head)
    expect({ ...frame }).toEqual(head)
    expect(structuredClone(frame)).toEqual(structuredClone(head))
  })

  it('matches the full motion sampler across directed zooms and stationary shot boundaries', () => {
    const plan = longPresentationPlan(1680)
    const run = plan.motion![0]
    for (const tr of [run.transitions[0], run.transitions.at(-1)!, run.transitions[1]]) {
      const { t0, t1, t2, t3 } = tr
      for (const t of [...neighbours(t0), t1, (t1 + t2) / 2, t2, ...neighbours(t3)]) {
        const sampled = samplePresentationPlan(plan, t)
        const full = sampleMotionRun(plan, run, t)
        expect(sampled.scale).toBe(full.scale)
        expect({ ...sampled }).toEqual(full)
        if (t <= t0 || t >= t3) {
          const index = t <= t0 ? tr.fromShotIndex : tr.toShotIndex
          expect(sampled.layout).toBe(plan.shots[index].placement.layout)
        }
      }
    }
  })

  it('resolves the peak even when the smaller to larger scale ratio underflows', () => {
    const peak = peakQuinticLogZoomFactor(1e-240, 1e240)
    // For tiny v, p(v) ~ 10v³ and v* ~ cbrt(a / (5b)).
    expect(peak / 1e160).toBeCloseTo(2 * Math.cbrt(5), 12)
  })

  it.each([[18, 24], [24, 32], [18, 32], [0.0072, 72], [24, 24.00001]])(
    'bounds both directions for %s and %s', (from, to) => {
      const a = from / 720
      const b = to / 720
      const peak = peakQuinticLogZoomFactor(a, b)
      expect(peak).toBe(peakQuinticLogZoomFactor(b, a))
      // Independent maximization of the sampled law by ternary search.
      const rate = (v: number) => (b - a) * 30 * v ** 2 * (1 - v) ** 2 /
        (a + (b - a) * smootherstep(v))
      let l = 0
      let r = 1
      for (let i = 0; i < 100; i++) {
        const x = (2 * l + r) / 3
        const y = (l + 2 * r) / 3
        if (rate(x) < rate(y)) l = x
        else r = y
      }
      expect(peak).toBeCloseTo(rate((l + r) / 2), 11)
      checkGlide(a, b, 3600, 100, 100)
      checkGlide(b, a, 600, 100, 100)
    }
  )

  it.each([0, 600, 1800, 3600])('bounds vertical motion starting at %s seconds', start => {
    checkGlide(0.033333, 0.033333, start, 57.33284, 478.889399131836)
    checkGlide(0.044444, 0.033333, start, 478.889399131836, 57.33284)
  })

  it('reserves the two Float32 errors on the Bruckner horn glide', () => {
    checkGlide(0.044444, 0.033333, 131.7801274014156, 57.33284, 478.889399131836)
  })

  it('reserves cancellation error for an extreme downward zoom at 60 Hz', () => {
    checkGlide(1000, 1e-6, 1, 100, 100)
  })

  it('bounds sampled zoom at 60 Hz when frame timestamps lose precision', () => {
    checkGlide(18 / 720, 32 / 720, 8589934592.016666, 100, 100)
  })

  it('rejects Float32 deltaY overflow on a hidden staff during a zoom', () => {
    const staves = [...staffGeoms, { ...staffGeoms[0], staffIdx: 1, centerY: 1e55 }]
    const placement = (scale: number) => {
      const p = shot(scale, 100, 0).placement
      return {
        ...p, visibleMask: Uint8Array.of(1, 0),
        layout: { ...p.layout, deltaY: new Float32Array(2) },
      }
    }
    const cert = certifyThreePhaseTransition(
      placement(0.025), placement(0.033333), 1, 10, solver, staves, blocks, world,
      { skipGeometryCheck: true }
    )
    expect(cert.valid).toBe(false)
  })

  it.each([[1e-7, 2e-7], [1e-7, 1e-7], [NaN, 0.025], [0.025, Infinity], [Infinity, Infinity]])(
    'rejects scales outside the sampler domain even for holds and cuts (%s, %s)', (a, b) => {
      for (const isCut of [false, true]) {
        const cert = certifyThreePhaseTransition(
          shot(a, 100, 0).placement, shot(b, 100, 1).placement, 1, 10,
          solver, staffGeoms, blocks, world, { isCut, skipGeometryCheck: true }
        )
        expect(cert).toEqual({
          valid: false, mode: isCut ? 'cut' : 'zoomGlide', t0: 1, t1: 1, t2: 1, t3: 1,
          maxRetainedDispPx: 0, sumSqRetainedDispPx: 0, minGapMarginPx: -1, maxInkDeficitPx: 0,
        })
      }
    }
  )

  it.each([
    [1e9, 1e-6, 100, 100],     // Unbounded zoom cancellation allowance.
    [1e6, 1e-6, 1800, 1800],  // Rounded u > 1 takes scale below safeS (191.85 px/s).
    [1e48, 1e48, 0, 500],     // Float32 deltaY stays zero until the endpoint (30,000 px/s).
  ])('rejects unsafe rounding from scale %s to %s even with ample time', (a, b, y0, y1) => {
    const centered = [{ ...staffGeoms[0], centerY: 0, topY: -360, bottomY: 360 }]
    const cert = certifyThreePhaseTransition(
      { ...shot(a, y0, 0).placement, offsetY: y0 },
      { ...shot(b, y1, 1).placement, offsetY: y1 },
      1, 1e9, solver, centered, blocks, world, { skipGeometryCheck: true }
    )
    expect(cert.valid).toBe(false)
  })

  it('rejects overflow before a placement can be mistaken for a hold', () => {
    const placement = { ...template, scale: 1e305, offsetY: 0 }
    for (const screenY of [undefined, Float64Array.of(100)]) {
      const cert = certifyThreePhaseTransition(
        placement, placement, 1, 10, solver, staffGeoms, blocks, world,
        { skipGeometryCheck: true, fromScreenY: screenY, toScreenY: screenY }
      )
      expect(cert.valid).toBe(false)
    }
  })

  it('nudges a velocity-limited glide ending near zero from a negative start', () => {
    const scale = 0.033333
    const distance = 384.09
    const limit = MOTION_MAX_VEL_PX_SEC - 60 * 2 ** -23 * centerY * scale
    const start = -(1.875 * distance / limit)
    expect(1.875 * distance / -start).toBeGreaterThan(limit)
    const cert = certifyThreePhaseTransition(
      shot(scale, 0, start).placement, shot(scale, distance, 0).placement,
      start, 1, solver, staffGeoms, blocks, world, { skipGeometryCheck: true }
    )
    expect(cert.valid).toBe(true)
    expect(cert.t2).toBeGreaterThanOrEqual(Number.EPSILON * Math.abs(start))
    expect(1.875 * cert.maxRetainedDispPx / (cert.t2 - cert.t1)).toBeLessThanOrEqual(limit)
  })

  it('promotes a disjoint two-staff zoom to a cut during compilation', () => {
    const staves = [...staffGeoms, {
      ...staffGeoms[0], staffIdx: 1, label: 'Trumpet', centerY: 24375, topY: 24015, bottomY: 24735,
    }]
    const roster = [...blocks, {
      ...blocks[0], id: 1, startStaff: 1, endStaff: 1, partId: 'P2', canonicalRef: 'P2',
    }]
    const twoStaffSolver = createPlacementSolver({
      ...geometry, staffGeoms: staves, blocks: roster, origWorldBottomY: 25000,
      inkTable: buildDefaultMeasureInkTable(staves, 1),
    })
    const shots = [0.025, 0.033333].map((scale, i): PlannedShot => {
      const placement = twoStaffSolver.placeFixed([i], scale, [0, 1000], [0, 0])!
      const startSec = i * 10
      return {
        ...shot(scale, 100, startSec), endSec: startSec + 10, placement, primaryMask: placement.visibleMask,
        transition: {
          kind: i ? 'move' : 'none', startSec, endSec: startSec,
          outgoing: i ? [0] : [], incoming: [i], retained: [],
        },
      }
    })
    expect(compileMotionRuns(shots, staves, roster, twoStaffSolver, world)).toEqual({
      runs: [], promotedCutShotIndices: [1],
    })
  })
})
