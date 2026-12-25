import type { AlignmentFile, AlignmentPoint, AlignmentTarget, MeasureSegment } from './types'

function overrideUrl({ ref }: AlignmentTarget): string {
  return `/api/works/${encodeURIComponent(ref.workId)}/movements/${encodeURIComponent(ref.movementId)}/recordings/${encodeURIComponent(ref.fileName)}/override`
}

/** Save manual calibration as `alignments/<stem>.override.json`; the base alignment is never modified. */
export async function saveAlignmentOverride(
  target: AlignmentTarget,
  points: AlignmentPoint[],
  globalDelayMs: number,
  segments?: readonly MeasureSegment[] | null
): Promise<boolean> {
  try {
    const res = await fetch(overrideUrl(target), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'If-Match': target.baseSha256 },
      body: JSON.stringify({ points, globalDelayMs, ...(segments !== undefined ? { segments } : {}) }),
    })
    return res.ok
  } catch {
    return false
  }
}

/** Delete the calibration override and return the untouched base alignment. */
export async function resetAlignmentOverride(target: AlignmentTarget): Promise<AlignmentFile | null> {
  try {
    const res = await fetch(overrideUrl(target), {
      method: 'DELETE',
      headers: { 'If-Match': target.baseSha256 },
    })
    if (!res.ok) return null
    const data = (await res.json()) as { alignment?: AlignmentFile | null }
    return data.alignment ?? null
  } catch {
    return null
  }
}
