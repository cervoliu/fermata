/**
 * ADR-1..4 Exact 480-TPQ Evidence Timeline, Multiplicative Readability Objective,
 * Canonical Inclusion-Minimal OR-Clause B&B, and Top-M Monotone-Height Subset Generator.
 *
 * Pure stateless TypeScript (zero DOM access; runs identically in main thread, Web Worker, and tests).
 */
import { createAcousticPrior, log2Positive, type AcousticNote } from './directorAcousticSalience'
import type { OccurrencePassageModel } from './occurrencePassageModel'
import {
  NOTE_FLAG_EXPRESSIVE,
  NOTE_FLAG_PIZZ,
  NOTE_FLAG_PROMINENCE,
  NOTE_FLAG_SLUR,
  NOTE_FLAG_SOLO,
  NOTE_FLAG_TREMOLO,
  NOTE_FLAG_TIE_STOP,
  NOTE_FLAG_UNPITCHED,
} from './occurrencePassageModel'
import { DIRECTED_TIER_STAFF_PX, type PlacementSolver } from './placementSolver'
import { createPchipScrollCamera, type CameraKnot } from './scrollCamera'

export interface Mask {
  readonly lo: number
  readonly hi: number
}

export const EMPTY_MASK: Mask = { lo: 0, hi: 0 }

const MAX_DIRECTOR_MASK_BLOCKS = 64

export function maskHas(m: Mask, b: number): boolean {
  if (b < 0 || b >= MAX_DIRECTOR_MASK_BLOCKS) return false
  return b < 32 ? ((m.lo >>> b) & 1) === 1 : ((m.hi >>> (b - 32)) & 1) === 1
}
export function maskAdd(m: Mask, b: number): Mask {
  if (b < 0 || b >= MAX_DIRECTOR_MASK_BLOCKS) return m
  return b < 32
    ? { lo: (m.lo | (1 << b)) >>> 0, hi: m.hi }
    : { lo: m.lo, hi: (m.hi | (1 << (b - 32))) >>> 0 }
}
export function maskOr(a: Mask, b: Mask): Mask {
  return { lo: (a.lo | b.lo) >>> 0, hi: (a.hi | b.hi) >>> 0 }
}
export function maskAnd(a: Mask, b: Mask): Mask {
  return { lo: (a.lo & b.lo) >>> 0, hi: (a.hi & b.hi) >>> 0 }
}
export function maskEq(a: Mask, b: Mask): boolean {
  return (a.lo >>> 0) === (b.lo >>> 0) && (a.hi >>> 0) === (b.hi >>> 0)
}
export function maskIsSubset(sub: Mask, sup: Mask): boolean {
  return ((sub.lo & sup.lo) >>> 0) === (sub.lo >>> 0) && ((sub.hi & sup.hi) >>> 0) === (sub.hi >>> 0)
}
export function maskKey(m: Mask): string {
  return `${(m.hi >>> 0).toString(16)}:${(m.lo >>> 0).toString(16)}`
}
export function maskBig(m: Mask): bigint {
  return (BigInt(m.hi >>> 0) << 32n) | BigInt(m.lo >>> 0)
}
/** Collision-free packed `(tierPx, mask)` key across all 64 supported block bits. */
export function packedConfigKey(tierPx: number, m: Mask): bigint {
  return (BigInt(tierPx) << 64n) | maskBig(m)
}
function popcnt32(x: number): number {
  x = x - ((x >>> 1) & 0x55555555)
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333)
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24
}
export function maskPopcnt(m: Mask): number {
  return popcnt32(m.lo) + popcnt32(m.hi)
}
export function maskSymDiffPopcnt(a: Mask, b: Mask): number {
  return popcnt32((a.lo ^ b.lo) >>> 0) + popcnt32((a.hi ^ b.hi) >>> 0)
}
export function blocksToMask(blocks: readonly number[]): Mask {
  let lo = 0, hi = 0
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]
    if (b < 0 || b >= MAX_DIRECTOR_MASK_BLOCKS) continue
    if (b < 32) lo |= 1 << b
    else hi |= 1 << (b - 32)
  }
  return { lo: lo >>> 0, hi: hi >>> 0 }
}
export function maskToBlocks(m: Mask, B: number): number[] {
  const limit = Math.min(B, MAX_DIRECTOR_MASK_BLOCKS)
  const out: number[] = []
  // Extract the lowest set bit first to preserve ascending summation.
  for (let bits = m.lo; bits; bits &= bits - 1) {
    const b = 31 - Math.clz32(bits & -bits)
    if (b >= limit) break
    out.push(b)
  }
  for (let bits = m.hi; bits; bits &= bits - 1) {
    const b = 63 - Math.clz32(bits & -bits)
    if (b >= limit) break
    out.push(b)
  }
  return out
}

/** ADR-4 ratified physical policy parameters. */
export interface DirectorParams {
  readonly tiersPx: readonly number[]
  readonly readabilityByTier: Readonly<Record<number, number>>
  readonly eta: number
  readonly lambdaBlank: number
  readonly lambdaMotion: number
  readonly tauEvent: number
  readonly tauSwap: number
  readonly tauZoom: number
  readonly tauCut: number
  /** What a second of a sounding line is worth against camera moves, resting rows and size. */
  readonly musicWeight: number
  /** The same for being on screen when a line enters. */
  readonly entryWeight: number
  /** Optional observation boundaries. Never introduce a decision or a new attack. */
  readonly evidenceTimes?: readonly number[]
  readonly maxKnotDurSec: number
  readonly maxLookbackSec: number
  readonly beamWidth: number
  readonly maxBnBNodes: number
}

export const DEFAULT_DIRECTOR_PARAMS: DirectorParams = {
  tiersPx: DIRECTED_TIER_STAFF_PX,
  // Past 24 px a staff reads fully; growing further is not worth a camera move.
  readabilityByTier: { 18: 1.0, 24: 1.30 },
  eta: 0.18,
  lambdaBlank: 0.15,
  lambdaMotion: 0.80,
  tauEvent: 35,
  tauSwap: 1,
  tauZoom: 10.0,
  // Fading out a still-sounding line of salience ~1.5 costs about the former fixed transition fee (0.84 · 35).
  tauCut: 20,
  // Showing what plays comes first. At 1 a leading line was often left out to save a camera move.
  musicWeight: 4,
  entryWeight: 3,
  maxKnotDurSec: 4.0,
  maxLookbackSec: 60.0,
  beamWidth: 7,
  maxBnBNodes: 1500,
}

export interface HardClause {
  readonly id: string
  readonly source: 'unique' | 'prominence' | 'motif'
  readonly blocks: readonly number[] // sorted ascending canonical block IDs
}

export interface EvidenceAtom {
  readonly idx: number
  readonly sSec: number
  readonly eSec: number
  readonly dur: number
  readonly seq: number
  readonly x0: number
  readonly x1: number
  readonly v: Float32Array
  readonly sounding: Uint8Array
  readonly clusterId: Int16Array
  readonly numClusters: number
  readonly entry: Float64Array
  readonly entrySlope: Float64Array
  readonly excessRest: Float32Array
  readonly clauses: readonly HardClause[]
}

export interface KnotTimeline {
  readonly atoms: readonly EvidenceAtom[]
  readonly knotAtomIdx: Int32Array
  readonly knotSec: Float64Array
  readonly knotX: Float64Array
  readonly K: number
  readonly B: number
  readonly nextSound: Int32Array
  readonly prevSound: Int32Array
  readonly prefSoundDur: Float64Array
  readonly prefRest: Float64Array
  readonly prefV: Float64Array
  readonly knotClauses: readonly (readonly HardClause[])[]
  /** Performance seconds from release to a sustained, salient re-entry. */
  readonly breaks: readonly (readonly [number, number])[]
  readonly knotScoreAtoms: readonly (readonly EvidenceAtom[])[]
}

const clamp = (v: number, lo: number, hi: number): number => (v <= lo ? lo : v >= hi ? hi : v)
const SCRATCH_CL_MAX = new Float64Array(64)
const SCRATCH_CL_SUM = new Float64Array(64)

// Integrate the clipped linear decay and a short rectangular attack.
export function entranceAverage(start: number, end: number, readiness: number): number {
  const l = clamp(start, 0, 4), r = clamp(end, 0, 4)
  const onset = Math.max(0, Math.min(.6, end) - Math.max(0, start))
  return ((r - l) * (2 - (l + r) / 4) + 36 * readiness * onset) / (end - start)
}

/** Continuous concave readability efficiency curve (ADR-4): log-interpolated
 * between the tabulated sizes, clamped outside them. */
const readabilityKeys = new WeakMap<object, number[]>()
export function readabilityAtPx(px: number, params: DirectorParams): number {
  const r = params.readabilityByTier
  let keys = readabilityKeys.get(r)
  if (!keys) readabilityKeys.set(r, keys = Object.keys(r).map(Number).sort((a, b) => a - b))
  if (px <= keys[0]) return r[keys[0]]
  for (let i = 1; i < keys.length; i++) {
    const lo = keys[i - 1], hi = keys[i]
    if (px === hi) return r[hi]
    if (px < hi) return r[lo] + ((r[hi] - r[lo]) * log2Positive(px / lo)) / log2Positive(hi / lo)
  }
  return r[keys[keys.length - 1]]
}

/** Exact instantaneous reward rate [voice] at atom `at` for continuous `alphaByBlock` and `staffPx`. */
export function evalAtomRateContinuous(
  at: EvidenceAtom,
  blocks: readonly number[],
  alphaByBlock: Float32Array | Float64Array | null,
  staffPx: number,
  params: DirectorParams,
  sampleSec?: number
): number {
  const dt = sampleSec === undefined ? 0 : sampleSec - at.sSec - at.dur / 2
  return weightedAtomRate(at, blocks, alphaByBlock, readabilityAtPx(staffPx, params), params, dt)
}

