// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { normalizeFullScoreMusicXml } from '../core/fullScoreNormalizer'
import type { MeterSpec } from '../core/types'
import {
  hasSmuflMetronomePua,
  measureControlVisualBBox,
  resolveDirCollisions,
  upgradeSmuflMetronomePuaInMei,
} from '../plugins/score-verovio/verovioToolkit'
import {
  extractHairpinSlices,
  extractNotationPrimitives,
} from '../plugins/score-verovio/scoreInkGeometry'
import { solveNearestOutwardShift } from '../plugins/score-verovio/controlPlacement'
import {
  applyCondensationToMeasure,
  collectSuppressedSystemHeaderReplicas,
  indexMeasureCondenseBinding,
} from '../plugins/score-verovio/staffSceneBindings'
import {
  buildIdentityFrameLayout,
  createPlacementSolver,
  type FrameLayout,
  type RigidBlock,
} from '../plugins/score-verovio/placementSolver'
import { compileMotionRuns, sampleMotionRun } from '../plugins/score-verovio/staffMotion'
import type { PlannedShot, PresentationPlan } from '../plugins/score-verovio/trajectorySampler'
import type { StaffGeom } from '../plugins/score-verovio/staffGutter'

const SVG_NS = 'http://www.w3.org/2000/svg'

function mockBBox(
  el: Element,
  box: { x: number; y: number; width: number; height: number }
): void {
  ;(el as unknown as { getBBox: () => DOMRect }).getBBox = () =>
    ({
      x: box.x,
      y: box.y,
      width: box.width,
      height: box.height,
      top: box.y,
      left: box.x,
      right: box.x + box.width,
      bottom: box.y + box.height,
      toJSON: () => box,
    }) as DOMRect
}

function makeSvgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {}
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag)
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, v)
  }
  return el
}

function parseTranslate(el: Element): { dx: number; dy: number } {
  const t = el.getAttribute('transform') ?? ''
  const m = /translate\(\s*([+-]?[\d.]+)\s*,\s*([+-]?[\d.]+)\s*\)/.exec(t)
  if (!m) return { dx: 0, dy: 0 }
  return { dx: Number(m[1]), dy: Number(m[2]) }
}

