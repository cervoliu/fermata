// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { normalizeFullScoreMusicXml } from '../core/fullScoreNormalizer'
import type { MeterSpec } from '../core/types'
import {
  measureControlVisualBBox,
  resolveDirCollisions,
} from '../plugins/score-verovio/verovioToolkit'
import {
  applyCondensationToMeasure,
  indexMeasureCondenseBinding,
} from '../plugins/score-verovio/staffSceneBindings'
import type { FrameLayout } from '../plugins/score-verovio/placementSolver'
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
      visible: [false, true],
      opacity: new Float32Array([0, 1]),
      deltaY: new Float32Array([0, -3000]),
      worldTopY: 1000,
      worldBottomY: 3000,
      topAnchorDeltaY: 0,
    }

    applyCondensationToMeasure(binding, layout, 1)

    // Staff 2 upper ink is at 4709 - 3000 = 1709; clearance target = 1549.
    // Lower tempo bottom = 1683 -> needs lift = 134. BOTH top-pinned tempos must lift by -134!
    expect(lowerTempo.getAttribute('transform')).toBe('translate(0, -134.0)')
    expect(upperTempo.getAttribute('transform')).toBe('translate(0, -134.0) translate(0, -124)')
  })
})
