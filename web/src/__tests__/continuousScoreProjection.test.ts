import { beforeAll, describe, expect, it, vi } from 'vitest'
import createVerovioModule from 'verovio/wasm'
import { VerovioToolkit } from 'verovio/esm'
import { assertMeterSpecValid, MAX_TOTAL_MEASURES } from '../core/invariants'
import { buildPerformanceTimeline, perfTickToScorePosition } from '../core/performanceTimeline'
import {
  barBeatToTick, measureEndTick, measureTicks, meterAtMeasure, minMeasureOf, totalMovementTicks,
} from '../core/tickMapper'
import type { MeasureSegment, MeterSpec } from '../core/types'
import {
  assertContinuousEngravingMatchesProjection as validate,
  buildContinuousScoreProjection as project,
  canonicalSegmentsKey, findOccurrenceAtPerfTick, findOccurrenceByLinearM,
  projectScoreIntervalToOccurrence, type ContinuousScoreProjection,
} from '../plugins/score-verovio/continuousScoreProjection'
import { runContinuousEngraving } from '../plugins/score-verovio/verovioToolkit'

const common = { numerator: 4, denominator: 4, totalMeasures: 4 }
const brahms: MeterSpec = {
  numerator: 6, denominator: 4, totalMeasures: 226,
  changes: [36, 49, 151, 160].map((m, i) => ({ m, numerator: i % 2 ? 6 : 9, denominator: 4 })),
}
const pickup: MeterSpec = {
  ...common,
  changes: [{ m: 2, numerator: 6, denominator: 8 }, { m: 4, numerator: 3, denominator: 4 }],
  irregularBars: [{ m: 0, ticks: 240 }, { m: 3, ticks: 720 }],
}

function score(bars: string[], first = 1) {
  return `<score-partwise version="4.0">
    <part-list><score-part id="P1"><part-name>Flute</part-name></score-part></part-list>
    <part id="P1">${bars.map((body, i) =>
      `<measure id="m${i}" number="${first + i}">${body}</measure>`).join('')}</part>
  </score-partwise>`
}

function blank(meter: MeterSpec) {
  const first = minMeasureOf(meter)
  return score(Array(meter.totalMeasures - first + 1).fill(''), first)
}

function parse(p: ContinuousScoreProjection) {
  return new DOMParser().parseFromString(p.musicXml, 'application/xml')
}

function checkGrid(meter: MeterSpec, segments: MeasureSegment[]) {
  const timeline = buildPerformanceTimeline(meter, segments)
  const p = project({ meter, segments, musicXml: blank(meter) })
  assertMeterSpecValid(p.meter)
  expect(p.segmentsKey).toBe(canonicalSegmentsKey(meter, segments))
  expect(totalMovementTicks(p.meter)).toBe(timeline.totalPerfTicks)
  expect(p.totalPerfTicks).toBe(timeline.totalPerfTicks)
  for (const [seq, o] of p.occurrences.entries()) {
    expect(o.seq).toBe(seq)
    expect(o.linearM).toBe(seq + 1)
    expect(findOccurrenceByLinearM(p, o.linearM)).toBe(o)
    expect(barBeatToTick(o.linearM, 1, p.meter)).toBe(o.perfTickStart)
    expect(measureEndTick(o.linearM, p.meter)).toBe(o.perfTickEnd)
    expect(o.perfTickEnd - o.perfTickStart).toBe(measureTicks(o.urtextM, meter))
    expect(meterAtMeasure(o.linearM, p.meter)).toEqual(meterAtMeasure(o.urtextM, meter))
    for (const tick of [o.perfTickStart, o.perfTickStart + 1, o.perfTickEnd - 1]) {
      const pos = perfTickToScorePosition(tick, meter, timeline)
      expect(findOccurrenceAtPerfTick(p, tick)).toBe(o)
      expect([o.urtextM, o.passIndex, o.segmentIndex]).toEqual([pos.m, pos.passIndex, pos.segmentIndex])
      expect(projectScoreIntervalToOccurrence(pos.scoreTick, pos.scoreTick + 1, o))
        .toEqual({ tickStart: tick, tickEnd: tick + 1 })
    }
    expect(projectScoreIntervalToOccurrence(o.scoreTickStart - 10, o.scoreTickEnd + 10, o))
      .toEqual({ tickStart: o.perfTickStart, tickEnd: o.perfTickEnd })
    expect(projectScoreIntervalToOccurrence(o.scoreTickEnd, o.scoreTickEnd + 1, o)).toBeNull()
    expect(projectScoreIntervalToOccurrence(o.scoreTickStart, o.scoreTickStart, o)).toBeNull()
  }
  expect(findOccurrenceAtPerfTick(p, p.totalPerfTicks)).toBe(p.occurrences.at(-1))
  for (const tick of [-1, NaN, Infinity, p.totalPerfTicks + 1]) expect(findOccurrenceAtPerfTick(p, tick)).toBeNull()
  expect(findOccurrenceByLinearM(p, 0)).toBeNull()
  expect(findOccurrenceByLinearM(p, p.occurrences.length + 1)).toBeNull()
  return p
}