describe('fullScoreNormalizer — PUA glyph-hack direction stripping', () => {
  it('strips standalone SMuFL PUA glyph-hack <words> while keeping normal and mixed text', () => {
    const puaBrace = String.fromCharCode(0xe000)
    const puaNote = String.fromCharCode(0xeca5)
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">
  <part-list><score-part id="P1"><part-name>Violin I</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes>
        <divisions>1</divisions>
        <time><beats>2</beats><beat-type>4</beat-type></time>
        <clef><sign>G</sign><line>2</line></clef>
      </attributes>
      <direction placement="below">
        <direction-type>
          <words font-family="Leland Text" font-size="99">${puaBrace}</words>
        </direction-type>
      </direction>
      <direction placement="below">
        <direction-type>
          <words font-style="italic">leggiero</words>
        </direction-type>
      </direction>
      <direction placement="above">
        <direction-type>
          <words>(</words>
          <words font-family="Leland Text">${puaNote}</words>
          <words> wie vorher)</words>
        </direction-type>
      </direction>
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>2</duration><type>half</type></note>
    </measure>
  </part>
</score-partwise>`
    const meter: MeterSpec = { numerator: 2, denominator: 4, totalMeasures: 1 }
    const out = normalizeFullScoreMusicXml(xml, meter)
    expect(out).not.toContain(puaBrace)
    expect(out).toContain('leggiero')
    expect(out).toContain('wie vorher')
  })
})

describe('resolveDirCollisions & measureControlVisualBBox', () => {
  it('places same-onset dynamic glyph + text (`p` + `dim`) horizontally side-by-side when inside measure', () => {
    const svg = makeSvgEl('svg')
    const sys = makeSvgEl('g', { class: 'system' })
    const m = makeSvgEl('g', { class: 'measure', 'data-n': '77' })
    mockBBox(m, { x: 237575, y: 23000, width: 2116, height: 3000 })

    const staff = makeSvgEl('g', { class: 'staff', 'data-n': '11' })
    mockBBox(staff, { x: 237575, y: 23254, width: 2116, height: 968 })

    const dimEl = makeSvgEl('g', { class: 'dynam', 'data-staff': '11', 'data-place': 'below' })
    dimEl.textContent = 'dim'
    mockBBox(dimEl, { x: 237968, y: 24506, width: 608, height: 466 })

    const pEl = makeSvgEl('g', { class: 'dynam', 'data-staff': '11', 'data-place': 'below' })
    pEl.appendChild(makeSvgEl('use'))
    mockBBox(pEl, { x: 237933, y: 24682, width: 275, height: 310 })

    m.append(staff, dimEl, pEl)
    sys.append(m)
    svg.append(sys)

    resolveDirCollisions(svg)

    // `p` stays anchored; `dim` shifts horizontally to the right of `p`
    expect(parseTranslate(pEl)).toEqual({ dx: 0, dy: 0 })
    const dimShift = parseTranslate(dimEl)
    expect(dimShift.dx).toBeGreaterThanOrEqual(320)
    expect(dimShift.dy).toBe(0)

    // Idempotent on second pass
    resolveDirCollisions(svg)
    expect(parseTranslate(pEl)).toEqual({ dx: 0, dy: 0 })
    expect(parseTranslate(dimEl)).toEqual(dimShift)
  })

  it('falls back to downward vertical stack for `p` + long text when horizontal shift overflows narrow bar', () => {
    const svg = makeSvgEl('svg')
    const sys = makeSvgEl('g', { class: 'system' })
    const m = makeSvgEl('g', { class: 'measure', 'data-n': '10' })
    mockBBox(m, { x: 1000, y: 0, width: 1200, height: 3000 })

    const staff = makeSvgEl('g', { class: 'staff', 'data-n': '1' })
    mockBBox(staff, { x: 1000, y: 1000, width: 1200, height: 720 })

    const pEl = makeSvgEl('g', { class: 'dynam', 'data-staff': '1', 'data-place': 'below' })
    pEl.appendChild(makeSvgEl('use'))
    mockBBox(pEl, { x: 1200, y: 2000, width: 275, height: 310 })

    const longDir = makeSvgEl('g', { class: 'dir', 'data-staff': '1', 'data-place': 'below' })
    longDir.textContent = 'cresc. poco a poco'
    mockBBox(longDir, { x: 1220, y: 1960, width: 1500, height: 466 })

    m.append(staff, pEl, longDir)
    sys.append(m)
    svg.append(sys)

    resolveDirCollisions(svg)

    expect(parseTranslate(pEl)).toEqual({ dx: 0, dy: 0 })
    const shift = parseTranslate(longDir)
    expect(shift.dx).toBe(0)
    expect(shift.dy).toBeGreaterThan(0) // strictly downward, away from staff
  })

  it('pushes colliding below-staff directions DOWNWARD away from staff lines (Mahler 9 m3 m.109 Cello)', () => {
    const svg = makeSvgEl('svg')
    const sys = makeSvgEl('g', { class: 'system' })
    const m = makeSvgEl('g', { class: 'measure', 'data-n': '109' })
    mockBBox(m, { x: 595115, y: 126000, width: 3562, height: 3000 })

    const staff = makeSvgEl('g', { class: 'staff', 'data-n': '51' })
    mockBBox(staff, { x: 595115, y: 126275, width: 3562, height: 1320 })

    const getEl = makeSvgEl('g', { class: 'dir', 'data-staff': '51', 'data-place': 'below' })
    getEl.textContent = '(get.)'
    mockBBox(getEl, { x: 595764, y: 127548, width: 866, height: 466 })

    const leggieroEl = makeSvgEl('g', { class: 'dir', 'data-staff': '51', 'data-place': 'below' })
    leggieroEl.textContent = 'leggiero'
    mockBBox(leggieroEl, { x: 596414, y: 127953, width: 1335, height: 466 })

    m.append(staff, getEl, leggieroEl)
    sys.append(m)
    svg.append(sys)

    resolveDirCollisions(svg)

    expect(parseTranslate(getEl)).toEqual({ dx: 0, dy: 0 })
    const legShift = parseTranslate(leggieroEl)
    // Must push DOWN (+dy > 0), NEVER upward into the cello staff
    expect(legShift.dy).toBeGreaterThan(0)
    expect(legShift.dy).toBeLessThan(200)
  })

  it('compensates SMuFL Leipzig em-box inflation and separates stacked above-staff tempos upward', () => {
    const svg = makeSvgEl('svg')
    const sys = makeSvgEl('g', { class: 'system' })
    const m = makeSvgEl('g', { class: 'measure', 'data-n': '109' })
    mockBBox(m, { x: 595115, y: 0, width: 3562, height: 3000 })

    const staff = makeSvgEl('g', { class: 'staff', 'data-n': '1' })
    mockBBox(staff, { x: 595115, y: 2200, width: 3562, height: 720 })

    const textTempo = makeSvgEl('g', { class: 'tempo', 'data-staff': '1', 'data-place': 'above' })
    textTempo.textContent = "L'istesso tempo"
    mockBBox(textTempo, { x: 595196, y: 1217, width: 2666, height: 466 })

    const metroTempo = makeSvgEl('g', { class: 'tempo', 'data-staff': '1', 'data-place': 'above' })
    const textNode = makeSvgEl('text', { x: '595196', y: '1161', 'font-size': '0px' })
    const openParen = makeSvgEl('tspan', { 'font-size': '405px' })
    openParen.textContent = '('
    const noteGlyph = makeSvgEl('tspan', { 'font-family': 'Leipzig', 'font-size': '720px' })
    noteGlyph.textContent = String.fromCharCode(0xe1d3)
    textNode.append(openParen, noteGlyph)
    metroTempo.append(textNode)
    // Raw Leipzig getBBox inflates height to 2144 (-162..1982)
    mockBBox(metroTempo, { x: 595196, y: -162, width: 1144, height: 2144 })

    const vis = measureControlVisualBBox(metroTempo)
    expect(vis).not.toBeNull()
    expect(vis!.height).toBeLessThan(800)
    expect(vis!.y + vis!.height).toBeLessThan(1350)

    m.append(staff, textTempo, metroTempo)
    sys.append(m)
    svg.append(sys)

    resolveDirCollisions(svg)

    // L'istesso tempo stays closest to staff; metronome pushes cleanly UPWARD (not 2000 units)
    expect(parseTranslate(textTempo)).toEqual({ dx: 0, dy: 0 })
    const metroShift = parseTranslate(metroTempo)
    expect(metroShift.dy).toBeLessThan(0)
    expect(Math.abs(metroShift.dy)).toBeLessThan(250)
  })

  it('isolates adjacent staves so below-staff-1 never interferes with above-staff-2', () => {
    const svg = makeSvgEl('svg')
    const sys = makeSvgEl('g', { class: 'system' })
    const m = makeSvgEl('g', { class: 'measure', 'data-n': '1' })

    const d1 = makeSvgEl('g', { class: 'dir', 'data-staff': '1', 'data-place': 'below' })
    d1.textContent = 'dim.'
    mockBBox(d1, { x: 1000, y: 1800, width: 500, height: 400 })

    const d2 = makeSvgEl('g', { class: 'dir', 'data-staff': '2', 'data-place': 'above' })
    d2.textContent = 'arco'
    mockBBox(d2, { x: 1000, y: 1850, width: 500, height: 400 })

    m.append(d1, d2)
    sys.append(m)
    svg.append(sys)

    resolveDirCollisions(svg)
    expect(parseTranslate(d1)).toEqual({ dx: 0, dy: 0 })
    expect(parseTranslate(d2)).toEqual({ dx: 0, dy: 0 })
  })
})

describe('staffSceneBindings — rigid group lifting for stacked topPinnedEls', () => {
  it('lifts stacked top-pinned tempos by the same delta so they never compress into each other', () => {
    const m = makeSvgEl('g', { class: 'measure', 'data-n': '109' })
    const staff1 = makeSvgEl('g', { class: 'staff', 'data-n': '1' })
    const staff2 = makeSvgEl('g', { class: 'staff', 'data-n': '2' })
    const lowerTempo = makeSvgEl('g', { class: 'tempo', 'data-staff': '1' })
    const upperTempo = makeSvgEl('g', { class: 'tempo', 'data-staff': '1' })
    upperTempo.setAttribute('transform', 'translate(0, -124)')
    m.append(staff1, staff2, lowerTempo, upperTempo)

    const staffGeoms: StaffGeom[] = [
      { staffIdx: 0, label: 'Piccolo', topY: 2000, bottomY: 2720, centerY: 2360, height: 720, lineCount: 5 },
      { staffIdx: 1, label: 'Clarinet', topY: 5000, bottomY: 5720, centerY: 5360, height: 720, lineCount: 5 },
    ]

    const boxes = new Map<Element, { top: number; bottom: number; centerY: number }>([
      [lowerTempo, { top: 1217, bottom: 1683, centerY: 1450 }],
      [upperTempo, { top: 497, bottom: 1152, centerY: 824 }],
    ])

    const binding = indexMeasureCondenseBinding(
      m,
      staffGeoms,
      new Map(),
      new Map(),
      (_el, x, y) => ({ x, y }),
      (el) => boxes.get(el) ?? null
    )
    binding.staffUpperInkTopY = new Float32Array([2000, 4709])

    const layout: FrameLayout = {
      isIdentity: false,
      visible: new Uint8Array([0, 1]),
      opacity: new Float32Array([0, 1]),
      deltaY: new Float32Array([0, -3000]),
      worldTopY: 1000,
      worldBottomY: 3000,
      inkWorldTopY: 1000,
      inkWorldBottomY: 3000,
      topAnchorDeltaY: 0,
    }

    applyCondensationToMeasure(binding, layout, 1)

    // Staff 2 upper ink is at 4709 - 3000 = 1709; clearance target = 1549.
    // Lower tempo bottom = 1683 -> needs lift = 134. BOTH top-pinned tempos must lift by -134!
    expect(lowerTempo.getAttribute('transform')).toBe('translate(0, -134.0)')
    expect(upperTempo.getAttribute('transform')).toBe('translate(0, -134.0) translate(0, -124)')
  })
})

describe('fullScoreNormalizer — exact duplicate coalescing & SMuFL metronome preservation', () => {
  it('coalesces exact duplicate same-onset dynamics (Brahms 3 m4 m.149) while keeping distinct dynamics (f vs fff)', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">
  <part-list><score-part id="P1"><part-name>Viola</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes>
        <divisions>1</divisions>
        <time><beats>4</beats><beat-type>4</beat-type></time>
        <clef><sign>C</sign><line>3</line></clef>
      </attributes>
      <direction placement="below">
        <direction-type><dynamics><f/></dynamics></direction-type>
      </direction>
      <direction placement="below">
        <direction-type><dynamics><f/></dynamics></direction-type>
        <sound dynamics="88"/>
      </direction>
      <note><pitch><step>C</step><octave>4</octave></pitch><duration>2</duration><type>half</type></note>
      <direction placement="below">
        <direction-type><dynamics><f/></dynamics></direction-type>
      </direction>
      <direction placement="below">
        <direction-type><dynamics><fff/></dynamics></direction-type>
      </direction>
      <note><pitch><step>D</step><octave>4</octave></pitch><duration>2</duration><type>half</type></note>
    </measure>
  </part>
</score-partwise>`
    const meter: MeterSpec = { numerator: 4, denominator: 4, totalMeasures: 1 }
    const out = normalizeFullScoreMusicXml(xml, meter)
    // Beat 1 duplicate <f/> coalesced to 1 (preserving <sound dynamics="88"/>); beat 3 keeps BOTH <f/> and <fff/>
    const fMatches = out.match(/<f\s*\/>/g) ?? []
    const fffMatches = out.match(/<fff\s*\/>/g) ?? []
    expect(fMatches).toHaveLength(2)
    expect(fffMatches).toHaveLength(1)
    expect(out).toContain('dynamics="88"')
  })

  it('upgrades SMuFL Leland Text metronome PUA glyphs in MEI to native smufl rend tags', () => {
    const halfPua = String.fromCharCode(0xeca3)
    const quarterPua = String.fromCharCode(0xeca5)
    const normalMei = '<dir>Allegro</dir>'
    expect(hasSmuflMetronomePua(normalMei)).toBe(false)
    expect(upgradeSmuflMetronomePuaInMei(normalMei)).toEqual({ mei: normalMei, changed: false })

    const puaMei = `<dir>(<rend fontfam="Leland Text">${halfPua}</rend> wie vorher <rend fontfam="Leland Text">${quarterPua}</rend>)</dir>`
    expect(hasSmuflMetronomePua(puaMei)).toBe(true)
    const upgraded = upgradeSmuflMetronomePuaInMei(puaMei)
    expect(upgraded.changed).toBe(true)
    expect(upgraded.mei).toContain(`<rend glyph.auth="smufl">${String.fromCharCode(0xe1d3)}</rend>`)
    expect(upgraded.mei).toContain(`<rend glyph.auth="smufl">${String.fromCharCode(0xe1d5)}</rend>`)
  })
})

