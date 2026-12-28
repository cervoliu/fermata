import { barBeatToTick, measureEndTick } from '../../core/tickMapper'
import type { CommentaryEntry, MeterSpec, MovementBundle, PluginDataSpec, SemanticTarget } from '../../core/types'
import { nonEmpty, pluginData } from '../pluginData'

export const COMMENTARY_PLUGIN_ID = 'multi-level-commentary'

interface RawCommentaryFile {
  entries: Array<{
    id: string
    mStart: number
    mEnd: number
    sectionId: string
    focus: SemanticTarget
    motifIds: string[]
    beginner: { title: string; body: string }
    advanced: { title: string; body: string; refs?: string[] }
  }>
}

type CommentaryOverlay = Record<
  string,
  {
    beginner?: { title?: string; body?: string }
    advanced?: { title?: string; body?: string; refs?: string[] }
  }
>

const EMPTY: readonly CommentaryEntry[] = []

export function getCommentary(bundle: MovementBundle): readonly CommentaryEntry[] {
  return pluginData(bundle, COMMENTARY_PLUGIN_ID, EMPTY)
}

function compileCommentary(raw: RawCommentaryFile, meter: MeterSpec): CommentaryEntry[] {
  return raw.entries.map((entry) => ({
    ...entry,
    tickStart: barBeatToTick(entry.mStart, 1, meter),
    tickEnd: measureEndTick(entry.mEnd, meter),
  }))
}

export const commentaryDataSpec: PluginDataSpec = {
  key: 'commentary',
  load: (raw, meter) => (raw ? compileCommentary(raw as RawCommentaryFile, meter) : EMPTY),
  localize: (data, overlay) => {
    const ov = overlay as CommentaryOverlay
    return (data as readonly CommentaryEntry[]).map((c) => {
      const co = ov[c.id]
      return {
        ...c,
        beginner: {
          title: nonEmpty(co?.beginner?.title, c.beginner.title),
          body: nonEmpty(co?.beginner?.body, c.beginner.body),
        },
        advanced: {
          title: nonEmpty(co?.advanced?.title, c.advanced.title),
          body: nonEmpty(co?.advanced?.body, c.advanced.body),
          refs:
            Array.isArray(co?.advanced?.refs) && co.advanced.refs.length > 0 ? co.advanced.refs : c.advanced.refs,
        },
      }
    })
  },
}