describe('continuous performance grid', () => {
  it('keeps identity XML opaque and preserves the pickup and meter by reference', () => {
    const musicXml = '<deliberately invalid'
    const spy = vi.spyOn(DOMParser.prototype, 'parseFromString')
    try {
      const p = project({ meter: pickup, musicXml, segments: [[0, 1], [2, 4]] })
      expect(spy).not.toHaveBeenCalled()
      expect(p.isIdentity).toBe(true)
      expect(p.musicXml).toBe(musicXml)
      expect(p.meter).toBe(pickup)
      expect(p.segmentsKey).toBe('identity')
      expect(canonicalSegmentsKey(pickup)).toBe('identity')
      expect(findOccurrenceByLinearM(p, 0)).toBe(p.occurrences[0])
      expect(p.occurrences.every(o => o.urtextM === o.linearM && o.passIndex === 1)).toBe(true)
    } finally { spy.mockRestore() }
  })

  it('coalesces contiguous runs and distinguishes meters and pass order', () => {
    const key = canonicalSegmentsKey(common, [[1, 2], [3, 3], [1, 1]])
    expect(key).toBe(canonicalSegmentsKey(common, [[1, 3], [1, 1]]))
    expect(key).not.toBe(canonicalSegmentsKey(pickup, [[1, 3], [1, 1]]))
    expect(key).not.toBe(canonicalSegmentsKey(common, [[1, 1], [1, 3]]))
  })

  it('projects both Brahms endings with all 6/4 and 9/4 transitions', () => {
    expect(checkGrid(brahms, [[1, 72], [1, 70], [73, 226]]).totalPerfTicks).toBe(902880)
    expect(checkGrid(brahms, [[1, 70], [73, 226]]).totalPerfTicks).toBe(676800)
  })

  it('numbers repeated pickups and short bars without changing the camera scale', () => {
    const p = checkGrid(pickup, [[0, 2], [0, 1], [3, 4]])
    expect(p.nominalSmoothingBarTicks).toBe(1920)
    expect(p.meter.irregularBars).toEqual([{ m: 1, ticks: 240 }, { m: 4, ticks: 240 }, { m: 6, ticks: 720 }])
    expect(p.meter.changes?.map(c => c.m)).toEqual([3, 4, 6, 7])
    expect(checkGrid(pickup, [[1, 4]]).occurrences[0].urtextM).toBe(1)
    const only = checkGrid(pickup, [[0, 0]])
    expect(only.totalPerfTicks).toBe(240)
    expect(only.nominalSmoothingBarTicks).toBe(1920)
  })

  it('rejects excessive counts and weighted UTF-8 bytes before cloning', () => {
    const spy = vi.spyOn(Node.prototype, 'cloneNode')
    try {
      const params = { meter: common, musicXml: score(['樂'.repeat(1000), '', '', '']) }
      expect(() => project({ ...params, maxOccurrences: 3 })).toThrow(/occurrence/)
      expect(() => project({ ...params, segments: Array(10001).fill([1, 1]) })).toThrow(/10000/)
      expect(() => project({ ...params, maxOccurrences: Infinity,
        meter: { ...common, totalMeasures: MAX_TOTAL_MEASURES },
        segments: [[1, MAX_TOTAL_MEASURES], [1, 1]] })).toThrow(/100000/)
      expect(() => project({ ...params, segments: [[1, 1], [1, 1]], maxExpandedXmlBytes: 5000 }))
        .toThrow(/byte limit/)
      expect(spy).not.toHaveBeenCalled()
    } finally { spy.mockRestore() }
  })

  it('rejects malformed, timewise, incomplete and uneven scores', () => {
    for (const musicXml of ['<bad', '<score-timewise/>', '<score-partwise/>', score(['']),
      blank(common).replace('</score-partwise>', '<part id="P2"><measure/></part></score-partwise>')]) {
      expect(() => project({ musicXml, meter: common, segments: [[2, 3]] })).toThrow(/XML|partwise|expected/)
    }
  })
})

