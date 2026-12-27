import { describe, expect, it, vi } from 'vitest'
import {
  createStaffGutterController,
  StaffGeom,
  StaffSignatureEvent,
} from '../plugins/score-verovio/staffGutter'

type TextMetricsMock = {
  getComputedTextLength: () => number
  getSubStringLength: (start: number, n: number) => number
}

describe('staffGutter interactive zoom metric throttling & exact placement', () => {
  function makeGutterFixture(staffCount = 6) {
    const stageEl = document.createElement('div')
    document.body.appendChild(stageEl)

    const staffGeoms: StaffGeom[] = Array.from({ length: staffCount }, (_, i) => ({
      staffIdx: i,
      label: `Instrument ${i + 1} Long Name`,
      topY: 1000 + i * 1600,
      bottomY: 1720 + i * 1600,
      centerY: 1360 + i * 1600,
      height: 720,
      lineCount: 5,
    }))

    const timelines: StaffSignatureEvent[][] = staffGeoms.map(() => [
      {
        tick: 0,
        mNum: 1,
        clefHref: '#E050',
        clefYRel: 540,
        clefScale: 0.72,
        keyCount: 2,
        keyAccidType: 'sharp',
        keyAccidHref: '#E262',
      },
    ])

    const gutter = createStaffGutterController(stageEl, null, 'zoom-test', staffGeoms, timelines)

    // Spy on getComputedTextLength across all row <text> elements (~4.3 px per character at 12 px)
    const getTextLenSpy = vi.fn(() => 95)
    for (const row of gutter.rows) {
      const el = row.labelText as unknown as TextMetricsMock
      el.getComputedTextLength = getTextLenSpy
      el.getSubStringLength = (_start, n) => (n * 95) / 22
    }

    return { stageEl, staffGeoms, gutter, getTextLenSpy }
  }

  it('keeps row Y placement exact every frame while bounding getComputedTextLength calls across a 72-frame zoom ramp', () => {
    const { stageEl, staffGeoms, gutter, getTextLenSpy } = makeGutterFixture(6)
    const centerYs = Float32Array.from(staffGeoms.map((g) => g.centerY))
    const deltaY = new Float32Array(staffGeoms.length)
    const opacity = new Float32Array(staffGeoms.length).fill(1)
    const visible = new Uint8Array(staffGeoms.length).fill(1)

    const startScale = 0.06
    const endScale = 0.035
    gutter.updateLayout(192, 900, startScale, 100, { deltaY, opacity, visible })
    getTextLenSpy.mockClear()

    const frames = 72
    for (let f = 0; f < frames; f++) {
      const u = f / (frames - 1)
      const scale = startScale + (endScale - startScale) * u
      const offsetY = 100 + u * 80
      gutter.updateScaleAndPlacement(
        scale,
        offsetY,
        900,
        { deltaY, opacity, visible }
      )

      // Row transform Y must remain 100% exact on EVERY interactive frame
      for (let i = 0; i < gutter.rows.length; i++) {
        const expectedY = (centerYs[i] * scale + offsetY).toFixed(2)
        expect(gutter.rows[i].rowGroup.getAttribute('transform')).toBe(`translate(0, ${expectedY})`)
      }
    }

    const rampCalls = getTextLenSpy.mock.calls.length
    // Cached em-width eliminates synchronous DOM text measurement across the entire zoom ramp
    expect(rampCalls).toBe(0)
    // Font size and signature transform still scale continuously from startScale down to endScale
    const endFontSize = Number.parseFloat(gutter.rows[0].labelText.getAttribute('font-size') ?? '0')
    expect(endFontSize).toBeLessThan(16)
    expect(gutter.rows[0].sigGroup.getAttribute('transform')).toContain('scale(')

    // A repeat call at the settled scale stays a zero-DOM-read no-op
    getTextLenSpy.mockClear()
    gutter.updateScaleAndPlacement(
      endScale,
      180,
      900,
      { deltaY, opacity, visible }
    )
    expect(getTextLenSpy.mock.calls.length).toBe(0)

    // Changing label text invalidates cached em-width and re-measures only modified rows
    gutter.updateLabels(staffGeoms.map((sg, idx) => (idx === 0 ? 'Contrabassoon Solo' : sg.label)))
    expect(getTextLenSpy.mock.calls.length).toBe(1)

    stageEl.remove()
  })

  it('updates hidden row metrics immediately on reveal with zero DOM text reads', () => {
    const { stageEl, staffGeoms, gutter, getTextLenSpy } = makeGutterFixture(3)
    const deltaY = new Float32Array(staffGeoms.length)
    const opacity = Float32Array.from([1, 0, 1])
    const visible = Uint8Array.from([1, 0, 1])

    // Initial layout caches em-width for all rows; row 1 is hidden (opacity 0). The gutter is
    // wide enough that the long labels keep their staff-relative size instead of the floor.
    gutter.updateLayout(320, 900, 0.06, 100, { deltaY, opacity, visible })
    const initialRow1Font = gutter.rows[1].labelText.getAttribute('font-size')
    expect(gutter.rows[1].rowGroup.style.display).toBe('none')
    getTextLenSpy.mockClear()

    // Zoom down while row 1 stays hidden
    const driftedScale = 0.06 * (1 - 0.12)
    gutter.updateScaleAndPlacement(
      driftedScale,
      110,
      900,
      { deltaY, opacity, visible }
    )
    expect(getTextLenSpy.mock.calls.length).toBe(0)
    expect(gutter.rows[1].labelText.getAttribute('font-size')).toBe(initialRow1Font)

    // Now reveal row 1 at driftedScale -> measures once on first visible reveal (avoiding hidden-row 0 cache)
    const allOpacity = Float32Array.from([1, 1, 1])
    const allVisible = Uint8Array.from([1, 1, 1])
    gutter.updateScaleAndPlacement(
      driftedScale,
      110,
      900,
      { deltaY, opacity: allOpacity, visible: allVisible }
    )
    expect(gutter.rows[1].rowGroup.style.display).toBe('')
    expect(gutter.rows[1].labelText.getAttribute('font-size')).not.toBe(initialRow1Font)
    expect(getTextLenSpy.mock.calls.length).toBe(1)

    // Subsequent scale changes on the now-cached row 1 require ZERO DOM text reads
    getTextLenSpy.mockClear()
    gutter.updateScaleAndPlacement(
      driftedScale * 0.9,
      112,
      900,
      { deltaY, opacity: allOpacity, visible: allVisible }
    )
    expect(getTextLenSpy.mock.calls.length).toBe(0)

    stageEl.remove()
  })

  it('deterministic capture updates font size & signature transform smoothly with zero DOM text reads', () => {
    const { stageEl, staffGeoms, gutter, getTextLenSpy } = makeGutterFixture(4)
    const deltaY = new Float32Array(staffGeoms.length)
    const opacity = new Float32Array(staffGeoms.length).fill(1)
    const visible = new Uint8Array(staffGeoms.length).fill(1)

    gutter.updateLayout(192, 900, 0.06, 100, { deltaY, opacity, visible })
    const sigTf0 = gutter.rows[0].sigGroup.getAttribute('transform')
    getTextLenSpy.mockClear()

    gutter.updateScaleAndPlacement(0.055, 102, 900, { deltaY, opacity, visible })
    expect(getTextLenSpy.mock.calls.length).toBe(0)
    expect(gutter.rows[0].sigGroup.getAttribute('transform')).not.toBe(sigTf0)

    gutter.updateScaleAndPlacement(0.045, 104, 900, { deltaY, opacity, visible })
    expect(getTextLenSpy.mock.calls.length).toBe(0)

    stageEl.remove()
  })

  it('wraps a long label onto two lines at its staff size instead of shrinking every row', () => {
    const { stageEl, staffGeoms, gutter } = makeGutterFixture(2)
    const pxPerChar = 95 / 22
    for (const row of gutter.rows) {
      const el = row.labelText as unknown as TextMetricsMock
      el.getComputedTextLength = () => (row.labelText.textContent ?? '').length * pxPerChar
      el.getSubStringLength = (_start, n) => n * pxPerChar
    }
    gutter.updateLabels(['Horn 1–4 in F (1)', 'Viola'])
    const deltaY = new Float32Array(staffGeoms.length)
    const opacity = new Float32Array(staffGeoms.length).fill(1)
    const visible = new Uint8Array(staffGeoms.length).fill(1)
    // 240 px leaves ~88 px for the label: too narrow for the horn on one line at 21.6 px.
    gutter.updateLayout(240, 900, 0.06, 100, { deltaY, opacity, visible })

    const [horn, viola] = gutter.rows
    expect(Array.from(horn.labelText.children, (t) => t.textContent)).toEqual(['Horn 1–4', 'in F (1)'])
    expect(viola.labelText.children.length).toBe(0)
    expect(horn.labelText.getAttribute('font-size')).toBe('21.6')
    expect(viola.labelText.getAttribute('font-size')).toBe('21.6')

    // A wider gutter fits the horn on one line again.
    gutter.updateLayout(400, 900, 0.06, 100, { deltaY, opacity, visible })
    expect(horn.labelText.children.length).toBe(0)
    expect(horn.labelText.textContent).toBe('Horn 1–4 in F (1)')

    stageEl.remove()
  })
})