describe('scoreInkGeometry & obstruction-aware controlPlacement', () => {
  it('merges forbidden intervals and returns exact nearest outward shift', () => {
    // Below: 0 falls inside (-100, 80) merged with (60, 140) -> exact jump to +140
    expect(
      solveNearestOutwardShift(
        [
          { lo: -100, hi: 80 },
          { lo: 60, hi: 140 },
          { lo: 300, hi: 500 },
        ],
        'below'
      )
    ).toBe(140)

    // Above: 0 falls inside (-150, 40) -> exact jump to -150
    expect(
      solveNearestOutwardShift(
        [
          { lo: -150, hi: 40 },
          { lo: -400, hi: -200 },
        ],
        'above'
      )
    ).toBe(-150)
  })

  it('extracts hairpin arm slices without treating open wedge interior as solid', () => {
    const hp = makeSvgEl('g', { class: 'hairpin', 'data-staff': '1' })
    const pl = makeSvgEl('polyline', {
      points: '1000,2000 2000,1900 1000,1800',
      'stroke-width': '20',
    })
    hp.appendChild(pl)
    const slices = extractHairpinSlices(hp)
    expect(slices.length).toBeGreaterThanOrEqual(4)
    // Near the open mouth (x=1000..1150), top arm (~1800) and bottom arm (~2000) have distinct slices
    const mouthSlices = slices.filter((s) => s.x0 < 1150)
    expect(mouthSlices.some((s) => s.bottom < 1860)).toBe(true)
    expect(mouthSlices.some((s) => s.top > 1940)).toBe(true)
  })

  it('resolves single-control collisions against low notehead primitives and hairpins', () => {
    const svg = makeSvgEl('svg')
    const sys = makeSvgEl('g', { class: 'system' })
    const m = makeSvgEl('g', { class: 'measure', 'data-n': '1' })
    mockBBox(m, { x: 1000, y: 1000, width: 3000, height: 2000 })

    const staff = makeSvgEl('g', { class: 'staff', 'data-n': '1' })
    mockBBox(staff, { x: 1000, y: 1000, width: 3000, height: 1500 })

    // Ascending beamed pair: low notehead at x=1200..1400, y=2200..2400; high notehead at x=2200..2400, y=1200..1400
    const beam = makeSvgEl('g', { class: 'beam' })
    const lowHead = makeSvgEl('g', { class: 'notehead' })
    mockBBox(lowHead, { x: 1200, y: 2200, width: 200, height: 200 })
    const highHead = makeSvgEl('g', { class: 'notehead' })
    mockBBox(highHead, { x: 2200, y: 1200, width: 200, height: 200 })
    beam.append(lowHead, highHead)
    staff.appendChild(beam)

    expect(extractNotationPrimitives(staff)).toHaveLength(2)

    // Control 1 sits under the HIGH notehead (x=2200..2800, y=2000..2300) -> does NOT hit low notehead!
    const clearDir = makeSvgEl('g', { class: 'dir', 'data-staff': '1', 'data-place': 'below' })
    clearDir.textContent = 'G-Saite'
    mockBBox(clearDir, { x: 2200, y: 2000, width: 600, height: 300 })

    // Control 2 sits directly on top of the LOW notehead (x=1180..1450, y=2250..2550) -> MUST push down!
    const hitDir = makeSvgEl('g', { class: 'dir', 'data-staff': '1', 'data-place': 'below' })
    hitDir.textContent = 'espress.'
    mockBBox(hitDir, { x: 1180, y: 2250, width: 270, height: 300 })

    m.append(staff, clearDir, hitDir)
    sys.append(m)
    svg.append(sys)

    resolveDirCollisions(svg)

    expect(parseTranslate(clearDir)).toEqual({ dx: 0, dy: 0 })
    const hitShift = parseTranslate(hitDir)
    // Low notehead bottom = 2400 + NOTE_PAD_Y(36) = 2436; hitDir top = 2250 -> exact dy = +186
    expect(hitShift.dy).toBeGreaterThanOrEqual(180)
  })
})