const time = '<time><beats>4</beats><beat-type>4</beat-type></time>'
const treble = '<clef><sign>G</sign><line>2</line></clef>'
const bass = '<clef><sign>F</sign><line>4</line></clef>'
const opening = `<attributes><divisions>1</divisions>${time}${treble}</attributes>`
const pitch = '<pitch><step>C</step><octave>4</octave></pitch>'
function note(id: string, duration = 4, type = 'whole', tie = '', notation = '') {
  return `<note id="${id}">${pitch}<duration>${duration}</duration>${tie ? `<tie type="${tie}"/>` : ''}
    <voice>1</voice><type>${type}</type>${tie || notation ? `<notations>${tie ? `<tied type="${tie}"/>` : ''}${notation}</notations>` : ''}</note>`
}
const direction = (marker: string) => `<direction><direction-type>${marker}</direction-type></direction>`

describe('MusicXML splices', () => {
  it('scopes definitions, local and forward references, preserving shared instruments and printed labels', () => {
    const musicXml = score([
      '<direction xml:id="d" startid="#a" endid="#b"/><note id="a"><instrument id="I1"/><beam id="beam"/></note>',
      '<note id="b" default-id="a" idref="d"><rest id="r"/></note>', '', '',
    ]).replace('number="1"', 'number="1a"').replace('<score-partwise ', '<score-partwise xmlns="urn:musicxml" ')
    const params = { meter: common, musicXml, segments: [[1, 2], [1, 2]] as const }
    const p = project(params)
    expect(project(params).musicXml).toBe(p.musicXml)
    expect(p.occurrences.map(o => o.printedLabel)).toEqual(['1a', '2', '1a', '2'])
    const doc = parse(p)
    expect(doc.querySelector('part')?.id).toBe('P1')
    const bars = doc.querySelectorAll('measure')
    for (const i of [0, 2]) {
      expect(bars[i].getAttribute('number')).toBe(i === 0 ? '1a' : '1a (2)')
      expect(bars[i].querySelector('instrument')?.id).toBe('I1')
      expect(bars[i].querySelector('beam')?.id).toBe('beam__occ' + i)
      const d = bars[i].querySelector('direction')!
      expect(d.getAttribute('startid')).toBe('#a__occ' + i)
      expect(d.getAttribute('endid')).toBe('#b__occ' + (i + 1))
      const n = bars[i + 1].querySelector('note')!
      expect(n.getAttribute('idref')).toBe(d.getAttribute('xml:id'))
      expect(n.getAttribute('default-id')).toBe('a__occ' + i)
    }
  })

  it('removes navigation and repeat bars, retains fermatas and genuine double bars, restores terminal style', () => {
    const musicXml = score([
      '<barline location="left"><bar-style>heavy-light</bar-style><repeat direction="forward"/></barline>',
      '<sound tempo="92" dacapo="yes" dalsegno="S" segno="S" coda="C" tocoda="C" fine="yes" forward-repeat="yes"/><barline><bar-style>light-heavy</bar-style><ending number="1" type="stop"/><repeat direction="backward"/><fermata/></barline>',
      '<barline><bar-style>light-light</bar-style></barline>',
      '<barline><bar-style>light-heavy</bar-style></barline>',
    ])
    const doc = parse(project({ meter: common, musicXml, segments: [[1, 3], [2, 2]] }))
    expect(doc.querySelectorAll('ending,repeat')).toHaveLength(0)
    expect(doc.querySelectorAll('fermata')).toHaveLength(2)
    expect(Array.from(doc.querySelectorAll('bar-style'), e => e.textContent))
      .toEqual(['regular', 'regular', 'light-light', 'light-heavy'])
    expect(doc.querySelector('sound')?.getAttributeNames()).toEqual(['tempo'])
  })

  it('uses score order across backups, chords and forwards, restoring both staves on a mid-score start', () => {
    const musicXml = score([
      `<attributes><divisions>1</divisions>${time}<staves>2</staves>${treble}${bass.replace('<clef>', '<clef number="2">')}</attributes>
       ${note('a', 2)}<note><chord/>${pitch}<duration>2</duration></note>
       <forward><duration>1</duration></forward><attributes>${bass}</attributes>
       <backup><duration>3</duration></backup><attributes>${treble}</attributes>`,
      '<attributes><footnote>ed.</footnote><level>1</level><key><fifths>3</fifths></key></attributes>', '', '',
    ])
    const doc = parse(project({ musicXml, meter: common, segments: [[2, 2]] }))
    const attrs = doc.querySelector('attributes')!
    expect(Array.from(attrs.children, c => c.localName)).toEqual(['footnote', 'level', 'divisions', 'key', 'time', 'staves', 'clef', 'clef'])
    expect(Array.from(attrs.querySelectorAll('sign'), c => c.textContent)).toEqual(['F', 'F'])
  })
})

