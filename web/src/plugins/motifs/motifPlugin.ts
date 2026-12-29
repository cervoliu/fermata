import type { FermataPlugin } from '../../core/types'
import { motifDirectorCues, motifScoreLayer } from './motifAnnotations'
import { findMotifDoublings } from './motifDoublings'
import { getMotifData, motifDataSpec, MOTIFS_PLUGIN_ID, type MotifData } from './motifData'
import { buildStaffNotes } from './staffNotes'
import { MotifSettings } from './MotifSettings'
import { MotifLegend } from './MotifLegend'

export const motifPlugin: FermataPlugin = {
  id: MOTIFS_PLUGIN_ID,
  name: 'Motif Annotations',
  data: motifDataSpec,
  scoreData: (xml, meter, data) => {
    const d = (data as MotifData | undefined) ?? { motifs: [] }
    return d.motifs.length > 0 ? { ...d, doublings: findMotifDoublings(d.motifs, buildStaffNotes(xml, meter), meter) } : d
  },
  active: (bundle) => getMotifData(bundle).motifs.length > 0,
  views: { masthead: MotifLegend, settings: MotifSettings },
  scoreLayer: (bundle, ui) => {
    const { motifs, staffRosterHash, doublings } = getMotifData(bundle)
    return ui.showMotifOverlay && motifs.length > 0
      ? motifScoreLayer(motifs, staffRosterHash, ui.activeMotifId, doublings)
      : null
  },
  directorCues: (bundle) => {
    const { motifs, staffRosterHash } = getMotifData(bundle)
    return motifs.length > 0 ? motifDirectorCues(motifs, staffRosterHash, bundle.meter) : null
  },
}