describe('system-tempo deduplication & zero-drift 3-phase top-anchor motion', () => {
  it('suppresses lower-staff system-tempo replicas in condensed mode and restores them in identity mode', () => {
    const m = makeSvgEl('g', { class: 'measure', 'data-n': '43' })
    const staff1 = makeSvgEl('g', { class: 'staff', 'data-n': '1' })
    const staff2 = makeSvgEl('g', { class: 'staff', 'data-n': '2' })
    const topTempo = makeSvgEl('g', { class: 'tempo', 'data-staff': '1', 'data-tstamp': '1' })
    topTempo.appendChild(makeSvgEl('text')).textContent = 'Etwas (aber unmerklich) drängend'
    const dupDir = makeSvgEl('g', { class: 'dir', 'data-staff': '2', 'data-place': 'above', 'data-tstamp': '1' })
    dupDir.setAttribute('transform', 'translate(0, -12)')
    dupDir.appendChild(makeSvgEl('text')).textContent = '  Etwas   (aber unmerklich) drängend '
    const otherDir = makeSvgEl('g', { class: 'dir', 'data-staff': '2', 'data-place': 'above', 'data-tstamp': '3' })
    otherDir.appendChild(makeSvgEl('text')).textContent = 'Etwas (aber unmerklich) drängend'
    const promDir = makeSvgEl('g', { class: 'dir', 'data-staff': '2', 'data-place': 'above', 'data-tstamp': '1' })
    promDir.appendChild(makeSvgEl('text')).textContent = 'stark hervortretend'
    m.append(staff1, staff2, topTempo, dupDir, otherDir, promDir)

    expect(collectSuppressedSystemHeaderReplicas(m)).toEqual([dupDir])

    const staffGeoms: StaffGeom[] = [
      { staffIdx: 0, label: 'Piccolo', topY: 1000, bottomY: 1720, centerY: 1360, height: 720, lineCount: 5 },
      { staffIdx: 1, label: 'Violin I Solo', topY: 5000, bottomY: 5720, centerY: 5360, height: 720, lineCount: 5 },
    ]
    const binding = indexMeasureCondenseBinding(
      m,
      staffGeoms,
      new Map(),
      new Map(),
      (_el, x, y) => ({ x, y }),
      (el) => (el === topTempo ? { left: 100, right: 900, top: 620, bottom: 860, centerY: 740 } : null)
    )
    binding.staffUpperInkTopY = new Float32Array([1000, 4600])

    expect(binding.attachedEls.map((a) => a.el)).toEqual([otherDir, promDir])

    // Condensed Phase 3 fade-in (incoming staff 2 at opacity 0.25, retained lower staff would be 1.0):
    // topTempo must sit at its exact final lifted Y (-160) with opacity 0.25, never drifting as opacity -> 1!
    const fadeLayout: FrameLayout = {
      isIdentity: false,
      visible: new Uint8Array([0, 1]),
      opacity: new Float32Array([0, 0.25]),
      deltaY: new Float32Array([0, -4000]),
      topAnchorDeltaY: 0,
      topAnchorStaffIdx: 1,
      topAnchorOpacity: 0.25,
      worldTopY: 400,
      worldBottomY: 2000,
      inkWorldTopY: 400,
      inkWorldBottomY: 2000,
    }
    applyCondensationToMeasure(binding, fadeLayout, 1)
    expect(dupDir.style.display).toBe('none')
    expect(topTempo.style.opacity).toBe('0.25')
    expect(topTempo.getAttribute('transform')).toBe('translate(0, -420.0)')

    applyCondensationToMeasure(binding, { ...fadeLayout, opacity: new Float32Array([0, 1]), topAnchorOpacity: 1 }, 2)
    expect(topTempo.style.opacity).toBe('')
    expect(topTempo.getAttribute('transform')).toBe('translate(0, -420.0)')

    // Identity / Overview restores suppressed replica and resets topTempo transform
    applyCondensationToMeasure(binding, buildIdentityFrameLayout(2, 500, 6000), 3)
    expect(dupDir.style.display).toBe('')
    expect(dupDir.getAttribute('transform')).toBe('translate(0, -12)')
    expect(topTempo.getAttribute('transform')).toBeNull()
  })

  it('hides top-pinned headers during retained-only Phase 2 glide when top owners change (no empty-air float)', () => {
    const staffGeoms: StaffGeom[] = [
      { staffIdx: 0, label: 'Flute', topY: 1000, bottomY: 1720, centerY: 1360, height: 720, lineCount: 5 },
      { staffIdx: 1, label: 'Horn', topY: 3000, bottomY: 3720, centerY: 3360, height: 720, lineCount: 5 },
      { staffIdx: 2, label: 'Cello', topY: 5000, bottomY: 5720, centerY: 5360, height: 720, lineCount: 5 },
    ]
    const blocks: RigidBlock[] = [0, 1, 2].map((i) => ({
      id: i, startStaff: i, endStaff: i, topology: 'single', partId: `P${i + 1}`, canonicalRef: `P${i + 1}`,
    }))
    const measureGeoms = [
      { mNum: 1, printedLabel: '1', svgId: 'm1', left: 0, contentLeft: 0, right: 2000, inkLeft: 0, inkRight: 2000 },
      { mNum: 2, printedLabel: '2', svgId: 'm2', left: 2000, contentLeft: 2000, right: 4000, inkLeft: 2000, inkRight: 4000 },
    ]
    const inkTable = {
      measureCount: 2,
      staffCount: 3,
      topPad: new Float32Array(6),
      bottomPad: new Float32Array(6),
      topPinnedHeight: new Float32Array([300, 0]),
    }
    const solver = createPlacementSolver({
      staffGeoms, blocks, measureGeoms, inkTable,
      hostW: 1600, hostH: 900, gutterWidth: 160, topPadPx: 12, bottomPadPx: 12,
      medianStaffHeight: 720, origWorldTopY: 800, origWorldBottomY: 6000, openingHeaderUnits: 0,
    })
    const pFrom = solver.fit(0, 0, [0, 2], { targetStaffPx: 24 })!
    const pTo = solver.fit(1, 1, [1, 2], { targetStaffPx: 32 })!
    const shots: PlannedShot[] = [
      {
        id: 's0', source: 'auto', intent: 'focus', seqStart: 0, seqEnd: 0,
        perfTickStart: 0, perfTickEnd: 1920, startSec: 0, endSec: 5,
        placement: pFrom, primaryMask: new Uint8Array([1, 0, 1]), omissions: [],
        transition: { kind: 'none', startSec: 0, endSec: 0, outgoing: [], retained: [], incoming: [] },
      },
      {
        id: 's1', source: 'auto', intent: 'focus', seqStart: 1, seqEnd: 1,
        perfTickStart: 1920, perfTickEnd: 3840, startSec: 5, endSec: 10,
        placement: pTo, primaryMask: new Uint8Array([0, 1, 1]), omissions: [],
        transition: { kind: 'move', startSec: 4.2, endSec: 5, outgoing: [0], retained: [2], incoming: [1] },
      },
    ]
    const { runs } = compileMotionRuns(shots, staffGeoms, blocks, solver, (t) => t * 400)
    expect(runs).toHaveLength(1)
    const tr = runs[0].transitions[0]
    expect(tr.t2).toBeGreaterThan(tr.t1)

    const plan: PresentationPlan = {
      shots, motion: runs, diagnostics: [], authored: false,
      staffCount: 3, staffGeoms, blocks,
      durationSec: 10, hostW: 1600, hostH: 900, topPadPx: 12, bottomPadPx: 12, playheadX: 400,
      origWorldTopY: 800, origWorldBottomY: 6000,
    }
    const midFadeOut = sampleMotionRun(plan, runs[0], (tr.t0 + tr.t1) * 0.5)
    expect(midFadeOut.layout.topAnchorStaffIdx).toBe(0)
    expect(midFadeOut.layout.topAnchorOpacity).toBeGreaterThan(0)
    expect(midFadeOut.layout.topAnchorOpacity).toBeLessThan(1)

    const midGlide = sampleMotionRun(plan, runs[0], (tr.t1 + tr.t2) * 0.5)
    expect(midGlide.layout.topAnchorStaffIdx).toBe(-1)
    expect(midGlide.layout.topAnchorOpacity).toBe(0)

    const midFadeIn = sampleMotionRun(plan, runs[0], (tr.t2 + tr.t3) * 0.5)
    expect(midFadeIn.layout.topAnchorStaffIdx).toBe(1)
    expect(midFadeIn.layout.topAnchorOpacity).toBeGreaterThan(0)
    expect(midFadeIn.layout.topAnchorOpacity).toBeLessThan(1)
  })
})

