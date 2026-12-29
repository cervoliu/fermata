import { barBeatToTick } from '../../core/tickMapper'
import type { MeterSpec, MotifDef, StaffRef } from '../../core/types'
import type { StaffNotes } from './staffNotes'

/** A staff doubling a motif statement at the unison or octave over `[tickStart, tickEnd)`. */
export interface MotifDoubling {
  readonly motifId: string
  readonly staff: StaffRef
  readonly tickStart: number
  readonly tickEnd: number
}

/** Onset tick -> the concert pitches struck there, and when the last of them ends. */
type Window = Map<number, { readonly midis: number[]; end: number }>

function addNotes(w: Window, st: StaffNotes, a: number, b: number): Window {
  for (const [s, e, midi, tied] of st.notes) {
    if (s < a || s >= b || midi < 0 || tied) continue
    const at = w.get(s)
    if (at) {
      at.midis.push(midi)
      at.end = Math.max(at.end, e)
    } else w.set(s, { midis: [midi], end: e })
  }
  return w
}

/** The other staff plays the line's note at `onset` exactly `offset` semitones away. */
function matchesAt(line: Window, other: Window, onset: number, offset: number): boolean {
  const ls = line.get(onset)?.midis
  const ds = other.get(onset)?.midis
  return Boolean(ls && ds && ls.some((l) => ds.includes(l + offset)))
}

/**
 * The unison/octave offset at which the other staff plays the line on (nearly) every onset without
 * much else, or null. Parallel thirds or a chord that happens to contain the tune do not count.
 */
function doublingOffset(line: Window, other: Window): number | null {
  if (line.size < 2 || other.size > 2 * line.size) return null
  const hits = new Map<number, number>()
  for (const [onset, { midis: ls }] of line) {
    const ds = other.get(onset)?.midis
    if (!ds) continue
    const offsets = new Set<number>()
    for (const l of ls) for (const d of ds) if ((d - l) % 12 === 0) offsets.add(d - l)
    for (const k of offsets) hits.set(k, (hits.get(k) ?? 0) + 1)
  }
  let best: number | null = null
  let count = 0
  for (const [k, n] of hits) if (n > count) [best, count] = [k, n]
  return count >= 2 && count >= 0.8 * line.size ? best : null
}

/**
 * For every authored statement, the other staves that double it. Doubling is judged bar by bar; a
 * run then reaches into the bar before and after for as long as the staff keeps the same offset, so
 * a doubling that joins or leaves mid-bar is inked from its first to its last shared note. Staves
 * any statement already claims are left alone.
 */
export function findMotifDoublings(
  motifs: readonly MotifDef[],
  staves: readonly StaffNotes[],
  meter: MeterSpec
): MotifDoubling[] {
  const byRef = new Map(staves.map((s) => [s.ref, s]))
  const statements = motifs.flatMap((m) => m.occurrences.map((occ) => ({ motif: m, occ })))
  const out: MotifDoubling[] = []
  for (const { motif, occ } of statements) {
    const own = (occ.staves ?? []).flatMap((r) => byRef.get(r) ?? [])
    if (own.length === 0) continue
    const bars: Array<[number, number]> = []
    for (let m = occ.start.m; m <= occ.end.m; m++) {
      const a = Math.max(occ.tickStart, barBeatToTick(m, 1, meter))
      const b = Math.min(occ.tickEnd, m + 1 <= meter.totalMeasures ? barBeatToTick(m + 1, 1, meter) : occ.tickEnd)
      if (b > a) bars.push([a, b])
    }
    const lines = bars.map(([a, b]) => own.reduce((w, st) => addNotes(w, st, a, b), new Map() as Window))
    const claimedIn = bars.map(([a, b]) =>
      new Set(statements.filter((s) => s.occ.tickStart < b && s.occ.tickEnd > a).flatMap((s) => s.occ.staves ?? []))
    )

    for (const st of staves) {
      if (st.unpitched) continue
      const mine = bars.map(([a, b]) => addNotes(new Map(), st, a, b))
      const offsets = bars.map((_, i) => (claimedIn[i].has(st.ref) ? null : doublingOffset(lines[i], mine[i])))
      for (let i = 0; i < bars.length; i++) {
        const k = offsets[i]
        if (k === null || (i > 0 && offsets[i - 1] === k)) continue
        let j = i
        while (j + 1 < bars.length && offsets[j + 1] === k) j++
        let tickStart = bars[i][0]
        let tickEnd = bars[j][1]
        // Reach back into the previous bar while the staff keeps the offset, note by note.
        if (i > 0 && !claimedIn[i - 1].has(st.ref)) {
          for (const onset of [...mine[i - 1].keys()].sort((x, y) => y - x)) {
            if (!matchesAt(lines[i - 1], mine[i - 1], onset, k)) break
            tickStart = onset
          }
        }
        // And forward into the next bar.
        if (j + 1 < bars.length && !claimedIn[j + 1].has(st.ref)) {
          for (const onset of [...mine[j + 1].keys()].sort((x, y) => x - y)) {
            if (!matchesAt(lines[j + 1], mine[j + 1], onset, k)) break
            tickEnd = Math.min(occ.tickEnd, mine[j + 1].get(onset)!.end)
          }
        }
        out.push({ motifId: motif.id, staff: st.ref, tickStart, tickEnd })
      }
    }
  }
  return out.sort((x, y) => x.tickStart - y.tickStart || x.staff.localeCompare(y.staff))
}
