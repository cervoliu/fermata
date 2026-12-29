import type { ScoreLabel } from '../../core/types'
import type { FrameLayout, MeasureInkTable } from './placementSolver'
import type { StaffGeom } from './staffGutter'
import { measureTopPinPlacement, resolveTopAnchor, type MeasureCondenseBinding } from './staffSceneBindings'

const SVG_NS = 'http://www.w3.org/2000/svg'
/** Gap between a label's baseline and the ink it sits on, in CSS px. */
const INK_GAP_PX = 4
/** Highest baseline a label may take: its text stays inside the stage. */
const MIN_BASELINE_PX = 12
/** Minimum horizontal gap between neighbouring labels; a later label slides right to keep it. */
const LABEL_GAP_PX = 6

/** A label placed on the performed timeline: one per pass of a repeated bar. */
export interface PlacedScoreLabel {
  readonly label: ScoreLabel
  readonly worldX: number
  /** World x of the extender's end (span labels). */
  readonly worldXEnd?: number
  /** Inclusive range of measure occurrences (ink table rows) the label and its extender cover. */
  readonly seqStart: number
  readonly seqEnd: number
}

export interface LabelFrame {
  readonly tx: number
  readonly scale: number
  readonly offsetY: number
  readonly layout: FrameLayout
  readonly gutterWidth: number
  readonly stripW: number
}

/** A measure occurrence as the scene holds it: world x bounds and the binding of its top-pinned markings. */
export interface LabelMeasure {
  readonly geom: { readonly left: number; readonly right: number }
  readonly binding: MeasureCondenseBinding
}

export interface ScoreLabelsController {
  setLabels(
    labels: readonly PlacedScoreLabel[],
    staffGeoms: readonly StaffGeom[],
    ink: MeasureInkTable,
    measures: readonly LabelMeasure[]
  ): void
  update(frame: LabelFrame): void
}

/**
 * Labels just above the top staff's ink at their bars, rehearsal-letter style: x follows the camera,
 * y follows the director's layout, and a label clamps to the stage top when the score already reaches
 * it (`data-clamped`). Like the score's own tempo and rehearsal marks, a label rides the top anchor
 * staff and fades with it, so a shot change never makes it jump. Drawn in the frame path, so preview
 * and capture match.
 */
export function createScoreLabelsController(stageEl: HTMLElement): ScoreLabelsController {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('class', 'fm-score-labels')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('width', '1')
  svg.setAttribute('height', '1')
  stageEl.appendChild(svg)

  let placed: readonly PlacedScoreLabel[] = []
  let geoms: readonly StaffGeom[] = []
  let ink: MeasureInkTable | null = null
  let measures: readonly LabelMeasure[] = []
  /** Top-pinned markings (tempo, rehearsal mark, bar number) in world x, with the measure that places them. */
  let pins: Array<{ left: number; right: number; top: number; seq: number }> = []
  let els: Array<{ g: SVGGElement; text: SVGTextElement; line: SVGLineElement | null; width: number }> = []

  /**
   * Screen y of the highest ink under a label's world x span `[x0, x1]`: the top anchor staff's ink
   * over the bars it covers, and the tempo / rehearsal markings pinned above it, which may spill in
   * from an earlier bar. Null when the top anchor is hidden.
   */
  const inkTop = (p: PlacedScoreLabel, x0: number, x1: number, f: LabelFrame, owner: number): number => {
    const S = geoms.length
    let seqEnd = p.seqEnd
    while (seqEnd + 1 < measures.length && measures[seqEnd + 1].geom.left < x1) seqEnd++
    let pad = 0
    for (let seq = p.seqStart; seq <= seqEnd; seq++) pad = Math.max(pad, ink!.topPad[seq * S + owner] ?? 0)
    let top = (geoms[owner].topY + f.layout.deltaY[owner] - pad) * f.scale + f.offsetY
    for (const pin of pins) {
      if (pin.right < x0 || pin.left > x1) continue
      const at = measureTopPinPlacement(measures[pin.seq].binding, f.layout)
      if (at) top = Math.min(top, (pin.top + at.deltaY) * f.scale + f.offsetY)
    }
    return top
  }

  return {
    setLabels(next, staffGeoms, inkTable, sceneMeasures) {
      placed = next
      geoms = staffGeoms
      ink = inkTable
      measures = sceneMeasures
      pins = sceneMeasures.flatMap((m, seq) =>
        m.binding.topPinnedEls.flatMap((el) =>
          el.origLeft !== undefined && el.origRight !== undefined && el.origTopY !== undefined
            ? [{ left: el.origLeft, right: el.origRight, top: el.origTopY, seq }]
            : []
        )
      )
      svg.replaceChildren()
      els = next.map((p) => {
        const g = document.createElementNS(SVG_NS, 'g')
        const text = document.createElementNS(SVG_NS, 'text')
        text.setAttribute('class', `fm-score-label fm-score-label-${p.label.kind}${p.label.tickEnd !== undefined ? ' fm-score-label-span' : ''}`)
        text.textContent = p.label.text
        g.appendChild(text)
        let line: SVGLineElement | null = null
        if (p.worldXEnd !== undefined) {
          line = document.createElementNS(SVG_NS, 'line')
          line.setAttribute('class', 'fm-score-label-extender')
          g.appendChild(line)
        }
        g.style.display = 'none'
        svg.appendChild(g)
        return { g, text, line, width: -1 }
      })
    },
    update(f) {
      const left = f.gutterWidth
      const right = f.gutterWidth + f.stripW
      const { ownerStaff, pinOpacity } = resolveTopAnchor(f.layout)
      const shown = ownerStaff >= 0 && pinOpacity > 0.002
      if (shown) svg.style.opacity = pinOpacity < 1 ? pinOpacity.toFixed(3) : ''
      let cursor = -Infinity
      for (let i = 0; i < placed.length; i++) {
        const p = placed[i]
        const el = els[i]
        let x = p.worldX * f.scale + f.tx
        if (!shown || x < left || x > right) {
          if (el.g.style.display !== 'none') el.g.style.display = 'none'
          continue
        }
        if (el.g.style.display === 'none') el.g.style.display = ''
        if (el.width < 0) el.width = el.text.getComputedTextLength()
        x = Math.max(x, cursor)
        const top = inkTop(p, (x - f.tx) / f.scale, (x + el.width - f.tx) / f.scale, f, ownerStaff)
        const y = Math.max(MIN_BASELINE_PX, top - INK_GAP_PX)
        el.g.setAttribute('transform', `translate(${x.toFixed(1)} ${y.toFixed(1)})`)
        el.g.toggleAttribute('data-clamped', y > top - INK_GAP_PX)
        cursor = x + el.width + LABEL_GAP_PX
        if (el.line && p.worldXEnd !== undefined) {
          const x1 = el.width + 4
          const x2 = Math.min(p.worldXEnd * f.scale + f.tx, right) - x
          el.line.setAttribute('x1', String(x1))
          el.line.setAttribute('x2', String(Math.max(x1, x2).toFixed(1)))
          el.line.setAttribute('y1', '-3.5')
          el.line.setAttribute('y2', '-3.5')
          cursor = Math.max(cursor, x + x2 + LABEL_GAP_PX)
        }
      }
    },
  }
}
