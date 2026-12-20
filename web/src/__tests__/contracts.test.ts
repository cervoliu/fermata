import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  classifyPartFamily,
  FAMILY_DEFAULTS,
  parseMusicXmlMetadata,
} from '../core/musicXmlParser'
import { normalizeAlignmentPoints } from '../core/workLoader'
import {
  barBeatToTick,
  tickToBarBeat,
  tickToTime,
  timeToTick,
  totalMovementTicks,
  upsertAlignmentPin,
} from '../core/tickMapper'
import { PlaybackController } from '../core/playbackController'
import {
  buildPartStaffMap,
  buildTimemapTables,
  resolveTargetStaffIndices,
} from '../plugins/score-verovio/timemapIndex'
import {
  buildCameraKnots,
  buildCanonicalMeasureMapping,
  createLinearScrollCamera,
  createPchipScrollCamera,
  createSmoothScrollCamera,
  findMeasureAtMusicalX,
  MeasureGeom,
} from '../plugins/score-verovio/scrollCamera'
import {
  createStaffGutterController,
  extractSignatureTimelinesFromMusicXml,
  extractStaffLineSpan,
  extractStaffSignatureTimelines,
  parseKeySigElement,
  StaffGeom,
} from '../plugins/score-verovio/staffGutter'
import {
  INSTRUMENT_ICON_SVG,
  localizeStaffLabel,
  resolveStaffVisual,
} from '../core/instrumentAssets'
import { EN_MESSAGES, UIKey } from '../i18n/en'
import { ZH_CN_MESSAGES } from '../plugins/locales/zh-CN'
import {
  applyActiveHighlights,
  CONTINUOUS_VEROVIO_OPTIONS,
  extractFallbackStaffLabels,
  extractSvgMeasureHeaders,
  PAGED_VEROVIO_OPTIONS,
} from '../plugins/score-verovio/verovioToolkit'
import {
  AnchoredVirtualItem,
  computeStripWidth,
  syncAnchoredVirtualList,
} from '../plugins/score-verovio/ContinuousScoreView'
import type { AlignmentPoint, MeterSpec, MotifDef } from '../core/types'

const REPO_ROOT = path.resolve(__dirname, '../../..')
const SYNTHETIC_METER: MeterSpec = {
  numerator: 3,
  denominator: 8,
  totalMeasures: 8,
  irregularBars: [{ m: 0, ticks: 240 }],
}
const PICKUP_3_8_METER: MeterSpec = {
  numerator: 3,
  denominator: 8,
  totalMeasures: 299,
  irregularBars: [{ m: 0, ticks: 240 }],
}

function buildSyntheticStudyScoreXml(): string {
  const parts: Array<{ id: string; name: string; clef: [string, number]; step: string; oct: number }> = [
    { id: 'P1', name: 'Woodwinds', clef: ['G', 2], step: 'E', oct: 5 },
    { id: 'P2', name: 'Horn in F', clef: ['G', 2], step: 'C', oct: 4 },
    { id: 'P3', name: 'Violin I', clef: ['G', 2], step: 'A', oct: 4 },
    { id: 'P4', name: 'Violoncello', clef: ['F', 4], step: 'A', oct: 2 },
  ]
  const keyChanges: Record<number, number> = { 0: -4, 3: 5, 5: -4, 7: 5, 8: -4 }

  const tripletBar = Array.from({ length: 3 }, () =>
    [
      `<note><pitch><step>G</step><alter>1</alter><octave>4</octave></pitch><duration>1</duration><type>16th</type><time-modification><actual-notes>3</actual-notes><normal-notes>2</normal-notes></time-modification><notations><tuplet type="start"/></notations></note>`,
      `<note><pitch><step>A</step><alter>1</alter><octave>4</octave></pitch><duration>1</duration><type>16th</type><time-modification><actual-notes>3</actual-notes><normal-notes>2</normal-notes></time-modification></note>`,
      `<note><pitch><step>B</step><octave>4</octave></pitch><duration>1</duration><type>16th</type><time-modification><actual-notes>3</actual-notes><normal-notes>2</normal-notes></time-modification><notations><tuplet type="stop"/></notations></note>`,
    ].join('')
  ).join('')

  const partListXml = parts
    .map((p) => `    <score-part id="${p.id}"><part-name>${p.name}</part-name></score-part>`)
    .join('\n')

  const partsXml = parts
    .map((p) => {
      const measures: string[] = []
      for (let m = 0; m <= 8; m++) {
        const imp = m === 0 ? ' implicit="yes"' : ''
        let attrs = ''
        if (m === 0) {
          attrs = `<attributes><divisions>6</divisions><key><fifths>${keyChanges[0]}</fifths></key><time><beats>3</beats><beat-type>8</beat-type></time><clef><sign>${p.clef[0]}</sign><line>${p.clef[1]}</line></clef></attributes>`
        } else if (keyChanges[m] !== undefined) {
          attrs = `<attributes><key><fifths>${keyChanges[m]}</fifths></key></attributes>`
        }
        let body: string
        if (m === 0) {
          body = `<note><pitch><step>${p.step}</step><octave>${p.oct}</octave></pitch><duration>3</duration><type>eighth</type></note>`
        } else if (m === 3 && p.id === 'P3') {
          body = tripletBar
        } else {
          body = `<note><pitch><step>${p.step}</step><octave>${p.oct}</octave></pitch><duration>9</duration><type>quarter</type><dot/></note>`
        }
        measures.push(`    <measure number="${m}"${imp}>${attrs}${body}</measure>`)
      }
      return `  <part id="${p.id}">\n${measures.join('\n')}\n  </part>`
    })
    .join('\n')

  return `<?xml version="1.0" encoding="UTF-8"?>\n<score-partwise version="3.1">\n  <part-list>\n${partListXml}\n  </part-list>\n${partsXml}\n</score-partwise>`
}

describe('Cross-language JSON Schema sync', () => {
  it('matches OrchestralFamilyId enum in schemas/common.schema.json 1:1', () => {
    const schemaPath = path.join(REPO_ROOT, 'schemas/common.schema.json')
    const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8')) as {
      $defs: { OrchestralFamilyId: { enum: string[] } }
    }
    expect(Object.keys(FAMILY_DEFAULTS).sort()).toEqual(
      [...schema.$defs.OrchestralFamilyId.enum].sort()
    )
  })
})

