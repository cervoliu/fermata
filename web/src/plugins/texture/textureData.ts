import { barBeatToTick } from '../../core/tickMapper'
import { TICKS_PER_QUARTER, type MeterSpec, type MovementBundle, type StaffRef } from '../../core/types'
import { pluginData } from '../pluginData'

export const TEXTURE_PLUGIN_ID = 'texture'

/** `[tickStart, tickEnd, concertMidi | -1 (unpitched), tiedFromPrevious ? 1 : 0]` in score ticks. */
export type TextureNote = readonly [number, number, number, number]

/** One physical staff of the full score with its sounding notes, in score order. */
export interface TextureStaff {
  readonly ref: StaffRef
  /** The part's `part-name` (shared by every staff of the part). */
  readonly partName: string
  readonly unpitched: boolean
  readonly notes: readonly TextureNote[]
}

const EMPTY: readonly TextureStaff[] = []

export function getTextureStaves(bundle: MovementBundle): readonly TextureStaff[] {
  return pluginData(bundle, TEXTURE_PLUGIN_ID, EMPTY)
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

const STEP: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }

/** Every staff's notes at concert pitch from the canonical full score (grace notes skipped). */
export function buildTextureStaves(fullScoreXml: string, meter: MeterSpec): TextureStaff[] {
  const doc = new DOMParser().parseFromString(fullScoreXml, 'application/xml')
  const names = new Map<string, string>()
  for (const sp of Array.from(doc.getElementsByTagName('score-part'))) {
    names.set(sp.getAttribute('id') ?? '', kid(sp, 'part-name')?.textContent?.trim() ?? '')
  }

  const out: TextureStaff[] = []
  for (const part of Array.from(doc.getElementsByTagName('part'))) {
    const pid = part.getAttribute('id') ?? ''
    const partName = (names.get(pid) ?? pid).replace(/\.$/, '')
    const byStaff = new Map<number, Array<[number, number, number, number]>>()
    let staffCount = 1
    let divisions = 1
    let transpose = 0
    for (const measure of kids(part, 'measure')) {
      const m = Number(measure.getAttribute('number'))
      if (!Number.isFinite(m)) continue
      const measureStart = barBeatToTick(m, 1, meter)
      let pos = 0
      let chordAt = 0
      for (const el of Array.from(measure.children)) {
        if (el.localName === 'attributes') {
          divisions = num(el, 'divisions') ?? divisions
          staffCount = num(el, 'staves') ?? staffCount
          const tr = kid(el, 'transpose')
          if (tr) transpose = (num(tr, 'chromatic') ?? 0) + 12 * (num(tr, 'octave-change') ?? 0)
          continue
        }
        const dur = num(el, 'duration') ?? 0
        if (el.localName === 'backup') pos -= dur
        else if (el.localName === 'forward') pos += dur
        else if (el.localName === 'note') {
          if (kid(el, 'grace')) continue
          const isChord = Boolean(kid(el, 'chord'))
          const at = isChord ? chordAt : pos
          if (!kid(el, 'rest') && dur > 0) {
            const pitch = kid(el, 'pitch')
            const midi = pitch
              ? 12 * ((num(pitch, 'octave') ?? 4) + 1) +
                (STEP[kid(pitch, 'step')?.textContent?.trim() ?? 'C'] ?? 0) +
                Math.round(num(pitch, 'alter') ?? 0) +
                transpose
              : -1
            const tied = kids(el, 'tie').some((t) => t.getAttribute('type') === 'stop') ? 1 : 0
            const staff = num(el, 'staff') ?? 1
            const start = measureStart + Math.round((at * TICKS_PER_QUARTER) / divisions)
            const end = measureStart + Math.round(((at + dur) * TICKS_PER_QUARTER) / divisions)
            let list = byStaff.get(staff)
            if (!list) byStaff.set(staff, (list = []))
            list.push([start, end, midi, tied])
          }
          if (!isChord) {
            chordAt = pos
            pos += dur
          }
        }
      }
    }
    for (let k = 1; k <= staffCount; k++) {
      const notes = (byStaff.get(k) ?? []).sort((a, b) => a[0] - b[0] || a[2] - b[2])
      out.push({
        ref: staffCount > 1 ? `${pid}#${k}` : pid,
        partName,
        unpitched: notes.length > 0 && notes.every((n) => n[2] < 0),
        notes,
      })
    }
  }
  return out
}