// Time is relative to the atom midpoint. On an interval with a fixed
// leader, integrating an affine rate needs only the weight and its centroid.
export function weightedAtomRate(
  at: EvidenceAtom, blocks: readonly number[], alphaByBlock: Float32Array | Float64Array | null,
  rRead: number, params: DirectorParams, dt: number, lo?: number, hi = at.eSec
): number {
  const nc = at.numClusters
  const eta = params.eta
  const rest = at.excessRest
  let checkSlopes = lo !== undefined
  let blankW = 0
  let uMusic = 0
  if (nc > 0) {
    const clMax = nc <= 64 ? SCRATCH_CL_MAX : new Float64Array(nc)
    const clSum = nc <= 64 ? SCRATCH_CL_SUM : new Float64Array(nc)
    for (let c = 0; c < nc; c++) { clMax[c] = 0; clSum[c] = 0 }
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i]
      const a = alphaByBlock ? alphaByBlock[b] : 1
      if (a <= 0) continue
      blankW += a * rest[b]
      const cid = at.clusterId[b]
      if (cid >= 0) {
        // Fold the parallel-line test into the existing maximum pass.
        // Sounding rates are nonnegative. A zero midpoint on a whole
        // affine interval is identically zero and cannot win.
        if (checkSlopes) {
          if (clSum[cid] === 0) firstSlope[cid] = at.entrySlope[b]
          else if (firstSlope[cid] !== at.entrySlope[b]) {
            checkSlopes = false
            const cuts = crossingTimes(at, blocks, lo!, hi)
            if (cuts) return integratePieces(at, blocks, rRead, params, cuts)
          }
        }
        const av = (at.v[b] + at.entry[b] + dt * at.entrySlope[b]) * a
        if (av > clMax[cid]) clMax[cid] = av
        clSum[cid] += av
      }
    }
    for (let c = 0; c < nc; c++) {
      if (clSum[c] > 0) uMusic += (1 - eta) * clMax[c] + eta * clSum[c]
    }
  } else {
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i]
      const a = alphaByBlock ? alphaByBlock[b] : 1
      if (a > 0) blankW += a * rest[b]
    }
  }
  const rate = rRead * uMusic - params.lambdaBlank * blankW
  return lo === undefined ? rate : rate * (hi - lo)
}

/** Equal opacity preserves the order of parallel lines. Track the first
 * slope per visible cluster and allocate cuts only for interior crossings. */
const firstSlope = new Float64Array(MAX_DIRECTOR_MASK_BLOCKS)
export function affineCuts(at: EvidenceAtom, blocks: readonly number[], lo: number, hi: number): number[] | undefined {
  if (blocks.length < 2 || !at.numClusters) return
  let seenLo = 0, seenHi = 0
  for (const b of blocks) {
    const id = at.clusterId[b]
    if (id < 0) continue
    const bit = 1 << id
    if ((id < 32 ? seenLo : seenHi) & bit) {
      if (firstSlope[id] !== at.entrySlope[b]) return crossingTimes(at, blocks, lo, hi)
    } else {
      if (id < 32) seenLo |= bit
      else seenHi |= bit
      firstSlope[id] = at.entrySlope[b]
    }
  }
}

function crossingTimes(at: EvidenceAtom, blocks: readonly number[], lo: number, hi: number) {
  const dt = lo - at.sSec - at.dur / 2
  let cuts: number[] | undefined
  for (let i = 1; i < blocks.length; i++) {
    const b = blocks[i], id = at.clusterId[b]
    if (id < 0) continue
    const m = at.entrySlope[b], c = at.v[b] + at.entry[b] + dt * m
    for (let j = 0; j < i; j++) {
      const a = blocks[j], slope = at.entrySlope[a]
      if (at.clusterId[a] !== id || m === slope) continue
      const t = lo + (at.v[a] + at.entry[a] + dt * slope - c) / (m - slope)
      if (lo < t && t < hi) (cuts ??= [lo, hi]).push(t)
    }
  }
  return cuts?.sort((a, b) => a - b)
}

export function integrateStatic(
  at: EvidenceAtom, blocks: readonly number[], tierPx: number, params: DirectorParams,
  lo = at.sSec, hi = at.eSec
): number {
  const dt = ((lo - at.sSec) + (hi - at.eSec)) / 2
  return weightedAtomRate(at, blocks, null, readabilityAtPx(tierPx, params), params, dt, lo, hi)
}

function integratePieces(
  at: EvidenceAtom, blocks: readonly number[], r: number, params: DirectorParams, cuts: number[]
): number {
  let total = 0
  for (let i = 1; i < cuts.length; i++) {
    const l = cuts[i - 1], h = cuts[i]
    const dt = ((l - at.sSec) + (h - at.eSec)) / 2
    total += weightedAtomRate(at, blocks, null, r, params, dt) * (h - l)
  }
  return total
}

export function evalAtomsReward(
  tl: KnotTimeline,
  a0: number,
  a1: number,
  mask: Mask,
  tierPx: number,
  params: DirectorParams,
  blocks: readonly number[] = maskToBlocks(mask, tl.B)
): number {
  if (blocks.length === 0) return -1e9
  let total = 0
  for (let a = a0; a < a1; a++) {
    const at = tl.atoms[a]
    total += integrateStatic(at, blocks, tierPx, params)
  }
  return total
}

/** Readability-free parts of a knot's static reward: at staff size px it is
 * `readabilityAtPx(px) * music - blank`, since the rate is affine in readability. */
export function evalKnotMergedReward(
  tl: KnotTimeline,
  k: number,
  mask: Mask,
  params: DirectorParams
): readonly [music: number, blank: number] {
  const blocks = maskToBlocks(mask, tl.B)
  if (blocks.length === 0) return [0, 1e9]
  const sAtoms = tl.knotScoreAtoms[k]
  let one = 0, zero = 0
  for (let i = 0; i < sAtoms.length; i++) {
    const at = sAtoms[i]
    one += weightedAtomRate(at, blocks, null, 1, params, 0, at.sSec)
    zero += weightedAtomRate(at, blocks, null, 0, params, 0, at.sSec)
  }
  return [one - zero, -zero]
}

/**
 * Build continuous world X interpolator matching the real-time PCHIP scroll camera
 * (`scrollCamera.ts` + nonlinear `model.perfTickAtSec`), eliminating planner-vs-camera X drift.
 * Uses Verovio's exact sub-bar `cameraKnots` when provided; falls back to measure-level PCHIP knots.
 */
export function buildWorldXAtSec(
  model: OccurrencePassageModel,
  cameraKnots?: readonly CameraKnot[]
): (sec: number) => number {
  if (cameraKnots && cameraKnots.length >= 2) {
    const cam = createPchipScrollCamera(cameraKnots)
    return (sec: number): number => cam.xAtTick(model.perfTickAtSec(sec))
  }
  const occs = model.occurrences
  const mgs = model.measureGeoms
  const M = Math.min(occs.length, mgs.length)
  if (M === 0) return () => 0
  const knots: CameraKnot[] = []
  for (let i = 0; i < M; i++) {
    const x = Number.isFinite(mgs[i].contentLeft) ? mgs[i].contentLeft : mgs[i].left
    knots.push({ tick: occs[i].perfTickStart, x, mNum: occs[i].urtextM })
  }
  const lastOcc = occs[M - 1]
  const lastMg = mgs[M - 1]
  if (lastOcc.perfTickEnd > lastOcc.perfTickStart) {
    knots.push({ tick: lastOcc.perfTickEnd, x: lastMg.right, mNum: lastOcc.urtextM + 1 })
  }
  const cam = createPchipScrollCamera(knots)
  return (sec: number): number => cam.xAtTick(model.perfTickAtSec(sec))
}

/**
 * Build exact ALL-measure 480-TPQ evidence atoms & strict hard-ceiling decision knots over `[tStart, tEnd]`.
 * Preserves distinct decisions even next to a semantic endpoint
 * and enforces `knotSec[k+1] - knotSec[k] <= maxKnotDurSec` strictly.
 */
