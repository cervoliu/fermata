import { classifyPartFamily } from '../../core/partFamilies'
import { barBeatToTick } from '../../core/tickMapper'
import {
  TICKS_PER_QUARTER,
  type InstrumentId,
  type MeterSpec,
  type MovementBundle,
  type OrchestralFamilyId,
  type StaffRef,
} from '../../core/types'
import { pluginData } from '../pluginData'
import { classifyInstrumentId, INSTRUMENT_TO_FAMILY } from '../score-verovio/timemapIndex'

export const ORCHESTRA_PLUGIN_ID = 'orchestra-strip'

/** One row of the orchestra strip: an instrument (all its parts/desks) or a single percussion part. */
export interface OrchestraRow {
  readonly key: string
  /** Set for orchestral instruments; percussion parts keep their own `name`. */
  readonly instrument: InstrumentId | null
  readonly name: string
  readonly family: OrchestralFamilyId
  readonly unpitched: boolean
  readonly staves: readonly StaffRef[]
  /** Sounding spans `[tickStart, tickEnd)` in score ticks; consecutive notes merged. */
  readonly spans: readonly (readonly [number, number])[]
  /** Unpitched strokes (score-tick onsets). */
  readonly hits: readonly number[]
}

const EMPTY: readonly OrchestraRow[] = []
/** Notes closer than a 32nd read as one sounding line. */
const MERGE_GAP_TICKS = TICKS_PER_QUARTER / 8

export function getOrchestraRows(bundle: MovementBundle): readonly OrchestraRow[] {
  return pluginData(bundle, ORCHESTRA_PLUGIN_ID, EMPTY)
}

function kids(el: Element, name: string): Element[] {
  return Array.from(el.children).filter((c) => c.localName === name)
}
function kid(el: Element, name: string): Element | undefined {
  return Array.from(el.children).find((c) => c.localName === name)
}
function num(el: Element | undefined, name: string): number | null {
  const v = el ? kid(el, name)?.textContent?.trim() : undefined
  return v ? Number(v) : null
}

/** Rows in score order from the canonical full score. */
export function buildOrchestraRows(fullScoreXml: string, meter: MeterSpec): OrchestraRow[] {
  const doc = new DOMParser().parseFromString(fullScoreXml, 'application/xml')
  const names = new Map<string, string>()
  for (const sp of Array.from(doc.getElementsByTagName('score-part'))) {
    names.set(sp.getAttribute('id') ?? '', kid(sp, 'part-name')?.textContent?.trim() ?? '')
  }

  const rows: Array<{
    key: string
    instrument: InstrumentId | null
    name: string
    family: OrchestralFamilyId
    unpitched: boolean
    staves: StaffRef[]
    notes: Array<[number, number]>
    hits: number[]
  }> = []

  for (const part of Array.from(doc.getElementsByTagName('part'))) {
    const pid = part.getAttribute('id') ?? ''
    const name = (names.get(pid) ?? pid).replace(/\.$/, '')
    const instrument = classifyInstrumentId(name)
    const family = instrument ? INSTRUMENT_TO_FAMILY[instrument] : classifyPartFamily(name).id
    const ownRow = family === 'percussion' && instrument !== 'timpani'
    const key = ownRow || !instrument ? `part:${pid}` : instrument
    let row = rows.find((r) => r.key === key)
    if (!row) {
      row = { key, instrument: ownRow ? null : instrument, name, family, unpitched: false, staves: [], notes: [], hits: [] }
      rows.push(row)
    }

    let divisions = 1
    let staffCount = 1
    for (const measure of kids(part, 'measure')) {
      const attrs = kid(measure, 'attributes')
      divisions = num(attrs, 'divisions') ?? divisions
      staffCount = num(attrs, 'staves') ?? staffCount
      const m = Number(measure.getAttribute('number'))
      if (!Number.isFinite(m)) continue
      const measureStart = barBeatToTick(m, 1, meter)
      const toTicks = (d: number) => Math.round((d * TICKS_PER_QUARTER) / divisions)
      let pos = 0
      for (const el of Array.from(measure.children)) {
        const dur = num(el, 'duration') ?? 0
        if (el.localName === 'backup') pos -= dur
        else if (el.localName === 'forward') pos += dur
        else if (el.localName === 'note') {
          if (kid(el, 'chord') || kid(el, 'grace')) continue
          if (!kid(el, 'rest') && dur > 0) {
            const start = measureStart + toTicks(pos)
            if (kid(el, 'unpitched')) {
              row.unpitched = true
              row.hits.push(start)
            } else {
              row.notes.push([start, start + toTicks(dur)])
            }
          }
          pos += dur
        }
      }
    }
    for (let k = 1; k <= staffCount; k++) {
      const ref = staffCount > 1 ? `${pid}#${k}` : pid
      if (!row.staves.includes(ref)) row.staves.push(ref)
    }
  }

  return rows.map(({ notes, hits, ...r }) => {
    notes.sort((a, b) => a[0] - b[0])
    const spans: Array<[number, number]> = []
    for (const [s, e] of notes) {
      const last = spans[spans.length - 1]
      if (last && s <= last[1] + MERGE_GAP_TICKS) last[1] = Math.max(last[1], e)
      else spans.push([s, e])
    }
    return { ...r, spans, hits: [...new Set(hits)].sort((a, b) => a - b) }
  })
}
