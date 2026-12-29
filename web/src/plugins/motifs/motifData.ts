import { resolveScoreAnchor } from '../../core/tickMapper'
import type {
  MeterSpec,
  MotifDef,
  MotifRole,
  MovementBundle,
  PluginDataSpec,
  ScoreAnchor,
  SemanticTarget,
} from '../../core/types'
import { nonEmpty, pluginData } from '../pluginData'
import type { MotifDoubling } from './motifDoublings'

export const MOTIFS_PLUGIN_ID = 'motifs'

export interface MotifData {
  readonly motifs: readonly MotifDef[]
  /** Staves doubling a statement, found in the full score when the movement loads. */
  readonly doublings?: readonly MotifDoubling[]
  /** 16-hex structural fingerprint of the full-score roster the motif `staves` were written against. */
  readonly staffRosterHash?: string
}

interface RawMotifsFile {
  staffRosterHash?: string
  motifs: Array<{
    id: string
    code: string
    tier?: 'primary' | 'secondary'
    name: string
    color: string
    description: string
    prototypeId?: string
    occurrences: Array<{
      id: string
      start: ScoreAnchor
      end: ScoreAnchor
      staves?: string[]
      voices?: Record<string, string[]>
      target: SemanticTarget
      role?: MotifRole
      note?: string
    }>
  }>
}

type MotifsOverlay = Record<
  string,
  { name?: string; description?: string; occurrences?: Record<string, { note?: string }> }
>

const EMPTY: MotifData = { motifs: [] }

export function getMotifData(bundle: MovementBundle): MotifData {
  return pluginData(bundle, MOTIFS_PLUGIN_ID, EMPTY)
}

function compileMotifs(raw: RawMotifsFile, meter: MeterSpec): MotifData {
  const motifs = raw.motifs.map((motif) => ({
    ...motif,
    occurrences: motif.occurrences.map((occ) => {
      const tickStart = resolveScoreAnchor(occ.start, meter, 'start')
      const tickEnd = resolveScoreAnchor(occ.end, meter, 'end')
      if (tickEnd <= tickStart) {
        throw new Error(
          `Invalid motif span for ${motif.id}/${occ.id}: half-open end (${tickEnd}) must be strictly after start (${tickStart})`
        )
      }
      return {
        ...occ,
        ...(occ.staves ? { staves: [...occ.staves] } : {}),
        ...(occ.voices
          ? { voices: Object.fromEntries(Object.entries(occ.voices).map(([k, v]) => [k, [...v]])) }
          : {}),
        tickStart,
        tickEnd,
      }
    }),
  }))
  return typeof raw.staffRosterHash === 'string' && /^[0-9a-f]{16}$/.test(raw.staffRosterHash)
    ? { motifs, staffRosterHash: raw.staffRosterHash }
    : { motifs }
}

export const motifDataSpec: PluginDataSpec = {
  key: 'motifs',
  load: (raw, meter) => (raw ? compileMotifs(raw as RawMotifsFile, meter) : EMPTY),
  localize: (data, overlay) => {
    const d = data as MotifData
    const ov = overlay as MotifsOverlay
    return {
      ...d,
      motifs: d.motifs.map((m) => {
        const mo = ov[m.id]
        return {
          ...m,
          name: nonEmpty(mo?.name, m.name),
          description: nonEmpty(mo?.description, m.description),
          occurrences: m.occurrences.map((occ) => ({
            ...occ,
            note:
              occ.id && mo?.occurrences?.[occ.id]?.note
                ? nonEmpty(mo.occurrences[occ.id].note, occ.note ?? '')
                : occ.note,
          })),
        }
      }),
    }
  },
}