export function buildGapEvidenceAndKnots(
  model: OccurrencePassageModel,
  solver: PlacementSolver,
  tStart: number,
  tEnd: number,
  worldXAtSec: (sec: number) => number,
  params: DirectorParams,
  extraMandatoryTimes?: readonly number[]
): KnotTimeline {
  const B = model.blockCount
  const M = model.measureCount
  const nt = model.noteTable
  const maxKnotDur = params.maxKnotDurSec

  const mandatoryTimesRaw: number[] = [tStart, tEnd]

  if (extraMandatoryTimes) {
    for (const tk of extraMandatoryTimes) {
      if (tk > tStart && tk < tEnd) {
        mandatoryTimesRaw.push(tk)
      }
    }
  }

  // Measure endpoints (evidence level)
  const canonRaw = [tStart, tEnd]
  const occEndSec = new Float64Array(M)
  for (let seq = 0; seq < M; seq++) {
    const ms = model.secAtPerfTick(model.occurrences[seq].perfTickStart)
    const me = Math.max(ms, model.secAtPerfTick(model.occurrences[seq].perfTickEnd))
    occEndSec[seq] = me
    if (me <= tStart || ms >= tEnd) continue
    canonRaw.push(Math.max(tStart, ms), Math.min(tEnd, me))
  }

  // Exact motif cue endpoints (always mandatory knots!)
  const activeMotifs: Array<{ sSec: number; eSec: number; id: string; exactStaves: boolean; reqSets: readonly (readonly number[])[] }> = []
  for (const c of model.cues) {
    const cs = model.secAtPerfTick(c.perfTickStart)
    const ce = model.secAtPerfTick(c.perfTickEnd)
    if (ce <= tStart || cs >= tEnd) continue
    const clS = clamp(cs, tStart, tEnd)
    const clE = clamp(ce, tStart, tEnd)
    if (clE <= clS) continue
    activeMotifs.push({ sSec: clS, eSec: clE, id: c.id, exactStaves: c.exactStaves === true, reqSets: c.requirementBlockSets })
    mandatoryTimesRaw.push(clS, clE)
  }

  // Pre-convert note intervals intersecting `[tStart, tEnd]` once
  const noteByBlock: Array<Array<AcousticNote & { eSec: number }>> =
    Array.from({ length: B }, () => [])

  for (let i = 0; i < nt.count; i++) {
    const sSec = model.secAtPerfTick(nt.onsetTick[i])
    const eSec = model.secAtPerfTick(nt.offTick[i])
    if (eSec <= tStart || sSec >= tEnd || eSec <= sSec) continue
    const clS = clamp(sSec, tStart, tEnd)
    const clE = clamp(eSec, tStart, tEnd)
    if (clE <= clS) continue
    const b = nt.blockIdx[i]
    const flags = nt.flags[i]
    const isProm = (flags & NOTE_FLAG_PROMINENCE) !== 0
    canonRaw.push(clS, clE)
    if (!(flags & NOTE_FLAG_TIE_STOP)) {
      const transientEnd = Math.min(clE, sSec + .18)
      if (transientEnd > clS) canonRaw.push(transientEnd)
    }
    if (isProm) mandatoryTimesRaw.push(clS, clE)
    noteByBlock[b].push({
      b, sSec, eSec, onTick: nt.onsetTick[i],
      midi: nt.concertMidi[i], dyn: nt.dynamicLevel[i], flags,
    })
  }

  // Only score events define the acoustic grid. All other boundaries
  // project onto these cells, including mandatory and diagnostic cuts.
  function distinct(times: number[]) {
    const out: number[] = []
    for (const t of times.sort((a,b) => a-b)) {
      if (!out.length || t - out[out.length - 1] > 1e-12) out.push(t)
    }
    if (out.length === 1 && tEnd > tStart) out.push(tEnd)
    else out[out.length - 1] = tEnd
    return out
  }
  const canonTimes = distinct(canonRaw)
  const C = canonTimes.length - 1
  const semanticRaw = canonTimes.slice()

  // Union all simultaneous and tied events before granting release/entry grace.
  // Reserve complete fade/glide time for sustained, salient arrivals.
  // Several simultaneous attacks share the same two decision points.
  const post = 2.9, pre = 2.6
  const arrivals = new Map<number, number>()
  const exits = new Set<number>()
  const entries: { b: number; time: number; strength: number; rest: number; peak: number }[] = []
  const decision = (t: number) => {
    if (t <= tStart || t >= tEnd) return
    mandatoryTimesRaw.push(t)
  }
  const rests = noteByBlock.map((events, b) => {
    events.sort((x,y) => x.sSec - y.sSec || x.midi - y.midi)
    const intervals: Array<[number, number, number]> = []
    let release = tStart, lastDyn = -1
    const gap = (end: number) => {
      const l = release + (release > tStart ? post : 0)
      const r = end - (end < tEnd ? pre : 0)
      if (r > l) {
        // Spread a convex piecewise-linear cost over the entire excess.
        // This prices an early exit even when the rest starts gently.
        const excess = r - l
        const rate = .7 + 1.4 * Math.max(0, excess - 6) / excess
        intervals.push([l, r, rate])
        if (release > tStart && excess > 12 && lastDyn >= 6) exits.add(l)
        semanticRaw.push(l, r)
      }
    }
    for (let i = 0; i < events.length; i++) {
      const ev = events[i]
      if (!(ev.flags & NOTE_FLAG_TIE_STOP) && ev.sSec - release >= 3) {
        const time = ev.sSec
        // Union sounding time, not note count, so chords, ties and
        // arbitrary evidence subdivisions cannot amplify readiness.
        let off = time, sound = 0
        for (let j = i; j < events.length && events[j].sSec < time + 4; j++) {
          const n = events[j]
          const end = Math.min(time + 4, n.eSec)
          sound += Math.max(0, end - Math.max(off, n.sSec))
          off = Math.max(off, end)
        }
        const forte = clamp((ev.dyn - 5) / 2, 0, 1)
        const strength = clamp(sound / 3, 0, 1) * (.25 + .75 * forte)
        entries.push({ b, time, strength, rest: time - release, peak: 0 })
        if ((strength >= .6 && (ev.sSec - release >= 8 || ev.dyn >= 7)) || (ev.flags & (NOTE_FLAG_PROMINENCE | NOTE_FLAG_SOLO))) {
          arrivals.set(time, Math.max(strength, arrivals.get(time) ?? 0))
        }
        if (time + 4 < tEnd) semanticRaw.push(time + 4)
        if (time + .6 < tEnd) semanticRaw.push(time + .6)
      }
      if (ev.sSec > release) gap(ev.sSec)
      if (ev.eSec >= release) lastDyn = ev.eSec === release ? Math.max(lastDyn, ev.dyn) : ev.dyn
      release = Math.max(release,ev.eSec)
    }
    gap(tEnd)
    return intervals
  })

  const candidates = [...arrivals].flatMap(([t, weight]) =>
    [{ t: t - 2.45, weight }, { t: t - 1.3, weight }])
  for (const t of exits) candidates.push({ t, weight: 0 })
  candidates.sort((a,b) => b.weight - a.weight || a.t - b.t)
  const occupied = new Map<number, number>()
  for (const { t } of candidates) {
    const bin = Math.floor(t / .5)
    if (t <= tStart || t >= tEnd) continue
    if ([bin-1, bin, bin+1].some(i => Math.abs((occupied.get(i) ?? Infinity) - t) < .5)) continue
    occupied.set(bin, t)
    decision(t)
  }

  // Resolve semantic roundoff before taking the exact union with decisions.
  // A decision can be one representable instant away from a pulse or rest.
  const acousticTimes = distinct(semanticRaw)
  // Keep exact cue boundaries without moving a nearby pulse or rest endpoint.
  const semanticTimes = new Set(acousticTimes)
  for (const cue of activeMotifs) {
    semanticTimes.add(cue.sSec)
    semanticTimes.add(cue.eSec)
  }
  const mandatoryTimes = [...new Set(mandatoryTimesRaw)].sort((a,b) => a-b)
  const rawPts: Array<{ t: number; isKnot: boolean; isSemantic?: boolean }> = []
  for (const t of semanticTimes) rawPts.push({ t, isKnot: false, isSemantic: true })
  // Subdivide the decision grid alone. Recheck the rounded spans so
  // that even a one-ulp overshoot respects the strict duration ceiling.
  rawPts.push({ t: tStart, isKnot: true })
  for (let i = 1; i < mandatoryTimes.length; i++) {
    const left = mandatoryTimes[i - 1], right = mandatoryTimes[i]
    const span = right - left
    const n = Math.max(1, Math.ceil(span / maxKnotDur))
    let prev = left
    for (let j = 1; j <= n; j++) {
      const t = j === n ? right : left + span * j / n
      if (t - prev > maxKnotDur) rawPts.push({ t: prev + (t - prev) / 2, isKnot: true })
      rawPts.push({ t, isKnot: true })
      prev = t
    }
  }

  rawPts.sort((a, b) => a.t - b.t)
  const atomTimes: number[] = []
  const atomIsPlannedKnot: boolean[] = []
  const semanticAtoms = new Map<number, number>()
  let nextAnchor = 0
  for (let i = 0; i < rawPts.length; i++) {
    const { t, isKnot, isSemantic } = rawPts[i]
    const last = atomTimes.length - 1
    if (!isKnot && !isSemantic) {
      // Check both neighbours before admitting an observation. In particular
      // the first point in a sorted run need not be the semantic endpoint.
      if (t <= tStart || t >= tEnd) continue
      nextAnchor = Math.max(nextAnchor, i + 1)
      while (nextAnchor < rawPts.length && !rawPts[nextAnchor].isKnot && !rawPts[nextAnchor].isSemantic) nextAnchor++
      if (t - atomTimes[last] <= 1e-12 || rawPts[nextAnchor].t - t <= 1e-12) continue
    }
    if (atomTimes[last] === t) atomIsPlannedKnot[last] ||= isKnot
    else {
      atomTimes.push(t)
      atomIsPlannedKnot.push(isKnot)
    }
    if (isSemantic) semanticAtoms.set(t, atomTimes.length - 1)
  }
  const E = Math.max(0, atomTimes.length - 1)

  // Look up the semantic representative first. Searching the combined
  // axis with a tolerance could select a neighbouring decision instead.
  function boundary(times: readonly number[], t: number): number {
    let lo = 0, hi = times.length - 1
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (times[mid] < t && t - times[mid] > 1e-12) lo = mid + 1
      else hi = mid
    }
    return lo
  }
  const semanticIndex = (t: number) => semanticAtoms.get(acousticTimes[boundary(acousticTimes, t)])!
  const cellStarts = canonTimes.map(semanticIndex)
  const atomX0 = new Float64Array(E)
  const atomX1 = new Float64Array(E)
  for (let a = 0; a < E; a++) {
    atomX0[a] = worldXAtSec(atomTimes[a])
    atomX1[a] = Math.max(atomX0[a], worldXAtSec(atomTimes[a + 1]))
  }

  // Exact unified direct-overlap sweep (`min(e, a1) - max(s, a0) > 1e-12`)
  const acoustic = createAcousticPrior(model.roster)
  const notes: AcousticNote[][] = Array.from({ length: C }, () => [])
  const excess = Array.from({ length: E }, () => new Float32Array(B))
  const entrance = Array.from({ length: E }, () => new Float64Array(B))
  const soundingArr = Array.from({ length: C }, () => new Uint8Array(B))
  const midiSum = Array.from({ length: C }, () => new Float64Array(B))
  const midiCnt = Array.from({ length: C }, () => new Int32Array(B))
  const pcMask = Array.from({ length: C }, () => new Uint16Array(B))
  const onsetTickSig = Array.from({ length: C }, () => new Int32Array(B).fill(-1))
  const dynMax = Array.from({ length: C }, () => new Float32Array(B).fill(-1))
  const flagsOr = Array.from({ length: C }, () => new Uint8Array(B))

  for (let b = 0; b < B; b++) {
    const evs = noteByBlock[b]
    for (const [l,r,rate] of rests[b]) {
      const end = semanticIndex(r)
      for (let a = semanticIndex(l); a < end; a++) excess[a][b] = rate
    }
    let aLo = 0
    for (let i = 0; i < evs.length; i++) {
      const ev = evs[i]
      while (aLo < C && canonTimes[aLo + 1] <= ev.sSec) aLo++
      for (let a = aLo; a < C && canonTimes[a] < ev.eSec; a++) {
        const ov = Math.min(canonTimes[a + 1], ev.eSec) - Math.max(canonTimes[a], ev.sSec)
        if (ov <= 1e-12) continue
        notes[a].push(ev)
        soundingArr[a][b] = 1
        if (ev.midi >= 0 && !(ev.flags & NOTE_FLAG_UNPITCHED)) {
          midiSum[a][b] += ev.midi
          midiCnt[a][b]++
          pcMask[a][b] |= 1 << (((ev.midi % 12) + 12) % 12)
        }
        if (onsetTickSig[a][b] < 0) onsetTickSig[a][b] = ev.onTick
        if (ev.dyn > dynMax[a][b]) dynMax[a][b] = ev.dyn
        flagsOr[a][b] |= ev.flags
      }
    }
  }

  const canonSound = new Float64Array((C + 1) * B)
  for (let a = 0; a < C; a++) {
    const dur = canonTimes[a + 1] - canonTimes[a]
    for (let b = 0; b < B; b++) {
      canonSound[(a + 1) * B + b] = canonSound[a * B + b] + (soundingArr[a][b] ? dur : 0)
    }
  }

  const pop12 = (m: number): number => { let x = m, c = 0; while (x) { x &= x - 1; c++ } return c }

  // Linear interpolation integrates the exact sounding union in the
  // clipped eight-second window, even when either end is inside a cell.
  const integral = (i: number, t: number, b: number) =>
    canonSound[i * B + b] + (soundingArr[i][b] ? t - canonTimes[i] : 0)
  const cells = []
  let seq = 0
  let wLo4 = 0, wHi4 = 0
  for (let a = 0; a < C; a++) {
    const sSec = canonTimes[a], eSec = canonTimes[a + 1], dur = eSec - sSec
    const mid = 0.5 * (sSec + eSec)
    while (seq + 1 < M && occEndSec[seq] <= mid) seq++

    const left = Math.max(tStart, mid - 4), right = Math.min(tEnd, mid + 4)
    while (wLo4 + 1 < C && canonTimes[wLo4 + 1] <= left) wLo4++
    while (wHi4 + 1 < C && canonTimes[wHi4 + 1] <= right) wHi4++
    const winDur4 = Math.max(0.1, right - left)
    const v = new Float32Array(B)
    const contrast = new Float64Array(B)
    const meanMidi = new Float32Array(B).fill(Number.NaN)
    const active: number[] = []
    let maxMidi = -Infinity, minMidi = Infinity
    for (let b = 0; b < B; b++) {
      if (!soundingArr[a][b]) continue
      active.push(b)
      if (midiCnt[a][b] > 0) {
        const mm = midiSum[a][b] / midiCnt[a][b]
        meanMidi[b] = mm
        if (mm > maxMidi) maxMidi = mm
        if (mm < minMidi) minMidi = mm
      }
    }

    if (active.length > 0) {
      const rawScore = new Float64Array(B)
      let meanDyn = 0, dynN = 0
      for (const b of active) if (dynMax[a][b] >= 0) { meanDyn += dynMax[a][b]; dynN++ }
      if (dynN > 0) meanDyn /= dynN

      for (const b of active) {
        const fl = flagsOr[a][b]
        const isUnp = (fl & NOTE_FLAG_UNPITCHED) !== 0
        const cont4 = (integral(wHi4, right, b) - integral(wLo4, left, b)) / winDur4
        const ent = model.barEntropy[seq * B + b] ?? 0
        const pvar = model.barPitchVar[seq * B + b] ?? 0
        const isTop = Number.isFinite(meanMidi[b]) && meanMidi[b] >= maxMidi - 1.0 ? 1 : 0
        const isBot = Number.isFinite(meanMidi[b]) && meanMidi[b] <= minMidi + 1.0 ? 1 : 0
        const relDyn = dynN > 0 && dynMax[a][b] >= 0 ? (dynMax[a][b] - meanDyn) / 2.0 : 0
        // Weights through expressive markings are fitted to human main-melody annotations (ADR-1);
        // the rest keep their former effect after the common rescaling below.
        rawScore[b] =
          1.15 * Math.min(1, ent / 3.0) +
          1.82 * Math.min(1, pvar / 8.0) +
          1.09 * cont4 +
          3.10 * isTop -
          0.14 * isBot +
          1.76 * ((fl & NOTE_FLAG_SLUR) ? 1 : 0) +
          0.79 * clamp(relDyn, -1, 1.5) +
          0.84 * ((fl & NOTE_FLAG_PROMINENCE) || model.barProm[seq * B + b] ? 1 : 0) +
          0.59 * ((fl & NOTE_FLAG_EXPRESSIVE) || model.barExpr[seq * B + b] ? 1 : 0) +
          1.68 * ((fl & NOTE_FLAG_SOLO) || model.barSolo[seq * B + b] ? 1 : 0) -
          0.67 * ((fl & NOTE_FLAG_PIZZ) ? 1 : 0) -
          0.43 * ((fl & NOTE_FLAG_TREMOLO) ? 1 : 0) -
          (isUnp ? 1.08 : 0)
      }
      // A bounded independent score prior keeps a soft melodic line valuable
      // even when masked. Do not z-clip the physical component.
      for (const b of active) v[b] = Math.max(.08, .38 + rawScore[b])
    }

    // Instantaneous synchronous unison/octave doubling clusters (onset <= 60 ticks & PC Jaccard >= 0.75)
    const clusterId = new Int16Array(B).fill(-1)
    const parent = new Int32Array(active.length)
    for (let i = 0; i < active.length; i++) parent[i] = i
    const find = (x: number): number => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x] } return x }
    for (let i = 0; i < active.length; i++) {
      const bi = active[i]
      if ((flagsOr[a][bi] & NOTE_FLAG_UNPITCHED) !== 0 || pcMask[a][bi] === 0) continue
      for (let j = i + 1; j < active.length; j++) {
        const bj = active[j]
        if ((flagsOr[a][bj] & NOTE_FLAG_UNPITCHED) !== 0 || pcMask[a][bj] === 0) continue
        if (Math.abs(onsetTickSig[a][bi] - onsetTickSig[a][bj]) > 60) continue
        const inter = pop12(pcMask[a][bi] & pcMask[a][bj])
        const uni = pop12(pcMask[a][bi] | pcMask[a][bj])
        if (uni > 0 && inter / uni >= 0.75) parent[find(i)] = find(j)
      }
    }
    const rootToCid = new Map<number, number>()
    for (let i = 0; i < active.length; i++) {
      const r = find(i)
      let cid = rootToCid.get(r)
      if (cid === undefined) { cid = rootToCid.size; rootToCid.set(r, cid) }
      clusterId[active[i]] = cid
    }

    if (active.length) {
      let strongest = -1
      for (const b of active) strongest = Math.max(strongest, dynMax[a][b])
      // The prior reuses its output. Own the values before advancing.
      const physical = acoustic(notes[a], sSec, rootToCid.size, undefined, dur).slice()
      for (const b of active) {
        const dyn = dynMax[a][b]
        contrast[b] = dyn < 0 ? .25 : 1 / (1 + .5 * (strongest - dyn))
        const value = params.musicWeight * (.26 * v[b] + .135 * physical[b])
        v[b] = Math.round(value * 16384) / 16384
      }
    }

    cells.push({ v, seq, active, contrast, clusterId, numClusters: rootToCid.size })
  }

  const atoms: EvidenceAtom[] = []
  let cell = 0
  for (let a = 0; a < E; a++) {
    const sSec = atomTimes[a], eSec = atomTimes[a + 1], dur = eSec - sSec
    while (cell + 1 < C && cellStarts[cell + 1] <= a) cell++
    const { v, seq, active, clusterId, numClusters } = cells[cell]
    const entrySlope = new Float64Array(B)
    // Hard clauses on atom a (unique sounding + explicit prominence + motif OR-sets)
    const clauses: HardClause[] = []
    if (active.length === 1) {
      clauses.push({ id: `uniq:${a}`, source: 'unique', blocks: [active[0]] })
    }
    for (const b of active) {
      if ((flagsOr[cell][b] & NOTE_FLAG_PROMINENCE) !== 0) {
        clauses.push({ id: `prom:${a}:${b}`, source: 'prominence', blocks: [b] })
      }
    }
    for (const c of activeMotifs) {
      // Exact cue knots bound every positive piece, including the first and last.
      if (sSec < c.sSec || eSec > c.eSec) continue
      // ADR-2 explicit_tutti_cluster_or applies only to exact-staff singletons.
      const singletons: number[] = []
      for (let ri = 0; ri < c.reqSets.length; ri++) {
        const rs = [...c.reqSets[ri]].sort((x, y) => x - y)
        if (rs.length === 0) continue
        if (c.exactStaves && rs.length === 1) {
          singletons.push(rs[0])
        } else {
          clauses.push({ id: `${c.id}#or${ri}`, source: 'motif', blocks: rs })
        }
      }
      if (singletons.length === 1) {
        clauses.push({ id: `${c.id}#0`, source: 'motif', blocks: singletons })
      } else if (singletons.length > 1) {
        const byCluster = new Map<number, number[]>()
        const resting: number[] = []
        const seen = new Set<number>()
        for (const b of singletons) {
          if (seen.has(b)) continue
          seen.add(b)
          if (soundingArr[cell][b]) {
            const cid = clusterId[b]
            const list = byCluster.get(cid) ?? []
            list.push(b)
            byCluster.set(cid, list)
          } else {
            resting.push(b)
          }
        }
        if (byCluster.size > 0) {
          let ci = 0
          for (const grp of byCluster.values()) {
            grp.sort((x, y) => x - y)
            clauses.push({ id: `${c.id}:cl${ci++}`, source: 'motif', blocks: grp })
          }
        } else if (resting.length > 0) {
          resting.sort((x, y) => x - y)
          clauses.push({ id: `${c.id}:rest`, source: 'motif', blocks: resting })
        }
      }
    }

    atoms.push({
      idx: a, sSec, eSec, dur, seq, x0: atomX0[a], x1: atomX1[a],
      v, sounding: soundingArr[cell], clusterId, numClusters,
      entry: entrance[a], entrySlope, excessRest: excess[a], clauses,
    })
  }

  const breaks: [number, number][] = []
  // Estimate exposure from independent sounding seconds, discounting
  // synchronous doubling and dense accompaniment across the phrase.
  const previousEntry = new Float64Array(B).fill(-Infinity)
  entries.sort((x,y) => x.time - y.time)
  for (const entry of entries) {
    const { b, time, strength, rest } = entry
    const first = boundary(canonTimes, time)
    if (first === C) break
    let independent = 0, density = 0, sounding = 0
    for (let a = first; a < C && canonTimes[a] < time + 4; a++) {
      const at = cells[a], id = at.clusterId[b]
      if (id < 0) continue
      let copies = 0
      for (let c = 0; c < B; c++) if (at.clusterId[c] === id) copies++
      const dur = Math.min(time + 4, canonTimes[a + 1]) - canonTimes[a]
      independent += dur / copies
      density += dur * at.numClusters
      sounding += dur
    }
    if (!sounding) continue
    const dyn = dynMax[first][b]
    let competitors = 0
    for (let c = 0; c < B; c++) {
      if (c !== b && soundingArr[first][c] && dynMax[first][c] >= dyn) competitors++
    }
    const exposed = clamp(7 - density / sounding, 0, 2) / 2
    const solo = clamp((independent - 2) / 1.5, 0, 1)
    const contrast = clamp((dyn - 5) / 2 + Math.min(rest / 40, .5), 0, 1) * clamp(dyn - 5, 0, 1)
    const novelty = clamp(rest / 16, 0, 1)
    // Independence is measured over a phrase. A brief doubled first
    // note can introduce a distinct line. Unpitched blocks have no pitch
    // class for this comparison, so temper the independence estimate.
    const readiness = strength * .1 + 7 * solo * (midiCnt[first][b] ? 1 : .25) * exposed * contrast *
      (.2 + .8 * novelty) / (1 + competitors / 3)
    if (rest > 12 && time - rest > tStart && readiness >= 1) {
      breaks.push([time - rest, time])
    }
    const trail = Math.min(1, readiness / 2)
    // Fixed attack-window mean at onset contrast, independent of knot density.
    const sustain = 3 * trail + .8
    entry.peak = cells[first].contrast[b] * entranceAverage(0,.6,0) + 36 * readiness + sustain
    const pulseEnd = semanticIndex(time + .6)
    const decayEnd = semanticIndex(time + 4)
    let c = first
    for (let a = semanticIndex(time); a < decayEnd; a++) {
      const at = atoms[a]
      if (!at.sounding[b]) continue
      while (c + 1 < C && cellStarts[c + 1] <= a) c++
      const contrast = cells[c].contrast[b]
      // The latest attack owns the decay. Sustain bonuses can overlap.
      const age = (at.sSec - time) + at.dur / 2
      if (at.entrySlope[b]) at.entry[b] -= (2 - (age + time - previousEntry[b]) / 2) * contrast
      at.entrySlope[b] = -.5 * contrast
      at.entry[b] += (2 - age / 2) * contrast + (a < pulseEnd ? 36 * readiness : 0) + sustain
    }
    previousEntry[b] = time
  }

  for (const at of atoms) {
    for (let b = 0; b < B; b++) {
      at.entry[b] *= params.entryWeight
      at.entrySlope[b] *= params.entryWeight
    }
  }

  // A prominent re-entry defines a useful exchange interval. During
  // it, sustained silence costs the opportunity to show another line.
  // Breaths and both grace intervals remain completely free.
  for (const [release, arrival] of breaks) {
    if (arrival - release > params.maxLookbackSec) continue
    const index = semanticIndex(release)
    const end = semanticIndex(arrival - pre)
    let peak = 0
    for (const entry of entries) {
      if (entry.time >= arrival - pre - 1e-12) break
      if (entry.time + .6 > release + 1e-12) peak = Math.max(peak, entry.peak)
    }
    const active = new Uint8Array(B)
    for (let a = index; a < end; a++) {
      for (let b = 0; b < B; b++) {
        if (atoms[a].sounding[b]) active[b] = 1
      }
    }
    const pressure = Math.max(0, peak - 36) / 4
    if (!pressure) continue
    for (let a = index; a < end; a++) {
      for (let b = 0; b < B; b++) {
        if (!active[b] && excess[a][b] > .8) excess[a][b] = Math.max(excess[a][b], pressure)
      }
    }
  }

  // Build decision knots from `atomIsPlannedKnot` PLUS major clause-change boundaries (motif/prominence)
  const knotIdxSet = new Set<number>([0, E])
  const clauseSig = (a: number): string => clauseSignature(atoms[a])
  let prevSig = E > 0 ? clauseSig(0) : ''
  for (let a = 1; a < E; a++) {
    const sig = clauseSig(a)
    if (atomIsPlannedKnot[a]) {
      knotIdxSet.add(a)
    } else if (sig !== prevSig) {
      const hasMajor = (idx: number) => atoms[idx].clauses.some((c) => c.source !== 'unique')
      if (hasMajor(a) || hasMajor(a - 1)) knotIdxSet.add(a)
    }
    prevSig = sig
  }
  const rawKnotIdxList = Array.from(knotIdxSet).sort((a, b) => a - b)

  // ADR-6 soundness: if any multi-atom knot merges temporally disjoint clauses (e.g. two separate
  // unique-sounding solos inside one 3-4s window) whose union fails all tiers, subdivide that knot
  // at its internal atom clause-change boundaries so sequential feasible solos are never misreported
  // as simultaneous physical infeasibility!
  const refinedKnotSet = new Set<number>(rawKnotIdxList)
  for (let ki = 0; ki + 1 < rawKnotIdxList.length; ki++) {
    const a0 = rawKnotIdxList[ki]
    const a1 = rawKnotIdxList[ki + 1]
    if (a1 - a0 <= 1) continue
    const seenCk = new Set<string>()
    const combined: HardClause[] = []
    let hasInternalChange = false
    let prevC = clauseSig(a0)
    for (let a = a0; a < a1; a++) {
      if (a > a0) {
        const curC = clauseSig(a)
        if (curC !== prevC) hasInternalChange = true
        prevC = curC
      }
      for (const cl of atoms[a].clauses) {
        const ck = cl.blocks.join(',')
        if (!seenCk.has(ck)) { seenCk.add(ck); combined.push(cl) }
      }
    }
    if (!hasInternalChange || combined.length <= 1) continue
    const x0 = atoms[a0].x0
    const x1 = atoms[a1 - 1].x1
    let anyTierFeasible = false
    for (const tierPx of params.tiersPx) {
      const sc = solver.scaleForTier(tierPx)
      const win = solver.worldWindowForXSpan(x0, x1, sc)
      const r = solveMandatoryCoresBnB(combined, sc, win, solver, B, 1, 200, undefined, false)
      if (r.status === 'ok') { anyTierFeasible = true; break }
    }
    if (!anyTierFeasible) {
      let sPrev = clauseSig(a0)
      for (let a = a0 + 1; a < a1; a++) {
        const sCur = clauseSig(a)
        if (sCur !== sPrev) refinedKnotSet.add(a)
        sPrev = sCur
      }
    }
  }

  const knotIdxList = Array.from(refinedKnotSet).sort((a, b) => a - b)
  const K = Math.max(0, knotIdxList.length - 1)
  const knotAtomIdx = new Int32Array(knotIdxList)
  const knotSec = new Float64Array(K + 1)
  const knotX = new Float64Array(K + 1)
  for (let k = 0; k <= K; k++) {
    const ai = knotAtomIdx[k]
    knotSec[k] = atomTimes[ai]
    knotX[k] = ai < E ? atomX0[ai] : (E > 0 ? atomX1[E - 1] : 0)
  }

  const axis = { B, K, knotSec, knotX, breaks }
  if (!params.evidenceTimes?.length) return indexAtoms(atoms, knotAtomIdx, axis)

  // Observations subdivide complete semantic intervals. They cannot move
  // an endpoint by an ulp, alter clause refinement or consume a new attack.
  const cuts = params.evidenceTimes.filter(t => t > tStart && t < tEnd).sort((a,b) => a-b)
  const slices: EvidenceAtom[] = []
  const offsets = new Int32Array(E + 1)
  let j = 0
  for (const at of atoms) {
    offsets[at.idx] = slices.length
    let left = at.sSec
    const append = (right: number) => {
      const dur = right - left
      const dt = left - at.sSec + (dur - at.dur) / 2
      const entry = at.entry.map((v,b) => v + at.entrySlope[b] * dt)
      const x0 = worldXAtSec(left)
      slices.push({ ...at, idx: slices.length, sSec: left, eSec: right, dur,
        x0, x1: Math.max(x0, worldXAtSec(right)), entry, entrySlope: at.entrySlope.slice() })
      left = right
    }
    while (j < cuts.length && cuts[j] < at.eSec) {
      const t = cuts[j++]
      if (t - left > 1e-12 && at.eSec - t > 1e-12) append(t)
    }
    if (left !== at.sSec) append(at.eSec)
    else slices.push({ ...at, idx: slices.length })
  }
  offsets[E] = slices.length
  return indexAtoms(slices, knotAtomIdx.map(i => offsets[i]), axis)
}