describe('Verovio WASM continuous engraving', () => {
  let tk: VerovioToolkit
  beforeAll(async () => { tk = new VerovioToolkit(await createVerovioModule()) }, 15000)
  function engrave(p: ContinuousScoreProjection) {
    const result = runContinuousEngraving(tk, p.musicXml, p.meter)
    validate(result.svg, result.timemap, p)
    return result
  }

  it('places each dynamic by its own notes, not at the lowest point of the movement', () => {
    const low = (id: string, step: string, octave: number) =>
      `<direction placement="below"><direction-type><dynamics><p/></dynamics></direction-type></direction>
      <note id="${id}"><pitch><step>${step}</step><octave>${octave}</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type></note>`
    const p = project({ meter: common, musicXml: score([opening + low('a', 'C', 3), low('b', 'C', 5), low('c', 'C', 5), low('d', 'C', 5)]), segments: [[1, 4]] })
    const { svg } = engrave(p)
    const ys = Array.from(new DOMParser().parseFromString(svg, 'image/svg+xml').querySelectorAll('g.dynam use'),
      u => Number(/translate\([^,]+,\s*([-\d.]+)\)/.exec(u.getAttribute('transform') ?? '')?.[1]))
    expect(ys).toHaveLength(4)
    expect(Math.max(...ys.slice(1))).toBeLessThan(ys[0])
  })

  it('gives both passes distinct measure, attack and sounding IDs', () => {
    const musicXml = score([opening + note('n1'), note('n2'), '<note id="r"><rest/><duration>4</duration><type>whole</type></note>', note('n4')])
    const p = project({ meter: common, musicXml, segments: [[1, 2], [1, 4]] })
    const { svg, timemap } = engrave(p)
    const ids = Array.from(new DOMParser().parseFromString(svg, 'image/svg+xml').querySelectorAll('g.measure'), el => el.id)
    expect(new Set(ids).size).toBe(6)
    const attacks = timemap.onsetAnchors.flatMap(e => e.attackIds)
    expect(attacks).toHaveLength(5)
    expect(new Set(attacks).size).toBe(5)
    expect(timemap.onsetAnchors.flatMap(e => e.restIds)).toHaveLength(1)
    const active = (seq: number) => timemap.soundingStates.find(s => s.tick === p.occurrences[seq].perfTickStart)!.notesOn
    expect(active(0)).toEqual([attacks[0]])
    expect(active(2)).toEqual([attacks[2]])
    expect(active(0)).not.toEqual(active(2))
  })

  it('restores divisions, key, time, clef and transpose before a later mid-bar change', () => {
    const musicXml = score([opening + note('a'),
      note('b', 2, 'half') + `<attributes><divisions>2</divisions><key><fifths>2</fifths></key>${bass}
        <transpose><diatonic>-1</diatonic><chromatic>-2</chromatic></transpose></attributes>` + note('c', 4, 'half'),
      '<attributes><time><beats>2</beats><beat-type>2</beat-type></time></attributes>' + note('d', 8), note('e', 8)])
    const p = project({ meter: { ...common, changes: [{ m: 3, numerator: 2, denominator: 2 }] },
      musicXml, segments: [[1, 3], [2, 4]] })
    const bar = parse(p).querySelectorAll('measure')[3]
    const attrs = bar.firstElementChild!
    expect(Array.from(attrs.children, c => c.localName)).toEqual(['divisions', 'key', 'time', 'clef', 'transpose'])
    for (const [tag, text] of Object.entries({ divisions: '1', fifths: '0', beats: '4', sign: 'G', chromatic: '0', diatonic: '0' })) {
      expect(attrs.querySelector(tag)?.textContent).toBe(text)
    }
    expect(Array.from(bar.querySelectorAll('sign'), c => c.textContent)).toEqual(['G', 'F'])
    engrave(p)
  })

  it('keeps the tie into each ending but never joins a slur or wedge across a jump', () => {
    const musicXml = score([opening + note('a'),
      direction('<wedge type="crescendo"/>') + note('b', 4, 'whole', 'start', '<slur type="start"/>'),
      note('c', 4, 'whole', 'stop'),
      direction('<wedge type="stop"/>') + note('d', 4, 'whole', 'stop', '<slur type="stop"/>')])
    const p = project({ meter: common, musicXml, segments: [[1, 3], [1, 2], [4, 4]] })
    const doc = parse(p)
    expect(doc.querySelectorAll('wedge,slur')).toHaveLength(0)
    for (const tag of ['tie', 'tied']) {
      expect(Array.from(doc.querySelectorAll(tag), e => e.getAttribute('type'))).toEqual(['start', 'stop', 'start', 'stop'])
    }
    const { svg } = engrave(p)
    // Verovio must parent each pass's <g class="tie"> inside its OWN <g class="measure">
    // (duplicate measure@number would cause Verovio to dump Pass 2's tie into Pass 1's measure).
    const svgDoc = new DOMParser().parseFromString(svg, 'image/svg+xml')
    const tieCounts = Array.from(svgDoc.querySelectorAll('g.measure'), m => m.querySelectorAll('g.tie').length)
    expect(tieCounts).toEqual([0, 1, 0, 0, 1, 0])
  })

  it('restores implicit default treble clef on repeat jump when m1 omits optional <clef>', () => {
    const noClefOpen = '<attributes><divisions>1</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time></attributes>'
    const musicXml = score([noClefOpen + note('a'), `<attributes>${bass}</attributes>` + note('b')])
    const p = project({ meter: { ...common, totalMeasures: 2 }, musicXml, segments: [[1, 2], [1, 2]] })
    const { svg } = engrave(p)
    const doc = new DOMParser().parseFromString(svg, 'image/svg+xml')
    // Extract notehead Y transform from each measure: pass 1 m1 & pass 2 m1 must match (treble), m2s must match (bass)
    const ys = Array.from(doc.querySelectorAll('g.measure g.notehead use'), u => {
      const m = /translate\([^,]+,\s*([+-]?[\d.]+)\)|y="([+-]?[\d.]+)"/.exec(u.getAttribute('transform') ?? `y="${u.getAttribute('y') ?? ''}"`)
      return m ? Number(m[1] ?? m[2]) : Number.NaN
    })
    console.log('DBG', (svg.match(/class="dynam"/g) ?? []).length, svg.match(/<g[^>]*class="dynam"[\s\S]{0,400}/)?.[0])
    expect(ys).toHaveLength(4)
    expect(ys[0]).toBe(ys[2])
    expect(ys[1]).toBe(ys[3])
    expect(ys[0]).not.toBe(ys[1])
  })

  it('preserves complete cross-staff slurs across both passes and strips orphaned glissando/slide across jump', () => {
    const pianoOpen = `<attributes><divisions>1</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><staves>2</staves>${treble}${bass.replace('<clef>', '<clef number="2">')}</attributes>`
    const s1SlurStart = '<note id="p1"><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type><staff>1</staff><notations><slur number="1" type="start"/></notations></note>'
    const s2SlurStop = '<note id="p2"><pitch><step>C</step><octave>3</octave></pitch><duration>4</duration><voice>2</voice><type>whole</type><staff>2</staff><notations><slur number="1" type="stop"/></notations></note>'
    const pianoXml = score([pianoOpen + s1SlurStart, s2SlurStop])
    const pianoProj = project({ meter: { ...common, totalMeasures: 2 }, musicXml: pianoXml, segments: [[1, 2], [1, 2]] })
    const pianoSvg = new DOMParser().parseFromString(engrave(pianoProj).svg, 'image/svg+xml')
    expect(pianoSvg.querySelectorAll('g.slur')).toHaveLength(2)

    // Glissando + slide from m1 to m2 performed as [[1,1],[1,2]]: pass 1 orphan start must be stripped
    const glissXml = score([
      opening + note('g1', 4, 'whole', '', '<glissando number="1" type="start"/><slide number="1" type="start"/>'),
      note('g2', 4, 'whole', '', '<glissando number="1" type="stop"/><slide number="1" type="stop"/>'),
    ])
    const glissProj = project({ meter: { ...common, totalMeasures: 2 }, musicXml: glissXml, segments: [[1, 1], [1, 2]] })
    const glissDoc = parse(glissProj)
    expect(glissDoc.querySelectorAll('glissando')).toHaveLength(2)
    expect(glissDoc.querySelectorAll('slide')).toHaveLength(2)
    expect(glissDoc.querySelectorAll('measure')[0].querySelectorAll('glissando,slide')).toHaveLength(0)
    engrave(glissProj)
  })
})

