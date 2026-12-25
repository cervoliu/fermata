import type { MeasureGeom } from './scrollCamera'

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
