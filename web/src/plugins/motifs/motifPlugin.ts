import { barBeatToTick } from '../../core/tickMapper'
import type {
  DirectorCueSet,
  FermataPlugin,
  MeterSpec,
  MotifDef,
  ScoreAnnotationLayer,
} from '../../core/types'

const layerCache = new WeakMap<readonly MotifDef[], Map<string, ScoreAnnotationLayer>>()
const cueCache = new WeakMap<readonly MotifDef[], DirectorCueSet>()

/** Note-level motif ink. With `activeMotifId`, only that motif is painted. */
export function motifScoreLayer(
  motifs: readonly MotifDef[],
  rosterHash: string | undefined,
  activeMotifId: string | null
): ScoreAnnotationLayer {
  let byKey = layerCache.get(motifs)
  if (!byKey) layerCache.set(motifs, (byKey = new Map()))
  const key = `${rosterHash ?? ''}|${activeMotifId ?? ''}`
  let layer = byKey.get(key)
  if (!layer) {
    layer = {
      ...(rosterHash ? { rosterHash } : {}),
      spans: motifs
        .filter((m) => !activeMotifId || m.id === activeMotifId)
        .flatMap((m) =>
          m.occurrences.map((occ) => ({
            tickStart: occ.tickStart,
            tickEnd: occ.tickEnd,
            ...(occ.staves ? { staves: occ.staves } : {}),
            ...(occ.voices ? { voices: occ.voices } : {}),
            target: occ.target,
            color: m.color,
          }))
        ),
    }
    byKey.set(key, layer)
  }
  return layer
}

/** Every motif occurrence is a director cue; statements that carry the piece weigh more (ADR-2). */
export function motifDirectorCues(
  motifs: readonly MotifDef[],
  rosterHash: string | undefined,
  meter: MeterSpec
): DirectorCueSet {
  let set = cueCache.get(motifs)
  if (!set || set.rosterHash !== rosterHash) {
    set = {
      ...(rosterHash ? { rosterHash } : {}),
      cues: motifs.flatMap((m) =>
        m.occurrences.map((occ) => ({
          id: `${m.id}:${occ.id}`,
          tickStart: Number.isFinite(occ.tickStart)
            ? occ.tickStart
            : barBeatToTick(occ.start.m, occ.start.beat ?? 1, meter),
          tickEnd: Number.isFinite(occ.tickEnd) ? occ.tickEnd : barBeatToTick(occ.end.m, occ.end.beat ?? 1, meter),
          ...(occ.staves ? { staves: occ.staves } : {}),
          target: occ.target,
          weight: occ.role === 'exposition' || occ.role === 'climax' || occ.role === 'reminiscence' ? 1.0 : 0.75,
        }))
      ),
    }
    cueCache.set(motifs, set)
  }
  return set
}

export const motifPlugin: FermataPlugin = {
  id: 'motifs',
  name: 'Motif Annotations',
  views: {},
  scoreLayer: (bundle, ui) =>
    ui.showMotifOverlay && bundle.motifs.length > 0
      ? motifScoreLayer(bundle.motifs, bundle.motifStaffRosterHash, ui.activeMotifId)
      : null,
  directorCues: (bundle) =>
    bundle.motifs.length > 0 ? motifDirectorCues(bundle.motifs, bundle.motifStaffRosterHash, bundle.meter) : null,
}
