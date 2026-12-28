import type { MeterSpec, MotifDef } from '../../core/types'
import { motifDirectorCues } from '../../plugins/motifs/motifAnnotations'

/** Turn the motif fields older fixtures pass to `buildOccurrencePassageModel` into plugin director cues. */
export function withMotifCues<T extends { meter: MeterSpec; motifs?: readonly MotifDef[]; motifStaffRosterHash?: string }>(
  input: T
): Omit<T, 'motifs' | 'motifStaffRosterHash'> & { cueSets: ReturnType<typeof motifDirectorCues>[] } {
  const { motifs, motifStaffRosterHash, ...rest } = input
  return {
    ...rest,
    cueSets: motifs && motifs.length > 0 ? [motifDirectorCues(motifs, motifStaffRosterHash, input.meter)] : [],
  }
}