describe('MusicXML deterministic parser invariants', () => {
  it('classifies compound orchestral instruments before generic vocal bass', () => {
    expect(classifyPartFamily('Contrabass').id).toBe('strings_low')
    expect(classifyPartFamily('Double Bass').id).toBe('strings_low')
    expect(classifyPartFamily('Bass Clarinet').id).toBe('woodwinds')
    expect(classifyPartFamily('Bass Trombone').id).toBe('brass')
    expect(classifyPartFamily('Bass Drum').id).toBe('percussion')
    expect(classifyPartFamily('Soprano Solo').id).toBe('vocal')
    expect(classifyPartFamily('Bass Solo').id).toBe('vocal')
  })

  it('handles <backup>/<forward> polyphonic pickup and opening key mode without cross-bar leakage', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
    <score-partwise version="3.1">
      <work><work-title>Poly Pickup Test</work-title></work>
      <part-list>
        <score-part id="P1"><part-name>Piano</part-name></score-part>
      </part-list>
      <part id="P1">
        <measure number="0" implicit="yes">
          <attributes>
            <divisions>4</divisions>
            <key><fifths>0</fifths></key>
            <time><beats>4</beats><beat-type>4</beat-type></time>
          </attributes>
          <note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration><type>quarter</type></note>
          <backup><duration>4</duration></backup>
          <note><pitch><step>C</step><octave>3</octave></pitch><duration>4</duration><type>quarter</type></note>
        </measure>
        <measure number="1">
          <attributes><key><fifths>1</fifths><mode>minor</mode></key></attributes>
          <note><pitch><step>E</step><octave>4</octave></pitch><duration>16</duration><type>whole</type></note>
        </measure>
      </part>
    </score-partwise>`

    const parsed = parseMusicXmlMetadata(xml, 'test.xml')
    expect(parsed.meter.irregularBars).toEqual([{ m: 0, ticks: 480 }])
    expect(parsed.meter.totalMeasures).toBe(1)
    // Must stay C major (not leak bar 1's minor mode into bar 0's fifths=0 -> A minor!)
    expect(parsed.keyFifths).toBe(0)
    expect(parsed.keyMode).toBe('major')
    expect(parsed.keySignature).toBe('C major')
  })
})

describe('Alignment JSON contract & monotonicity invariants', () => {
  it('round-trips pipeline v2 alignment points with zero NaN and strict monotonicity', () => {
    const raw: AlignmentPoint[] = [
      { tick: 0, m: 0, beat: 1, timeSec: 1.74, note: 'm.0', confidence: 0.9 },
      { tick: 240, m: 1, beat: 1, timeSec: 2.15, note: 'm.1', confidence: 0.98 },
      { tick: 215520, m: 300, beat: 1, timeSec: 603.5, note: 'End', confidence: 0.95 },
    ]
    const norm = normalizeAlignmentPoints(raw, PICKUP_3_8_METER, 604.067)
    expect(norm).toHaveLength(3)
    expect(norm[0].tick).toBe(0)
    expect(norm[1].tick).toBe(240)
    expect(norm[2].tick).toBe(215520)
    expect(norm.every((p) => Number.isFinite(p.tick) && Number.isFinite(p.timeSec))).toBe(true)
  })

  it('enforces strict boundary clamping on upsertAlignmentPin at 0s, maxDurationSec, and negative times', () => {
    const base: AlignmentPoint[] = [
      { tick: 0, m: 0, beat: 1, timeSec: 0 },
      { tick: 215520, m: 299, beat: 3, timeSec: 615 },
    ]
    const atZero = upsertAlignmentPin(
      base,
      { tick: 240, m: 1, beat: 1, timeSec: 0, isPin: true },
      615
    )
    expect(atZero.map((p) => p.timeSec)).toEqual([0, 0.02, 615])

    const atEnd = upsertAlignmentPin(
      base,
      { tick: 240, m: 1, beat: 1, timeSec: 615, isPin: true },
      615
    )
    expect(atEnd.map((p) => p.timeSec)).toEqual([0, 614.98, 615])

    const atNeg = upsertAlignmentPin(
      base,
      { tick: 240, m: 1, beat: 1, timeSec: -5, isPin: true },
      615
    )
    expect(atNeg.map((p) => p.timeSec)).toEqual([0, 0.02, 615])
  })
})

describe('Verovio 5.7 Timemap & Motif Resolution invariants', () => {
  it('produces exact pickup grid, 80-tick triplets, and resolves motifs on 4-staff & 5-staff scores', async () => {
    const [{ default: createVerovioModule }, { VerovioToolkit }] = await Promise.all([
      import('verovio/wasm'),
      import('verovio/esm'),
    ])
    const mod = await createVerovioModule()
    const tk = new VerovioToolkit(mod)
    tk.setOptions({ scale: 42, pageWidth: 1950, pageHeight: 1150, svgViewBox: true })

    const xml = buildSyntheticStudyScoreXml()
    expect(Boolean(tk.loadData(xml))).toBe(true)

    const rawTm = tk.renderToTimemap({ includeMeasures: true, includeRests: true })
    const measureEntries = rawTm.filter((e) => e.measureOn)
    expect(measureEntries).toHaveLength(9)
    expect(rawTm[rawTm.length - 1].qstamp).toBe(12.5)

    const idToM = new Map<string, number>()
    measureEntries.forEach((e, idx) => {
      if (e.measureOn) idToM.set(e.measureOn, idx)
    })

    const tables = buildTimemapTables(rawTm, idToM, SYNTHETIC_METER)
    expect(tables.soundingStates[tables.soundingStates.length - 1].tick).toBe(
      totalMovementTicks(SYNTHETIC_METER)
    )

    // Verify m.3 triplet attacks spaced exactly 80 ticks apart (m.3 starts at tick 240 + 2 * 720 = 1680)
    const m3Onsets = tables.onsetAnchors
      .filter((a) => a.mNum === 3 && a.attackIds.length > 0)
      .map((a) => a.tick - 1680)
    expect(m3Onsets).toEqual([0, 80, 160, 240, 320, 400, 480, 560, 640])

    // Verify motifs resolve cleanly on BOTH 4-staff mixed-resolution XML and 5-staff condensed XML
    const syntheticMotifs: MotifDef[] = [
      {
        id: 'M1',
        code: 'M1',
        name: 'Primary Theme',
        color: '#2b7a9b',
        description: 'Opening theme',
        occurrences: [
          {
            id: 'M1-1',
            start: { m: 0, beat: 1 },
            end: { m: 2, beat: 3 },
            tickStart: 0,
            tickEnd: 2 * 1440 + 960,
            target: { families: ['strings_high'], instruments: ['violin_1'] },
          },
          {
            id: 'M1-2',
            start: { m: 5, beat: 1 },
            end: { m: 6, beat: 3 },
            tickStart: 5 * 1440,
            tickEnd: 6 * 1440 + 960,
            target: { families: ['woodwinds', 'strings_high'], instruments: ['flute', 'violin_1'] },
          },
        ],
      },
      {
        id: 'M4',
        code: 'M4',
        name: 'Brass & Woodwind Figure',
        color: '#9e432e',
        description: 'Contrasting figure',
        occurrences: [
          {
            id: 'M4-2',
            start: { m: 3, beat: 1 },
            end: { m: 4, beat: 3 },
            tickStart: 3 * 1440,
            tickEnd: 4 * 1440 + 960,
            target: { families: ['woodwinds', 'brass'], instruments: ['horn'] },
          },
        ],
      },
    ]

    const map4 = buildPartStaffMap(xml)
    const condensedXml = `<?xml version="1.0"?><score-partwise version="3.1"><part-list>
      <score-part id="Pa"><part-name>Woodwinds</part-name></score-part>
      <score-part id="Pb"><part-name>Brass</part-name></score-part>
      <score-part id="Pc"><part-name>Strings (High)</part-name></score-part>
      <score-part id="Pd"><part-name>Strings (Low)</part-name></score-part>
      <score-part id="Pe"><part-name>Harp / Keys</part-name></score-part>
    </part-list></score-partwise>`
    const map5 = buildPartStaffMap(condensedXml)

    for (const motif of syntheticMotifs) {
      for (const occ of motif.occurrences) {
        expect(resolveTargetStaffIndices(occ.target, map4).length).toBeGreaterThan(0)
        expect(resolveTargetStaffIndices(occ.target, map5).length).toBeGreaterThan(0)
      }
    }

    // Exact staff resolution on mixed-resolution 4-staff score (condensed Woodwinds + named Horn/Violin I/Violoncello)
    const m1Occ2 = syntheticMotifs[0].occurrences[1]
    expect(resolveTargetStaffIndices(m1Occ2.target, map4)).toEqual([0, 2])
    expect(resolveTargetStaffIndices(m1Occ2.target, map5)).toEqual([0, 2])

    const m4Occ2 = syntheticMotifs[1].occurrences[0]
    expect(resolveTargetStaffIndices(m4Occ2.target, map4)).toEqual([0, 1])
    expect(resolveTargetStaffIndices(m4Occ2.target, map5)).toEqual([0, 1])

    // Multi-staff instrument (2-staff Harp) registers both staves
    const harpXml = `<score-partwise><part-list><score-part id="Ph"><part-name>Harp</part-name></score-part></part-list><part id="Ph"><measure number="1"><attributes><staves>2</staves></attributes></measure></part></score-partwise>`
    const mapHarp = buildPartStaffMap(harpXml)
    expect(resolveTargetStaffIndices({ families: ['harp_keys'], instruments: ['harp'] }, mapHarp)).toEqual([0, 1])
  })
})

describe('Continuous Scroll Camera, Gutter & SVG Engraving contracts', () => {
  it('enforces PCHIP exact knot hits, monotonicity, flat plateaus, and round-trip inverse', () => {
    const knots = [
      { tick: 0, x: 100, mNum: 0 },
      { tick: 240, x: 180, mNum: 1 },
      { tick: 480, x: 180, mNum: 1 }, // flat plateau
      { tick: 720, x: 420, mNum: 2 },
      { tick: 960, x: 460, mNum: 2 }, // sparse -> dense transition
      { tick: 1200, x: 900, mNum: 3 },
      { tick: 1680, x: 950, mNum: 4 },
    ]
    const cam = createPchipScrollCamera(knots)
    const lin = createLinearScrollCamera(knots)

    // Exact knot hits & domain clamping
    for (const k of knots) {
      expect(cam.xAtTick(k.tick)).toBeCloseTo(k.x, 6)
      expect(lin.xAtTick(k.tick)).toBeCloseTo(k.x, 6)
    }
    expect(cam.xAtTick(-50)).toBe(100)
    expect(cam.xAtTick(99999)).toBe(950)

    // Strict non-decreasing output (zero overshoot, zero backward movement)
    let prevX = -Infinity
    for (let t = 0; t <= 1680; t += 10) {
      const x = cam.xAtTick(t)
      expect(Number.isFinite(x)).toBe(true)
      expect(x).toBeGreaterThanOrEqual(prevX - 1e-9)
      prevX = x
    }

    // Flat plateau must remain strictly constant at 180 and respect earliest/latest bias on inverse
    for (let t = 240; t <= 480; t += 20) {
      expect(cam.xAtTick(t)).toBeCloseTo(180, 9)
    }
    expect(cam.tickAtX(180, 'earliest')).toBe(240)
    expect(cam.tickAtX(180, 'latest')).toBe(480)

    // Round-trip inverse on strictly increasing intervals
    for (const sampleTick of [60, 180, 540, 660, 840, 1080, 1500]) {
      const x = cam.xAtTick(sampleTick)
      const inv = cam.tickAtX(x)
      expect(Math.abs(inv - sampleTick)).toBeLessThan(1e-3)
    }

    // Edge cases: 0, 1, 2 knots and duplicate/decreasing normalization
    expect(createPchipScrollCamera([]).xAtTick(100)).toBe(0)
    expect(createPchipScrollCamera([{ tick: 10, x: 50, mNum: 1 }]).xAtTick(99)).toBe(50)
    const two = createPchipScrollCamera([
      { tick: 0, x: 10, mNum: 1 },
      { tick: 100, x: 110, mNum: 2 },
    ])
    expect(two.xAtTick(50)).toBeCloseTo(60, 6)
    expect(two.tickAtX(60)).toBeCloseTo(50, 6)
  })

  it('builds canonical knots with silent/rest-only bars, single terminal anchor, and musical click resolution', () => {
    const meter: MeterSpec = { numerator: 3, denominator: 8, totalMeasures: 3, irregularBars: [{ m: 0, ticks: 240 }] }
    const measures: MeasureGeom[] = [
      { mNum: 0, printedLabel: '0', svgId: 'm0', left: 0, contentLeft: 40, right: 100, inkLeft: -20, inkRight: 160 },
      { mNum: 1, printedLabel: '1', svgId: 'm1', left: 100, contentLeft: 100, right: 200, inkLeft: 80, inkRight: 280 },
      { mNum: 2, printedLabel: '2', svgId: 'm2', left: 200, contentLeft: 200, right: 300, inkLeft: 180, inkRight: 320 },
      { mNum: 3, printedLabel: '3', svgId: 'm3', left: 300, contentLeft: 300, right: 400, inkLeft: 280, inkRight: 420 },
    ]
    // m.0 has tick-0 attack, m.1 is rest-only (no real attack), m.2 has attack at beat 2, m.3 is empty
    const knots = buildCameraKnots(
      measures,
      [
        { tick: 0, mNum: 0, x: 55, hasRealAttack: true },
        { tick: 240, mNum: 1, x: null, hasRealAttack: false },
        { tick: 1200, mNum: 2, x: 240, hasRealAttack: true },
      ],
      meter
    )

    const maxTick = totalMovementTicks(meter)
    expect(knots[0]).toEqual({ tick: 0, x: 55, mNum: 0 })
    // Silent m.1 gets synthetic bar-start anchor at tick=240, x=contentLeft (100)
    expect(knots.find((k) => k.tick === 240)).toEqual({ tick: 240, x: 100, mNum: 1 })
    // Leading-rest m.2 (first real attack at beat 2, tick=1200) gets bar-start anchor at tick=960, x=200
    expect(knots.find((k) => k.tick === 960)).toEqual({ tick: 960, x: 200, mNum: 2 })
    expect(createPchipScrollCamera(knots).xAtTick(960)).toBeCloseTo(200, 6)
    // Exactly one terminal knot at maxTick mapped to last measure right boundary
    const termKnots = knots.filter((k) => k.tick === maxTick)
    expect(termKnots).toHaveLength(1)
    expect(termKnots[0].x).toBe(400)
    // Strictly increasing ticks and non-decreasing X
    for (let i = 1; i < knots.length; i++) {
      expect(knots[i].tick).toBeGreaterThan(knots[i - 1].tick)
      expect(knots[i].x).toBeGreaterThanOrEqual(knots[i - 1].x)
    }

    // Musical X click resolution ignores m.1's inkRight=280 slur extending into m.2
    expect(findMeasureAtMusicalX(measures, 250)?.mNum).toBe(2)
    expect(findMeasureAtMusicalX(measures, 150)?.mNum).toBe(1)
  })

  it('engraves synthetic study score as 1 continuous system with exact 9 canonical measures and 5 key-signature transitions', async () => {
    const [{ default: createVerovioModule }, { VerovioToolkit }] = await Promise.all([
      import('verovio/wasm'),
      import('verovio/esm'),
    ])
    const mod = await createVerovioModule()
    const tk = new VerovioToolkit(mod)
    tk.setOptions({
      scale: 42,
      breaks: 'none',
      condense: 'none',
      svgViewBox: true,
      header: 'none',
      footer: 'none',
      adjustPageHeight: true,
      adjustPageWidth: true,
      pageMarginTop: 18,
      pageMarginBottom: 18,
      pageMarginLeft: 18,
      pageMarginRight: 18,
      spacingLinear: 0.3,
      spacingNonLinear: 0.55,
      svgAdditionalAttribute: ['measure@n'],
    })

    const xml = buildSyntheticStudyScoreXml()
    expect(Boolean(tk.loadData(xml))).toBe(true)
    expect(tk.getPageCount()).toBe(1)

    const svg = tk.renderToSVG(1)
    const headers = extractSvgMeasureHeaders(svg)
    expect(headers).toHaveLength(9)

    const mapping = buildCanonicalMeasureMapping(headers, SYNTHETIC_METER)
    expect(mapping.bySeq[0].mNum).toBe(0)
    expect(mapping.bySeq[8].mNum).toBe(8)
    expect(mapping.idToCanonicalM.size).toBe(9)

    const defVb = /class="definition-scale"[^>]*viewBox="([^"]+)"/.exec(svg)?.[1]
    expect(defVb).toBeTruthy()
    const vbNums = defVb!.split(/\s+/).map(Number)
    expect(vbNums[2]).toBeGreaterThan(5000)
    expect(vbNums[3]).toBeGreaterThan(1000)

    // Verify native staff-line extraction & all 5 key-signature changes (m.0, 3, 5, 7, 8)
    const container = document.createElement('div')
    container.innerHTML = svg
    const measureEls = Array.from(container.querySelectorAll('g.measure'))
    expect(measureEls).toHaveLength(9)

    const firstStaves = Array.from(measureEls[0].querySelectorAll(':scope > g.staff'))
    expect(firstStaves).toHaveLength(4)

    const identity = (x: number, y: number) => ({ x, y })
    const staffGeoms: StaffGeom[] = firstStaves.map((sEl, idx) => {
      const span = extractStaffLineSpan(sEl, identity)!
      expect(span).not.toBeNull()
      expect(span.lineCount).toBe(5)
      expect(span.height).toBeCloseTo(720, 1)
      return {
        staffIdx: idx,
        label: `Staff ${idx + 1}`,
        topY: span.topY,
        bottomY: span.bottomY,
        centerY: span.centerY,
        height: span.height,
        lineCount: span.lineCount,
      }
    })

    const timelines = extractStaffSignatureTimelines(
      measureEls,
      mapping.bySeq.map((b) => b.mNum),
      staffGeoms,
      SYNTHETIC_METER,
      (_el, x, y) => ({ x, y })
    )
    // Staff 0 (Woodwinds): 5 key transitions at m.0 (4b), m.3 (5#), m.5 (4b), m.7 (5#), m.8 (4b)
    expect(timelines[0].map((e) => e.mNum)).toEqual([0, 3, 5, 7, 8])
    expect(timelines[0].map((e) => [e.keyCount, e.keyAccidType])).toEqual([
      [4, 'flat'],
      [5, 'sharp'],
      [4, 'flat'],
      [5, 'sharp'],
      [4, 'flat'],
    ])
  })

  it('handles key-signature cancellation to C major (0 accidentals), arbitrary imported numbering, and shared chord highlight refcounting', () => {
    // 1. Key-signature cancellation with cautionary naturals only (#E261)
    const cancelDiv = document.createElement('div')
    cancelDiv.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg"><g class="keySig">
      <g class="keyAccid"><use href="#E261-abc" /></g>
      <g class="keyAccid"><use href="#E261-abc" /></g>
    </g></svg>`
    const parsedCancel = parseKeySigElement(cancelDiv.querySelector('g.keySig')!)
    expect(parsedCancel).toEqual({ keyCount: 0, keyAccidType: null, keyAccidHref: null })

    // 2. Arbitrary imported printed measure numbers (101, 102, 103) stay canonical 1, 2, 3
    const arbitrary = buildCanonicalMeasureMapping(
      [
        { id: 'a', n: '101' },
        { id: 'b', n: '102' },
        { id: 'c', n: '103' },
      ],
      { numerator: 4, denominator: 4, totalMeasures: 3 }
    )
    expect(arbitrary.bySeq.map((x) => x.mNum)).toEqual([1, 2, 3])
    expect(arbitrary.bySeq.map((x) => x.printedLabel)).toEqual(['101', '102', '103'])

    // 3. Shared chord stem stays active until final child note turns off
    const chordHost = document.createElement('div')
    chordHost.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg">
      <g id="ch1" class="chord">
        <g id="n1" class="note"></g>
        <g id="n2" class="note"></g>
        <g class="stem"></g>
      </g>
    </svg>`
    const ch1 = chordHost.querySelector('#ch1') as SVGGElement
    const n1 = chordHost.querySelector('#n1') as SVGGElement
    const n2 = chordHost.querySelector('#n2') as SVGGElement
    const idx = {
      noteMap: new Map([['n1', n1], ['n2', n2]]),
      noteToChord: new Map([['n1', ch1], ['n2', ch1]]),
      chordToNoteIds: new Map([[ch1, ['n1', 'n2']]]),
    }

    let active = applyActiveHighlights(['n1', 'n2'], new Set(), idx, false)
    expect(ch1.classList.contains('fm-chord-active')).toBe(true)
    expect(n1.classList.contains('fm-note-active')).toBe(true)
    expect(n2.classList.contains('fm-note-active')).toBe(true)

    // Turn off n1 while n2 still sounds -> chord must STAY active
    active = applyActiveHighlights(['n2'], active, idx, false)
    expect(n1.classList.contains('fm-note-active')).toBe(false)
    expect(n2.classList.contains('fm-note-active')).toBe(true)
    expect(ch1.classList.contains('fm-chord-active')).toBe(true)

    // Turn off final child n2 -> chord clears
    active = applyActiveHighlights([], active, idx, false)
    expect(n2.classList.contains('fm-note-active')).toBe(false)
    expect(ch1.classList.contains('fm-chord-active')).toBe(false)
  })

  it('prevents Scroll->Page Verovio option leakage, parses exact mid-bar clef/key MusicXML ticks, and bounds malformed <staves>', async () => {
    const [{ default: createVerovioModule }, { VerovioToolkit }] = await Promise.all([
      import('verovio/wasm'),
      import('verovio/esm'),
    ])
    const mod = await createVerovioModule()
    const xml = buildSyntheticStudyScoreXml()

    // 1. Fresh Paged vs Continuous -> Paged on same toolkit must produce identical viewBoxes
    const freshPaged = new VerovioToolkit(mod)
    freshPaged.setOptions(PAGED_VEROVIO_OPTIONS)
    freshPaged.loadData(xml)
    const freshPages = freshPaged.getPageCount()
    const freshFirstVb = /viewBox="([^"]+)"/.exec(freshPaged.renderToSVG(1))?.[1]
    const freshLastVb = /viewBox="([^"]+)"/.exec(freshPaged.renderToSVG(freshPages))?.[1]

    const sharedTk = new VerovioToolkit(mod)
    sharedTk.setOptions(CONTINUOUS_VEROVIO_OPTIONS)
    sharedTk.loadData(xml)
    sharedTk.renderToSVG(1)
    sharedTk.setOptions(PAGED_VEROVIO_OPTIONS)
    sharedTk.loadData(xml)
    const sharedPages = sharedTk.getPageCount()
    const sharedFirstVb = /viewBox="([^"]+)"/.exec(sharedTk.renderToSVG(1))?.[1]
    const sharedLastVb = /viewBox="([^"]+)"/.exec(sharedTk.renderToSVG(sharedPages))?.[1]

    expect(sharedPages).toBe(freshPages)
    expect(sharedFirstVb).toBe(freshFirstVb)
    expect(sharedLastVb).toBe(freshLastVb)

    // 2. Exact MusicXML chronological clef & key ticks (opening G2, bar-2 F4, bar-2 beat-4 G2 + C major cancel)
    const midBarXml = `<?xml version="1.0" encoding="UTF-8"?>
    <score-partwise version="3.1">
      <part-list><score-part id="P1"><part-name>Cello</part-name></score-part></part-list>
      <part id="P1">
        <measure number="1">
          <attributes>
            <divisions>1</divisions>
            <key><fifths>2</fifths></key>
            <time><beats>4</beats><beat-type>4</beat-type></time>
            <clef><sign>G</sign><line>2</line></clef>
          </attributes>
          <note><pitch><step>D</step><octave>4</octave></pitch><duration>4</duration><type>whole</type></note>
        </measure>
        <measure number="2">
          <attributes><clef><sign>F</sign><line>4</line></clef></attributes>
          <note><pitch><step>D</step><octave>3</octave></pitch><duration>3</duration><type>half</type></note>
          <attributes>
            <key><fifths>0</fifths></key>
            <clef><sign>G</sign><line>2</line></clef>
          </attributes>
          <note><pitch><step>C</step><octave>4</octave></pitch><duration>1</duration><type>quarter</type></note>
        </measure>
      </part>
    </score-partwise>`

    const sg: StaffGeom[] = [
      { staffIdx: 0, label: 'Cello', topY: 600, bottomY: 1320, centerY: 960, height: 720, lineCount: 5 },
    ]
    const timelines = extractSignatureTimelinesFromMusicXml(
      midBarXml,
      sg,
      { numerator: 4, denominator: 4, totalMeasures: 2 },
      null
    )!
    expect(timelines).toHaveLength(1)
    expect(timelines[0].map((e) => ({ tick: e.tick, clef: e.clefHref, yRel: e.clefYRel, key: e.keyCount }))).toEqual([
      { tick: 0, clef: '#E050', yRel: 540, key: 2 },
      { tick: 1920, clef: '#E062', yRel: 180, key: 2 },
      { tick: 3360, clef: '#E050', yRel: 540, key: 0 },
    ])

    // 3. Malformed <staves>1000000000</staves> safely bounded without OOM
    const evilXml = `<score-partwise><part-list><score-part id="P1"><part-name>Evil</part-name></score-part></part-list>
      <part id="P1"><measure number="1"><attributes><staves>1000000000</staves></attributes></measure></part></score-partwise>`
    expect(extractFallbackStaffLabels(evilXml).length).toBeLessThanOrEqual(16)
  })

  it('provides continuous C1 PCHIP timeToTick/tickToTime with float-safe tickToBarBeat', () => {
    const pts: AlignmentPoint[] = [
      { tick: 0, m: 0, beat: 1, timeSec: 0 },
      { tick: 240, m: 1, beat: 1, timeSec: 1.5 }, // 160 ticks/s
      { tick: 960, m: 2, beat: 1, timeSec: 3.0 }, // 480 ticks/s (3x jump!)
      { tick: 1680, m: 3, beat: 1, timeSec: 6.0 }, // 240 ticks/s
      { tick: 1680, m: 3, beat: 1, timeSec: 6.5 }, // degenerate dq === 0 plateau
      { tick: 2400, m: 4, beat: 1, timeSec: 8.5 }, // 360 ticks/s
    ]

    // Exact integer knot hits
    for (const p of pts) {
      expect(timeToTick(p.timeSec, pts)).toBe(p.tick)
    }

    // Sub-tick continuous float output (no Math.round quantization)
    const tMid = timeToTick(0.753, pts)
    expect(Number.isInteger(tMid)).toBe(false)

    // Strict monotonicity, zero overshoot, and < 1e-4 round-trip inversion across dense sampling
    let prevTick = -1
    for (let t = 0; t <= 8.5; t += 0.025) {
      const q = timeToTick(t, pts)
      expect(q).toBeGreaterThanOrEqual(prevTick)
      expect(q).toBeGreaterThanOrEqual(0)
      expect(q).toBeLessThanOrEqual(2400)
      prevTick = q

      // Outside flat plateau [6.0, 6.5], inverse must round-trip within 1e-4 s
      if (t < 6.0 || t > 6.5) {
        const tBack = tickToTime(q, pts)
        expect(Math.abs(tBack - t)).toBeLessThan(1e-4)
      }
    }

    // Float-safe tickToBarBeat around pickup & barline boundaries
    const m0End = tickToBarBeat(239.99, PICKUP_3_8_METER)
    expect(m0End.m).toBe(0)
    expect(m0End.beat).toBe(1)
    expect(m0End.beatProgress).toBeGreaterThan(0.99)
    expect(m0End.beatProgress).toBeLessThanOrEqual(1)

    const m1Start = tickToBarBeat(240.0, PICKUP_3_8_METER)
    expect(m1Start.m).toBe(1)
    expect(m1Start.beat).toBe(1)
    expect(m1Start.beatProgress).toBeCloseTo(0, 6)

    const m1End = tickToBarBeat(959.99, PICKUP_3_8_METER)
    expect(m1End.m).toBe(1)
    expect(m1End.beat).toBe(3)
    expect(m1End.beatProgress).toBeGreaterThan(0.99)

    const m2Start = tickToBarBeat(960.01, PICKUP_3_8_METER)
    expect(m2Start.m).toBe(2)
    expect(m2Start.beat).toBe(1)
    expect(m2Start.beatProgress).toBeGreaterThanOrEqual(0)

    // Regression: EVERY measure 0..299 sought via tickToTime -> timeToTick must land in exact measure m (never m-1)
    const nonUniformPts: AlignmentPoint[] = []
    let curSec = 0
    for (let m = 0; m <= PICKUP_3_8_METER.totalMeasures; m++) {
      const tick = barBeatToTick(m, 1, PICKUP_3_8_METER)
      nonUniformPts.push({ tick, m, beat: 1, timeSec: Number(curSec.toFixed(3)) })
      curSec += m === 0 ? 0.67 : 1.7 + ((m * 13) % 7) * 0.14
    }
    const demoPts = normalizeAlignmentPoints(nonUniformPts, PICKUP_3_8_METER)
    for (let m = 0; m <= PICKUP_3_8_METER.totalMeasures; m++) {
      const targetTick = barBeatToTick(m, 1, PICKUP_3_8_METER)
      const seekSec = tickToTime(targetTick, demoPts)
      const resolvedTick = timeToTick(seekSec, demoPts)
      expect(resolvedTick).toBeGreaterThanOrEqual(targetTick)
      const resolvedBar = tickToBarBeat(resolvedTick, PICKUP_3_8_METER)
      expect(resolvedBar.m).toBe(m)
      expect(resolvedBar.beat).toBe(1)
    }
  })

  it('smooths non-uniform camera acceleration via zero-phase createSmoothScrollCamera while preserving exact endpoints and monotonicity', () => {
    // Construct realistic non-uniform barline + key-change + plateau knots
    const rawKnots = [
      { tick: 0, x: 500, mNum: 0 },
      { tick: 240, x: 1100, mNum: 1 }, // barline jump
      { tick: 480, x: 1350, mNum: 1 },
      { tick: 720, x: 1600, mNum: 1 },
      { tick: 960, x: 2400, mNum: 2 }, // wide key-change barline jump
      { tick: 1200, x: 2400, mNum: 2 }, // flat plateau (dx === 0)
      { tick: 1440, x: 2650, mNum: 2 },
      { tick: 1680, x: 3500, mNum: 3 },
      { tick: 1920, x: 3800, mNum: 3 },
      { tick: 2160, x: 4100, mNum: 3 },
      { tick: 2400, x: 5100, mNum: 4 },
      { tick: 3120, x: 5800, mNum: 5 },
    ]
    const exact = createPchipScrollCamera(rawKnots)
    const smooth = createSmoothScrollCamera(exact, 0.7 * 720)

    // Exact endpoints & stateless determinism
    expect(smooth.xAtTick(0)).toBe(exact.xAtTick(0))
    expect(smooth.xAtTick(3120)).toBe(exact.xAtTick(3120))
    expect(smooth.xAtTick(1500)).toBe(smooth.xAtTick(1500))

    // Monotonicity + >= 10x RMS acceleration reduction
    const dt = 20
    const sample = (cam: typeof exact) => {
      const xs: number[] = []
      for (let t = 0; t <= 3120; t += dt) xs.push(cam.xAtTick(t))
      let sumSqAcc = 0
      for (let i = 1; i < xs.length - 1; i++) {
        expect(xs[i]).toBeGreaterThanOrEqual(xs[i - 1])
        const acc = (xs[i + 1] - 2 * xs[i] + xs[i - 1]) / (dt * dt)
        sumSqAcc += acc * acc
      }
      return Math.sqrt(sumSqAcc / (xs.length - 2))
    }

    const rmsExact = sample(exact)
    const rmsSmooth = sample(smooth)
    expect(rmsExact / rmsSmooth).toBeGreaterThan(10)

    // Short 1-bar snippet safety (3 * sigma > totalSpan)
    const shortExact = createPchipScrollCamera([
      { tick: 0, x: 100, mNum: 1 },
      { tick: 360, x: 350, mNum: 1 },
      { tick: 720, x: 900, mNum: 1 },
    ])
    const shortSmooth = createSmoothScrollCamera(shortExact, 1200)
    expect(shortSmooth.xAtTick(0)).toBe(100)
    expect(shortSmooth.xAtTick(720)).toBe(900)
    expect(shortSmooth.xAtTick(360)).toBeGreaterThanOrEqual(100)
    expect(shortSmooth.xAtTick(360)).toBeLessThanOrEqual(900)
  })

  it('keeps constrained createSmoothScrollCamera tightly anchored to dense 32nd-note ornaments after a long sustained note', () => {
    // Models Mahler 9 IV m.1–2: beat-1 synthetic rest, sustained Ab4 (840 ticks), four 32nd-note
    // grupetto attacks (60 ticks each) with wide accidental spacing (Bbb4, Ab4, Gnat4, Ab4),
    // followed by m.2 downbeat Cb5 and a 1200-tick sustain + synthetic empty-bar jump.
    const knots = [
      { tick: 0, x: 1000, mNum: 1 },     // synthetic leading-rest bar start
      { tick: 480, x: 1400, mNum: 1 },   // m.1 b2 Ab3 (real attack)
      { tick: 840, x: 1800, mNum: 1 },   // m.1 b2.75 Ab4 840-tick sustain (real attack)
      { tick: 1680, x: 2400, mNum: 1 },  // m.1 b4.5 grupetto #1 Bbb4 (wide double-flat)
      { tick: 1740, x: 2850, mNum: 1 },  // m.1 b4.625 grupetto #2 Ab4
      { tick: 1800, x: 3250, mNum: 1 },  // m.1 b4.75 grupetto #3 Gnat4
      { tick: 1860, x: 3650, mNum: 1 },  // m.1 b4.875 grupetto #4 Ab4
      { tick: 1920, x: 4200, mNum: 2 },  // m.2 b1 Cb5 (1200-tick sustain)
      { tick: 3120, x: 5000, mNum: 2 },  // m.2 b3.5 Bbb4
      { tick: 3840, x: 5900, mNum: 3 },  // synthetic empty barline jump (unconstrained)
      { tick: 4800, x: 6500, mNum: 3 },  // m.3 b3 real attack
      { tick: 5760, x: 7400, mNum: 4 },  // terminal boundary
    ]
    const syntheticTicks = new Set([0, 3840, 5760])
    const realAttacks = knots.filter((k) => !syntheticTicks.has(k.tick))

    const exact = createPchipScrollCamera(knots)
    const sigma = 0.35 * 1920
    const unconstrained = createSmoothScrollCamera(exact, sigma)
    const constrained = createSmoothScrollCamera(exact, sigma, {
      attacks: realAttacks,
      maxSpacingFraction: 0.15,
    })

    // Confirm the unconstrained Gaussian reproduces the >1 notehead (>600 world units) drift at grupetto entry
    expect(Math.abs(unconstrained.xAtTick(1680) - 2400)).toBeGreaterThan(500)
    expect(Math.abs(unconstrained.xAtTick(1920) - 4200)).toBeGreaterThan(500)

    // Constrained camera must keep EVERY real attack (especially each 32nd-note grupetto notehead)
    // strictly within <= 15% of its tighter adjacent attack spacing (never 1–2 noteheads ahead/behind)
    const fullAnchors = [knots[0], ...realAttacks, knots[knots.length - 1]]
    for (let i = 1; i < fullAnchors.length - 1; i++) {
      const k = fullAnchors[i]
      const minGap = Math.min(k.x - fullAnchors[i - 1].x, fullAnchors[i + 1].x - k.x)
      const err = Math.abs(constrained.xAtTick(k.tick) - k.x)
      expect(err, `tick=${k.tick}`).toBeLessThanOrEqual(0.15 * minGap + 1e-6)
    }

    // Exact endpoints, strict monotonicity on fine 10-tick grid, and random-order determinism
    expect(constrained.xAtTick(0)).toBe(1000)
    expect(constrained.xAtTick(5760)).toBe(7400)
    let prevX = -Infinity
    const sampleTicks: number[] = []
    for (let t = 0; t <= 5760; t += 10) {
      const x = constrained.xAtTick(t)
      expect(x).toBeGreaterThanOrEqual(prevX)
      prevX = x
      sampleTicks.push(t)
    }
    for (let i = sampleTicks.length - 1; i >= 0; i -= 17) {
      const t = sampleTicks[i]
      expect(constrained.xAtTick(t)).toBe(constrained.xAtTick(t))
    }

    // Unconstrained synthetic barline jump at tick 3840 stays smoothly blended (lower RMS acceleration than exact)
    const rmsWindow = (cam: typeof exact, tStart: number, tEnd: number) => {
      const dt = 20
      const xs: number[] = []
      for (let t = tStart; t <= tEnd; t += dt) xs.push(cam.xAtTick(t))
      let s = 0
      for (let i = 1; i < xs.length - 1; i++) {
        const a = (xs[i + 1] - 2 * xs[i] + xs[i - 1]) / (dt * dt)
        s += a * a
      }
      return Math.sqrt(s / (xs.length - 2))
    }
    expect(rmsWindow(constrained, 3200, 4700)).toBeLessThan(rmsWindow(exact, 3200, 4700))

    // Equal-X plateau under constraints preserves exact plateau & tickAtX earliest/latest bias
    const plateauKnots = [
      { tick: 0, x: 100, mNum: 1 },
      { tick: 480, x: 500, mNum: 1 },
      { tick: 960, x: 500, mNum: 1 },
      { tick: 1920, x: 1400, mNum: 2 },
    ]
    const plateauCam = createSmoothScrollCamera(createPchipScrollCamera(plateauKnots), 300, {
      attacks: plateauKnots.slice(1, 3),
      maxSpacingFraction: 0.15,
    })
    expect(plateauCam.xAtTick(480)).toBe(500)
    expect(plateauCam.xAtTick(720)).toBe(500)
    expect(plateauCam.xAtTick(960)).toBe(500)
    expect(plateauCam.tickAtX(500, 'earliest')).toBe(480)
    expect(plateauCam.tickAtX(500, 'latest')).toBe(960)

    // Micro-tick trailing ornament near barEnd-1 must not freeze-then-teleport across the barline
    const graceLeapKnots = [
      { tick: 0, x: 0, mNum: 1 },
      { tick: 1800, x: 1800, mNum: 1 },
      { tick: 1892, x: 1800, mNum: 1 }, // trailing 32nd grace note clamped near barEnd
      { tick: 1920, x: 2400, mNum: 2 }, // wide barline leap over only 28 ticks
      { tick: 3840, x: 4320, mNum: 3 },
    ]
    const graceCam = createSmoothScrollCamera(createPchipScrollCamera(graceLeapKnots), 500, {
      attacks: graceLeapKnots.slice(1, 4),
      maxSpacingFraction: 0.15,
    })
    // Between tick 1800 and 1892 the camera must keep gliding smoothly instead of freezing at 1800
    expect(graceCam.xAtTick(1860) - graceCam.xAtTick(1800)).toBeGreaterThan(80)
    // And across the final 28 ticks (1892..1920) it must not teleport hundreds of world units
    expect(graceCam.xAtTick(1920) - graceCam.xAtTick(1892)).toBeLessThan(260)
  })

  it('interpolates live audio smoothly via PLL without breaking deterministic window.__renderAt', async () => {
    const rafQueue: Array<(now: number) => void> = []
    const origRaf = globalThis.requestAnimationFrame
    const origCaf = globalThis.cancelAnimationFrame
    const origAudio = globalThis.Audio

    let mockAudio!: {
      preload: string
      src: string
      currentTime: number
      duration: number
      playbackRate: number
      defaultPlaybackRate: number
      paused: boolean
      seeking: boolean
      readyState: number
      listeners: Map<string, Set<() => void>>
      addEventListener: (ev: string, cb: () => void) => void
      removeEventListener: (ev: string, cb: () => void) => void
      dispatch: (ev: string) => void
      play: () => Promise<void>
      pause: () => void
      load: () => void
      removeAttribute: (name: string) => void
    }

    globalThis.requestAnimationFrame = ((cb: (now: number) => void) => {
      rafQueue.push(cb)
      return rafQueue.length
    }) as typeof requestAnimationFrame
    globalThis.cancelAnimationFrame = (() => {
      rafQueue.length = 0
    }) as typeof cancelAnimationFrame

    class MockAudio {
      preload = 'auto'
      src = ''
      currentTime = 0
      duration = 100
      playbackRate = 1
      defaultPlaybackRate = 1
      paused = true
      seeking = false
      readyState = 4
      listeners = new Map<string, Set<() => void>>()
      constructor() {
        mockAudio = this
      }
      addEventListener(ev: string, cb: () => void) {
        if (!this.listeners.has(ev)) this.listeners.set(ev, new Set())
        this.listeners.get(ev)!.add(cb)
      }
      removeEventListener(ev: string, cb: () => void) {
        this.listeners.get(ev)?.delete(cb)
      }
      dispatch(ev: string) {
        for (const cb of this.listeners.get(ev) ?? []) cb()
      }
      async play() {
        this.paused = false
      }
      pause() {
        this.paused = true
      }
      load() {}
      removeAttribute(name: string) {
        if (name === 'src') this.src = ''
      }
    }
    globalThis.Audio = MockAudio as unknown as typeof Audio

    try {
      const slot = {
        id: 'real-1',
        label: 'Real FLAC',
        isDemoClock: false,
        objectUrl: 'blob:test',
        durationSec: 100,
        globalDelayMs: 0,
        alignment: [
          { tick: 0, m: 0, beat: 1, timeSec: 0 },
          { tick: 215520, m: 299, beat: 3, timeSec: 100 },
        ],
      }
      const ctrl = new PlaybackController(PICKUP_3_8_METER, slot)
      ctrl.setRecording(slot, false)
      mockAudio.dispatch('loadedmetadata')

      const emitted: number[] = []
      ctrl.subscribe((f) => emitted.push(f.timeSec))

      // Start playback; simulate first rAF timestamp smaller than performance.now()
      await ctrl.play()
      emitted.length = 0
      const stepRaf = (ts: number) => {
        const cb = rafQueue.shift()
        expect(cb).toBeDefined()
        cb!(ts)
      }

      // First rAF seeds dt=0 (never negative) at audio.currentTime = 1.0
      mockAudio.currentTime = 1.0
      stepRaf(10)
      expect(emitted[emitted.length - 1]).toBeCloseTo(1.0, 5)

      // 4 consecutive 120Hz (8.33ms) frames while audio.currentTime stays frozen at 1.0 (plateau!)
      stepRaf(18.33)
      stepRaf(26.66)
      stepRaf(34.99)
      stepRaf(43.32)
      for (let i = 1; i < emitted.length; i++) {
        expect(emitted[i]).toBeGreaterThan(emitted[i - 1])
      }
      expect(emitted[emitted.length - 1]).toBeCloseTo(1.03332, 3)

      // Small negative jitter (-5ms) must NEVER reverse smoothed time
      const beforeJitter = emitted[emitted.length - 1]
      mockAudio.currentTime = 1.028
      stepRaf(51.65)
      expect(emitted[emitted.length - 1]).toBeGreaterThanOrEqual(beforeJitter)

      // Large jump (>0.15s) hard-snaps cleanly to exact raw audio time (no post-snap extra dt lead!)
      mockAudio.currentTime = 5.0
      stepRaf(59.98)
      expect(emitted[emitted.length - 1]).toBe(5.0)

      // Regular 60Hz (16.67ms) timestamps settle with zero systematic 1-frame lead
      let rafTs = 59.98
      let audioT = 5.0
      for (let k = 0; k < 10; k++) {
        rafTs += 16.6667
        audioT += 0.0166667
        mockAudio.currentTime = audioT
        stepRaf(rafTs)
      }
      expect(Math.abs(emitted[emitted.length - 1] - audioT)).toBeLessThan(0.002)

      // Waiting / stall freezes extrapolation when audio stops, then auto-clears if audio resumes advancing
      mockAudio.dispatch('waiting')
      const atStall = emitted[emitted.length - 1]
      stepRaf(rafTs + 8.33)
      stepRaf(rafTs + 16.66)
      expect(emitted[emitted.length - 1]).toBe(atStall)
      // Advancing raw audio automatically recovers even if 'playing' event never re-fires
      mockAudio.currentTime = audioT + 0.025
      stepRaf(rafTs + 25.0)
      const afterRecover = emitted[emitted.length - 1]
      stepRaf(rafTs + 33.33)
      expect(emitted[emitted.length - 1]).toBeGreaterThan(afterRecover)

      // Deterministic window.__renderAt(t): random access 50 -> 10 -> 50 bit-for-bit identical & immune to delayed loadedmetadata
      const f50a = ctrl.renderAtDeterministic(50)
      expect(ctrl.isDeterministic()).toBe(true)
      const f10 = ctrl.renderAtDeterministic(10)
      const f50b = ctrl.renderAtDeterministic(50)
      expect(f50b.perfTick).toBe(f50a.perfTick)
      expect(f50b.scoreTick).toBe(f50a.scoreTick)
      expect(f50b.timeSec).toBe(50)
      expect(f10.timeSec).toBe(10)
      mockAudio.dispatch('loadedmetadata')
      expect(ctrl.getFrame().timeSec).toBe(50)

      ctrl.dispose()
    } finally {
      globalThis.requestAnimationFrame = origRaf
      globalThis.cancelAnimationFrame = origCaf
      globalThis.Audio = origAudio
    }
  })

  it('resolves instrument SVG assets and localizes pinned left-gutter staff labels on i18n switch', () => {
    const tEn = (k: UIKey) => EN_MESSAGES[k]
    const tZh = (k: UIKey) => ZH_CN_MESSAGES[k] ?? EN_MESSAGES[k]

    // Every registered icon SVG asset loads as a valid SVG string from @assets/instruments
    for (const [id, svg] of Object.entries(INSTRUMENT_ICON_SVG)) {
      expect(svg, `icon ${id}`).toContain('<svg')
      expect(svg, `icon ${id}`).toMatch(/viewBox="0 0 \d+ \d+"/)
    }

    // Study-score condensed family labels localize cleanly in both EN and zh-CN
    expect(localizeStaffLabel('Woodwinds', tZh)).toBe('木管组')
    expect(localizeStaffLabel('Brass', tZh)).toBe('铜管与圆号')
    expect(localizeStaffLabel('Strings (High)', tZh)).toBe('高音弦乐')
    expect(localizeStaffLabel('Strings (Low)', tZh)).toBe('低音弦乐')
    expect(localizeStaffLabel('Harp / Keys', tZh)).toBe('竖琴与键盘')
    expect(localizeStaffLabel('Harp / Keys', tEn)).toBe('Harp / Keys')

    // Individual instruments + trailing qualifiers + unrecognized custom names
    expect(localizeStaffLabel('Violin I', tZh)).toBe('第一小提琴')
    expect(localizeStaffLabel('Violoncello', tZh)).toBe('大提琴')
    expect(localizeStaffLabel('Horn 1', tZh)).toBe('圆号 1')
    expect(localizeStaffLabel('Harp (RH)', tZh)).toBe('竖琴 (RH)')
    expect(localizeStaffLabel('Violin', tZh)).toBe('小提琴')
    expect(localizeStaffLabel('Soloist', tZh)).toBe('Soloist')

    // Visual icon resolution distinguishes families and specific instruments
    expect(resolveStaffVisual('Woodwinds').iconId).toBe('woodwinds')
    expect(resolveStaffVisual('Brass').iconId).toBe('brass')
    expect(resolveStaffVisual('Strings (High)').iconId).toBe('strings_high')
    expect(resolveStaffVisual('Strings (Low)').iconId).toBe('strings_low')
    expect(resolveStaffVisual('Harp / Keys').iconId).toBe('harp_keys')
    expect(resolveStaffVisual('Piano').iconId).toBe('piano')
    expect(resolveStaffVisual('Trumpet').iconId).toBe('trumpet')
    expect(resolveStaffVisual('Trombone').iconId).toBe('trombone')
    expect(resolveStaffVisual('Organ').iconId).toBe('organ')
    expect(resolveStaffVisual('Oboe').iconId).toBe('oboe')
    expect(resolveStaffVisual('Viola').iconId).toBe('viola')
    expect(resolveStaffVisual('Violoncello').iconId).toBe('cello')
    expect(resolveStaffVisual('Contrabass').iconId).toBe('contrabass')

    // StaffGutterController mounts <symbol> + <use> icons and updates labels in-place
    const stage = document.createElement('div')
    const geoms: StaffGeom[] = [
      { staffIdx: 0, label: 'Woodwinds', topY: 0, bottomY: 720, centerY: 360, height: 720, lineCount: 5 },
      { staffIdx: 1, label: 'Brass', topY: 1000, bottomY: 1720, centerY: 1360, height: 720, lineCount: 5 },
      { staffIdx: 2, label: 'Harp / Keys', topY: 2000, bottomY: 2720, centerY: 2360, height: 720, lineCount: 5 },
    ]
    const gutter = createStaffGutterController(
      stage,
      null,
      'test',
      geoms,
      [[], [], []],
      geoms.map((g) => localizeStaffLabel(g.label, tEn))
    )
    expect(gutter.gutterSvg.querySelectorAll('defs > symbol').length).toBe(3)
    expect(gutter.rows.map((r) => r.iconId)).toEqual(['woodwinds', 'brass', 'harp_keys'])
    expect(gutter.rows.map((r) => r.labelText.textContent)).toEqual([
      'Woodwinds',
      'Brass',
      'Harp / Keys',
    ])

    gutter.updateLayout(184, 500, 0.055, 0)
    expect(gutter.rows[0].iconUse.style.display).not.toBe('none')

    // Instant locale switch updates text in-place without recreating rows
    gutter.updateLabels(geoms.map((g) => localizeStaffLabel(g.label, tZh)))
    expect(gutter.rows.map((r) => r.labelText.textContent)).toEqual([
      '木管组',
      '铜管与圆号',
      '竖琴与键盘',
    ])

    // Ultra-narrow gutter hides icons gracefully
    gutter.updateLayout(84, 500, 0.055, 0)
    expect(gutter.rows[0].iconUse.style.display).toBe('none')
  })

  it('skips redundant DOM style/class writes on sustained notes and unchanged chords in applyActiveHighlights', () => {
    const svgNs = 'http://www.w3.org/2000/svg'
    const ch1 = document.createElementNS(svgNs, 'g') as SVGGElement
    const n1 = document.createElementNS(svgNs, 'g') as SVGGElement
    const n2 = document.createElementNS(svgNs, 'g') as SVGGElement
    const n3 = document.createElementNS(svgNs, 'g') as SVGGElement
    ch1.appendChild(n1)
    ch1.appendChild(n2)

    const idx = {
      noteMap: new Map([
        ['n1', n1],
        ['n2', n2],
        ['n3', n3],
      ]),
      noteToChord: new Map([
        ['n1', ch1],
        ['n2', ch1],
      ]),
      chordToNoteIds: new Map([[ch1, ['n1', 'n2']]]),
    }
    let active = applyActiveHighlights(['n1', 'n2'], new Set(), idx, false)

    const spyN1Class = vi.spyOn(n1.classList, 'add')
    const spyN2Class = vi.spyOn(n2.classList, 'add')
    const spyCh1Class = vi.spyOn(ch1.classList, 'add')

    // Sustained n1 & n2 stay active while unrelated n3 enters -> zero writes on n1, n2, ch1
    active = applyActiveHighlights(['n1', 'n2', 'n3'], active, idx, false)
    expect(spyN1Class).not.toHaveBeenCalled()
    expect(spyN2Class).not.toHaveBeenCalled()
    expect(spyCh1Class).not.toHaveBeenCalled()
    expect(n3.classList.contains('fm-note-active')).toBe(true)

    // When forceRefresh is true, sustained notes & chords DO update
    active = applyActiveHighlights(['n1', 'n2', 'n3'], active, idx, true)
    expect(spyN1Class).toHaveBeenCalledTimes(1)
    expect(spyCh1Class).toHaveBeenCalledTimes(1)
  })

  it('preserves exact sibling order across Comment-anchored SVG virtualization and cleans highlights on detached notes', () => {
    const svgNs = 'http://www.w3.org/2000/svg'
    const sys1 = document.createElementNS(svgNs, 'g')
    const barline = document.createElementNS(svgNs, 'path')
    barline.setAttribute('id', 'lead-bar')
    const brace = document.createElementNS(svgNs, 'g')
    brace.setAttribute('id', 'brace')
    const m1 = document.createElementNS(svgNs, 'g')
    m1.setAttribute('id', 'm1')
    const ending = document.createElementNS(svgNs, 'g')
    ending.setAttribute('id', 'volta-1')
    const m2 = document.createElementNS(svgNs, 'g')
    m2.setAttribute('id', 'm2')
    const mileEnd = document.createElementNS(svgNs, 'g')
    mileEnd.setAttribute('id', 'mile-end')

    const sys2 = document.createElementNS(svgNs, 'g')
    const m3 = document.createElementNS(svgNs, 'g')
    m3.setAttribute('id', 'm3')

    sys1.append(barline, brace, m1, ending, m2, mileEnd)
    sys2.append(m3)

    const items: Array<AnchoredVirtualItem & { id: string }> = [m1, m2, m3].map((el) => {
      const parent = el.parentNode
      const anchor = document.createComment('')
      parent!.insertBefore(anchor, el.nextSibling)
      return { id: el.id, el, parent, anchor, attached: true }
    })

    const childIds = (parent: Element) => Array.from(parent.children).map((c) => c.id)

    // Detach m1 & m3, keep m2
    syncAnchoredVirtualList(items, (it) => it.id === 'm2')
    expect(childIds(sys1)).toEqual(['lead-bar', 'brace', 'volta-1', 'm2', 'mile-end'])
    expect(childIds(sys2)).toEqual([])

    // Random-access jump: re-attach m1 & m3, detach m2 -> exact original positions restored
    syncAnchoredVirtualList(items, (it) => it.id !== 'm2')
    expect(childIds(sys1)).toEqual(['lead-bar', 'brace', 'm1', 'volta-1', 'mile-end'])
    expect(childIds(sys2)).toEqual(['m3'])

    // Re-attach all -> exact original order
    syncAnchoredVirtualList(items, () => true)
    expect(childIds(sys1)).toEqual(['lead-bar', 'brace', 'm1', 'volta-1', 'm2', 'mile-end'])
    expect(childIds(sys2)).toEqual(['m3'])

    // Highlight cleanup works on detached SVG note/chord elements (no stale blue note after re-attach)
    const ch = document.createElementNS(svgNs, 'g') as SVGGElement
    const noteA = document.createElementNS(svgNs, 'g') as SVGGElement
    const noteB = document.createElementNS(svgNs, 'g') as SVGGElement
    ch.append(noteA, noteB)
    m1.appendChild(ch)

    const idx = {
      noteMap: new Map([
        ['a', noteA],
        ['b', noteB],
      ]),
      noteToChord: new Map([
        ['a', ch],
        ['b', ch],
      ]),
      chordToNoteIds: new Map([[ch, ['a', 'b']]]),
    }
    let active = applyActiveHighlights(['a', 'b'], new Set(), idx, false)
    // Detach m1 simulating far seek, then turn off noteA while noteB sustains
    syncAnchoredVirtualList(items, (it) => it.id !== 'm1')
    active = applyActiveHighlights(['b'], active, idx, false)
    // Re-attach m1: noteA must be clean, noteB & chord must still be active
    syncAnchoredVirtualList(items, () => true)
    expect(noteA.classList.contains('fm-note-active')).toBe(false)
    expect(noteB.classList.contains('fm-note-active')).toBe(true)
    expect(ch.classList.contains('fm-chord-active')).toBe(true)
  })

  it('enforces zero stroke-bbox reflow in active note CSS and bounds computeStripWidth across DPR/viewports', () => {
    const css = fs.readFileSync(path.join(REPO_ROOT, 'web/src/index.css'), 'utf8')
    const blocks = Array.from(css.matchAll(/([^{}]+)\{([^{}]+)\}/g)).map((m) => ({
      selectors: m[1]
        .split(',')
        .map((s) => s.replace(/\/\*[\s\S]*?\*\//g, '').trim())
        .filter(Boolean),
      body: m[2],
    }))

    // No rule with `stroke:` may target .note.fm-note-* itself, any `use`, or bare chord containers
    for (const block of blocks) {
      if (!/\bstroke\s*:/.test(block.body)) continue
      for (const sel of block.selectors) {
        if (
          !sel.includes('fm-note-active') &&
          !sel.includes('fm-chord-active') &&
          !sel.includes('fm-note-motif') &&
          !sel.includes('fm-chord-motif') &&
          !sel.includes('fm-beam-motif')
        ) {
          continue
        }
        expect(sel).not.toMatch(/\.note\.fm-note-(active|motif)\s*$/)
        expect(sel).not.toMatch(/\buse\s*$/)
        expect(sel).not.toMatch(/>\s*\.(stem|flag|dots|artic)\s*$/)
      }
    }

    // Native-stroke rules must cover all 5 Verovio stroke primitives on both active and persistent motif notes/chords
    const strokeSelectors = blocks
      .filter((b) => /\bstroke\s*:/.test(b.body))
      .flatMap((b) => b.selectors)
    for (const prim of ['path', 'rect', 'ellipse', 'polygon', 'polyline']) {
      expect(strokeSelectors.some((s) => s.includes(`.note.fm-note-active ${prim}`))).toBe(true)
      expect(strokeSelectors.some((s) => s.includes(`.chord.fm-chord-active > .stem ${prim}`))).toBe(true)
      expect(strokeSelectors.some((s) => s.includes(`.note.fm-note-motif ${prim}`))).toBe(true)
      expect(strokeSelectors.some((s) => s.includes(`.chord.fm-chord-motif > .stem ${prim}`))).toBe(true)
    }

    // Fill rules must not flood-fill path[fill="none"]
    expect(css).toContain('.note.fm-note-active path:not([fill="none"])')
    expect(css).toContain('.note.fm-note-motif path:not([fill="none"])')
    expect(css).toContain('.beam.fm-beam-motif > polygon')

    // computeStripWidth bounds: >= scoreAreaW + 128, forward slack <= 1024, and <= 10240 device px
    for (const [scoreAreaW, dpr] of [
      [880, 2],
      [1250, 2],
      [2360, 2],
      [2360, 3],
      [600, 1],
    ] as const) {
      const w = computeStripWidth(scoreAreaW, dpr)
      expect(w).toBeGreaterThanOrEqual(scoreAreaW + 128)
      expect(w - scoreAreaW).toBeLessThanOrEqual(1024)
      if (scoreAreaW + 128 <= Math.floor(10240 / dpr)) {
        expect(w * dpr).toBeLessThanOrEqual(10240)
      }
    }
  })
})

