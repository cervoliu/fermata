import { describe, expect, it } from 'vitest'
import type { MotifDef } from '../core/types'
import { motifScoreLayer } from '../plugins/motifs/motifAnnotations'
import { findMotifDoublings } from '../plugins/motifs/motifDoublings'
import { buildStaffNotes } from '../plugins/motifs/staffNotes'

const meter = { numerator: 4, denominator: 4, totalMeasures: 2 }
const n = (step: string, octave: number, extra = '') =>
  `<note><pitch><step>${step}</step><octave>${octave}</octave></pitch><duration>1</duration>${extra}</note>`
const line = (octave: number) => n('C', octave) + n('D', octave) + n('E', octave) + n('F', octave)
const part = (id: string, bars: string[]) =>
  `<part id="${id}">${bars.map((b, i) => `<measure number="${i + 1}">${i === 0 ? '<attributes><divisions>1</divisions></attributes>' : ''}${b}</measure>`).join('')}</part>`
const rest = (d: number) => `<note><rest/><duration>${d}</duration></note>`

describe('motif doublings', () => {
  const xml = `<score-partwise><part-list>
    <score-part id="P1"><part-name>Violin 1</part-name></score-part>
    <score-part id="P2"><part-name>Flute</part-name></score-part>
    <score-part id="P3"><part-name>Viola</part-name></score-part>
  </part-list>
  ${part('P1', [line(5), line(5)])}
  ${part('P2', [rest(2) + n('E', 6) + n('F', 6), line(6)])}
  ${part('P3', [n('G', 3, '') + n('G', 3) + n('G', 3) + n('G', 3), n('G', 3) + n('G', 3) + n('G', 3) + n('G', 3)])}
  </score-partwise>`
  const motif: MotifDef = {
    id: 'L1', code: 'L1', tier: 'secondary', name: 'Line', color: '#626b99', description: '',
    occurrences: [{ id: 'L1-1', start: { m: 1 }, end: { m: 3 }, tickStart: 0, tickEnd: 3840, staves: ['P1'], target: { families: ['strings_high'] } }],
  }

  it('finds the octave doubling from the note where it joins mid-bar, and ignores accompaniment', () => {
    const d = findMotifDoublings([motif], buildStaffNotes(xml, meter), meter)
    expect(d).toEqual([{ motifId: 'L1', staff: 'P2', tickStart: 960, tickEnd: 3840 }])
  })

  it('inks doublings after the authored statement, in the same colour and notation', () => {
    const d = findMotifDoublings([motif], buildStaffNotes(xml, meter), meter)
    const layer = motifScoreLayer([motif], undefined, null, d)
    expect(layer.spans.map((s) => [s.staves, s.color, s.headOnly])).toEqual([
      [['P1'], '#626b99', true],
      [['P2'], '#626b99', true],
    ])
  })
})