type DecisionAxis = Pick<KnotTimeline, 'B' | 'K' | 'knotSec' | 'knotX' | 'breaks'>

function clauseSignature(at: EvidenceAtom): string {
  return at.clauses.map(c => c.source + ':' + c.blocks.join(',')).sort().join('|')
}

export function atomsStateEqual(u: EvidenceAtom, w: EvidenceAtom): boolean {
  if (u.seq !== w.seq || u.numClusters !== w.numClusters || Math.abs(w.sSec - u.eSec) > 1e-12) return false
  for (let b = 0; b < u.v.length; b++) {
    if (u.sounding[b] !== w.sounding[b] || u.clusterId[b] !== w.clusterId[b] ||
        u.v[b] !== w.v[b] || u.excessRest[b] !== w.excessRest[b] || u.entrySlope[b] !== w.entrySlope[b]) return false
    const left = u.entry[b] + .5 * u.dur * u.entrySlope[b]
    const right = w.entry[b] - .5 * w.dur * w.entrySlope[b]
    if (Math.abs(left - right) > 1e-12) return false
  }
  return u.clauses.length === w.clauses.length && (!u.clauses.length || clauseSignature(u) === clauseSignature(w))
}

// Compare adjacent boundary values before averaging. Never cross a decision knot.
function mergeInterval(atoms: readonly EvidenceAtom[], start: number, end: number, out: EvidenceAtom[]) {
  for (let i = start; i < end; i++) {
    const w = atoms[i]
    if (i > start && atomsStateEqual(atoms[i - 1], w)) {
      const u = out[out.length - 1], dur = u.dur + w.dur
      const entry = u.entry.map((v, b) => (v * u.dur + w.entry[b] * w.dur) / dur)
      out[out.length - 1] = { ...u, eSec: w.eSec, x1: w.x1, dur, entry }
    } else {
      out.push(w)
    }
  }
}

