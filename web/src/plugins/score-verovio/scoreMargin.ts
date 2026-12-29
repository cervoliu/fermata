import type { ScoreMarginMark } from '../../core/types'

const SVG_NS = 'http://www.w3.org/2000/svg'
/** Music glyph size in CSS px; a notehead sits about a staff space tall. */
const GLYPH_PX = 24
const LABEL_GAP_PX = 12

/** A margin mark placed on the performed timeline: one per pass of a repeated bar. */
export interface PlacedMarginMark {
  readonly mark: ScoreMarginMark
  readonly worldX: number
  readonly perfTickStart: number
  readonly perfTickEnd: number
}

export interface MarginFrame {
  readonly tx: number
  readonly scale: number
  readonly svgH: number
  readonly gutterWidth: number
  readonly stripW: number
  readonly perfTick: number
}

export interface ScoreMarginController {
  setMarks(marks: readonly PlacedMarginMark[], labelOf: (raw: string) => string): void
  update(frame: MarginFrame): void
}

/**
 * A one-line staff in the blank band under the last staff (`bandPx` tall, inside the stage's bottom
 * padding): marks sit at their bar positions, the ones sounding now in the playhead's cinnabar, and
 * the gutter names what is on screen. It adds no layout height, so the director never sees it.
 */
export function createScoreMarginController(stageEl: HTMLElement, bandPx: number): ScoreMarginController {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('class', 'fm-score-margin')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('height', String(bandPx))
  stageEl.appendChild(svg)
  const cy = bandPx / 2
  const line = document.createElementNS(SVG_NS, 'line')
  line.setAttribute('class', 'fm-score-margin-line')
  line.setAttribute('y1', String(cy))
  line.setAttribute('y2', String(cy))
  svg.appendChild(line)
  // The name sits over the gutter (which paints its own paper), so it gets a layer above it.
  const labelSvg = document.createElementNS(SVG_NS, 'svg')
  labelSvg.setAttribute('class', 'fm-score-margin fm-score-margin-names')
  labelSvg.setAttribute('aria-hidden', 'true')
  labelSvg.setAttribute('height', String(bandPx))
  stageEl.appendChild(labelSvg)
  const label = document.createElementNS(SVG_NS, 'text')
  label.setAttribute('class', 'fm-score-margin-label')
  label.setAttribute('y', String(cy + 4))
  label.setAttribute('text-anchor', 'end')
  labelSvg.appendChild(label)
  const group = document.createElementNS(SVG_NS, 'g')
  svg.appendChild(group)

  let placed: readonly PlacedMarginMark[] = []
  let els: SVGGElement[] = []
  let labels: string[] = []
  let labelOrder = new Map<string, number>()
  let lastLabel = ''

  return {
    setMarks(marks, labelOf) {
      placed = marks
      labels = marks.map((p) => labelOf(p.mark.label))
      labelOrder = new Map()
      for (const l of labels) if (!labelOrder.has(l)) labelOrder.set(l, labelOrder.size)
      group.replaceChildren()
      els = marks.map((p) => {
        const g = document.createElementNS(SVG_NS, 'g')
        const t = document.createElementNS(SVG_NS, 'text')
        t.setAttribute('class', 'fm-score-margin-mark')
        t.setAttribute('y', String(cy + GLYPH_PX * 0.06))
        t.style.fontSize = `${GLYPH_PX}px`
        t.textContent = p.mark.glyph
        g.appendChild(t)
        if (p.mark.suffix) {
          const d = document.createElementNS(SVG_NS, 'text')
          d.setAttribute('class', 'fm-score-margin-dynamic')
          d.setAttribute('x', String(GLYPH_PX * 0.3))
          d.setAttribute('y', String(cy + GLYPH_PX * 0.2))
          d.style.fontSize = `${GLYPH_PX * 0.62}px`
          d.textContent = p.mark.suffix
          g.appendChild(d)
        }
        g.style.display = 'none'
        group.appendChild(g)
        return g
      })
    },
    update({ tx, scale, svgH, gutterWidth, stripW, perfTick }) {
      const shift = `translateY(${(svgH - bandPx).toFixed(1)}px)`
      svg.style.transform = shift
      labelSvg.style.transform = shift
      svg.setAttribute('width', String(Math.ceil(gutterWidth + stripW)))
      labelSvg.setAttribute('width', String(Math.ceil(gutterWidth)))
      const left = gutterWidth
      const right = gutterWidth + stripW
      const onScreen = new Set<string>()
      for (let i = 0; i < placed.length; i++) {
        const p = placed[i]
        const x = p.worldX * scale + tx
        const el = els[i]
        if (x < left || x > right) {
          if (el.style.display !== 'none') el.style.display = 'none'
          continue
        }
        onScreen.add(labels[i])
        el.style.display = ''
        el.setAttribute('transform', `translate(${x.toFixed(1)} 0)`)
        el.classList.toggle('fm-score-margin-active', perfTick >= p.perfTickStart && perfTick < p.perfTickEnd)
      }
      const visible = onScreen.size > 0
      svg.style.visibility = visible ? 'visible' : 'hidden'
      labelSvg.style.visibility = svg.style.visibility
      if (!visible) return
      line.setAttribute('x1', String(left))
      line.setAttribute('x2', String(right))
      label.setAttribute('x', String(left - LABEL_GAP_PX))
      const text = [...onScreen].sort((a, b) => (labelOrder.get(a) ?? 0) - (labelOrder.get(b) ?? 0)).join(' · ')
      if (text !== lastLabel) {
        lastLabel = text
        label.textContent = text
      }
    },
  }
}