it('accounts for replacement measure@number bytes in preflight expansion budget', () => {
  const longLabel = 'L'.repeat(2000)
  const extraParts = Array.from({ length: 10 }, (_, idx) =>
    `<part id="P${idx + 2}"><measure number="1"/><measure number="2"/></part>`
  ).join('')
  const partListExtras = Array.from({ length: 10 }, (_, idx) =>
    `<score-part id="P${idx + 2}"><part-name>P${idx + 2}</part-name></score-part>`
  ).join('')
  const xml = `<?xml version="1.0"?><score-partwise version="4.0"><part-list><score-part id="P1"><part-name>P1</part-name></score-part>${partListExtras}</part-list><part id="P1"><measure number="${longLabel}"/><measure number="2"/></part>${extraParts}</score-partwise>`
  expect(() =>
    project({ meter: { ...common, totalMeasures: 2 }, musicXml: xml, segments: [[1, 2], [1, 2]], maxExpandedXmlBytes: 10_000 })
  ).toThrow(/byte limit/)
})

it('rejects missing, duplicate or misclassified SVG IDs and invalid ticks in either table', () => {
  const p = project({ meter: { ...common, totalMeasures: 1 }, musicXml: '' })
  const svg = '<svg><g class="measure" id="m"><g class="note" id="n"/><g class="rest" id="r"/></g></svg>'
  const soundingStates = [{ tick: 0, mNum: 1, notesOn: ['n'] }]
  const onsetAnchors = [{ tick: 0, mNum: 1, attackIds: ['n'], restIds: ['r'] }]
  validate(svg, { soundingStates, onsetAnchors }, p)
  for (const bad of [svg.replace('measure', 'other'), svg.replace('id="m"', ''), svg.replace('id="n"', ''),
    svg.replace('id="r"', 'id="n"'), svg.replace('class="rest"', 'class="note"')]) {
    expect(() => validate(bad, { soundingStates, onsetAnchors }, p)).toThrow(/SVG/)
  }
  for (const tick of [NaN, -1, 1921]) {
    expect(() => validate(svg, { soundingStates: [{ ...soundingStates[0], tick }], onsetAnchors }, p)).toThrow(/tick/)
    expect(() => validate(svg, { soundingStates, onsetAnchors: [{ ...onsetAnchors[0], tick }] }, p)).toThrow(/tick/)
  }
})

