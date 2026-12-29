import { barBeatToTick } from '../../core/tickMapper'
import { TICKS_PER_QUARTER, type MeterSpec, type MovementBundle, type ScoreMargin, type ScoreMarginMark } from '../../core/types'
import { pluginData } from '../pluginData'

export const PERCUSSION_PLUGIN_ID = 'percussion'

const EMPTY: ScoreMargin = { marks: [] }

export function getPercussionMargin(bundle: MovementBundle): ScoreMargin {
  return pluginData(bundle, PERCUSSION_PLUGIN_ID, EMPTY)
}

/** Unicode percussion noteheads (Musical Symbols block), by MusicXML `<notehead>` value. */
const NOTEHEAD: Record<string, string> = {
  normal: '\u{1D158}',
  x: '\u{1D143}',
  cross: '\u{1D144}',
  'circle-x': '\u{1D145}',
  triangle: '\u{1D149}',
  diamond: '\u{1D150}',
  square: '\u{1D147}',
}
/** Without an explicit `<notehead>`, the usual engraving for the instrument. */
const NOTEHEAD_BY_NAME: ReadonlyArray<readonly [RegExp, string]> = [
  [/triang/i, 'triangle'],
  [/cymbal|becken|piatti|tam-?\s*tam|\bgong\b|hi-?hat/i, 'x'],
]
const DYNAMIC_LETTER: Record<string, string> = {
  p: '\u{1D18F}',
  m: '\u{1D190}',
  f: '\u{1D191}',
  s: '\u{1D18D}',
  z: '\u{1D18E}',
  r: '\u{1D18C}',
}

function kid(el: Element, name: string): Element | undefined {
  return Array.from(el.children).find((c) => c.localName === name)
}
function num(el: Element | undefined, name: string): number | null {
  const v = el ? kid(el, name)?.textContent?.trim() : undefined
  return v ? Number(v) : null
}
function dynamicIn(el: Element | undefined): string | null {
  const dyn = el ? Array.from(el.getElementsByTagName('dynamics'))[0] : undefined
  const tag = dyn?.firstElementChild?.localName
  return tag && tag !== 'other-dynamics' ? tag : null
}

/**
 * Every stroke of the unpitched percussion parts as a margin mark: the score's own notehead and,
 * where the part's dynamic changes, that dynamic.
 */
export function buildPercussionMargin(fullScoreXml: string, meter: MeterSpec): ScoreMargin {
  const doc = new DOMParser().parseFromString(fullScoreXml, 'application/xml')
  const names = new Map<string, string>()
  for (const sp of Array.from(doc.getElementsByTagName('score-part'))) {
    names.set(sp.getAttribute('id') ?? '', kid(sp, 'part-name')?.textContent?.trim().replace(/\.$/, '') ?? '')
  }
  const marks: ScoreMarginMark[] = []
  for (const part of Array.from(doc.getElementsByTagName('part'))) {
    const notes = Array.from(part.getElementsByTagName('note')).filter((n) => !kid(n, 'rest'))
    if (notes.length === 0 || notes.some((n) => !kid(n, 'unpitched'))) continue
    const label = names.get(part.getAttribute('id') ?? '') ?? ''
    const defaultHead = NOTEHEAD_BY_NAME.find(([re]) => re.test(label))?.[1] ?? 'normal'
    let divisions = 1
    let dynamic: string | null = null
    let shownDynamic: string | null = null
    for (const measure of Array.from(part.children).filter((c) => c.localName === 'measure')) {
      const m = Number(measure.getAttribute('number'))
      if (!Number.isFinite(m)) continue
      const measureStart = barBeatToTick(m, 1, meter)
      const toTicks = (d: number) => Math.round((d * TICKS_PER_QUARTER) / divisions)
      let pos = 0
      for (const el of Array.from(measure.children)) {
        const dur = num(el, 'duration') ?? 0
        if (el.localName === 'attributes') divisions = num(el, 'divisions') ?? divisions
        else if (el.localName === 'direction') dynamic = dynamicIn(el) ?? dynamic
        else if (el.localName === 'backup') pos -= dur
        else if (el.localName === 'forward') pos += dur
        else if (el.localName === 'note') {
          if (kid(el, 'grace')) continue
          if (kid(el, 'chord')) continue
          dynamic = dynamicIn(kid(el, 'notations')) ?? dynamic
          const tied = Array.from(el.children).some((c) => c.localName === 'tie' && c.getAttribute('type') === 'stop')
          if (!kid(el, 'rest') && !tied && dur > 0) {
            const head = kid(el, 'notehead')?.textContent?.trim() ?? defaultHead
            const showDynamic = dynamic !== null && dynamic !== shownDynamic
            if (showDynamic) shownDynamic = dynamic
            marks.push({
              tickStart: measureStart + toTicks(pos),
              tickEnd: measureStart + toTicks(pos + dur),
              glyph: NOTEHEAD[head] ?? NOTEHEAD.normal,
              ...(showDynamic ? { suffix: [...(dynamic as string)].map((c) => DYNAMIC_LETTER[c] ?? '').join('') } : {}),
              label,
            })
          }
          pos += dur
        }
      }
    }
  }
  marks.sort((a, b) => a.tickStart - b.tickStart || a.label.localeCompare(b.label))
  return { marks }
}
