import { expect, it } from 'vitest'
import { buildOrchestraRows } from '../plugins/orchestra-strip/orchestraData'

const meter = { numerator: 4, denominator: 4, totalMeasures: 1 }
const part = (id: string, body: string) =>
  `<part id="${id}"><measure number="1"><attributes><divisions>1</divisions></attributes>${body}</measure></part>`
const pitched = (dur: number) => `<note><pitch><step>C</step><octave>5</octave></pitch><duration>${dur}</duration></note>`
const rest = (dur: number) => `<note><rest/><duration>${dur}</duration></note>`
const stroke = (dur: number) => `<note><unpitched><display-step>C</display-step><display-octave>5</display-octave></unpitched><duration>${dur}</duration></note>`
const xml = `<score-partwise><part-list>
  <score-part id="P1"><part-name>Flute 1–2</part-name></score-part>
  <score-part id="P2"><part-name>Flute 3</part-name></score-part>
  <score-part id="P3"><part-name>Triangle</part-name></score-part>
  <score-part id="P4"><part-name>Bass Drum</part-name></score-part>
</part-list>
${part('P1', pitched(1) + pitched(1) + rest(2))}
${part('P2', rest(2) + pitched(2))}
${part('P3', stroke(1) + rest(1) + stroke(2))}
${part('P4', rest(4))}
</score-partwise>`

it('merges desks of one instrument, keeps percussion parts apart and records strokes', () => {
  const rows = buildOrchestraRows(xml, meter)
  expect(rows.map((r) => r.key)).toEqual(['flute', 'part:P3', 'part:P4'])
  expect(rows[0]).toMatchObject({ instrument: 'flute', staves: ['P1', 'P2'], unpitched: false, spans: [[0, 1920]] })
  expect(rows[1]).toMatchObject({ instrument: null, name: 'Triangle', unpitched: true, hits: [0, 960], spans: [] })
  expect(rows[2]).toMatchObject({ hits: [], spans: [] })
})