describe('splice endpoint and staff isolation', () => {
  it('reapplies inherited numbered overrides after a global reset without masking leading staff changes', () => {
    const key = (n: number, staff?: number) =>
      `<key${staff ? ' number="' + staff + '"' : ''}><fifths>${n}</fifths></key>`
    const musicXml = score([
      `<attributes>${key(1)}${key(2, 2)}<staves>3</staves></attributes>`,
      `<attributes>${key(3, 3)}</attributes>`,
      `<attributes>${key(-1)}${key(2, 2)}</attributes>`, '',
    ])
    const doc = parse(project({ meter: common, musicXml, segments: [[1, 3], [2, 2]] }))
    const last = doc.querySelectorAll('measure')[3]
    expect(Array.from(last.querySelectorAll('key'), k => [k.getAttribute('number'), k.textContent]))
      .toEqual([[null, '1'], ['2', '2'], ['3', '3']])
  })

  it.each([
    ['pitch', '<step>C</step>', '<step>D</step>'],
    ['voice', '<voice>1</voice>', '<voice>2</voice>'],
    ['staff', '<notations>', '<staff>2</staff><notations>'],
    ['onset', '<note ', '<forward><duration>1</duration></forward><note '],
  ])('removes both tie representations on a mismatched %s', (_, from, to) => {
    const musicXml = score([opening, note('a', 4, 'whole', 'start'), '',
      note('b', 4, 'whole', 'stop').replace(from, to)])
    const p = project({ musicXml, meter: common, segments: [[1, 2], [4, 4]] })
    expect(parse(p).querySelectorAll('tie,tied')).toHaveLength(0)
  })

  it.each([['octave-shift', 'up'], ['pedal', 'start'], ['dashes', 'start'], ['bracket', 'start'],
    ['wedge', 'diminuendo']])('keeps complete %s spans only inside their original run', (tag, type) => {
    const mark = (kind: string) => direction(`<${tag} number="1" type="${kind}"/>`)
    const musicXml = score([opening + mark(type), mark('continue'), mark('stop'), ''])
    const doc = parse(project({ meter: common, musicXml, segments: [[1, 3], [1, 1], [3, 4]] }))
    expect(Array.from(doc.querySelectorAll(tag), el => el.getAttribute('type'))).toEqual([type, 'continue', 'stop'])
    expect(doc.querySelectorAll('direction-type:empty')).toHaveLength(0)
  })

  it('keeps a complete slur and removes partial visits on either side', () => {
    const musicXml = score([opening + note('a', 4, 'whole', '', '<slur type="start"/>'),
      note('b', 4, 'whole', '', '<slur type="stop"/>'), '', ''])
    const doc = parse(project({ meter: common, musicXml, segments: [[2, 2], [1, 2], [1, 1]] }))
    expect(Array.from(doc.querySelectorAll('slur'), el => el.getAttribute('type'))).toEqual(['start', 'stop'])
  })
})

it('reserves score-level IDs and resolves links to the matching pass across parts', () => {
  const musicXml = score(['<direction startid="#n"/>', '', '', ''])
    .replace('</part-list>', '<score-part id="P2"><part-name>Harp</part-name><score-instrument id="n__occ1"><instrument-name>Harp</instrument-name></score-instrument></score-part></part-list>')
    .replace('</score-partwise>', `<part id="P2">
      <measure number="1"/><measure number="2"><note id="n"><instrument id="n__occ1"/></note></measure>
      <measure number="3"/><measure number="4"/></part></score-partwise>`)
  const doc = parse(project({ musicXml, meter: common, segments: [[1, 2], [1, 2]] }))
  const notes = doc.querySelectorAll('note')
  expect(notes[0].id).not.toBe('n__occ1')
  expect(notes[0].id).not.toBe(notes[1].id)
  doc.querySelectorAll('direction').forEach((d, i) => {
    expect(d.getAttribute('startid')).toBe('#' + notes[i].id)
    expect(notes[i].querySelector('instrument')?.id).toBe('n__occ1')
  })
})
