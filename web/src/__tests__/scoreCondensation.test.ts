// @vitest-environment jsdom
import { strToU8, zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import {
  extractMusicXmlFromMxlBuffer,
  normalizeFullScoreMusicXml,
  validateReductionMapMeta,
} from '../core/fullScoreNormalizer'
import { localizeStaffLabel } from '../core/instrumentAssets'
import type { MeterSpec } from '../core/types'
import { barBeatToTick } from '../core/tickMapper'
import { EN_MESSAGES } from '../i18n/en'
import { ZH_CN_MESSAGES } from '../plugins/locales/zh-CN'
import {
  buildPartStaffMap,
  buildTimemapTables,
  extractStaffGroups,
  resolveTargetStaffIndices,
} from '../plugins/score-verovio/timemapIndex'
import { buildCanonicalMeasureMapping } from '../plugins/score-verovio/scrollCamera'
import {
  CONTINUOUS_VEROVIO_OPTIONS,
  engraveContinuousScore,
  engravePagedScore,
  extractFallbackStaffLabels,
  injectMeiScoreOptimize,
  PAGED_VEROVIO_OPTIONS,
  runContinuousEngraving,
  runPagedEngraving,
  stripMultipleRestDirectives,
} from '../plugins/score-verovio/verovioToolkit'
import {
  buildStaffActivityIndex,
  findVisibleMeasureRange,
} from '../plugins/score-verovio/staffActivity'
import {
  computeCompactedVerticalLayout,
  computeContinuousScoreScale,
  computeMaxActiveCondensedWorldH,
  deriveDeterministicActiveMask,
  StaffCondensationController,
} from '../plugins/score-verovio/staffCondensation'
import {
  applyCondensationToMeasure,
  indexMeasureCondenseBinding,
} from '../plugins/score-verovio/staffSceneBindings'
import { resolveStaffLabels, type StaffGeom } from '../plugins/score-verovio/staffGutter'

const SYNTHETIC_FULL_METER: MeterSpec = {
  numerator: 3,
  denominator: 8,
  totalMeasures: 24,
  irregularBars: [{ m: 0, ticks: 240 }],
}

const SYNTHETIC_RMAP_RAW = {
  schemaVersion: 1,
  trimmedLeadInBars: 1,
  hasPickup: true,
  pickupTrimQl: 1.0,
}

/**
 * Build a self-contained 9-part (10-staff) orchestral MXL archive with:
 *  - 1 full lead-in rest bar (trimmedLeadInBars = 1)
 *  - 1 pickup bar with 1.0 ql leading rest (pickupTrimQl = 1.0), grand-staff Harp I rests,
 *    Violin I Eb4 pickup eighth, and P1 negative-offset + duplicate BPM 20 directions
 *  - 24 full 3/8 bars (m.1..4 tutti, m.5..24 strings-only so page 2 condenses to staves 6..10)
 */
function buildSyntheticOrchestralMxl(): Uint8Array {
  const parts: Array<{
    id: string
    name: string
    staves?: number
    clef: [string, number]
    step: string
    oct: number
    isString?: boolean
  }> = [
    { id: 'P1', name: 'Flute I', clef: ['G', 2], step: 'E', oct: 5 },
    { id: 'P2', name: 'Horn in F', clef: ['G', 2], step: 'C', oct: 4 },
    { id: 'P3', name: 'Harp I', staves: 2, clef: ['G', 2], step: 'A', oct: 4 },
    { id: 'P4', name: 'Harp II', clef: ['G', 2], step: 'A', oct: 4 },
    { id: 'P5', name: 'Violin I', clef: ['G', 2], step: 'E', oct: 4, isString: true },
    { id: 'P6', name: 'Violin II', clef: ['G', 2], step: 'C', oct: 4, isString: true },
    { id: 'P7', name: 'Viola', clef: ['C', 3], step: 'A', oct: 3, isString: true },
    { id: 'P8', name: 'Violoncello', clef: ['F', 4], step: 'E', oct: 3, isString: true },
    { id: 'P9', name: 'Contrabass', clef: ['F', 4], step: 'A', oct: 2, isString: true },
  ]

  const partList = parts
    .map((p) => `    <score-part id="${p.id}"><part-name>${p.name}</part-name></score-part>`)
    .join('\n')

  const partsXml = parts
    .map((p) => {
      const attrs = p.staves === 2
        ? `<attributes><divisions>2016</divisions><key><fifths>-4</fifths></key><time><beats>3</beats><beat-type>8</beat-type></time><staves>2</staves><clef number="1"><sign>G</sign><line>2</line></clef><clef number="2"><sign>F</sign><line>4</line></clef></attributes>`
        : `<attributes><divisions>2016</divisions><key><fifths>-4</fifths></key><time><beats>3</beats><beat-type>8</beat-type></time><clef><sign>${p.clef[0]}</sign><line>${p.clef[1]}</line></clef></attributes>`

      const fullRest = p.staves === 2
        ? `<note><rest measure="yes"/><duration>3024</duration><voice>1</voice><staff>1</staff></note><backup><duration>3024</duration></backup><note><rest measure="yes"/><duration>3024</duration><voice>2</voice><staff>2</staff></note>`
        : `<note><rest measure="yes"/><duration>3024</duration><voice>1</voice></note>`

      const fullActive = p.staves === 2
        ? `<note><pitch><step>${p.step}</step><octave>${p.oct}</octave></pitch><duration>1008</duration><voice>1</voice><type>eighth</type><staff>1</staff></note><note><pitch><step>${p.step}</step><octave>${p.oct}</octave></pitch><duration>1008</duration><voice>1</voice><type>eighth</type><staff>1</staff></note><note><pitch><step>${p.step}</step><octave>${p.oct}</octave></pitch><duration>1008</duration><voice>1</voice><type>eighth</type><staff>1</staff></note><backup><duration>3024</duration></backup><note><pitch><step>A</step><octave>2</octave></pitch><duration>3024</duration><voice>2</voice><type>quarter</type><dot/><staff>2</staff></note>`
        : `<note><pitch><step>${p.step}</step><octave>${p.oct}</octave></pitch><duration>1008</duration><voice>1</voice><type>eighth</type></note><note><pitch><step>${p.step}</step><octave>${p.oct}</octave></pitch><duration>1008</duration><voice>1</voice><type>eighth</type></note><note><pitch><step>${p.step}</step><octave>${p.oct}</octave></pitch><duration>1008</duration><voice>1</voice><type>eighth</type></note>`

      const measures: string[] = []
      // Measure 0: silent lead-in bar (trimmed by trimmedLeadInBars = 1)
      measures.push(`    <measure number="1">${attrs}${fullRest}</measure>`)

      // Measure 1 (becomes canonical m=0 implicit pickup after trim of 1.0 ql = 2016 divs)
      let pickupBody = fullRest
      if (p.id === 'P5') {
        pickupBody = `<note><rest/><duration>2016</duration><voice>1</voice><type>quarter</type></note><note><pitch><step>E</step><alter>-1</alter><octave>4</octave></pitch><duration>1008</duration><voice>1</voice><type>eighth</type></note>`
      } else if (p.id === 'P1') {
        pickupBody = `<direction><direction-type><words>Andante</words></direction-type><offset>-252</offset><sound tempo="20"/></direction><direction><direction-type><words>dup</words></direction-type><sound tempo="20"/></direction>${fullRest}`
      }
      measures.push(`    <measure number="2">${pickupBody}</measure>`)

      // Full bars m=1..24
      for (let m = 1; m <= 24; m++) {
        const active = p.isString || m <= 4
        measures.push(`    <measure number="${m + 2}">${active ? fullActive : fullRest}</measure>`)
      }
      return `  <part id="${p.id}">\n${measures.join('\n')}\n  </part>`
    })
    .join('\n')

  const scoreXml = `<?xml version="1.0" encoding="UTF-8"?>\n<score-partwise version="3.1">\n  <part-list>\n${partList}\n  </part-list>\n${partsXml}\n</score-partwise>`
  const containerXml = `<?xml version="1.0" encoding="UTF-8"?>\n<container><rootfiles><rootfile full-path="score.xml"/></rootfiles></container>`
  return zipSync({
    'META-INF/container.xml': strToU8(containerXml),
    'score.xml': strToU8(scoreXml),
  })
}

const tEn = (k: keyof typeof EN_MESSAGES) => EN_MESSAGES[k]
const tZh = (k: keyof typeof EN_MESSAGES) => ZH_CN_MESSAGES[k] ?? EN_MESSAGES[k]

describe('Full score normalization & MXL extraction (C2, C3, M14, M15)', () => {
  it('extracts and strictly normalizes synthetic orchestral full.mxl to canonical 25-bar pickup grid', () => {
    const buf = buildSyntheticOrchestralMxl()
    const rmap = validateReductionMapMeta(SYNTHETIC_RMAP_RAW)
    expect(rmap).toBeDefined()
    expect(rmap?.trimmedLeadInBars).toBe(1)
    expect(rmap?.pickupTrimQl).toBe(1.0)

    const rawXml = extractMusicXmlFromMxlBuffer(buf)
    expect(rawXml.length).toBeGreaterThan(10_000)

    const normXml = normalizeFullScoreMusicXml(rawXml, SYNTHETIC_FULL_METER, rmap)
    const doc = new DOMParser().parseFromString(normXml, 'application/xml')
    expect(doc.querySelector('parsererror')).toBeNull()

    const parts = Array.from(doc.querySelectorAll('score-partwise > part'))
    expect(parts.length).toBe(9)

    // Every part has 25 canonical measures numbered 0..24 with m=0 implicit
    for (const part of parts) {
      const ms = Array.from(part.children).filter((c) => c.tagName === 'measure')
      expect(ms.length).toBe(25)
      expect(ms[0].getAttribute('number')).toBe('0')
      expect(ms[0].getAttribute('implicit')).toBe('yes')
      expect(ms[24].getAttribute('number')).toBe('24')
    }

    // C2: Harp I (P3) grand-staff m=0 must have valid chronology: rest(1008) -> backup(1008) -> rest(1008)
    const p3 = doc.querySelector('part[id="P3"]')!
    const p3m0 = Array.from(p3.children).find((c) => c.tagName === 'measure')!
    const p3Events = Array.from(p3m0.children).filter(
      (c) => c.tagName === 'note' || c.tagName === 'backup' || c.tagName === 'forward'
    )
    expect(p3Events.map((e) => e.tagName)).toEqual(['note', 'backup', 'note'])
    expect(p3Events[0].querySelector('duration')?.textContent).toBe('1008')
    expect(p3Events[0].querySelector('type')?.textContent).toBe('eighth')
    expect(p3Events[0].querySelector('rest')?.getAttribute('measure')).toBeNull()
    expect(p3Events[1].querySelector('duration')?.textContent).toBe('1008')
    expect(p3Events[2].querySelector('duration')?.textContent).toBe('1008')
    expect(p3Events[2].querySelector('type')?.textContent).toBe('eighth')

    // Violin I (P5) m=0 starts directly on the Eb4 pickup eighth note (no leading rests)
    const p5 = doc.querySelector('part[id="P5"]')!
    const p5m0 = Array.from(p5.children).find((c) => c.tagName === 'measure')!
    const p5Notes = Array.from(p5m0.children).filter((c) => c.tagName === 'note')
    expect(p5Notes.length).toBe(1)
    expect(p5Notes[0].querySelector('pitch > step')?.textContent).toBe('E')
    expect(p5Notes[0].querySelector('duration')?.textContent).toBe('1008')

    // C3: P1 m=0 must have no negative-offset directions and no duplicate BPM 20
    const p1 = doc.querySelector('part[id="P1"]')!
    const p1m0 = Array.from(p1.children).find((c) => c.tagName === 'measure')!
    const p1Dirs = Array.from(p1m0.children).filter((c) => c.tagName === 'direction')
    for (const d of p1Dirs) {
      const off = d.querySelector('offset')?.textContent
      if (off) expect(Number.parseInt(off, 10)).toBeGreaterThanOrEqual(0)
    }
    const bpm20Count = p1Dirs.filter((d) => d.querySelector('sound')?.getAttribute('tempo') === '20').length
    expect(bpm20Count).toBeLessThanOrEqual(1)

    // Staff groups couple Harp I (0-based staves 2, 3) and keep Harp II (4) independent
    const groups = extractStaffGroups(normXml)
    expect(groups.length).toBe(9)
    const harp1Group = groups.find((g) => g.length === 2)
    expect(harp1Group).toEqual([2, 3])
  })

  it('couples only grand-staff instruments (Harp/Piano) while keeping orchestral multi-staff sections independent', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <score-partwise version="3.1">
        <part-list>
          <score-part id="P1"><part-name>Horn 1–4 in F</part-name></score-part>
          <score-part id="P2"><part-name>Harp</part-name></score-part>
          <score-part id="P3"><part-name>Viola</part-name></score-part>
        </part-list>
        <part id="P1"><measure number="1"><attributes><staves>4</staves></attributes></measure></part>
        <part id="P2"><measure number="1"><attributes><staves>2</staves></attributes></measure></part>
        <part id="P3"><measure number="1"><attributes><staves>2</staves></attributes></measure></part>
      </score-partwise>`
    const groups = extractStaffGroups(xml)
    // Horn 1-4 -> 4 independent staves [0],[1],[2],[3]; Harp -> coupled [4,5]; Viola -> 2 independent staves [6],[7]
    expect(groups).toEqual([[0], [1], [2], [3], [4, 5], [6], [7]])
  })

  it('rejects lead-in trim atomically when a dropped bar contains a sounding note', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <score-partwise version="3.1">
        <part-list><score-part id="P1"><part-name>Violin I</part-name></score-part></part-list>
        <part id="P1">
          <measure number="1">
            <attributes><divisions>2</divisions><time><beats>3</beats><beat-type>8</beat-type></time></attributes>
            <note><pitch><step>C</step><octave>5</octave></pitch><duration>3</duration></note>
          </measure>
          <measure number="2"><note><rest/><duration>3</duration></note></measure>
        </part>
      </score-partwise>`
    expect(() =>
      normalizeFullScoreMusicXml(
        xml,
        { numerator: 3, denominator: 8, totalMeasures: 1 },
        { trimmedLeadInBars: 1, hasPickup: false, pickupTrimQl: 0, pickupPadLeftQl: 0 }
      )
    ).toThrow(/sounding notes/i)
  })

  it('H-01: preserves exact resolved onset, sound attr, and schema order for mid-rest directions', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <score-partwise version="3.1">
        <part-list><score-part id="P1"><part-name>Flute</part-name></score-part></part-list>
        <part id="P1">
          <measure number="1">
            <attributes><divisions>4</divisions><time><beats>3</beats><beat-type>8</beat-type></time></attributes>
            <direction placement="above">
              <direction-type><words>cresc.</words></direction-type>
              <offset sound="yes">5</offset>
              <sound dynamics="80"/>
            </direction>
            <note><rest/><duration>6</duration><voice>1</voice></note>
          </measure>
          <measure number="2"><note><rest/><duration>6</duration><voice>1</voice></note></measure>
        </part>
      </score-partwise>`
    const norm = normalizeFullScoreMusicXml(
      xml,
      { numerator: 3, denominator: 8, totalMeasures: 1, irregularBars: [{ m: 0, ticks: 240 }] },
      { trimmedLeadInBars: 0, hasPickup: true, pickupTrimQl: 1.0, pickupPadLeftQl: 1.0 }
    )
    const doc = new DOMParser().parseFromString(norm, 'application/xml')
    const m0 = doc.querySelector('part > measure')!
    const children = Array.from(m0.children)
    const dirIdx = children.findIndex((c) => c.tagName === 'direction')
    const noteIdx = children.findIndex((c) => c.tagName === 'note')
    // Emitted BEFORE the rest (outCursor = 0) with positive offset = 1 (original 5 - trim 4 = 1)
    expect(dirIdx).toBeGreaterThan(-1)
    expect(dirIdx).toBeLessThan(noteIdx)
    const dirEl = children[dirIdx]
    const offEl = dirEl.querySelector('offset')!
    expect(offEl.textContent).toBe('1')
    expect(offEl.getAttribute('sound')).toBe('yes')
    // Schema order: direction-type -> offset -> sound
    expect(Array.from(dirEl.children).map((c) => c.tagName)).toEqual([
      'direction-type',
      'offset',
      'sound',
    ])
  })

  it('H-02: rejects empty zero-div pickups and untrimmed full bars when meter declares a pickup', () => {
    const lowResBad = `<?xml version="1.0" encoding="UTF-8"?>
      <score-partwise version="3.1">
        <part-list><score-part id="P1"><part-name>Flute</part-name></score-part></part-list>
        <part id="P1">
          <measure number="1">
            <attributes><divisions>2</divisions><time><beats>3</beats><beat-type>8</beat-type></time></attributes>
            <note><rest/><duration>2</duration><voice>1</voice></note>
          </measure>
          <measure number="2"><note><rest/><duration>3</duration><voice>1</voice></note></measure>
        </part>
      </score-partwise>`
    expect(() =>
      normalizeFullScoreMusicXml(
        lowResBad,
        { numerator: 3, denominator: 8, totalMeasures: 1, irregularBars: [{ m: 0, ticks: 240 }] },
        { trimmedLeadInBars: 0, hasPickup: true, pickupTrimQl: 1.0, pickupPadLeftQl: 1.0 }
      )
    ).toThrow()

    const untrimmedFull = `<?xml version="1.0" encoding="UTF-8"?>
      <score-partwise version="3.1">
        <part-list><score-part id="P1"><part-name>Flute</part-name></score-part></part-list>
        <part id="P1">
          <measure number="1">
            <attributes><divisions>2</divisions><time><beats>3</beats><beat-type>8</beat-type></time></attributes>
            <note><rest/><duration>3</duration><voice>1</voice></note>
          </measure>
          <measure number="2"><note><rest/><duration>3</duration><voice>1</voice></note></measure>
        </part>
      </score-partwise>`
    expect(() =>
      normalizeFullScoreMusicXml(
        untrimmedFull,
        { numerator: 3, denominator: 8, totalMeasures: 1, irregularBars: [{ m: 0, ticks: 240 }] }
      )
    ).toThrow()
  })

  it('M-07: accepts valid grace-note chords starting right at the pickup trim boundary', () => {
    const graceChordXml = `<?xml version="1.0" encoding="UTF-8"?>
      <score-partwise version="3.1">
        <part-list><score-part id="P1"><part-name>Violin I</part-name></score-part></part-list>
        <part id="P1">
          <measure number="1">
            <attributes><divisions>4</divisions><time><beats>3</beats><beat-type>8</beat-type></time></attributes>
            <note><rest/><duration>4</duration><voice>1</voice></note>
            <note><grace/><pitch><step>D</step><octave>5</octave></pitch><voice>1</voice><type>16th</type></note>
            <note><grace/><chord/><pitch><step>F</step><octave>5</octave></pitch><voice>1</voice><type>16th</type></note>
            <note><pitch><step>E</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>eighth</type></note>
          </measure>
          <measure number="2"><note><rest/><duration>6</duration><voice>1</voice></note></measure>
        </part>
      </score-partwise>`
    const norm = normalizeFullScoreMusicXml(
      graceChordXml,
      { numerator: 3, denominator: 8, totalMeasures: 1, irregularBars: [{ m: 0, ticks: 240 }] },
      { trimmedLeadInBars: 0, hasPickup: true, pickupTrimQl: 1.0, pickupPadLeftQl: 1.0 }
    )
    const doc = new DOMParser().parseFromString(norm, 'application/xml')
    const notes = Array.from(doc.querySelectorAll('part > measure:first-child > note'))
    expect(notes.length).toBe(3)
    expect(notes[0].querySelector('grace')).not.toBeNull()
    expect(notes[1].querySelector('chord')).not.toBeNull()
    expect(notes[2].querySelector('duration')?.textContent).toBe('2')
  })

  it('strips hidden and isolated-punctuation playback-hack <direction> markings while keeping real tempo words', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <score-partwise version="3.1">
        <part-list><score-part id="P1"><part-name>Flute</part-name></score-part></part-list>
        <part id="P1">
          <measure number="1">
            <attributes><divisions>4</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
            <direction placement="above">
              <direction-type><words font-weight="bold">Sehr langsam</words></direction-type>
              <sound tempo="29"/>
            </direction>
            <direction placement="above">
              <direction-type><words font-weight="bold">.</words></direction-type>
              <sound tempo="15"/>
            </direction>
            <direction placement="above" print-object="no">
              <direction-type><words>hidden note</words></direction-type>
            </direction>
            <note><rest/><duration>16</duration><voice>1</voice></note>
          </measure>
        </part>
      </score-partwise>`
    const norm = normalizeFullScoreMusicXml(xml, { numerator: 4, denominator: 4, totalMeasures: 1 })
    const doc = new DOMParser().parseFromString(norm, 'application/xml')
    const words = Array.from(doc.querySelectorAll('direction words')).map((w) => w.textContent?.trim())
    expect(words).toEqual(['Sehr langsam'])
  })

  it('H-R1: rejects full 4/8 bar as pickup at divisions=1 and rejects fractional durations like 1.9', () => {
    const fullBarAtDiv1 = `<?xml version="1.0" encoding="UTF-8"?>
      <score-partwise version="3.1">
        <part-list><score-part id="P1"><part-name>Flute</part-name></score-part></part-list>
        <part id="P1">
          <measure number="1">
            <attributes><divisions>1</divisions><time><beats>4</beats><beat-type>8</beat-type></time></attributes>
            <note><rest/><duration>2</duration><voice>1</voice></note>
          </measure>
          <measure number="2"><note><rest/><duration>2</duration><voice>1</voice></note></measure>
        </part>
      </score-partwise>`
    expect(() =>
      normalizeFullScoreMusicXml(fullBarAtDiv1, {
        numerator: 4,
        denominator: 8,
        totalMeasures: 1,
        irregularBars: [{ m: 0, ticks: 240 }],
      })
    ).toThrow()

    const fractionalDur = `<?xml version="1.0" encoding="UTF-8"?>
      <score-partwise version="3.1">
        <part-list><score-part id="P1"><part-name>Flute</part-name></score-part></part-list>
        <part id="P1">
          <measure number="1">
            <attributes><divisions>2</divisions><time><beats>3</beats><beat-type>8</beat-type></time></attributes>
            <note><rest/><duration>1.9</duration><voice>1</voice></note>
          </measure>
          <measure number="2"><note><rest/><duration>3</duration><voice>1</voice></note></measure>
        </part>
      </score-partwise>`
    expect(() =>
      normalizeFullScoreMusicXml(fractionalDur, {
        numerator: 3,
        denominator: 8,
        totalMeasures: 1,
        irregularBars: [{ m: 0, ticks: 240 }],
      })
    ).toThrow(/non-integer/i)
  })

  it('M-R1: preserves fractional <offset> and splits decoupled <offset sound="no"> playback <sound>', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <score-partwise version="3.1">
        <part-list><score-part id="P1"><part-name>Flute</part-name></score-part></part-list>
        <part id="P1">
          <measure number="1">
            <attributes><divisions>4</divisions><time><beats>3</beats><beat-type>8</beat-type></time></attributes>
            <direction placement="above">
              <direction-type><words>poco</words></direction-type>
              <offset sound="yes">4.5</offset>
            </direction>
            <note><rest/><duration>6</duration><voice>1</voice></note>
            <direction placement="above">
              <direction-type><words>dim.</words></direction-type>
              <offset sound="no">-1</offset>
              <sound dynamics="80"/>
            </direction>
          </measure>
          <measure number="2"><note><rest/><duration>6</duration><voice>1</voice></note></measure>
        </part>
      </score-partwise>`
    const norm = normalizeFullScoreMusicXml(
      xml,
      { numerator: 3, denominator: 8, totalMeasures: 1, irregularBars: [{ m: 0, ticks: 240 }] },
      { trimmedLeadInBars: 0, hasPickup: true, pickupTrimQl: 1.0, pickupPadLeftQl: 1.0 }
    )
    const doc = new DOMParser().parseFromString(norm, 'application/xml')
    const m0 = doc.querySelector('part > measure')!
    const dirs = Array.from(m0.children).filter((c) => c.tagName === 'direction')

    // Fractional offset 4.5 - 4 = 0.5 preserved!
    const pocoDir = dirs.find((d) => d.textContent?.includes('poco'))!
    expect(pocoDir.querySelector('offset')?.textContent).toBe('0.5')

    // Visual "dim." at onset 1 (before rest, offset 1) while <sound dynamics="80"/> stays at playback onset 2 (after rest)!
    const dimDir = dirs.find((d) => d.textContent?.includes('dim.'))!
    expect(dimDir.querySelector('offset')?.textContent).toBe('1')
    expect(dimDir.querySelector('sound')).toBeNull()

    const m0Children = Array.from(m0.children)
    const noteIdx = m0Children.findIndex((c) => c.tagName === 'note')
    const soundOnlyIdx = m0Children.findIndex(
      (c) => c.tagName === 'direction' && c.querySelector('sound')?.getAttribute('dynamics') === '80'
    )
    expect(soundOnlyIdx).toBeGreaterThan(noteIdx)
    // M-01: Separated playback <direction> must carry a schema-required <direction-type>
    expect(m0Children[soundOnlyIdx].querySelector('direction-type')).not.toBeNull()

    // M-01 multi-voice: decoupled playback anchor falling inside another voice's sustained rest
    // gets explicit <offset sound="yes">1</offset> so playback timing is exact!
    const twoVoiceXml = `<?xml version="1.0" encoding="UTF-8"?>
      <score-partwise version="3.1">
        <part-list><score-part id="P1"><part-name>Flute</part-name></score-part></part-list>
        <part id="P1">
          <measure number="1">
            <attributes><divisions>4</divisions><time><beats>3</beats><beat-type>8</beat-type></time></attributes>
            <note><rest/><duration>6</duration><voice>1</voice></note>
            <backup><duration>6</duration></backup>
            <forward><duration>5</duration></forward>
            <direction placement="above">
              <direction-type><words>sfz</words></direction-type>
              <offset sound="no">-1</offset>
              <sound dynamics="95"/>
            </direction>
            <note><rest/><duration>1</duration><voice>2</voice></note>
          </measure>
          <measure number="2"><note><rest/><duration>6</duration><voice>1</voice></note></measure>
        </part>
      </score-partwise>`
    const normTwo = normalizeFullScoreMusicXml(
      twoVoiceXml,
      { numerator: 3, denominator: 8, totalMeasures: 1, irregularBars: [{ m: 0, ticks: 240 }] },
      { trimmedLeadInBars: 0, hasPickup: true, pickupTrimQl: 1.0, pickupPadLeftQl: 1.0 }
    )
    const docTwo = new DOMParser().parseFromString(normTwo, 'application/xml')
    const soundDir = Array.from(docTwo.querySelectorAll('part > measure:first-child > direction')).find(
      (d) => d.querySelector('sound')?.getAttribute('dynamics') === '95'
    )!
    expect(soundDir).toBeDefined()
    expect(soundDir.querySelector('direction-type')).not.toBeNull()
    expect(soundDir.querySelector('offset')?.textContent).toBe('1')
    expect(soundDir.querySelector('offset')?.getAttribute('sound')).toBe('yes')

    // M-01: Coincident direction WITHOUT an original <offset> acquiring a reconstructed offset must emit sound="yes"
    const noOrigOffsetXml = `<?xml version="1.0" encoding="UTF-8"?>
      <score-partwise version="3.1">
        <part-list><score-part id="P1"><part-name>Flute</part-name></score-part></part-list>
        <part id="P1">
          <measure number="1">
            <attributes><divisions>4</divisions><time><beats>3</beats><beat-type>8</beat-type></time></attributes>
            <note><rest/><duration>6</duration><voice>1</voice></note>
            <backup><duration>6</duration></backup>
            <forward><duration>5</duration></forward>
            <direction placement="above">
              <direction-type><words>A</words></direction-type>
              <sound dynamics="80"/>
            </direction>
            <note><rest/><duration>1</duration><voice>2</voice></note>
          </measure>
          <measure number="2"><note><rest/><duration>6</duration><voice>1</voice></note></measure>
        </part>
      </score-partwise>`
    const normNoOrig = normalizeFullScoreMusicXml(
      noOrigOffsetXml,
      { numerator: 3, denominator: 8, totalMeasures: 1, irregularBars: [{ m: 0, ticks: 240 }] },
      { trimmedLeadInBars: 0, hasPickup: true, pickupTrimQl: 1.0, pickupPadLeftQl: 1.0 }
    )
    const docNoOrig = new DOMParser().parseFromString(normNoOrig, 'application/xml')
    const dirA = Array.from(docNoOrig.querySelectorAll('part > measure:first-child > direction')).find(
      (d) => d.textContent?.includes('A')
    )!
    expect(dirA.querySelector('offset')?.textContent).toBe('1')
    expect(dirA.querySelector('offset')?.getAttribute('sound')).toBe('yes')

    // Explicit `<offset sound="no">0</offset>` is also coincident and must become sound="yes" when shifted
    const explicitZeroXml = noOrigOffsetXml.replace(
      '<sound dynamics="80"/>',
      '<offset sound="no">0</offset><sound dynamics="80"/>'
    )
    const normZero = normalizeFullScoreMusicXml(
      explicitZeroXml,
      { numerator: 3, denominator: 8, totalMeasures: 1, irregularBars: [{ m: 0, ticks: 240 }] },
      { trimmedLeadInBars: 0, hasPickup: true, pickupTrimQl: 1.0, pickupPadLeftQl: 1.0 }
    )
    const docZero = new DOMParser().parseFromString(normZero, 'application/xml')
    const dirZero = Array.from(docZero.querySelectorAll('part > measure:first-child > direction')).find(
      (d) => d.textContent?.includes('A')
    )!
    expect(dirZero.querySelector('offset')?.textContent).toBe('1')
    expect(dirZero.querySelector('offset')?.getAttribute('sound')).toBe('yes')
  })

  it('strips colored and hidden third-party analytical <lyric> annotations while preserving vocal lyrics', () => {
    const rawXml = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">
  <part-list>
    <score-part id="P1"><part-name>Flute 1</part-name></score-part>
    <score-part id="P2"><part-name>Soprano</part-name></score-part>
  </part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <note>
        <pitch><step>F</step><octave>5</octave></pitch>
        <duration>2</duration><voice>1</voice><type>half</type>
        <lyric number="1" color="#FF0000"><syllabic>single</syllabic><text>a</text></lyric>
      </note>
      <note>
        <pitch><step>A</step><alter>-1</alter><octave>5</octave></pitch>
        <duration>1</duration><voice>1</voice><type>quarter</type>
        <lyric number="1"><syllabic>single</syllabic><text color="#0000FF">b</text></lyric>
      </note>
      <note>
        <pitch><step>F</step><octave>5</octave></pitch>
        <duration>1</duration><voice>1</voice><type>quarter</type>
        <lyric number="1" print-object="no"><syllabic>single</syllabic><text>c</text></lyric>
      </note>
    </measure>
  </part>
  <part id="P2">
    <measure number="1">
      <attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <note>
        <pitch><step>C</step><octave>5</octave></pitch>
        <duration>2</duration><voice>1</voice><type>half</type>
        <lyric number="1"><syllabic>single</syllabic><text>Freu-</text></lyric>
      </note>
      <note>
        <pitch><step>D</step><octave>5</octave></pitch>
        <duration>2</duration><voice>1</voice><type>half</type>
        <lyric number="1" color="#000000"><syllabic>single</syllabic><text>de</text></lyric>
      </note>
    </measure>
  </part>
</score-partwise>`

    const norm = normalizeFullScoreMusicXml(rawXml, {
      numerator: 4,
      denominator: 4,
      totalMeasures: 1,
    })
    const doc = new DOMParser().parseFromString(norm, 'application/xml')
    const fluteLyrics = doc.querySelectorAll('part[id="P1"] lyric')
    const sopranoLyrics = Array.from(doc.querySelectorAll('part[id="P2"] lyric text')).map(
      (el) => el.textContent
    )
    expect(fluteLyrics.length).toBe(0)
    expect(sopranoLyrics).toEqual(['Freu-', 'de'])
  })

  it('M-R6, L-R1 & L-01: prefers literal rootfile, rejects ambiguous aliases, and rejects duplicate containers', () => {
    const exactZip = zipSync({
      'META-INF/container.xml': strToU8(
        '<container><rootfiles><rootfile full-path="SCORE.xml"/></rootfiles></container>'
      ),
      'score.xml': strToU8('<wrong/>'),
      'SCORE.xml': strToU8('<correct/>'),
    })
    expect(extractMusicXmlFromMxlBuffer(exactZip)).toBe('<correct/>')

    // L-01: Literal declared pathname wins over leading-slash alias (never falls back to other.xml!)
    const literalAliasZip = zipSync({
      'META-INF/container.xml': strToU8(
        '<container><rootfiles><rootfile full-path="SCORE.xml"/></rootfiles></container>'
      ),
      'other.xml': strToU8('<unrelated/>'),
      '/SCORE.xml': strToU8('<alias/>'),
      'SCORE.xml': strToU8('<literal/>'),
    })
    expect(extractMusicXmlFromMxlBuffer(literalAliasZip)).toBe('<literal/>')

    // L-01: Two non-literal normalized aliases reject instead of falling through to other.xml
    const twoAliasesZip = zipSync({
      'META-INF/container.xml': strToU8(
        '<container><rootfiles><rootfile full-path="SCORE.xml"/></rootfiles></container>'
      ),
      'other.xml': strToU8('<unrelated/>'),
      '/SCORE.xml': strToU8('<alias1/>'),
      '//SCORE.xml': strToU8('<alias2/>'),
    })
    expect(() => extractMusicXmlFromMxlBuffer(twoAliasesZip)).toThrow(/ambiguous/i)

    const dupContainerZip = zipSync({
      'META-INF/container.xml': strToU8('<container/>'),
      'META-INF/CONTAINER.XML': strToU8('<container/>'),
      'score.xml': strToU8('<score/>'),
    })
    expect(extractMusicXmlFromMxlBuffer(dupContainerZip)).toBe('<score/>')

    const ambiguousZip = zipSync({
      'meta-inf/container.xml': strToU8('<container/>'),
      'META-INF/CONTAINER.XML': strToU8('<container/>'),
      'score.xml': strToU8('<score/>'),
    })
    expect(() => extractMusicXmlFromMxlBuffer(ambiguousZip)).toThrow(/ambiguous/i)
  })

  it('H-03: preserves exact 20 canonical measures across BOTH continuous and paged engraving with multiple-rest', async () => {
    const raw = '<measure-style><multiple-rest>3</multiple-rest></measure-style>'
    expect(stripMultipleRestDirectives(raw)).toBe('<measure-style></measure-style>')

    const measuresXml = Array.from({ length: 20 }, (_, i) => {
      const m = i + 1
      const attrs =
        m === 1
          ? '<attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef><measure-style><multiple-rest>3</multiple-rest></measure-style></attributes>'
          : ''
      const content =
        m <= 3
          ? '<note><rest measure="yes"/><duration>4</duration><voice>1</voice></note>'
          : '<note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type></note>'
      return `<measure number="${m}">${attrs}${content}</measure>`
    }).join('')

    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <score-partwise version="3.1">
        <part-list><score-part id="P1"><part-name>Flute</part-name></score-part></part-list>
        <part id="P1">${measuresXml}</part>
      </score-partwise>`
    const meter: MeterSpec = { numerator: 4, denominator: 4, totalMeasures: 20 }

    const [{ default: createVerovioModule }, { VerovioToolkit }] = await Promise.all([
      import('verovio/wasm'),
      import('verovio/esm'),
    ])
    const mod = await createVerovioModule()
    const tk = new VerovioToolkit(mod)

    const contRes = runContinuousEngraving(tk, xml, meter)
    expect(contRes.mapping.bySeq.length).toBe(20)
    expect(contRes.mapping.bySeq[3].mNum).toBe(4)

    const pagedRes = runPagedEngraving(tk, xml, meter, 1)
    expect(pagedRes.idToCanonicalM.size).toBe(20)
    expect(pagedRes.map.size).toBe(20)
  }, 15000)

  it.each(['id="a"', '', 'id=" "'])('rejects duplicate or missing SVG measure IDs (%s)', attr => {
    const tk = {
      setOptions() {},
      loadData: () => true,
      renderToSVG: () => `<svg><g class="measure" id="a"/><g class="measure" ${attr}/></svg>`,
    } as unknown as Parameters<typeof runContinuousEngraving>[0]
    expect(() => runContinuousEngraving(tk, '<score/>', {
      numerator: 4, denominator: 4, totalMeasures: 2,
    })).toThrow(/(Missing|Duplicate) SVG measure ID/)
  })

  it('H-01 & L-01: never collides equal-length distinct MusicXML sources and returns owning sessionKey on dedup', async () => {
    const mkScore = (midStep: string) => {
      const bars = Array.from({ length: 4 }, (_, i) => {
        const m = i + 1
        const attrs =
          m === 1
            ? '<attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>'
            : ''
        const step = m === 2 ? midStep : 'E'
        return `<measure number="${m}">${attrs}<note><pitch><step>${step}</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type></note></measure>`
      }).join('')
      return `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="3.1"><part-list><score-part id="P1"><part-name>Flute</part-name></score-part></part-list><part id="P1">${bars}</part></score-partwise>`
    }
    const xmlC = mkScore('C')
    const xmlD = mkScore('D')
    expect(xmlC.length).toBe(xmlD.length)
    expect(xmlC.slice(0, 64)).toBe(xmlD.slice(0, 64))
    expect(xmlC.slice(-64)).toBe(xmlD.slice(-64))

    const meter: MeterSpec = { numerator: 4, denominator: 4, totalMeasures: 4 }
    const pContC = engraveContinuousScore(xmlC, meter)
    const pContD = engraveContinuousScore(xmlD, meter)
    expect(engraveContinuousScore(xmlC, meter)).toBe(pContC)
    expect(pContC).not.toBe(pContD)
    const [resContC, resContD] = await Promise.all([pContC, pContD])
    expect(resContC.svg).not.toBe(resContD.svg)
    expect(await engraveContinuousScore(xmlC, { ...meter })).toBe(resContC)

    // Identical concurrent paged requests share ONE promise and preserve the owning sessionKey (L-01)
    const pPaged1 = engravePagedScore('sess-owner', xmlC, meter, 1)
    const pPaged2 = engravePagedScore('sess-second', xmlC, meter, 1)
    const pPagedD = engravePagedScore('sess-distinct', xmlD, meter, 1)
    expect(pPaged1).toBe(pPaged2)
    expect(pPaged1).not.toBe(pPagedD)
    const [r1, r2, rD] = await Promise.all([pPaged1, pPaged2, pPagedD])
    expect(r1.sessionKey).toBe('sess-owner')
    expect(r2.sessionKey).toBe('sess-owner')
    expect(rD.sessionKey).toBe('sess-distinct')
    expect(r1.optimizedMei).toContain('pname="c"')
    expect(rD.optimizedMei).toContain('pname="d"')
  }, 15000)
})

describe('Verovio full-score integration: MEI condensation & C4 downbeat timemap regression', () => {
  it('condenses synthetic orchestral full.mxl last page to strings with global staff@n and preserves m.15 downbeat', async () => {
    const buf = buildSyntheticOrchestralMxl()
    const rmap = validateReductionMapMeta(SYNTHETIC_RMAP_RAW)
    const normXml = normalizeFullScoreMusicXml(
      extractMusicXmlFromMxlBuffer(buf),
      SYNTHETIC_FULL_METER,
      rmap
    )

    const [{ default: createVerovioModule }, { VerovioToolkit }] = await Promise.all([
      import('verovio/wasm'),
      import('verovio/esm'),
    ])
    const mod = await createVerovioModule()
    const tk = new VerovioToolkit(mod)

    tk.setOptions(PAGED_VEROVIO_OPTIONS)
    expect(tk.loadData(normXml)).toBeTruthy()
    const optMei = injectMeiScoreOptimize(tk.getMEI())
    expect(optMei).toContain('optimize="true"')
    expect(tk.loadData(optMei)).toBeTruthy()

    // Verify condensed page beyond m.4 shows only strings (global MEI staff numbers 6..10)
    const lastPage = tk.getPageCount()
    expect(lastPage).toBeGreaterThanOrEqual(2)
    const lastSvg = tk.renderToSVG(lastPage)
    const firstMIdx = lastSvg.indexOf('class="measure"')
    const secondMIdx = lastSvg.indexOf('class="measure"', firstMIdx + 10)
    const mChunk = lastSvg.slice(firstMIdx, secondMIdx > 0 ? secondMIdx : lastSvg.length)
    const staffNs = [...mChunk.matchAll(/class="staff"[^>]*data-n="([^"]+)"/g)].map((m) =>
      Number.parseInt(m[1], 10)
    )
    expect(staffNs).toEqual([6, 7, 8, 9, 10])

    // Verify partStaffMap resolves Violin I -> 0-based global index 5 (matching data-n="6")
    const partStaffMap = buildPartStaffMap(normXml)
    expect(resolveTargetStaffIndices({ families: ['strings_high'], instruments: ['violin_1'] }, partStaffMap)).toEqual([5])

    // C4 regression: m.15 downbeat must sit at exact barBeatToTick(15, 1) with mNum = 15 and all 5 string attacks
    const rawTimemap = tk.renderToTimemap({ includeMeasures: true, includeRests: true })
    const headers: Array<{ id: string; n: string }> = []
    const seen = new Set<string>()
    for (const e of rawTimemap) {
      if (e.measureOn && !seen.has(e.measureOn)) {
        seen.add(e.measureOn)
        headers.push({ id: e.measureOn, n: '' })
      }
    }
    expect(headers.length).toBe(25)
    const mapping = buildCanonicalMeasureMapping(headers, SYNTHETIC_FULL_METER)
    const tables = buildTimemapTables(rawTimemap, mapping.idToCanonicalM, SYNTHETIC_FULL_METER)

    const m15Tick = barBeatToTick(15, 1, SYNTHETIC_FULL_METER)
    expect(m15Tick).toBe(10320)
    const m15Anchor = tables.onsetAnchors.find((a) => a.tick === m15Tick)
    expect(m15Anchor).toBeDefined()
    expect(m15Anchor?.mNum).toBe(15)
    expect(m15Anchor?.attackIds.length).toBe(5)

    // Verify no onset anchor in m.14 spills into m.15's tick
    const m14Anchors = tables.onsetAnchors.filter((a) => a.mNum === 14)
    expect(m14Anchors.length).toBeGreaterThan(0)
    for (const a of m14Anchors) {
      expect(a.tick).toBeLessThan(m15Tick)
    }

    // Verify CONTINUOUS_VEROVIO_OPTIONS preserves staff@n and tie@startid
    expect(CONTINUOUS_VEROVIO_OPTIONS.svgAdditionalAttribute).toContain('tie@startid')
  }, 20000)
})

describe('Scroll-mode adaptive staff condensation (H5, H7, M4, M7, M8, M9, M11)', () => {
  const sampleStaffGeoms: StaffGeom[] = [
    { staffIdx: 0, label: 'Flute', topY: 1000, bottomY: 1720, centerY: 1360, height: 720, lineCount: 5 },
    { staffIdx: 1, label: 'Harp I (1)', topY: 3000, bottomY: 3720, centerY: 3360, height: 720, lineCount: 5 },
    { staffIdx: 2, label: 'Harp I (2)', topY: 4500, bottomY: 5220, centerY: 4860, height: 720, lineCount: 5 },
    { staffIdx: 3, label: 'Violin I', topY: 6500, bottomY: 7220, centerY: 6860, height: 720, lineCount: 5 },
  ]

  it('couples grand-staff pairs and treats required staff notation as activity (M11)', () => {
    const notes = [
      [false, true, false, true], // m0: Harp I upper active -> must also activate Harp I lower (idx 2)
      [false, false, false, true], // m1: Violin I only
      [false, false, false, false], // m2: silent notes, but Flute has pre-entry dynamic
    ]
    const notation = [
      [false, false, false, false],
      [false, false, false, false],
      [true, false, false, false],
    ]
    const index = buildStaffActivityIndex(4, 3, [[0], [1, 2], [3]], notes, notation)
    expect(Array.from(index.measureActivity[0])).toEqual([0, 1, 1, 1])
    expect(Array.from(index.measureActivity[1])).toEqual([0, 0, 0, 1])
    expect(Array.from(index.measureActivity[2])).toEqual([1, 0, 0, 0])
  })

  it('guarantees history-independent deterministic layout (H7) and finite 240ms easing (M4)', () => {
    // 20 measures: m0..9 Violin I only; m10..19 Flute + Violin I
    const notes = Array.from({ length: 20 }, (_, m) => [m >= 10, false, false, true])
    const index = buildStaffActivityIndex(4, 20, [[0], [1, 2], [3]], notes)

    // Direct deterministic jump to m=2 vs walking from m=15 -> m=2 must yield identical weights
    const ctrlA = new StaffCondensationController(index)
    ctrlA.updateTarget(2, 4, 0, {
      enabled: true,
      deterministic: true,
      reducedMotion: false,
      snapImmediate: false,
    })

    const ctrlB = new StaffCondensationController(index)
    ctrlB.updateTarget(14, 16, 1000, {
      enabled: true,
      deterministic: false,
      reducedMotion: false,
      snapImmediate: false,
    })
    ctrlB.updateTarget(2, 4, 1050, {
      enabled: true,
      deterministic: true,
      reducedMotion: false,
      snapImmediate: false,
    })

    expect(Array.from(ctrlA.getCurrentWeights())).toEqual(Array.from(ctrlB.getCurrentWeights()))
    expect(Array.from(ctrlA.getCurrentWeights())).toEqual([0, 0, 0, 1])

    // Tight entry window: Flute enters at m=10, so when visible range ends at m=8 or m=9 it must stay hidden!
    expect(Array.from(deriveDeterministicActiveMask(index, 4, 8))).toEqual([0, 0, 0, 1])
    expect(Array.from(deriveDeterministicActiveMask(index, 5, 9))).toEqual([0, 0, 0, 1])
    expect(Array.from(deriveDeterministicActiveMask(index, 6, 10))).toEqual([1, 0, 0, 1])

    // Interactive transition settles to exact 0/1 at 240ms (M4)
    const ctrlC = new StaffCondensationController(index)
    ctrlC.updateTarget(2, 4, 100, {
      enabled: true,
      deterministic: false,
      reducedMotion: false,
      snapImmediate: true,
    })
    expect(ctrlC.getCurrentWeights()[0]).toBe(0)

    ctrlC.updateTarget(12, 14, 200, {
      enabled: true,
      deterministic: false,
      reducedMotion: false,
      snapImmediate: false,
    })
    expect(ctrlC.isAnimating()).toBe(true)
    ctrlC.sample(320) // midpoint (120ms / 240ms = 0.5 -> cubic ease-out = 0.875)
    expect(ctrlC.getCurrentWeights()[0]).toBeCloseTo(0.875, 4)
    ctrlC.sample(440) // exact finish (240ms)
    expect(ctrlC.isAnimating()).toBe(false)
    expect(ctrlC.getCurrentWeights()[0]).toBe(1)

    // All-silent deterministic fallback returns all 1s
    const silentIdx = buildStaffActivityIndex(4, 5, [[0], [1, 2], [3]], Array.from({ length: 5 }, () => [false, false, false, false]))
    expect(Array.from(deriveDeterministicActiveMask(silentIdx, 1, 2))).toEqual([1, 1, 1, 1])
  })

  it('preserves exact identity when all weights are 1 and compacts smoothly when staves hide', () => {
    const ones = new Float32Array([1, 1, 1, 1])
    const idLayout = computeCompactedVerticalLayout(sampleStaffGeoms, 480, 7740, ones)
    expect(idLayout.isIdentity).toBe(true)
    expect(Array.from(idLayout.deltaY)).toEqual([0, 0, 0, 0])
    expect(idLayout.worldTopY).toBe(480)
    expect(idLayout.worldBottomY).toBe(7740)

    const violinOnly = new Float32Array([0, 0, 0, 1])
    const compact = computeCompactedVerticalLayout(sampleStaffGeoms, 480, 7740, violinOnly)
    expect(compact.isIdentity).toBe(false)
    expect(compact.compactedTopY[3]).toBe(1000)
    expect(compact.deltaY[3]).toBe(-5500)
    expect(compact.worldBottomY).toBeLessThan(3000)

    // M-04: Coupled grand-staff (staves 1 & 2, orig gap = 4500 - 3720 = 780) stays 100% rigid even when Flute hides
    const staffToGroup = new Int32Array([0, 1, 1, 2])
    const harpVisible = new Float32Array([0, 1, 1, 1])
    const rigidLayout = computeCompactedVerticalLayout(
      sampleStaffGeoms,
      480,
      7740,
      harpVisible,
      undefined,
      staffToGroup
    )
    const harpGap = rigidLayout.compactedTopY[2] - rigidLayout.compactedBottomY[1]
    expect(harpGap).toBeCloseTo(780, 4)

    // M-R4: Coupled grand-staff (staves 1 & 2, orig gap = 780) stays 100% rigid across ALL intermediate weights!
    for (const w of [0.25, 0.5, 0.75, 1.0]) {
      const midLayout = computeCompactedVerticalLayout(
        sampleStaffGeoms,
        480,
        7740,
        new Float32Array([0, w, w, 1]),
        undefined,
        staffToGroup
      )
      const midHarpGap = midLayout.compactedTopY[2] - midLayout.compactedBottomY[1]
      expect(midHarpGap).toBeCloseTo(780, 4)
      expect(midLayout.deltaY[1]).toBeCloseTo(midLayout.deltaY[2], 4)
    }

    // M-04: Continuous transition approaching identity (w=0.999 -> w=1.0) has no discontinuous vertical jump
    const nearlyAll = new Float32Array([0.999, 1, 1, 1])
    const nearLayout = computeCompactedVerticalLayout(
      sampleStaffGeoms,
      480,
      7740,
      nearlyAll,
      undefined,
      staffToGroup
    )
    expect(Math.abs(nearLayout.compactedTopY[3] - sampleStaffGeoms[3].topY)).toBeLessThan(10)
  })

  it('M-02 & M-R5: increments version on final settling frame and preserves immutable weights across drag freeze', () => {
    const notes = Array.from({ length: 20 }, (_, m) => [m >= 10, false, false, true])
    const index = buildStaffActivityIndex(4, 20, [[0], [1, 2], [3]], notes)
    const ctrl = new StaffCondensationController(index)

    ctrl.updateTarget(2, 4, 0, {
      enabled: true,
      deterministic: false,
      reducedMotion: false,
      snapImmediate: true,
    })
    ctrl.updateTarget(12, 14, 100, {
      enabled: true,
      deterministic: false,
      reducedMotion: false,
      snapImmediate: false,
    })
    ctrl.sample(190)
    const committedLayout = computeCompactedVerticalLayout(
      sampleStaffGeoms,
      480,
      7740,
      ctrl.getCurrentWeights(),
      undefined,
      index.staffToGroupIdx
    )
    const committedW0 = committedLayout.weights[0]
    expect(committedW0).toBeGreaterThan(0.1)
    expect(committedW0).toBeLessThan(0.95)

    // M-R5: Freeze mid-flight during drag without mutating already-committed layout weights
    ctrl.freezeAnimation()
    expect(ctrl.isAnimating()).toBe(false)
    expect(ctrl.getCurrentWeights()[0]).toBeCloseTo(committedW0, 6)
    expect(committedLayout.weights[0]).toBeCloseTo(committedW0, 6)

    // Release drag at the same passage: must resume smoothly to exact 1.0 while committedLayout stays immutable!
    const resumed = ctrl.updateTarget(12, 14, 500, {
      enabled: true,
      deterministic: false,
      reducedMotion: false,
      snapImmediate: false,
    })
    expect(resumed).toBe(true)
    expect(ctrl.isAnimating()).toBe(true)

    // M-02: Delayed playback frame at 800ms finishes inside updateTarget; version MUST advance!
    const vBeforeFinish = ctrl.getVersion()
    ctrl.updateTarget(12, 14, 800, {
      enabled: true,
      deterministic: false,
      reducedMotion: false,
      snapImmediate: false,
    })
    expect(ctrl.isAnimating()).toBe(false)
    expect(ctrl.getCurrentWeights()[0]).toBe(1)
    expect(ctrl.getVersion()).toBeGreaterThan(vBeforeFinish)
    // Snapshot immutability verified (M-R5)
    expect(committedLayout.weights[0]).toBeCloseTo(committedW0, 6)
  })

  it('resolves tie ownership by startid, preserves post-collision dir transforms, and updates barlines (H5, M8, M9)', () => {
    const svgNs = 'http://www.w3.org/2000/svg'
    const mEl = document.createElementNS(svgNs, 'g')
    mEl.setAttribute('class', 'measure')

    for (let s = 0; s < 4; s++) {
      const sEl = document.createElementNS(svgNs, 'g')
      sEl.setAttribute('class', 'staff')
      sEl.setAttribute('data-n', String(s + 1))
      mEl.appendChild(sEl)
    }

    // Tie without data-staff whose startid belongs to staff 3 (Violin I), even if geometrically closer to staff 0
    const tieEl = document.createElementNS(svgNs, 'g')
    tieEl.setAttribute('class', 'tie')
    tieEl.setAttribute('data-startid', '#note-vln-1')
    mEl.appendChild(tieEl)

    // Direction with post-collision transform (M9)
    const dirEl = document.createElementNS(svgNs, 'g')
    dirEl.setAttribute('class', 'dir')
    dirEl.setAttribute('data-staff', '4')
    dirEl.setAttribute('transform', 'translate(0, -185)')
    mEl.appendChild(dirEl)

    // Top-pinned measure number
    const mNumEl = document.createElementNS(svgNs, 'g')
    mNumEl.setAttribute('class', 'mNum')
    mEl.appendChild(mNumEl)

    // Barline spanning all 4 staves
    const blEl = document.createElementNS(svgNs, 'g')
    blEl.setAttribute('class', 'barLine')
    const blPath = document.createElementNS(svgNs, 'path')
    blPath.setAttribute('d', 'M5000 1000 L5000 7220')
    blEl.appendChild(blPath)
    mEl.appendChild(blEl)

    const noteToStaff = new Map([['note-vln-1', 3]])
    const restToStaff = new Map<string, number>()
    const identityMapPt = (_el: Element, x: number, y: number) => ({ x, y })
    const fakeBBox = () => ({ top: 1050, bottom: 1150, centerY: 1100 })

    const binding = indexMeasureCondenseBinding(
      mEl,
      sampleStaffGeoms,
      noteToStaff,
      restToStaff,
      identityMapPt,
      fakeBBox
    )

    // Apply Violin I only layout
    const layout = computeCompactedVerticalLayout(
      sampleStaffGeoms,
      480,
      7740,
      new Float32Array([0, 0, 0, 1])
    )
    applyCondensationToMeasure(binding, layout, 1)

    // Tie moved with staff 3 (Violin I) via startid, NOT hidden with staff 0!
    expect(tieEl.style.display).not.toBe('none')
    expect(tieEl.getAttribute('transform')).toBe('translate(0, -5500.0)')

    // Post-collision transform on dirEl preserved alongside condensation shift (M9)!
    expect(dirEl.getAttribute('transform')).toBe('translate(0, -5500.0) translate(0, -185)')

    // Barline compacted to connect only Violin I's compacted top (1000) to bottom (1720) (M8)!
    expect(blPath.getAttribute('d')).toBe('M5000.0 1000.0 L5000.0 1720.0')

    // Staves 0..2 hidden, staff 3 visible
    expect(binding.staves[0].el.style.display).toBe('none')
    expect(binding.staves[3].el.style.display).not.toBe('none')

    // Restoring identity restores original barline path and post-collision dir transform!
    const idLayout = computeCompactedVerticalLayout(
      sampleStaffGeoms,
      480,
      7740,
      new Float32Array([1, 1, 1, 1])
    )
    applyCondensationToMeasure(binding, idLayout, 2)
    expect(blPath.getAttribute('d')).toBe('M5000 1000 L5000 7220')
    expect(dirEl.getAttribute('transform')).toBe('translate(0, -185)')

    // M-08: Verify scaled native coordinate system (world = native * 0.5 => nativeScaleY = 2.0)
    const scaledBlPath = document.createElementNS(svgNs, 'path')
    scaledBlPath.setAttribute('d', 'M10000 2000 L10000 14440')
    const scaledM = document.createElementNS(svgNs, 'g')
    scaledM.setAttribute('class', 'measure')
    const scaledBl = document.createElementNS(svgNs, 'g')
    scaledBl.setAttribute('class', 'barLine')
    scaledBl.appendChild(scaledBlPath)
    scaledM.appendChild(scaledBl)
    const scaledBinding = indexMeasureCondenseBinding(
      scaledM,
      sampleStaffGeoms,
      new Map(),
      new Map(),
      (_el, x, y) => ({ x: x * 0.5, y: y * 0.5 }),
      () => null
    )
    applyCondensationToMeasure(scaledBinding, layout, 3)
    expect(scaledBlPath.getAttribute('d')).toBe('M10000.0 2000.0 L10000.0 3440.0')
  })

  it('finds visible measure range cleanly via binary search', () => {
    const geoms = Array.from({ length: 10 }, (_, i) => ({
      mNum: i + 1,
      printedLabel: String(i + 1),
      svgId: `m${i + 1}`,
      left: i * 1000,
      contentLeft: i * 1000 + 100,
      right: (i + 1) * 1000,
      inkLeft: i * 1000 - 200,
      inkRight: (i + 1) * 1000 + 200,
    }))
    expect(findVisibleMeasureRange(geoms, 2200, 5800)).toEqual({ first: 2, last: 5 })
  })
})

describe('Full-score instrument label distinctions (M13)', () => {
  it('preserves Eb transposition prefix and compound multi-staff Roman numerals', () => {
    expect(localizeStaffLabel('Eb Clarinet', tEn)).toBe('E♭ Clarinet')
    expect(localizeStaffLabel('Eb Clarinet', tZh)).toBe('E♭ 单簧管')
    expect(localizeStaffLabel('Clarinet', tZh)).toBe('单簧管')
    expect(localizeStaffLabel('Harp I (1)', tEn)).toBe('Harp I (1)')
    expect(localizeStaffLabel('Harp I (1)', tZh)).toBe('竖琴 I (1)')
    expect(localizeStaffLabel('Harp I (2)', tZh)).toBe('竖琴 I (2)')
    expect(localizeStaffLabel('Harp II', tZh)).toBe('竖琴 II')
    expect(localizeStaffLabel('Trombone 1–2', tZh)).toBe('长号 1–2')
    expect(localizeStaffLabel('Trombone 2–3', tZh)).toBe('长号 2–3')
    expect(localizeStaffLabel('Horn 1–4 in F (1)', tZh)).toBe('圆号 1–4 in F (1)')

    const xml = `<score-partwise><part-list><score-part id="P13"><part-name>Harp I</part-name></score-part></part-list><part id="P13"><measure number="1"><attributes><staves>2</staves></attributes></measure></part></score-partwise>`
    expect(extractFallbackStaffLabels(xml)).toEqual(['Harp I (1)', 'Harp I (2)'])

    // Out-of-order Verovio <g class="label"> (bracketed grpSym emitted first) must not scramble staff names
    const svgNs = 'http://www.w3.org/2000/svg'
    const sys = document.createElementNS(svgNs, 'g')
    const mkLbl = (txt: string, y: number) => {
      const g = document.createElementNS(svgNs, 'g')
      g.setAttribute('class', 'label')
      const t = document.createElementNS(svgNs, 'text')
      t.setAttribute('y', String(y))
      t.textContent = txt
      g.appendChild(t)
      return g
    }
    sys.appendChild(mkLbl('Violin I', 6000))
    sys.appendChild(mkLbl('Flute 1', 1000))
    sys.appendChild(mkLbl('Bassoon 1', 3000))
    expect(resolveStaffLabels(sys, 3, ['Flute 1', 'Bassoon 1', 'Violin I'])).toEqual([
      'Flute 1',
      'Bassoon 1',
      'Violin I',
    ])
    // Even without fallback labels, Y-sorting recovers visual top-to-bottom order
    expect(resolveStaffLabels(sys, 3, [])).toEqual(['Flute 1', 'Bassoon 1', 'Violin I'])
  })
})

describe('Continuous score capture scaling under adaptive condensation', () => {
  function makeOrchestraFixture(staffCount: number, measureCount: number, measureWidth = 5000) {
    const staffH = 720
    const staffStep = 1800
    const staffGeoms: StaffGeom[] = Array.from({ length: staffCount }, (_, i) => {
      const topY = 1000 + i * staffStep
      return {
        staffIdx: i,
        label: `Staff ${i + 1}`,
        topY,
        bottomY: topY + staffH,
        centerY: topY + staffH * 0.5,
        height: staffH,
        lineCount: 5,
      }
    })
    const origWorldTopY = staffGeoms[0].topY - 520
    const origWorldBottomY = staffGeoms[staffCount - 1].bottomY + 520
    const measureGeoms = Array.from({ length: measureCount }, (_, i) => ({
      mNum: i + 1,
      printedLabel: String(i + 1),
      svgId: `m${i + 1}`,
      left: i * measureWidth,
      contentLeft: i * measureWidth + 200,
      right: (i + 1) * measureWidth,
      inkLeft: i * measureWidth - 200,
      inkRight: (i + 1) * measureWidth + 200,
    }))
    const avgStaffStep = (staffGeoms[staffCount - 1].bottomY - staffGeoms[0].topY) / staffCount
    const typicalRefWorldH = Math.max(
      staffH * 8,
      Math.min(origWorldBottomY - origWorldTopY, avgStaffStep * 7.2 + 1200)
    )
    return {
      staffGeoms,
      measureGeoms,
      origWorldTopY,
      origWorldBottomY,
      medianStaffHeight: staffH,
      typicalRefWorldH,
    }
  }

  it('matches interactive preview scale and keeps viewport-wide grand pauses uncropped', () => {
    const fixture = makeOrchestraFixture(24, 40, 5000)
    // Staves 0..5 play in m.0..9 and m.25..39; m.10..24 is a 15-bar grand pause (75,000 world units),
    // more than 2x wider than the ~36,000-unit viewport so a viewport lands purely inside the pause.
    const perMeasure = Array.from({ length: 40 }, (_, m) =>
      Array.from({ length: 24 }, (_, s) => (m >= 10 && m <= 24 ? false : s < 6))
    )
    const activityIndex = buildStaffActivityIndex(24, 40, undefined, perMeasure)
    const condensationInput = {
      staffGeoms: fixture.staffGeoms,
      measureGeoms: fixture.measureGeoms,
      activityIndex,
      origWorldTopY: fixture.origWorldTopY,
      origWorldBottomY: fixture.origWorldBottomY,
    }

    const hostH = 700
    const verticalPadPx = 54
    const availH = hostH - verticalPadPx
    const scoreAreaW = 1680
    const baseParams = {
      hostH,
      scoreAreaW,
      verticalPadPx,
      medianStaffHeight: fixture.medianStaffHeight,
      typicalRefWorldH: fixture.typicalRefWorldH,
      adaptiveCondense: true,
      condensationInput,
    }
    const interactiveScale = computeContinuousScoreScale({ ...baseParams, isCaptureSurface: false })
    const captureScale = computeContinuousScoreScale({ ...baseParams, isCaptureSurface: true })
    const uncondensedCaptureScale = computeContinuousScoreScale({
      ...baseParams,
      adaptiveCondense: false,
      isCaptureSurface: true,
    })

    // Confirm the 15-bar pause is genuinely wider than the visible viewport at captureScale
    const visWorldW = scoreAreaW / captureScale
    expect(15 * 5000).toBeGreaterThan(visWorldW)

    // Viewport strictly inside the grand pause retains preceding active staves (0..5), NOT all 24
    const pauseMask = deriveDeterministicActiveMask(activityIndex, 13, 20)
    expect(Array.from(pauseMask).slice(0, 6)).toEqual([1, 1, 1, 1, 1, 1])
    expect(Array.from(pauseMask).slice(6)).toEqual(new Array(18).fill(0))

    // Rendered layout inside the viewport-wide grand pause fits cleanly without vertical cropping
    const pauseLayout = computeCompactedVerticalLayout(
      fixture.staffGeoms,
      fixture.origWorldTopY,
      fixture.origWorldBottomY,
      Float32Array.from(pauseMask),
      undefined,
      activityIndex.staffToGroupIdx
    )
    const pauseContentH = (pauseLayout.worldBottomY - pauseLayout.worldTopY) * captureScale
    expect(Math.ceil(pauseContentH + verticalPadPx)).toBeLessThanOrEqual(hostH)
    expect(pauseContentH).toBeLessThanOrEqual(availH + 1e-6)

    // Grand pause must NOT collapse scale down to 24-staff uncondensed scale
    expect(captureScale).toBe(interactiveScale)
    expect(captureScale).toBeGreaterThan(uncondensedCaptureScale * 2.5)

    // Leading silent intro wider than viewport falls forward deterministically to first active bar
    const introPerMeasure = Array.from({ length: 30 }, (_, m) =>
      Array.from({ length: 24 }, (_, s) => (m < 15 ? false : s >= 2 && s < 6))
    )
    const introIndex = buildStaffActivityIndex(24, 30, undefined, introPerMeasure)
    const introMask = deriveDeterministicActiveMask(introIndex, 2, 8)
    expect(Array.from(introMask).slice(0, 6)).toEqual([0, 0, 1, 1, 1, 1])
    expect(Array.from(introMask).slice(6)).toEqual(new Array(18).fill(0))
  })

  it('scales by true peak active condensed height (larger than full ensemble, zero clipping)', () => {
    const fixture = makeOrchestraFixture(24, 40)
    // Bars 0..19: staves 0..5 (6 staves); bars 20..39: staves 6..17 (12 staves).
    // Staves 18..23 are tacet for the entire movement, and peak overlap across the boundary is 18 staves
    // only if a window spans m.19..m.20; let's put a 10-bar buffer of 6 staves or test 12-staff peak cleanly:
    // Bars 0..14: staves 0..5; bars 15..29: staves 0..11 (12 active max); bars 30..39: staves 0..5.
    const perMeasure = Array.from({ length: 40 }, (_, m) =>
      Array.from({ length: 24 }, (_, s) => (m >= 15 && m <= 29 ? s < 12 : s < 6))
    )
    const activityIndex = buildStaffActivityIndex(24, 40, undefined, perMeasure)
    const condensationInput = {
      staffGeoms: fixture.staffGeoms,
      measureGeoms: fixture.measureGeoms,
      activityIndex,
      origWorldTopY: fixture.origWorldTopY,
      origWorldBottomY: fixture.origWorldBottomY,
    }
    const hostH = 700
    const verticalPadPx = 54
    const availH = hostH - verticalPadPx
    const scoreAreaW = 1680

    const captureCondensed = computeContinuousScoreScale({
      hostH,
      scoreAreaW,
      verticalPadPx,
      medianStaffHeight: fixture.medianStaffHeight,
      typicalRefWorldH: fixture.typicalRefWorldH,
      adaptiveCondense: true,
      isCaptureSurface: true,
      condensationInput,
    })
    const captureUncondensed = computeContinuousScoreScale({
      hostH,
      scoreAreaW,
      verticalPadPx,
      medianStaffHeight: fixture.medianStaffHeight,
      typicalRefWorldH: fixture.typicalRefWorldH,
      adaptiveCondense: false,
      isCaptureSurface: true,
      condensationInput,
    })

    // Much larger than scaling for all 24 uncompressed staves
    expect(captureCondensed).toBeGreaterThan(captureUncondensed * 1.7)
    // Peak condensed height at the chosen scale fits strictly within availH (zero vertical clipping)
    const peakAtChosen = computeMaxActiveCondensedWorldH(
      condensationInput,
      scoreAreaW / captureCondensed
    )
    expect(peakAtChosen * captureCondensed).toBeLessThanOrEqual(availH + 0.5)
  })

  it('converges across window-widening cascades when shrinking scale exposes adjacent active staves', () => {
    const fixture = makeOrchestraFixture(24, 30, 6000)
    // Bars 0..10: staves 0..9 (10 staves, slightly taller than typicalRefWorldH so scale shrinks);
    // Bars 11..15: staves 10..15 (6 different staves). Once scale shrinks for 10 staves, the wider
    // visible world span covers both bar 10 and bar 11 simultaneously (16 staves combined!).
    const perMeasure = Array.from({ length: 30 }, (_, m) =>
      Array.from({ length: 24 }, (_, s) => {
        if (m <= 10) return s < 10
        if (m <= 15) return s >= 10 && s < 16
        return s < 4
      })
    )
    const activityIndex = buildStaffActivityIndex(24, 30, undefined, perMeasure)
    const condensationInput = {
      staffGeoms: fixture.staffGeoms,
      measureGeoms: fixture.measureGeoms,
      activityIndex,
      origWorldTopY: fixture.origWorldTopY,
      origWorldBottomY: fixture.origWorldBottomY,
    }
    const hostH = 700
    const verticalPadPx = 54
    const availH = hostH - verticalPadPx
    const scoreAreaW = 1680

    const captureScale = computeContinuousScoreScale({
      hostH,
      scoreAreaW,
      verticalPadPx,
      medianStaffHeight: fixture.medianStaffHeight,
      typicalRefWorldH: fixture.typicalRefWorldH,
      adaptiveCondense: true,
      isCaptureSurface: true,
      condensationInput,
    })

    // Fixed-point invariant: at the final chosen scale, EVERY active window fits without clipping
    const peakAtFinal = computeMaxActiveCondensedWorldH(
      condensationInput,
      scoreAreaW / captureScale
    )
    expect(peakAtFinal * captureScale).toBeLessThanOrEqual(availH + 0.5)
    // Still larger than fitting all 24 uncompressed staves
    const fullFit = availH / (fixture.origWorldBottomY - fixture.origWorldTopY)
    expect(captureScale).toBeGreaterThan(fullFit * 1.35)
  })

  it('converges strictly past 8 iterations on a 24-bar distinct-staff cascade without clipping', () => {
    const fixture = makeOrchestraFixture(24, 24, 4900)
    // Exact Codex counterexample: different single staff active in each measure (cascade > 8 steps)
    const perMeasure = Array.from({ length: 24 }, (_, m) =>
      Array.from({ length: 24 }, (_, s) => s === m)
    )
    const activityIndex = buildStaffActivityIndex(24, 24, undefined, perMeasure)
    const condensationInput = {
      staffGeoms: fixture.staffGeoms,
      measureGeoms: fixture.measureGeoms,
      activityIndex,
      origWorldTopY: fixture.origWorldTopY,
      origWorldBottomY: fixture.origWorldBottomY,
    }
    const hostH = 700
    const verticalPadPx = 54
    const availH = hostH - verticalPadPx
    const scoreAreaW = 1680

    const captureScale = computeContinuousScoreScale({
      hostH,
      scoreAreaW,
      verticalPadPx,
      medianStaffHeight: fixture.medianStaffHeight,
      typicalRefWorldH: fixture.typicalRefWorldH,
      adaptiveCondense: true,
      isCaptureSurface: true,
      condensationInput,
    })

    const peakAtFinal = computeMaxActiveCondensedWorldH(
      condensationInput,
      scoreAreaW / captureScale
    )
    expect(peakAtFinal * captureScale).toBeLessThanOrEqual(availH + 1e-6)
    expect(Math.ceil(peakAtFinal * captureScale + verticalPadPx)).toBeLessThanOrEqual(hostH)
  })

  it('accounts for non-maximal sub-windows when non-uniform gaps make a subset taller than full ensemble', () => {
    // Exact Codex P1 counterexample: 5 staves of height 720, gaps 400, 400, 3000, 3000
    const gaps = [400, 400, 3000, 3000]
    const staffH = 720
    const staffGeoms: StaffGeom[] = []
    let y = 1000
    for (let i = 0; i < 5; i++) {
      staffGeoms.push({
        staffIdx: i,
        label: `Staff ${i + 1}`,
        topY: y,
        bottomY: y + staffH,
        centerY: y + staffH * 0.5,
        height: staffH,
        lineCount: 5,
      })
      if (i < gaps.length) y += staffH + gaps[i]
    }
    const origWorldTopY = staffGeoms[0].topY - 520
    const origWorldBottomY = staffGeoms[4].bottomY + 520
    const measureGeoms = [
      { mNum: 1, printedLabel: '1', svgId: 'm1', left: 0, contentLeft: 200, right: 40000, inkLeft: 0, inkRight: 40000 },
      { mNum: 2, printedLabel: '2', svgId: 'm2', left: 40000, contentLeft: 40200, right: 80000, inkLeft: 40000, inkRight: 80000 },
    ]
    const activityIndex = buildStaffActivityIndex(5, 2, undefined, [
      [true, false, true, true, true], // 10111 -> taller due to gap[0] widening to medianGap (3000)
      [true, true, true, true, true],  // 11111 -> shorter identity layout
    ])
    const condensationInput = {
      staffGeoms,
      measureGeoms,
      activityIndex,
      origWorldTopY,
      origWorldBottomY,
    }
    const hostH = 354
    const verticalPadPx = 54
    const availH = 300
    const scoreAreaW = 1680

    const subLayout = computeCompactedVerticalLayout(
      staffGeoms,
      origWorldTopY,
      origWorldBottomY,
      new Float32Array([1, 0, 1, 1, 1]),
      undefined,
      activityIndex.staffToGroupIdx
    )
    const subHeight = subLayout.worldBottomY - subLayout.worldTopY
    const fullHeight = origWorldBottomY - origWorldTopY
    expect(subHeight).toBeGreaterThan(fullHeight)

    const captureScale = computeContinuousScoreScale({
      hostH,
      scoreAreaW,
      verticalPadPx,
      medianStaffHeight: staffH,
      typicalRefWorldH: fullHeight,
      adaptiveCondense: true,
      isCaptureSurface: true,
      condensationInput,
    })

    // First measure alone [0, 0] with mask 10111 must fit strictly inside 300px without bottom clipping
    expect(subHeight * captureScale).toBeLessThanOrEqual(availH + 1e-6)
    expect(Math.ceil(subHeight * captureScale + verticalPadPx)).toBeLessThanOrEqual(hostH)
  })

  it('handles large all-silent and long-silent movements in linear time without quadratic scans', () => {
    const fixture = makeOrchestraFixture(12, 1000, 4000)
    const allSilent = Array.from({ length: 1000 }, () => new Array<boolean>(12).fill(false))
    const silentIdx = buildStaffActivityIndex(12, 1000, undefined, allSilent)
    const silentPeak = computeMaxActiveCondensedWorldH(
      {
        staffGeoms: fixture.staffGeoms,
        measureGeoms: fixture.measureGeoms,
        activityIndex: silentIdx,
        origWorldTopY: fixture.origWorldTopY,
        origWorldBottomY: fixture.origWorldBottomY,
      },
      25000
    )
    expect(silentPeak).toBe(fixture.origWorldBottomY - fixture.origWorldTopY)

    // 998 silent bars flanked by 2 active bars (only staves 0..3 active)
    const sparseSilent = Array.from({ length: 1000 }, (_, m) =>
      Array.from({ length: 12 }, (_, s) => (m === 0 || m === 999 ? s < 4 : false))
    )
    const sparseIdx = buildStaffActivityIndex(12, 1000, undefined, sparseSilent)
    const sparsePeak = computeMaxActiveCondensedWorldH(
      {
        staffGeoms: fixture.staffGeoms,
        measureGeoms: fixture.measureGeoms,
        activityIndex: sparseIdx,
        origWorldTopY: fixture.origWorldTopY,
        origWorldBottomY: fixture.origWorldBottomY,
      },
      25000
    )
    expect(sparsePeak).toBeLessThan((fixture.origWorldBottomY - fixture.origWorldTopY) * 0.5)
  })
})
