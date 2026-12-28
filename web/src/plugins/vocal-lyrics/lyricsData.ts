import { barBeatToTick, measureEndTick } from '../../core/tickMapper'
import type { LyricLine, MeterSpec, MovementBundle, PluginDataSpec } from '../../core/types'
import { nonEmpty, pluginData } from '../pluginData'

export const LYRICS_PLUGIN_ID = 'vocal-lyrics'

interface RawLyricsFile {
  lines: Array<{ id: string; mStart: number; mEnd: number; voice: string; original: string; translation: string }>
}

type LyricsOverlay = Record<string, { voice?: string; translation?: string }>

const EMPTY: readonly LyricLine[] = []

export function getLyrics(bundle: MovementBundle): readonly LyricLine[] {
  return pluginData(bundle, LYRICS_PLUGIN_ID, EMPTY)
}

function compileLyrics(raw: RawLyricsFile, meter: MeterSpec): LyricLine[] {
  return raw.lines.map((line) => ({
    ...line,
    tickStart: barBeatToTick(line.mStart, 1, meter),
    tickEnd: measureEndTick(line.mEnd, meter),
  }))
}

export const lyricsDataSpec: PluginDataSpec = {
  key: 'lyrics',
  load: (raw, meter) => (raw ? compileLyrics(raw as RawLyricsFile, meter) : EMPTY),
  localize: (data, overlay) => {
    const ov = overlay as LyricsOverlay
    return (data as readonly LyricLine[]).map((l) => {
      const lo = ov[l.id]
      return { ...l, voice: nonEmpty(lo?.voice, l.voice), translation: nonEmpty(lo?.translation, l.translation) }
    })
  },
}