/** Rebuild every atom-indexed quantity from the intrinsic affine pieces.
 * The supplied timeline may have been subdivided outside the builder. */
export function planningTimeline(tl: KnotTimeline): KnotTimeline {
  const atoms: EvidenceAtom[] = []
  const indices = new Int32Array(tl.K + 1)
  for (let k = 0; k < tl.K; k++) {
    mergeInterval(tl.atoms, tl.knotAtomIdx[k], tl.knotAtomIdx[k + 1], atoms)
    indices[k + 1] = atoms.length
  }
  if (atoms.length === tl.atoms.length) return tl
  for (let i = 0; i < atoms.length; i++) {
    if (atoms[i].idx !== i) atoms[i] = { ...atoms[i], idx: i }
  }
  return indexAtoms(atoms, indices, tl)
}

function indexAtoms(atoms: EvidenceAtom[], knotAtomIdx: Int32Array, axis: DecisionAxis): KnotTimeline {
  const { B, K, knotSec, knotX, breaks } = axis
  const E = atoms.length
  // Inclusive next and exclusive previous sounding atom at each boundary.
  const nextSound = new Int32Array((E + 1) * B)
  const prevSound = new Int32Array((E + 1) * B)
  nextSound.fill(E, E * B)
  prevSound.fill(-1, 0, B)
  for (let a = E - 1; a >= 0; a--) {
    const sounding = atoms[a].sounding
    for (let b = 0; b < B; b++) {
      const i = a * B + b
      nextSound[i] = sounding[b] ? a : nextSound[i + B]
    }
  }
  const prefSoundDur = new Float64Array((E + 1) * B)
  const prefRest = new Float64Array((E + 1) * B)
  const prefV = new Float64Array((E + 1) * B)
  for (let a = 0; a < E; a++) {
    const at = atoms[a], dur = at.dur
    for (let b = 0; b < B; b++) {
      const i0 = a * B + b, i1 = (a + 1) * B + b
      prevSound[i1] = at.sounding[b] ? a : prevSound[i0]
      prefSoundDur[i1] = prefSoundDur[i0] + (at.sounding[b] ? dur : 0)
      prefRest[i1] = prefRest[i0] + at.excessRest[b] * dur
      prefV[i1] = prefV[i0] + (at.v[b] + at.entry[b]) * dur
    }
  }

  const knotClauses: HardClause[][] = []
  const knotScoreAtoms: EvidenceAtom[][] = []
  for (let k = 0; k < K; k++) {
    const a0 = knotAtomIdx[k], a1 = knotAtomIdx[k + 1]
    const seen = new Set<string>()
    const list: HardClause[] = []
    const merged: EvidenceAtom[] = []
    for (let a = a0; a < a1; a++) {
      const at = atoms[a]
      for (const cl of at.clauses) {
        const key = cl.blocks.join(',')
        if (!seen.has(key)) { seen.add(key); list.push(cl) }
      }
    }
    mergeInterval(atoms, a0, a1, merged)
    list.sort((u, v) => {
      if (u.blocks.length !== v.blocks.length) return u.blocks.length - v.blocks.length
      for (let i = 0; i < u.blocks.length; i++) if (u.blocks[i] !== v.blocks[i]) return u.blocks[i] - v.blocks[i]
      return 0
    })
    knotClauses.push(list)
    knotScoreAtoms.push(merged)
  }

  return {
    atoms, breaks, knotAtomIdx, knotSec, knotX, K, B,
    nextSound, prevSound, prefSoundDur, prefRest, prefV,
    knotClauses, knotScoreAtoms,
  }
}

