import type { FermataPlugin } from '../../core/types'
import { motifDirectorCues, motifScoreLayer } from './motifAnnotations'
import { getMotifData, motifDataSpec, MOTIFS_PLUGIN_ID } from './motifData'
import { MotifLegend } from './MotifLegend'
import { MotifSettings } from './MotifSettings'
import { MotifTracker } from './MotifTracker'

export const motifPlugin: FermataPlugin = {
  id: MOTIFS_PLUGIN_ID,
  name: 'Motif Annotations',
  data: motifDataSpec,
  active: (bundle) => getMotifData(bundle).motifs.length > 0,
  views: { masthead: MotifLegend, 'side-left': MotifTracker, settings: MotifSettings },
  captureViews: () => ['motif-tracker'],
  scoreLayer: (bundle, ui) => {
    const { motifs, staffRosterHash } = getMotifData(bundle)
    return ui.showMotifOverlay && motifs.length > 0 ? motifScoreLayer(motifs, staffRosterHash, ui.activeMotifId) : null
  },
  directorCues: (bundle) => {
    const { motifs, staffRosterHash } = getMotifData(bundle)
    return motifs.length > 0 ? motifDirectorCues(motifs, staffRosterHash, bundle.meter) : null
  },
}
