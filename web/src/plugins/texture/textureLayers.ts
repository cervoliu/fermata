import type { MotifDef, StaffRef } from '../../core/types'

/** A staff's notes in alignment seconds: `[startSec, endSec, concertMidi | -1, tied ? 1 : 0]`. */
export type TimedNote = readonly [number, number, number, number]

export interface TimedStaff {
  readonly ref: StaffRef
  readonly part: string
  readonly unpitched: boolean
  readonly notes: readonly TimedNote[]
}

export interface TimedMotifSpan {
  readonly motif: MotifDef
  readonly staves: readonly StaffRef[]
  readonly s0: number
  readonly s1: number
}

export type LayerKind = 'motif' | 'accomp' | 'bass' | 'perc'

export interface TextureLayer {
  readonly kind: LayerKind
  readonly motif?: MotifDef
  /** Staves that define the layer (the motif's own staves, or the grouped accompaniment). */
  readonly staves: readonly StaffRef[]
  /** Staves following a motif line: doubling it, or moving with it in parallel. */
  readonly joined: readonly { readonly ref: StaffRef; readonly doubling: boolean }[]
  /** Bass only: every staff doubles every other at the unison or octave. */
  readonly unison?: boolean
}

/** Layers are grouped on what sounds from just before now to a few seconds ahead. */
const LOOK_BEHIND_SEC = 0.25
const LOOK_AHEAD_SEC = 2.5
/** Staves whose mean concert pitch is below D3 read as the bass. */
const BASS_MEAN_MIDI = 50

interface Signature {
  readonly onsets: Set<number>
  readonly pcs: Set<number>
  readonly meanMidi: number
}

const jaccard = (a: Set<number>, b: Set<number>) => {
  if (a.size === 0 && b.size === 0) return 1
  let both = 0
  for (const x of a) if (b.has(x)) both++
  return both / (a.size + b.size - both)
}

/**
 * Group what sounds around `now` into layers: motif lines (primary first) with the staves that
 * double or shadow them, then the remaining accompaniment, the bass, and unpitched percussion.
 * Deterministic for a given `now`.
 */
export function buildTextureLayers(
  staves: readonly TimedStaff[],
  motifSpans: readonly TimedMotifSpan[],
  now: number
): TextureLayer[] {
  const lo = now - LOOK_BEHIND_SEC
  const hi = now + LOOK_AHEAD_SEC
  const sig = new Map<StaffRef, Signature>()
  const live: TimedStaff[] = []
  for (const st of staves) {
    const onsets = new Set<number>()
    const pcs = new Set<number>()
    let sum = 0
    let count = 0
    for (const [a, b, midi, tied] of st.notes) {
      if (b <= lo || a >= hi) continue
      if (!tied && a >= lo) onsets.add(Math.round(a * 1000))
      if (midi >= 0) {
        pcs.add(midi % 12)
        sum += midi
        count++
      }
    }
    if (count === 0 && onsets.size === 0) continue
    sig.set(st.ref, { onsets, pcs, meanMidi: count ? sum / count : 0 })
    live.push(st)
  }
  const S = (ref: StaffRef) => sig.get(ref) as Signature
  const doubles = (a: StaffRef, b: StaffRef) =>
    jaccard(S(a).onsets, S(b).onsets) >= 0.75 && jaccard(S(a).pcs, S(b).pcs) >= 0.75
  const homorhythm = (a: StaffRef, b: StaffRef) => jaccard(S(a).onsets, S(b).onsets) >= 0.75
  /** `s` covers the line `t`: (nearly) all of t's onsets and pitch classes, without much else. */
  const contains = (s: StaffRef, t: StaffRef) => {
    const A = S(t).onsets
    const B = S(s).onsets
    if (A.size < 2 || B.size > 2 * A.size) return false
    let both = 0
    for (const x of A) if (B.has(x)) both++
    return both / A.size >= 0.8 && [...S(t).pcs].every((pc) => S(s).pcs.has(pc))
  }

  const used = new Set<StaffRef>()
  const layers: TextureLayer[] = []
  const motifLayers = new Map<string, { motif: MotifDef; staves: StaffRef[]; joined: { ref: StaffRef; doubling: boolean }[] }>()
  const active = motifSpans
    .filter((o) => o.s0 <= now && now < o.s1)
    .sort((a, b) => Number(a.motif.tier === 'secondary') - Number(b.motif.tier === 'secondary') || a.s0 - b.s0)
  for (const o of active) {
    const own = o.staves.filter((r) => sig.has(r) && !used.has(r))
    if (own.length === 0) continue
    for (const r of own) used.add(r)
    let layer = motifLayers.get(o.motif.id)
    if (!layer) motifLayers.set(o.motif.id, (layer = { motif: o.motif, staves: [], joined: [] }))
    layer.staves.push(...own)
  }
  for (const layer of motifLayers.values()) {
    const parts = new Set(live.filter((st) => layer.staves.includes(st.ref)).map((st) => st.part))
    for (const st of live) {
      if (used.has(st.ref) || st.unpitched) continue
      const r = st.ref
      const doubling = layer.staves.some((t) => doubles(r, t) || contains(r, t))
      const parallel = layer.staves.some((t) => S(t).onsets.size >= 2 && homorhythm(r, t))
      if (doubling || parallel || parts.has(st.part)) {
        used.add(r)
        layer.joined.push({ ref: r, doubling })
      }
    }
    layers.push({ kind: 'motif', ...layer })
  }

  // Remaining pitched staves split by register: the low ones are the bass, the rest accompany.
  const rest = live.filter((st) => !used.has(st.ref) && !st.unpitched).map((st) => st.ref)
  const accomp = rest.filter((r) => S(r).meanMidi >= BASS_MEAN_MIDI)
  const bass = rest.filter((r) => S(r).meanMidi < BASS_MEAN_MIDI)
  if (accomp.length > 0) layers.push({ kind: 'accomp', staves: accomp, joined: [] })
  if (bass.length > 0) {
    layers.push({
      kind: 'bass',
      staves: bass,
      joined: [],
      unison: bass.length > 1 && bass.every((a) => bass.every((b) => a === b || doubles(a, b))),
    })
  }
  const perc = live.filter((st) => st.unpitched).map((st) => st.ref)
  if (perc.length > 0) layers.push({ kind: 'perc', staves: perc, joined: [] })
  return layers
}

/** A stable identity for a layer list, so views re-render only when the grouping changes. */
export function layersKey(layers: readonly TextureLayer[]): string {
  return layers
    .map((l) => `${l.kind}:${l.motif?.id ?? ''}:${l.staves.join(',')}+${l.joined.map((j) => j.ref).join(',')}${l.unison ? '=' : ''}`)
    .join('|')
}