export function collectKnotRangeClauses(tl: KnotTimeline, k0: number, k1: number): HardClause[] {
  const byKey = new Map<string, { mask: Mask; clause: HardClause }>()
  for (let k = k0; k < k1; k++) {
    const cs = tl.knotClauses[k]
    for (let i = 0; i < cs.length; i++) {
      const cl = cs[i]
      if (cl.blocks.length === 0) continue
      const m = blocksToMask(cl.blocks)
      const key = maskKey(m)
      if (!byKey.has(key)) byKey.set(key, { mask: m, clause: cl })
    }
  }
  const items = Array.from(byKey.values()).sort((x, y) => {
    if (x.clause.blocks.length !== y.clause.blocks.length) return x.clause.blocks.length - y.clause.blocks.length
    for (let i = 0; i < x.clause.blocks.length; i++) {
      if (x.clause.blocks[i] !== y.clause.blocks[i]) return x.clause.blocks[i] - y.clause.blocks[i]
    }
    return 0
  })
  const kept: Array<{ mask: Mask; clause: HardClause }> = []
  for (const it of items) {
    let subsumed = false
    for (const prev of kept) {
      if (maskIsSubset(prev.mask, it.mask)) { subsumed = true; break }
    }
    if (!subsumed) kept.push(it)
  }
  return kept.map((x) => x.clause)
}

export function satisfiesClauses(mask: Mask, clauses: readonly HardClause[]): boolean {
  for (let i = 0; i < clauses.length; i++) {
    const bs = clauses[i].blocks
    let hit = false
    for (let j = 0; j < bs.length; j++) if (maskHas(mask, bs[j])) { hit = true; break }
    if (!hit) return false
  }
  return true
}

interface CoreSearchResult {
  readonly status: 'ok' | 'infeasible' | 'search_limit'
  readonly cores: Mask[]
  readonly muc?: HardClause[]
  readonly nodesVisited: number
}

/**
 * Strictly canonical, order-invariant exact OR-clause Branch-and-Bound returning ONLY
 * inclusion-minimal feasible cores (or a monotone Minimal Unsatisfiable Core on infeasibility).
 */
