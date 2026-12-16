import type { MeasureGeom } from './scrollCamera'

export interface StaffActivityIndex {
  readonly staffCount: number
  readonly measureCount: number
  /** Normalized 0-based staff groups (each staff belongs to exactly one group, e.g. Harp I = [12, 13]). */
  readonly staffGroups: readonly (readonly number[])[]
  /** Lookup from 0-based staffIdx -> group index in `staffGroups`. */
  readonly staffToGroupIdx: Int32Array
  /** Per-measure (by seqIdx) 0/1 activity mask of length `staffCount`, already expanded across staff groups. */
  readonly measureActivity: readonly Uint8Array[]
}

/**
 * Normalize raw MusicXML part staff groups so every staff index in [0, staffCount)
 * appears in exactly one group, preserving multi-staff instruments (grand staves) as rigid units.
 */
export function normalizeStaffGroups(
  staffCount: number,
  rawGroups?: readonly (readonly number[])[]
): number[][] {
  if (staffCount <= 0) return []
  const assigned = new Uint8Array(staffCount)
  const groups: number[][] = []

  if (rawGroups) {
    for (const grp of rawGroups) {
      const clean: number[] = []
      for (const s of grp) {
        if (Number.isInteger(s) && s >= 0 && s < staffCount && !assigned[s]) {
          assigned[s] = 1
          clean.push(s)
        }
      }
      if (clean.length > 0) {
        clean.sort((a, b) => a - b)
        groups.push(clean)
      }
    }
  }

  for (let s = 0; s < staffCount; s++) {
    if (!assigned[s]) {
      groups.push([s])
    }
  }

  groups.sort((a, b) => a[0] - b[0])
  return groups
}

/**
 * Build a fast per-measure, per-staff activity index combining sounding notes and required
 * staff-attached notation (dynamics, hairpins, fermatas, directions, ties/slurs), propagated
 * across multi-staff instrument groups and any cross-staff spans.
 */
export function buildStaffActivityIndex(
  staffCount: number,
  measureCount: number,
  rawGroups: readonly (readonly number[])[] | undefined,
  perMeasureStaffHasNotes: readonly (readonly boolean[])[],
  perMeasureStaffHasNotation?: readonly (readonly boolean[])[],
  extraCoupledPairs?: readonly (readonly [number, number])[]
): StaffActivityIndex {
  // Merge any cross-staff coupled pairs into groups using union-find
  const parent = new Int32Array(staffCount)
  for (let i = 0; i < staffCount; i++) parent[i] = i
  const find = (x: number): number => {
    let r = x
    while (parent[r] !== r) r = parent[r]
    let cur = x
    while (parent[cur] !== r) {
      const nxt = parent[cur]
      parent[cur] = r
      cur = nxt
    }
    return r
  }
  const union = (a: number, b: number) => {
    if (a < 0 || a >= staffCount || b < 0 || b >= staffCount) return
    const ra = find(a)
    const rb = find(b)
    if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb)
  }

  const baseGroups = normalizeStaffGroups(staffCount, rawGroups)
  for (const grp of baseGroups) {
    for (let i = 1; i < grp.length; i++) {
      union(grp[0], grp[i])
    }
  }
  if (extraCoupledPairs) {
    for (const [a, b] of extraCoupledPairs) {
      union(a, b)
    }
  }

  const groupMap = new Map<number, number[]>()
  for (let s = 0; s < staffCount; s++) {
    const root = find(s)
    let list = groupMap.get(root)
    if (!list) {
      list = []
      groupMap.set(root, list)
    }
    list.push(s)
  }
  const staffGroups = Array.from(groupMap.values()).sort((a, b) => a[0] - b[0])
  const staffToGroupIdx = new Int32Array(staffCount)
  staffGroups.forEach((grp, gIdx) => {
    for (const s of grp) staffToGroupIdx[s] = gIdx
  })

  const measureActivity: Uint8Array[] = new Array(measureCount)
  for (let m = 0; m < measureCount; m++) {
    const mask = new Uint8Array(staffCount)
    const notesRow = perMeasureStaffHasNotes[m]
    const notationRow = perMeasureStaffHasNotation?.[m]
    for (let s = 0; s < staffCount; s++) {
      if (notesRow?.[s] || notationRow?.[s]) {
        const grp = staffGroups[staffToGroupIdx[s]]
        for (const member of grp) {
          mask[member] = 1
        }
      }
    }
    measureActivity[m] = mask
  }

  return {
    staffCount,
    measureCount,
    staffGroups,
    staffToGroupIdx,
    measureActivity,
  }
}

/**
 * Find the inclusive [firstSeq, lastSeq] range of measures whose musical bounds intersect
 * `[visWorldLeft, visWorldRight]`. Clamps cleanly at score ends.
 */
export function findVisibleMeasureRange(
  measures: readonly MeasureGeom[],
  visWorldLeft: number,
  visWorldRight: number
): { first: number; last: number } {
  const n = measures.length
  if (n === 0) return { first: 0, last: -1 }

  // Binary search first measure with right >= visWorldLeft
  let lo = 0
  let hi = n - 1
  let first = n - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (measures[mid].right >= visWorldLeft) {
      first = mid
      hi = mid - 1
    } else {
      lo = mid + 1
    }
  }

  // Binary search last measure with left <= visWorldRight
  lo = first
  hi = n - 1
  let last = first
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (measures[mid].left <= visWorldRight) {
      last = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }

  return { first, last }
}

/**
 * Query the 0/1 active-staff mask over an inclusive measure index range `[firstSeq, lastSeq]`.
 */
export function queryActiveStavesInRange(
  index: StaffActivityIndex,
  firstSeq: number,
  lastSeq: number
): Uint8Array {
  const out = new Uint8Array(index.staffCount)
  if (index.measureCount === 0 || index.staffCount === 0) return out
  const lo = Math.max(0, Math.min(index.measureCount - 1, firstSeq))
  const hi = Math.max(lo, Math.min(index.measureCount - 1, lastSeq))
  for (let m = lo; m <= hi; m++) {
    const row = index.measureActivity[m]
    for (let s = 0; s < index.staffCount; s++) {
      if (row[s]) out[s] = 1
    }
  }
  return out
}
