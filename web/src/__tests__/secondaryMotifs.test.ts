import { describe, expect, it } from 'vitest'
import { motifDirectorCues, motifScoreLayer } from '../plugins/motifs/motifAnnotations'
import type { MeterSpec, MotifDef } from '../core/types'
import {
  applyPersistentMotifPaint,
  createEmptyMotifPaintedState,
  type MotifPaintIndex,
} from '../plugins/score-verovio/motifNoteBindings'

const meter: MeterSpec = { numerator: 4, denominator: 4, totalMeasures: 8 }

function motif(id: string, tier: MotifDef['tier'], color: string): MotifDef {
  return {
    id,
    code: id,
    ...(tier ? { tier } : {}),
    name: id,
    color,
    description: id,
    occurrences: [
      {
        id: `${id}-1`,
        start: { m: 1 },
        end: { m: 2 },
        tickStart: 0,
        tickEnd: 1920,
        staves: ['P1'],
        target: { families: ['woodwinds'] },
      },
    ],
  }
}

describe('secondary (local) motifs', () => {
  const motifs = [motif('M1', undefined, '#2b7a9b'), motif('L1', 'secondary', '#36766f')]

  it('ink noteheads only and never become director cues', () => {
    const layer = motifScoreLayer(motifs, undefined, null)
    expect(layer.spans.map((s) => s.headOnly ?? false)).toEqual([false, true])
    expect(motifDirectorCues(motifs, undefined, meter).cues.map((c) => c.id)).toEqual(['M1:M1-1'])
  })

  it('paint a head-only class and keep shared chord geometry neutral', () => {
    const ns = 'http://www.w3.org/2000/svg'
    const chord = document.createElementNS(ns, 'g') as SVGGElement
    const a = document.createElementNS(ns, 'g') as SVGGElement
    const b = document.createElementNS(ns, 'g') as SVGGElement
    const index: MotifPaintIndex = {
      noteMap: new Map([['a', a], ['b', b]]),
      noteToChord: new Map([['a', chord], ['b', chord]]),
      chordToNoteIds: new Map([[chord, ['a', 'b']]]),
      noteToBeam: new Map(),
      beamToNoteIds: new Map(),
      noteToVoice: new Map(),
    }
    const ink = { color: '#36766f', headOnly: true }
    applyPersistentMotifPaint(new Map([['a', ink], ['b', ink]]), createEmptyMotifPaintedState(), index)
    expect(a.classList.contains('fm-note-head-motif')).toBe(true)
    expect(a.classList.contains('fm-note-motif')).toBe(false)
    expect(chord.classList.contains('fm-chord-motif')).toBe(false)
  })
})