export function solveMandatoryCoresBnB(
  clauses: readonly HardClause[],
  scale: number,
  worldWindow: readonly [number, number],
  solver: PlacementSolver,
  B: number,
  maxCores = 16,
  maxNodes = 1500,
  allowedBlocks?: readonly number[],
  computeMuc = true
): CoreSearchResult {
  const allowedMask = allowedBlocks ? blocksToMask(allowedBlocks) : null
  let baseMask = EMPTY_MASK
  const orClauses: HardClause[] = []

  const sortedIn = [...clauses]
    .map((cl) => {
      const bs = (allowedMask ? cl.blocks.filter((b) => maskHas(allowedMask, b)) : [...cl.blocks]).sort((a, b) => a - b)
      return { ...cl, blocks: bs }
    })
    .sort((u, v) => {
      if (u.blocks.length !== v.blocks.length) return u.blocks.length - v.blocks.length
      for (let i = 0; i < u.blocks.length; i++) if (u.blocks[i] !== v.blocks[i]) return u.blocks[i] - v.blocks[i]
      return 0
    })

  for (const cl of sortedIn) {
    if (cl.blocks.length === 0) return { status: 'infeasible', cores: [], muc: computeMuc ? [cl] : undefined, nodesVisited: 1 }
    if (cl.blocks.length === 1) baseMask = maskAdd(baseMask, cl.blocks[0])
    else orClauses.push(cl)
  }

  if (maskPopcnt(baseMask) > 0) {
    const closed = solver.depClose(maskToBlocks(baseMask, B), worldWindow).blocks
    baseMask = blocksToMask(closed)
    if (!solver.fitsFixed(closed, scale, worldWindow)) {
      if (!computeMuc) return { status: 'infeasible', cores: [], nodesVisited: 1 }
      const singletons = sortedIn.filter((c) => c.blocks.length === 1)
      const mucRes = extractMonotoneMUC(singletons, scale, worldWindow, solver, B, maxNodes, allowedBlocks)
      return {
        status: 'infeasible',
        cores: [],
        muc: mucRes.complete ? mucRes.muc : undefined,
        nodesVisited: 1 + mucRes.nodesVisited,
      }
    }
  }

  const remClauses = orClauses.filter((cl) => !cl.blocks.some((b) => maskHas(baseMask, b)))
  if (remClauses.length === 0) return { status: 'ok', cores: [baseMask], nodesVisited: 1 }

  const rawFound: Mask[] = []
  const foundKeys = new Set<string>()
  let nodes = 0
  let hitLimit = false

  const dfs = (curMask: Mask, unhit: HardClause[]): void => {
    if (hitLimit) return
    nodes++
    if (nodes > maxNodes) { hitLimit = true; return }
    for (let i = 0; i < rawFound.length; i++) {
      if (maskIsSubset(rawFound[i], curMask)) return
    }
    if (unhit.length === 0) {
      for (let i = rawFound.length - 1; i >= 0; i--) {
        if (maskIsSubset(curMask, rawFound[i])) {
          foundKeys.delete(maskKey(rawFound[i]))
          rawFound.splice(i, 1)
        }
      }
      const k = maskKey(curMask)
      if (!foundKeys.has(k)) { foundKeys.add(k); rawFound.push(curMask) }
      if (rawFound.length >= maxCores * 2) hitLimit = true
      return
    }

    let bestIdx = 0
    for (let i = 1; i < unhit.length; i++) {
      if (unhit[i].blocks.length < unhit[bestIdx].blocks.length) bestIdx = i
    }
    const chosen = unhit[bestIdx]
    const cands = [...chosen.blocks].sort((a, b) => {
      let fa = 0, fb = 0
      for (let i = 0; i < unhit.length; i++) {
        if (unhit[i].blocks.includes(a)) fa++
        if (unhit[i].blocks.includes(b)) fb++
      }
      return fb !== fa ? fb - fa : a - b
    })

    for (const b of cands) {
      if (hitLimit) return
      const nextBlocks = solver.depClose(maskToBlocks(maskAdd(curMask, b), B), worldWindow).blocks
      if (!solver.fitsFixed(nextBlocks, scale, worldWindow)) continue
      const nextMask = blocksToMask(nextBlocks)
      const nextUnhit = unhit.filter((cl) => !cl.blocks.some((x) => maskHas(nextMask, x)))
      dfs(nextMask, nextUnhit)
    }
  }

  dfs(baseMask, remClauses)

  if (rawFound.length > 0) {
    rawFound.sort((a, b) => {
      const pa = maskPopcnt(a), pb = maskPopcnt(b)
      if (pa !== pb) return pa - pb
      const ha = solver.hardHeightForWindow(maskToBlocks(a, B), worldWindow)
      const hb = solver.hardHeightForWindow(maskToBlocks(b, B), worldWindow)
      if (Math.abs(ha - hb) > 1e-6) return ha - hb
      return maskKey(a) < maskKey(b) ? -1 : 1
    })
    return { status: 'ok', cores: rawFound.slice(0, maxCores), nodesVisited: nodes }
  }
  if (hitLimit) return { status: 'search_limit', cores: [], nodesVisited: nodes }
  if (!computeMuc) return { status: 'infeasible', cores: [], nodesVisited: nodes }
  const mucRes = extractMonotoneMUC(sortedIn, scale, worldWindow, solver, B, Math.max(200, maxNodes - nodes), allowedBlocks)
  return {
    status: 'infeasible',
    cores: [],
    muc: mucRes.complete ? mucRes.muc : undefined,
    nodesVisited: nodes + mucRes.nodesVisited,
  }
}

/**
 * Non-recursive deletion-based Minimal Unsatisfiable Core extraction sharing a single node budget
 * (`computeMuc = false` on every trial prevents exponential recursive blowup).
 * First prunes subsumed superset clauses (`C' ⊆ C`) in 0 search nodes, then verifies every
 * remaining clause is strictly necessary — returning `complete: false` if the budget expires
 * before full inclusion-minimality is proven.
 */
function extractMonotoneMUC(
  clauses: readonly HardClause[],
  scale: number,
  worldWindow: readonly [number, number],
  solver: PlacementSolver,
  B: number,
  budgetNodes: number,
  allowedBlocks?: readonly number[]
): { complete: boolean; muc: HardClause[]; nodesVisited: number } {
  // O(N^2) exact subsumption pruning: if C' ⊆ C then C is strictly redundant in any unsatisfiable core
  const masks = clauses.map((c) => blocksToMask(c.blocks))
  let cur: HardClause[] = []
  for (let i = 0; i < clauses.length; i++) {
    let subsumed = false
    for (let j = 0; j < clauses.length; j++) {
      if (i === j) continue
      if (maskIsSubset(masks[j], masks[i])) {
        if (!maskEq(masks[j], masks[i]) || j < i) {
          subsumed = true
          break
        }
      }
    }
    if (!subsumed) cur.push(clauses[i])
  }

  let spent = 0
  let complete = true
  for (let i = cur.length - 1; i >= 0; i--) {
    if (spent >= budgetNodes) {
      complete = false
      break
    }
    const trial = cur.filter((_, j) => j !== i)
    if (trial.length === 0) continue
    const rem = Math.max(1, budgetNodes - spent)
    const res = solveMandatoryCoresBnB(trial, scale, worldWindow, solver, B, 1, rem, allowedBlocks, false)
    spent += res.nodesVisited
    if (res.status === 'search_limit') {
      complete = false
      break
    }
    if (res.status === 'infeasible') cur = trial
  }
  return { complete, muc: cur, nodesVisited: spent }
}

function buildCanonicalBlockOrder(
  model: OccurrencePassageModel,
  tl: KnotTimeline,
  a0: number,
  a1: number
): (a: number, b: number) => number {
  // Read the existing prefix arrays only on ties. No per-call scratch
  // arrays or mutable comparator state shared with nested searches.
  const { B, prefV, prefSoundDur } = tl
  const lo = a0 * B, hi = a1 * B
  const topY = (b: number) => model.staffGeoms[model.roster.blocks[b].startStaff]?.topY ?? b
  return (a: number, b: number): number => {
    const value = (prefV[hi+b] - prefV[lo+b]) - (prefV[hi+a] - prefV[lo+a])
    if (Math.abs(value) > 1e-6) return value
    const sound = (prefSoundDur[hi+b] - prefSoundDur[lo+b]) - (prefSoundDur[hi+a] - prefSoundDur[lo+a])
    if (Math.abs(sound) > 1e-6) return sound
    return topY(a) - topY(b)
  }
}

const lastWindow = new WeakMap<PlacementSolver, ReturnType<PlacementSolver['prepareWindowContext']>>()

function windowContext(solver: PlacementSolver, win: readonly [number, number]) {
  const cached = lastWindow.get(solver)
  if (cached && Object.is(cached.worldWindow[0], win[0]) && Object.is(cached.worldWindow[1], win[1])) return cached
  // Keep the coordinates owned by the context even if the caller reuses its tuple.
  const ctx = solver.prepareWindowContext([win[0], win[1]])
  lastWindow.set(solver, ctx)
  return ctx
}

/**
 * Exact Top-M monotone-height subset B&B (`|pool| <= 10`) or order-invariant incremental greedy
 * with leave-one-out diversification (`|pool| > 10`). Strictly label- & enumeration-order-invariant.
 */
