import { describe, expect, it, vi } from 'vitest'
import {
  BakedStripState,
  computeInteractiveStripTransform,
  computeStripWidth,
  INTERACTIVE_ZOOM_REBAKE_DRIFT,
  needsInteractiveStripRebake,
} from '../plugins/score-verovio/ContinuousScoreView'
import {
  createStaffGutterController,
  GUTTER_METRICS_DRIFT_THRESHOLD,
  StaffGeom,
  StaffSignatureEvent,
} from '../plugins/score-verovio/staffGutter'

function makeBakedStrip(overrides: Partial<BakedStripState> = {}): BakedStripState {
  const scale = overrides.scale ?? 0.06
  const widthPx = overrides.widthPx ?? 2400
  const originWorldX = overrides.originWorldX ?? -5000
  return {
    initialized: true,
    scale,
    originWorldX,
    offsetY: 120,
    widthPx,
    heightPx: 900,
    culledWorldLeft: originWorldX - 64 / scale,
    culledWorldRight: originWorldX + (widthPx + 64) / scale,
    ...overrides,
  }
}

describe('interactive adaptive-zoom strip transform & rebake policy', () => {
  it('computeInteractiveStripTransform preserves exact screen-space invariance for arbitrary world points', () => {
    const cases = [
      {
        scale: 0.058,
        bakedScale: 0.06,
        tx: 520,
        offsetY: 145,
        bakedOffsetY: 120,
        gutterWidth: 192,
        originWorldX: -4000,
      },
      {
        scale: 0.037,
        bakedScale: 0.035,
        tx: -1840.5,
        offsetY: -82.25,
        bakedOffsetY: -40.75,
        gutterWidth: 152,
        originWorldX: 48210.4,
      },
      {
        scale: 0.049,
        bakedScale: 0.0515,
        tx: 98.125,
        offsetY: 310.5,
        bakedOffsetY: 280.125,
        gutterWidth: 84,
        originWorldX: 12345.67,
      },
      {
        scale: 0.055,
        bakedScale: 0.055,
        tx: -320,
        offsetY: 64,
        bakedOffsetY: 64,
        gutterWidth: 204,
        originWorldX: 8000,
      },
    ]

    const worldPoints = [
      { wx: 0, wy: 0 },
      { wx: 5400, wy: 720 },
      { wx: 28500.5, wy: 14200.25 },
      { wx: -1200, wy: -360 },
      { wx: 91234.75, wy: 31000.5 },
    ]

    for (const c of cases) {
      const baked = {
        scale: c.bakedScale,
        originWorldX: c.originWorldX,
        offsetY: c.bakedOffsetY,
      }
      const { ratio, dx, dy } = computeInteractiveStripTransform(
        { scale: c.scale, tx: c.tx, offsetY: c.offsetY },
        baked,
        c.gutterWidth
      )

      for (const pt of worldPoints) {
        // Baked local SVG pixel coords inside stripSvg (viewBox origin = [originWorldX, -bakedOffsetY/bakedScale])
        const localX = (pt.wx - c.originWorldX) * c.bakedScale
        const localY = pt.wy * c.bakedScale + c.bakedOffsetY

        // Stage screen coords after translate3d(dx, dy, 0) scale(ratio) with transform-origin: 0 0 inside clipEl (left: gutterWidth)
        const screenX = c.gutterWidth + dx + localX * ratio
        const screenY = dy + localY * ratio

        const canonicalX = c.tx + pt.wx * c.scale
        const canonicalY = c.offsetY + pt.wy * c.scale

        expect(Math.abs(screenX - canonicalX)).toBeLessThan(1e-9)
        expect(Math.abs(screenY - canonicalY)).toBeLessThan(1e-9)
      }
    }
  })

  it('needsInteractiveStripRebake stays false within drift threshold and covered horizontal/vertical bounds', () => {
    const hostW = 1600
    const hostH = 900
    const gutterWidth = 200
    const stripW = 2400
    const bakedScale = 0.06
    const tx = 400
    const visLeftPx = gutterWidth - tx // -200
    const slack = stripW - (hostW - gutterWidth) // 1000
    const originWorldX = Math.round(visLeftPx - slack * 0.25) / bakedScale
    const baked = makeBakedStrip({
      scale: bakedScale,
      originWorldX,
      offsetY: 200,
      widthPx: stripW,
      heightPx: hostH,
    })

    // Small 3% zoom-out + slight pan, ink well within baked vertical bounds
    const scale = bakedScale * 0.97
    const nextTx = tx - 40
    expect(
      needsInteractiveStripRebake({
        baked,
        projection: { scale, tx: nextTx, offsetY: 210, svgH: hostH },
        hostW,
        hostH,
        gutterWidth,
        stripW,
        requiredWorldTopY: 500,
        requiredWorldBottomY: 9000,
      })
    ).toBe(false)

    // Small 5% zoom-in still within 6% drift
    expect(
      needsInteractiveStripRebake({
        baked,
        projection: { scale: bakedScale * 1.05, tx: nextTx, offsetY: 190, svgH: hostH },
        hostW,
        hostH,
        gutterWidth,
        stripW,
        requiredWorldTopY: 500,
        requiredWorldBottomY: 9000,
      })
    ).toBe(false)
  })

  it('needsInteractiveStripRebake triggers when relative scale drift exceeds 6% (zoom-out and zoom-in)', () => {
    const hostW = 1600
    const hostH = 900
    const gutterWidth = 200
    const stripW = 2400
    const bakedScale = 0.06
    const tx = 400
    const originWorldX = Math.round(gutterWidth - tx - (stripW - (hostW - gutterWidth)) * 0.25) / bakedScale
    const baked = makeBakedStrip({
      scale: bakedScale,
      originWorldX,
      offsetY: 200,
      widthPx: stripW,
      heightPx: hostH,
    })

    // Zoom-out > 6%
    expect(
      needsInteractiveStripRebake({
        baked,
        projection: {
          scale: bakedScale * (1 - INTERACTIVE_ZOOM_REBAKE_DRIFT - 0.005),
          tx,
          offsetY: 200,
          svgH: hostH,
        },
        hostW,
        hostH,
        gutterWidth,
        stripW,
        requiredWorldTopY: 500,
        requiredWorldBottomY: 9000,
      })
    ).toBe(true)

    // Zoom-in > 6%
    expect(
      needsInteractiveStripRebake({
        baked,
        projection: {
          scale: bakedScale * (1 + INTERACTIVE_ZOOM_REBAKE_DRIFT + 0.005),
          tx,
          offsetY: 200,
          svgH: hostH,
        },
        hostW,
        hostH,
        gutterWidth,
        stripW,
        requiredWorldTopY: 500,
        requiredWorldBottomY: 9000,
      })
    ).toBe(true)
  })

  it('needsInteractiveStripRebake catches the zoom-out width trap even when drift threshold is relaxed', () => {
    // Score viewport is 1600px wide, baked strip is 2400px wide, ratio 0.60 -> displayed width 1440px < 1600px
    const gutterWidth = 200
    const hostW = 1800 // scoreAreaW = 1600
    const hostH = 900
    const stripW = 2400
    const bakedScale = 0.1
    const nextScale = 0.06 // ratio = 0.60
    const baked = makeBakedStrip({
      scale: bakedScale,
      originWorldX: 0,
      offsetY: 100,
      widthPx: stripW,
      heightPx: hostH,
    })

    expect(
      needsInteractiveStripRebake({
        baked,
        projection: { scale: nextScale, tx: gutterWidth, offsetY: 100, svgH: hostH },
        hostW,
        hostH,
        gutterWidth,
        stripW,
        requiredWorldTopY: 0,
        requiredWorldBottomY: 5000,
        driftThreshold: 1.0, // bypass scale drift check to isolate horizontal width coverage
      })
    ).toBe(true)
  })

  it('needsInteractiveStripRebake catches vertical ink bounds leaving baked vertical coverage', () => {
    const hostW = 1600
    const hostH = 900
    const gutterWidth = 200
    const stripW = 2400
    const bakedScale = 0.06
    const tx = 400
    const originWorldX = Math.round(gutterWidth - tx - (stripW - (hostW - gutterWidth)) * 0.25) / bakedScale
    // Baked vertical world range: [-100/0.06, (900 - 100)/0.06] = [-1666.67, 13333.33]
    const baked = makeBakedStrip({
      scale: bakedScale,
      originWorldX,
      offsetY: 100,
      widthPx: stripW,
      heightPx: hostH,
    })

    // Bottom ink extends to 14500 while viewport reaches 15000 -> exceeds bakedBotY (13333.33)
    expect(
      needsInteractiveStripRebake({
        baked,
        projection: { scale: bakedScale, tx, offsetY: 0, svgH: hostH },
        hostW,
        hostH,
        gutterWidth,
        stripW,
        requiredWorldTopY: 200,
        requiredWorldBottomY: 14500,
      })
    ).toBe(true)

    // Top ink extends above bakedTopY (-1666.67) when projection shifts downward
    expect(
      needsInteractiveStripRebake({
        baked,
        projection: { scale: bakedScale, tx, offsetY: 200, svgH: hostH },
        hostW,
        hostH,
        gutterWidth,
        stripW,
        requiredWorldTopY: -2500,
        requiredWorldBottomY: 8000,
      })
    ).toBe(true)
  })

  it('needsInteractiveStripRebake triggers when horizontal panning approaches edge pad', () => {
    const hostW = 1600
    const hostH = 900
    const gutterWidth = 200
    const scoreAreaW = hostW - gutterWidth // 1400
    const stripW = 2400 // slack = 1000, edgePad = 96
    const bakedScale = 0.06
    const baked = makeBakedStrip({
      scale: bakedScale,
      originWorldX: 0,
      offsetY: 150,
      widthPx: stripW,
      heightPx: hostH,
    })

    // Centered comfortably inside baked [0, 2400 / 0.06 = 40000]
    // visLeftPx = 200 - tx = 500 -> tx = -300; visRightPx = 1900 (500px margin on right > 96px)
    expect(
      needsInteractiveStripRebake({
        baked,
        projection: { scale: bakedScale, tx: -300, offsetY: 150, svgH: hostH },
        hostW,
        hostH,
        gutterWidth,
        stripW,
        requiredWorldTopY: 200,
        requiredWorldBottomY: 8000,
      })
    ).toBe(false)

    // Pan right until visRightPx enters the 96px right edge pad (visRightPx = 2320 > 2400 - 96 = 2304)
    const txNearRight = hostW - 2320
    expect(
      needsInteractiveStripRebake({
        baked,
        projection: { scale: bakedScale, tx: txNearRight, offsetY: 150, svgH: hostH },
        hostW,
        hostH,
        gutterWidth,
        stripW,
        requiredWorldTopY: 200,
        requiredWorldBottomY: 8000,
      })
    ).toBe(true)

    // Pan left until visLeftPx enters the 96px left edge pad (visLeftPx = 50 < 96)
    const txNearLeft = gutterWidth - 50
    expect(scoreAreaW).toBe(1400)
    expect(
      needsInteractiveStripRebake({
        baked,
        projection: { scale: bakedScale, tx: txNearLeft, offsetY: 150, svgH: hostH },
        hostW,
        hostH,
        gutterWidth,
        stripW,
        requiredWorldTopY: 200,
        requiredWorldBottomY: 8000,
      })
    ).toBe(true)
  })

  it('bounds viewBox rebakes across a 72-frame smooth zoom ramp with zero coverage gaps and 1.0 settle', () => {
    const runRamp = (startScale: number, endScale: number) => {
      const hostW = 1920
      const hostH = 1080
      const gutterWidth = 192
      const scoreAreaW = hostW - gutterWidth
      const stripW = computeStripWidth(scoreAreaW, 1)
      const playheadX = gutterWidth + scoreAreaW * 0.3
      const frames = 72

      const baked: BakedStripState = {
        initialized: false,
        scale: 0,
        originWorldX: 0,
        offsetY: 0,
        widthPx: 0,
        heightPx: 0,
        culledWorldLeft: Number.POSITIVE_INFINITY,
        culledWorldRight: Number.NEGATIVE_INFINITY,
      }

      let rebakes = 0
      let lastProjection = { scale: startScale, tx: 0, offsetY: 0, svgH: hostH }

      for (let f = 0; f < frames; f++) {
        const u = f / (frames - 1)
        // Smoothstep ramp over 1.2s at 60fps
        const smoothU = u * u * (3 - 2 * u)
        const scale = startScale + (endScale - startScale) * smoothU
        // Continuous horizontal playback (~4500 world units across 1.2s)
        const worldX = 12000 + u * 4500
        const tx = playheadX - worldX * scale

        // Active score height scales inversely with adaptive zoom (condensed <-> tutti)
        const worldTopY = 500
        const activeWorldH = Math.min(26000, (hostH - 80) / scale * 0.85)
        const worldBottomY = worldTopY + activeWorldH
        const offsetY = (hostH - activeWorldH * scale) * 0.5 - worldTopY * scale
        const projection = { scale, tx, offsetY, svgH: hostH }
        lastProjection = projection

        const shouldRebake = needsInteractiveStripRebake({
          baked,
          projection,
          hostW,
          hostH,
          gutterWidth,
          stripW,
          requiredWorldTopY: worldTopY,
          requiredWorldBottomY: worldBottomY,
        })

        if (shouldRebake) {
          rebakes++
          const visLeftPx = gutterWidth - tx
          const slack = Math.max(0, stripW - scoreAreaW)
          const targetOriginPx = Math.round(visLeftPx - slack * 0.25)
          const originWorldX = targetOriginPx / scale
          baked.initialized = true
          baked.scale = scale
          baked.originWorldX = originWorldX
          baked.offsetY = offsetY
          baked.widthPx = stripW
          baked.heightPx = hostH
          baked.culledWorldLeft = originWorldX - 64 / scale
          baked.culledWorldRight = originWorldX + (stripW + 64) / scale
        }

        // Verify zero horizontal or vertical coverage gaps on EVERY frame
        const visWorldLeft = (gutterWidth - tx) / scale
        const visWorldRight = (hostW - tx) / scale
        const bakedLeft = baked.originWorldX
        const bakedRight = baked.originWorldX + baked.widthPx / baked.scale
        expect(visWorldLeft).toBeGreaterThanOrEqual(bakedLeft)
        expect(visWorldRight).toBeLessThanOrEqual(bakedRight)

        const bakedTopY = -baked.offsetY / baked.scale
        const bakedBotY = (baked.heightPx - baked.offsetY) / baked.scale
        expect(worldTopY).toBeGreaterThanOrEqual(bakedTopY - 1e-3)
        expect(worldBottomY).toBeLessThanOrEqual(bakedBotY + 1e-3)

        // Verify exact playhead & vertical alignment via GPU transform on EVERY frame
        const { ratio, dx, dy } = computeInteractiveStripTransform(projection, baked, gutterWidth)
        const mappedPlayheadX =
          gutterWidth + dx + (worldX - baked.originWorldX) * baked.scale * ratio
        const mappedTopY = dy + (worldTopY * baked.scale + baked.offsetY) * ratio
        expect(Math.abs(mappedPlayheadX - playheadX)).toBeLessThan(1e-9)
        expect(Math.abs(mappedTopY - (offsetY + worldTopY * scale))).toBeLessThan(1e-9)
      }

      // Settle rebake at resting scale brings ratio to exact 1.0
      if (Math.abs(lastProjection.scale / baked.scale - 1) > 1e-5) {
        const visLeftPx = gutterWidth - lastProjection.tx
        const slack = Math.max(0, stripW - scoreAreaW)
        const targetOriginPx = Math.round(visLeftPx - slack * 0.25)
        baked.scale = lastProjection.scale
        baked.originWorldX = targetOriginPx / lastProjection.scale
        baked.offsetY = lastProjection.offsetY
        baked.heightPx = lastProjection.svgH
      }
      const settled = computeInteractiveStripTransform(lastProjection, baked, gutterWidth)
      expect(settled.ratio).toBe(1)
      expect(Math.abs(settled.dy)).toBeLessThan(1e-9)

      return rebakes
    }

    // Zoom-out ramp: 0.06 -> 0.035 (72 frames)
    const zoomOutRebakes = runRamp(0.06, 0.035)
    expect(zoomOutRebakes).toBeGreaterThanOrEqual(1)
    expect(zoomOutRebakes).toBeLessThanOrEqual(12)

    // Zoom-in ramp: 0.035 -> 0.06 (72 frames)
    const zoomInRebakes = runRamp(0.035, 0.06)
    expect(zoomInRebakes).toBeGreaterThanOrEqual(1)
    expect(zoomInRebakes).toBeLessThanOrEqual(12)
  })
})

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

    // Spy on getComputedTextLength across all row <text> elements
    const getTextLenSpy = vi.fn(() => 95)
    for (const row of gutter.rows) {
      ;(row.labelText as unknown as { getComputedTextLength: () => number }).getComputedTextLength =
        getTextLenSpy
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
        { deltaY, opacity, visible },
        { exactMetrics: false }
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

    // Settle call & subsequent exact call remain zero-DOM-read no-ops
    getTextLenSpy.mockClear()
    gutter.settleScaleMetrics(endScale)
    expect(getTextLenSpy.mock.calls.length).toBe(0)

    gutter.updateScaleAndPlacement(
      endScale,
      180,
      900,
      { deltaY, opacity, visible },
      { exactMetrics: true }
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

    // Initial layout caches em-width for all rows; row 1 is hidden (opacity 0)
    gutter.updateLayout(192, 900, 0.06, 100, { deltaY, opacity, visible })
    const initialRow1Font = gutter.rows[1].labelText.getAttribute('font-size')
    expect(gutter.rows[1].rowGroup.style.display).toBe('none')
    getTextLenSpy.mockClear()

    // Zoom down while row 1 stays hidden
    const driftedScale = 0.06 * (1 - GUTTER_METRICS_DRIFT_THRESHOLD - 0.04)
    gutter.updateScaleAndPlacement(
      driftedScale,
      110,
      900,
      { deltaY, opacity, visible },
      { exactMetrics: false }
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
      { deltaY, opacity: allOpacity, visible: allVisible },
      { exactMetrics: false }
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
      { deltaY, opacity: allOpacity, visible: allVisible },
      { exactMetrics: false }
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
})
