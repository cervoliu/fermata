import { describe, expect, it } from 'vitest'
import type { MotifDef } from '../core/types'
import { buildTextureStaves } from '../plugins/texture/textureData'
import { buildTextureLayers, type TimedStaff } from '../plugins/texture/textureLayers'

const meter = { numerator: 4, denominator: 4, totalMeasures: 1 }

describe('texture staves', () => {
  it('reads concert pitch, chords, staves and unpitched parts from the full score', () => {
    const xml = `<score-partwise><part-list>
      <score-part id="P1"><part-name>Clarinet in B♭</part-name></score-part>
      <score-part id="P2"><part-name>Harp</part-name></score-part>
      <score-part id="P3"><part-name>Triangle</part-name></score-part>
    </part-list>
    <part id="P1"><measure number="1">
      <attributes><divisions>1</divisions><transpose><diatonic>-1</diatonic><chromatic>-2</chromatic></transpose></attributes>
      <note><pitch><step>D</step><octave>5</octave></pitch><duration>2</duration></note>
      <note><chord/><pitch><step>F</step><octave>5</octave></pitch><duration>2</duration></note>
      <note><rest/><duration>2</duration></note>
    </measure></part>
    <part id="P2"><measure number="1">
      <attributes><divisions>1</divisions><staves>2</staves></attributes>
      <note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration><staff>1</staff></note>
      <backup><duration>4</duration></backup>
      <note><pitch><step>C</step><octave>2</octave></pitch><duration>4</duration><staff>2</staff></note>
    </measure></part>
    <part id="P3"><measure number="1">
      <attributes><divisions>1</divisions></attributes>
      <note><unpitched><display-step>E</display-step><display-octave>4</display-octave></unpitched><duration>4</duration></note>
    </measure></part>
    </score-partwise>`
    const staves = buildTextureStaves(xml, meter)
    expect(staves.map((s) => s.ref)).toEqual(['P1', 'P2#1', 'P2#2', 'P3'])
    // Written D5 + F5 on a B♭ clarinet sound C5 + E♭5, both at the chord's onset
    expect(staves[0].notes).toEqual([[0, 960, 72, 0], [0, 960, 75, 0]])
    expect(staves[2].notes).toEqual([[0, 1920, 36, 0]])
    expect(staves[3]).toMatchObject({ unpitched: true, notes: [[0, 1920, -1, 0]] })
  })
})

function staff(ref: string, notes: Array<[number, number, number]>, unpitched = false): TimedStaff {
  return { ref, part: ref.split('#')[0], unpitched, notes: notes.map(([a, b, m]) => [a, b, m, 0] as const) }
}
const line = (base: number) => [0, 0.5, 1, 1.5].map((s, i) => [s, s + 0.5, base + [0, 2, 4, 5][i]] as [number, number, number])

describe('texture layers', () => {
  const motif = { id: 'M1', code: 'M1', name: 'Theme', color: '#2b7a9b', description: '', occurrences: [] } as MotifDef
  const staves = [
    staff('P1', line(72)), // the motif
    staff('P2', line(60)), // doubles it an octave lower
    staff('P3', [[0, 2, 64], [0, 2, 67]]), // held chord
    staff('P4', [[0, 1, 36], [1, 2, 43]]), // bass
    staff('P5', [[0, 2, 48]]), // bass pedal an octave up
    staff('P6', [[0.5, 0.5, -1]], true),
  ]

  it('groups the motif with its doubling, then accompaniment, bass and percussion', () => {
    const layers = buildTextureLayers(staves, [{ motif, staves: ['P1'], s0: 0, s1: 2 }], 0.1)
    expect(layers.map((l) => l.kind)).toEqual(['motif', 'accomp', 'bass', 'perc'])
    expect(layers[0]).toMatchObject({ staves: ['P1'], joined: [{ ref: 'P2', doubling: true }] })
    expect(layers[1].staves).toEqual(['P3'])
    expect(layers[2].staves).toEqual(['P4', 'P5'])
    expect(layers[3].staves).toEqual(['P6'])
  })

  it('has no motif layer once the motif has ended', () => {
    const layers = buildTextureLayers(staves, [{ motif, staves: ['P1'], s0: 0, s1: 0.05 }], 0.1)
    expect(layers.some((l) => l.kind === 'motif')).toBe(false)
  })
})