export function generateTopMSubsetsExactOrGuided(
  model: OccurrencePassageModel,
  tl: KnotTimeline,
  solver: PlacementSolver,
  a0: number,
  a1: number,
  tierPx: number,
  worldWindow: readonly [number, number],
  coreMask: Mask,
  params: DirectorParams,
  topM: number,
  bonusByBlock?: Float64Array | null,
  allowedBlocks?: readonly number[],
  greedyOnly = false
): Mask[] {
  const B = tl.B
  const scale = solver.scaleForTier(tierPx)
  const maxWorldH = solver.availH / scale + 1e-6
  const tieCmp = buildCanonicalBlockOrder(model, tl, a0, a1)
  const allowSet = allowedBlocks ? new Set(allowedBlocks) : null

  const pool: number[] = []
  const restPref = tl.prefRest
  const rRead = readabilityAtPx(tierPx, params)
  const blockUpperGain = new Float64Array(B)
  for (let b = 0; b < B; b++) {
    if (allowSet && !allowSet.has(b)) continue
    if (maskHas(coreMask, b)) continue
    const vInt = tl.prefV[a1 * B + b] - tl.prefV[a0 * B + b]
    const blkInt = restPref[a1 * B + b] - restPref[a0 * B + b]
    const bon = bonusByBlock ? bonusByBlock[b] : 0
    let depV = 0
    if (solver.hasDependencies && vInt <= 1e-5) {
      const cl = solver.depClose([b], worldWindow).blocks
      for (const cb of cl) depV += tl.prefV[a1 * B + cb] - tl.prefV[a0 * B + cb]
    }
    blockUpperGain[b] = rRead * (vInt + depV) - params.lambdaBlank * blkInt + bon
    if (vInt > 1e-5 || depV > 1e-5 || bon > 1e-5) pool.push(b)
  }

  // Canonical silent-bar fallback (physical engraved `staffTopY`, never `allowedBlocks[0]`)
  if (maskPopcnt(coreMask) === 0 && pool.length === 0) {
    const cands = allowedBlocks ? [...allowedBlocks] : Array.from({ length: B }, (_, i) => i)
    cands.sort(
      (a, b) =>
        (model.staffGeoms[model.roster.blocks[a].startStaff]?.topY ?? a) -
        (model.staffGeoms[model.roster.blocks[b].startStaff]?.topY ?? b)
    )
    for (const b of cands) {
      const closed = solver.depClose([b], worldWindow).blocks
      if (solver.fitsFixed(closed, scale, worldWindow)) return [blocksToMask(closed)]
    }
    return []
  }

  pool.sort((a, b) => {
    if (Math.abs(blockUpperGain[b] - blockUpperGain[a]) > 1e-6) return blockUpperGain[b] - blockUpperGain[a]
    return tieCmp(a, b)
  })

  const wCtx = windowContext(solver, worldWindow)
  // The incremental height-only path assumes a roster-independent scale.
  const fastNoDeps = !wCtx.hasActiveDeps && !solver.visibleFloor
  const scoreWithBonus = (m: Mask): number => {
    let sc = evalAtomsReward(tl, a0, a1, m, tierPx, params)
    if (bonusByBlock) for (let b = 0; b < B; b++) if (maskHas(m, b)) sc += bonusByBlock[b]
    return sc
  }

  // Case 1: Exact Top-M monotone B&B when active pool <= 10
  if (!greedyOnly && pool.length <= 10) {
    const nP = pool.length
    const suffixPosUB = new Float64Array(nP + 1)
    for (let i = nP - 1; i >= 0; i--) suffixPosUB[i] = suffixPosUB[i + 1] + Math.max(0, blockUpperGain[pool[i]])

    const topList: Array<{ mask: Mask; score: number }> = []
    const topKeys = new Set<string>()
    const record = (m: Mask, sc: number) => {
      if (maskPopcnt(m) === 0) return
      const k = maskKey(m)
      if (topKeys.has(k)) return
      topKeys.add(k)
      topList.push({ mask: m, score: sc })
      topList.sort((x, y) =>
        Math.abs(y.score - x.score) > 1e-7 ? y.score - x.score : maskKey(x.mask) < maskKey(y.mask) ? -1 : 1
      )
      if (topList.length > topM) topKeys.delete(maskKey(topList.pop()!.mask))
    }

    // Exact exhaustive B&B over pool <= 10 (at most 2^10 = 1,024 leaves; never silently truncated!)
    const dfs = (idx: number, curMask: Mask, curBlocks: number[], curH: number, knownScore?: number): void => {
      const curSc = knownScore ?? (curBlocks.length > 0 ? scoreWithBonus(curMask) : -1e9)
      if (curBlocks.length > 0) record(curMask, curSc)
      if (idx >= nP) return
      // Strict `<` (minus 1e-7) so equal-score ties with a preferred `maskKey` are never pruned!
      if (topList.length >= topM && curBlocks.length > 0 && curSc + suffixPosUB[idx] < topList[topM - 1].score - 1e-7) {
        return
      }
      const b = pool[idx]
      if (fastNoDeps) {
        let pos = 0
        while (pos < curBlocks.length && curBlocks[pos] < b) pos++
        let nextH: number
        if (curBlocks.length === 0) {
          nextH = wCtx.topHead(b) + wCtx.blockSpanH[b] + wCtx.botFoot(b)
        } else {
          let dh = wCtx.blockSpanH[b]
          if (pos === 0) dh += wCtx.topHead(b) - wCtx.topHead(curBlocks[0]) + wCtx.pairGapWithFamily(b, curBlocks[0])
          else if (pos === curBlocks.length) dh += wCtx.botFoot(b) - wCtx.botFoot(curBlocks[curBlocks.length - 1]) + wCtx.pairGapWithFamily(curBlocks[curBlocks.length - 1], b)
          else dh += wCtx.pairGapWithFamily(curBlocks[pos - 1], b) + wCtx.pairGapWithFamily(b, curBlocks[pos]) - wCtx.pairGapWithFamily(curBlocks[pos - 1], curBlocks[pos])
          nextH = curH + dh
        }
        if (nextH <= maxWorldH) {
          const nextBlocks = [...curBlocks]
          nextBlocks.splice(pos, 0, b)
          dfs(idx + 1, maskAdd(curMask, b), nextBlocks, nextH)
        }
      } else {
        const nextBlocks = solver.depClose(maskToBlocks(maskAdd(curMask, b), B), worldWindow).blocks
        const nextH = solver.hardHeightForWindow(nextBlocks, worldWindow)
        if (nextH <= maxWorldH && (!solver.visibleFloor || nextH * solver.visibleFloor(nextBlocks) <= solver.availH + 1e-6)) {
          dfs(idx + 1, blocksToMask(nextBlocks), nextBlocks, nextH)
        }
      }
      dfs(idx + 1, curMask, curBlocks, curH, curSc)
    }

    const coreBlocks = maskToBlocks(coreMask, B)
    const coreH = coreBlocks.length > 0 ? solver.hardHeightForWindow(coreBlocks, worldWindow) : 0
    dfs(0, coreMask, coreBlocks, coreH)
    return topList.map((x) => x.mask)
  }

  // Case 2: Large tutti pool (`pool.length > 10`): order-invariant incremental greedy + leave-one-out
  const results: Mask[] = []
  const seenRes = new Set<string>()
  const pushMask = (m: Mask) => {
    if (maskPopcnt(m) === 0) return
    const k = maskKey(m)
    if (!seenRes.has(k)) { seenRes.add(k); results.push(m) }
  }

  // Preserve every attack even in long candidate windows.
  const nSample = a1 - a0
  let maxClusterCount = 1
  for (let ia = 0; ia < nSample; ia++) {
    const nc = tl.atoms[a0 + ia].numClusters
    if (nc > maxClusterCount) maxClusterCount = nc
  }

  const runFastGreedy = (excludedBlock: number): Mask => {
    let curMask = coreMask
    let curBlocks = maskToBlocks(curMask, B)
    let curH = curBlocks.length > 0 ? solver.hardHeightForWindow(curBlocks, worldWindow) : 0
    const eta = params.eta
    const lamB = params.lambdaBlank
    const STRIDE = maxClusterCount
    const clMax = new Float64Array(nSample * STRIDE)
    for (let ia = 0; ia < nSample; ia++) {
      const at = tl.atoms[a0 + ia]
      const base = ia * STRIDE
      for (let i = 0; i < curBlocks.length; i++) {
        const b = curBlocks[i]
        const cid = at.clusterId[b]
        if (cid >= 0) clMax[base + cid] = Math.max(clMax[base + cid], at.v[b] + at.entry[b])
      }
    }
    const used = new Uint8Array(pool.length)
    while (true) {
      let bestPi = -1, bestB = -1, bestGain = 0, bestNextH = curH
      let bestNextBlocks: number[] | null = null
      for (let pi = 0; pi < pool.length; pi++) {
        if (used[pi]) continue
        const b = pool[pi]
        if (b === excludedBlock || maskHas(curMask, b)) { used[pi] = 1; continue }
        let nextH: number
        let nextBlocks: number[] | null = null
        if (fastNoDeps) {
          if (curBlocks.length === 0) nextH = wCtx.topHead(b) + wCtx.blockSpanH[b] + wCtx.botFoot(b)
          else {
            let pos = 0
            while (pos < curBlocks.length && curBlocks[pos] < b) pos++
            let dh = wCtx.blockSpanH[b]
            if (pos === 0) dh += wCtx.topHead(b) - wCtx.topHead(curBlocks[0]) + wCtx.pairGapWithFamily(b, curBlocks[0])
            else if (pos === curBlocks.length) dh += wCtx.botFoot(b) - wCtx.botFoot(curBlocks[curBlocks.length - 1]) + wCtx.pairGapWithFamily(curBlocks[curBlocks.length - 1], b)
            else dh += wCtx.pairGapWithFamily(curBlocks[pos - 1], b) + wCtx.pairGapWithFamily(b, curBlocks[pos]) - wCtx.pairGapWithFamily(curBlocks[pos - 1], curBlocks[pos])
            nextH = curH + dh
          }
          if (nextH > maxWorldH) continue
        } else {
          nextBlocks = solver.depClose(maskToBlocks(maskAdd(curMask, b), B), worldWindow).blocks
          nextH = solver.hardHeightForWindow(nextBlocks, worldWindow)
          if (nextH > maxWorldH || (solver.visibleFloor && nextH * solver.visibleFloor(nextBlocks) > solver.availH + 1e-6)) continue
        }
        let gain = -lamB * (restPref[a1 * B + b] - restPref[a0 * B + b]) + (bonusByBlock ? bonusByBlock[b] : 0)
        if (fastNoDeps) {
          for (let ia = 0; ia < nSample; ia++) {
            const at = tl.atoms[a0 + ia]
            const cid = at.clusterId[b]
            if (cid >= 0) {
              const vb = at.v[b] + at.entry[b]
              const prevMax = cid < STRIDE ? clMax[ia * STRIDE + cid] : 0
              const dMax = vb > prevMax ? vb - prevMax : 0
              gain += rRead * ((1 - eta) * dMax + eta * vb) * at.dur
            }
          }
        } else {
          gain = scoreWithBonus(blocksToMask(nextBlocks!)) - scoreWithBonus(curMask)
        }
        if (gain > 1e-6 && (bestB === -1 || gain > bestGain + 1e-6 || (Math.abs(gain - bestGain) <= 1e-6 && tieCmp(b, bestB) < 0))) {
          bestPi = pi; bestB = b; bestGain = gain; bestNextH = nextH; bestNextBlocks = nextBlocks
        }
      }
      if (bestB === -1) break
      used[bestPi] = 1
      if (fastNoDeps) {
        curMask = maskAdd(curMask, bestB)
        let pos = 0
        while (pos < curBlocks.length && curBlocks[pos] < bestB) pos++
        curBlocks.splice(pos, 0, bestB)
        curH = bestNextH
        for (let ia = 0; ia < nSample; ia++) {
          const at = tl.atoms[a0 + ia]
          const cid = at.clusterId[bestB]
          if (cid >= 0) clMax[ia * STRIDE + cid] = Math.max(clMax[ia * STRIDE + cid], at.v[bestB] + at.entry[bestB])
        }
      } else {
        curBlocks = bestNextBlocks!
        curMask = blocksToMask(curBlocks)
        curH = bestNextH
        for (let ia = 0; ia < nSample; ia++) {
          const at = tl.atoms[a0 + ia]
          const base = ia * STRIDE
          for (const bx of curBlocks) {
            const cid = at.clusterId[bx]
            if (cid >= 0) clMax[base + cid] = Math.max(clMax[base + cid], at.v[bx] + at.entry[bx])
          }
        }
      }
    }
    return curMask
  }

  const mBest = runFastGreedy(-1)
  pushMask(mBest)
  if (topM > 1) {
    for (let i = 0; i < Math.min(topM - 1, 2) && i < pool.length; i++) {
      if (maskHas(mBest, pool[i])) pushMask(runFastGreedy(pool[i]))
    }
  }
  return results.slice(0, topM)
}
