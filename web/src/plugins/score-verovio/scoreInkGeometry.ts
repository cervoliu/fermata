/**
 * Shared calibrated ink-geometry primitives for Fermata score engraving,
 * obstruction-aware control placement, Directed Score ink-table measurement,
 * and full-corpus geometric overlap auditing.
 *
 * Compensates for three known SVG `getBBox()` distortions:
 * 1. SMuFL music fonts (`Leipzig`, etc.) report huge em-box ascent/descent
 *    (~2144 units for a 720px metronome note whose actual ink is ~655 units).
 * 2. Ordinary SVG `<text>` reports full font glyph-cell bounds (leading above
 *    ascenders and below baseline), creating false overlaps with nearby staves.
 *    In browsers with Canvas 2D `TextMetrics`, actual painted ink ascent/descent
 *    is measured directly and cached per font/text key.
 * 3. Compound SVG containers (`g.beam`, `g.note`, `g.hairpin`) report solid
 *    enclosing rectangles around empty diagonal interiors; primitive/slice
 *    extractors isolate actual painted noteheads, stems, beams, and wedge arms.
 */

export interface InkRect {
  x1: number
  x2: number
  y1: number
  y2: number
}

export interface VisualBBox {
  x: number
  y: number
  width: number
  height: number
}

export interface InkSlice {
  x0: number
  x1: number
  top: number
  bottom: number
}

const SMUFL_FONT_RE = /\b(?:Leipzig|Bravura|Leland|Petaluma|Sebastian)\b/i

function isValidGeomCoord(v: number): boolean {
  return Number.isFinite(v) && v > -1e7 && v < 1e8
}

function containsSmuflDynamicGlyph(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code >= 0xe520 && code <= 0xe54f) return true
  }
  return false
}

// Shared Canvas 2D measurement context + bounded LRU-ish cache for ordinary text ink metrics
let cachedMeasureCtx: CanvasRenderingContext2D | null | undefined = undefined
const textInkMetricsCache = new Map<string, { ascent: number; descent: number }>()
const MAX_TEXT_METRICS_CACHE = 4096

function getMeasureCtx(): CanvasRenderingContext2D | null {
  if (cachedMeasureCtx !== undefined) return cachedMeasureCtx
  if (
    typeof document === 'undefined' ||
    (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent))
  ) {
    cachedMeasureCtx = null
    return null
  }
  try {
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d')
    // Verify browser supports actualBoundingBoxAscent (jsdom returns null or lacks metrics)
    if (ctx) {
      ctx.font = '100px serif'
      const probe = ctx.measureText('H')
      if (
        typeof probe.actualBoundingBoxAscent === 'number' &&
        Number.isFinite(probe.actualBoundingBoxAscent) &&
        probe.actualBoundingBoxAscent > 0
      ) {
        cachedMeasureCtx = ctx
        return ctx
      }
    }
  } catch {
    // Headless / jsdom fallback
  }
  cachedMeasureCtx = null
  return null
}

function measureCanvasInkAscentDescent(
  fontSpec: string,
  text: string
): { ascent: number; descent: number } | null {
  const ctx = getMeasureCtx()
  if (!ctx) return null
  const key = `${fontSpec}\u0000${text}`
  const hit = textInkMetricsCache.get(key)
  if (hit) return hit
  ctx.font = fontSpec
  const m = ctx.measureText(text)
  const ascent = m.actualBoundingBoxAscent
  const descent = m.actualBoundingBoxDescent
  if (!Number.isFinite(ascent) || !Number.isFinite(descent) || ascent + descent <= 0) {
    return null
  }
  const val = { ascent, descent }
  if (textInkMetricsCache.size >= MAX_TEXT_METRICS_CACHE) {
    textInkMetricsCache.clear()
  }
  textInkMetricsCache.set(key, val)
  return val
}

function resolveTspanFontSpec(tspanEl: Element, fallbackFontSize: number): string | null {
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return null
  }
  try {
    const cs = window.getComputedStyle(tspanEl)
    const fs = Number.parseFloat(cs.fontSize)
    const sizePx = Number.isFinite(fs) && fs > 0 ? fs : fallbackFontSize
    if (!(sizePx > 0)) return null
    const style = cs.fontStyle || 'normal'
    const weight = cs.fontWeight || '400'
    const family = cs.fontFamily || 'Times, serif'
    return `${style} ${weight} ${sizePx}px ${family}`
  } catch {
    return null
  }
}

/**
 * Measure a control element's calibrated visual ink bounding box in its local
 * coordinate space (before its own `transform` attribute).
 *
 * - SMuFL `Leipzig` text runs: deterministic visual stem/glyph bounds from `<text y>`.
 * - Ordinary SVG `<text>` runs: Canvas `TextMetrics.actualBoundingBoxAscent/Descent`
 *   in real browsers (removing empty em-cell top/bottom leading), falling back to
 *   `getBBox()` in jsdom or for non-text `<use>` / boxed controls.
 */
export function measureControlVisualBBox(el: SVGGraphicsElement): VisualBBox | null {
  let b: DOMRect
  try {
    b = el.getBBox()
  } catch {
    return null
  }
  if (!isValidGeomCoord(b.x) || !isValidGeomCoord(b.y) || (b.width === 0 && b.height === 0)) {
    return null
  }

  // 1) SMuFL music-font text runs (e.g. `(  =  )`, `sub. `, `(  )`)
  const smuflTspans = el.querySelectorAll('tspan[font-family]')
  if (smuflTspans.length > 0) {
    let leipzigFs = 0
    let hasDynamGlyph = false
    for (const ts of Array.from(smuflTspans)) {
      const ff = ts.getAttribute('font-family') ?? ''
      if (!SMUFL_FONT_RE.test(ff)) continue
      const fs = Number.parseFloat(ts.getAttribute('font-size') ?? '')
      if (Number.isFinite(fs) && fs > leipzigFs) leipzigFs = fs
      if (containsSmuflDynamicGlyph(ts.textContent ?? '')) hasDynamGlyph = true
    }

    if (leipzigFs > 0) {
      const textEl = el.querySelector('text')
      const textY = Number.parseFloat(textEl?.getAttribute('y') ?? '')
      if (Number.isFinite(textY)) {
        let baseFs = 0
        for (const ts of Array.from(el.querySelectorAll('tspan[font-size]'))) {
          const ff = ts.getAttribute('font-family') ?? ''
          if (SMUFL_FONT_RE.test(ff)) continue
          if (!(ts.textContent ?? '').trim()) continue
          const fs = Number.parseFloat(ts.getAttribute('font-size') ?? '')
          if (Number.isFinite(fs) && fs > baseFs) baseFs = fs
        }
        const ascent = Math.max(baseFs * 0.85, leipzigFs * (hasDynamGlyph ? 0.6 : 0.75))
        const descent = Math.max(baseFs * 0.28, leipzigFs * (hasDynamGlyph ? 0.35 : 0.16))
        const visTop = textY - ascent
        const visBot = textY + descent
        return {
          x: b.x,
          y: visTop,
          width: b.width,
          height: Math.max(120, visBot - visTop),
        }
      }
    }
  }

  // 2) Ordinary single-line SVG <text> (excluding boxed rehearsal marks with <rect>/<path>)
  if (
    getMeasureCtx() !== null &&
    !el.querySelector('rect, path, use, polygon, polyline')
  ) {
    const textEls = el.querySelectorAll('text')
    if (textEls.length === 1) {
      const textEl = textEls[0]
      const textY = Number.parseFloat(textEl.getAttribute('y') ?? '')
      if (Number.isFinite(textY)) {
        let maxAsc = 0
        let maxDesc = 0
        let measuredAny = false
        let multiLine = false

        const leafTspans = Array.from(textEl.querySelectorAll('tspan')).filter(
          (ts) => ts.children.length === 0 && (ts.textContent ?? '').trim().length > 0
        )
        const runs = leafTspans.length > 0 ? leafTspans : [textEl]

        for (const run of runs) {
          const dyAttr = run.getAttribute('dy')
          const yAttr = run.getAttribute('y')
          if ((dyAttr && Number.parseFloat(dyAttr) !== 0) || (yAttr && Number.parseFloat(yAttr) !== textY)) {
            multiLine = true
            break
          }
          const txt = (run.textContent ?? '').replace(/\s+/g, ' ').trim()
          if (!txt) continue
          const attrFs = Number.parseFloat(run.getAttribute('font-size') ?? '')
          const fontSpec = resolveTspanFontSpec(run, Number.isFinite(attrFs) ? attrFs : 405)
          if (!fontSpec) continue
          const metrics = measureCanvasInkAscentDescent(fontSpec, txt)
          if (!metrics) continue
          measuredAny = true
          if (metrics.ascent > maxAsc) maxAsc = metrics.ascent
          if (metrics.descent > maxDesc) maxDesc = metrics.descent
        }

        if (measuredAny && !multiLine) {
          // Small 12-unit safety padding for italic overhang / antialiasing, clamped inside raw getBBox
          const visTop = Math.max(b.y, textY - maxAsc - 12)
          const visBot = Math.min(b.y + b.height, textY + maxDesc + 12)
          if (visBot > visTop) {
            return {
              x: b.x,
              y: visTop,
              width: b.width,
              height: visBot - visTop,
            }
          }
        }
      }
    }
  }

  return { x: b.x, y: b.y, width: b.width, height: b.height }
}

/**
 * Parse cumulative `translate(dx, dy)` attributes on an element (local-to-parent offset).
 */
export function parseLocalTranslate(el: Element): { dx: number; dy: number } {
  const tf = el.getAttribute('transform') ?? ''
  if (!tf) return { dx: 0, dy: 0 }
  let dx = 0
  let dy = 0
  const re = /translate\(\s*([+-]?[\d.]+)(?:[\s,]+([+-]?[\d.]+))?\s*\)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(tf)) !== null) {
    dx += Number.parseFloat(m[1]) || 0
    dy += Number.parseFloat(m[2] ?? '0') || 0
  }
  return { dx, dy }
}

function getTransformedPrimitiveRect(el: SVGGraphicsElement): InkRect | null {
  let b: DOMRect
  try {
    b = el.getBBox()
  } catch {
    return null
  }
  if (!isValidGeomCoord(b.x) || !isValidGeomCoord(b.y) || (b.width <= 0 && b.height <= 0)) {
    return null
  }
  const { dx, dy } = parseLocalTranslate(el)
  return {
    x1: b.x + dx,
    x2: b.x + b.width + dx,
    y1: b.y + dy,
    y2: b.y + b.height + dy,
  }
}

/**
 * Extract tight painted notation primitives inside a `<g class="staff">`:
 * noteheads, stems, flags, accidentals, articulations, dots, ledger lines,
 * and individual beam polygons (NEVER the enclosing `g.beam` or `g.note` rectangle).
 */
export function extractNotationPrimitives(staffEl: Element): InkRect[] {
  const out: InkRect[] = []
  const selector =
    'g.notehead, g.stem, g.flag, g.accid, g.artic, g.dots, g.ledgerLines > path, g.beam > polygon, g.rest > use'
  const els = staffEl.querySelectorAll<SVGGraphicsElement>(selector)
  for (const el of Array.from(els)) {
    const r = getTransformedPrimitiveRect(el)
    if (r && (r.x2 - r.x1 > 1 || r.y2 - r.y1 > 1)) {
      out.push(r)
    }
  }
  return out
}

const POLYLINE_PT_RE = /([+-]?[\d.]+)[,\s]+([+-]?[\d.]+)/g

function parsePolylinePoints(raw: string): Array<{ x: number; y: number }> {
  const pts: Array<{ x: number; y: number }> = []
  POLYLINE_PT_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = POLYLINE_PT_RE.exec(raw)) !== null) {
    const x = Number.parseFloat(m[1])
    const y = Number.parseFloat(m[2])
    if (Number.isFinite(x) && Number.isFinite(y)) pts.push({ x, y })
  }
  return pts
}

function parseSimplePathSegments(d: string): Array<[number, number, number, number]> {
  const segs: Array<[number, number, number, number]> = []
  const tokens = d.match(/[MLml]|[+-]?(?:\d+\.?\d*|\.\d+)/g)
  if (!tokens) return segs
  let cmd = ''
  let cx = 0
  let cy = 0
  let i = 0
  while (i < tokens.length) {
    const tok = tokens[i]
    if (/^[MLml]$/.test(tok)) {
      cmd = tok
      i++
      continue
    }
    if (i + 1 >= tokens.length) break
    const x = Number.parseFloat(tokens[i])
    const y = Number.parseFloat(tokens[i + 1])
    i += 2
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue
    if (cmd === 'M') {
      cx = x
      cy = y
      cmd = 'L'
    } else if (cmd === 'm') {
      cx += x
      cy += y
      cmd = 'l'
    } else if (cmd === 'L') {
      segs.push([cx, cy, x, y])
      cx = x
      cy = y
    } else if (cmd === 'l') {
      segs.push([cx, cy, cx + x, cy + y])
      cx += x
      cy += y
    }
  }
  return segs
}

function sliceLineSegment(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  halfStroke: number,
  subdivisions: number,
  out: InkSlice[]
): void {
  const minX = Math.min(x1, x2)
  const maxX = Math.max(x1, x2)
  if (maxX - minX < 1) {
    out.push({
      x0: minX - halfStroke,
      x1: maxX + halfStroke,
      top: Math.min(y1, y2) - halfStroke,
      bottom: Math.max(y1, y2) + halfStroke,
    })
    return
  }
  const n = Math.max(1, Math.min(subdivisions, Math.ceil((maxX - minX) / 200)))
  for (let k = 0; k < n; k++) {
    const t0 = k / n
    const t1 = (k + 1) / n
    const sx0 = x1 + (x2 - x1) * t0
    const sx1 = x1 + (x2 - x1) * t1
    const sy0 = y1 + (y2 - y1) * t0
    const sy1 = y1 + (y2 - y1) * t1
    out.push({
      x0: Math.min(sx0, sx1),
      x1: Math.max(sx0, sx1),
      top: Math.min(sy0, sy1) - halfStroke,
      bottom: Math.max(sy0, sy1) + halfStroke,
    })
  }
}

/**
 * Decompose a `<g class="hairpin">` into tight X-sliced stroke envelopes along its
 * actual painted wedge arms (excluding the empty interior triangle between arms).
 */
export function extractHairpinSlices(hairpinEl: Element): InkSlice[] {
  const { dx, dy } = parseLocalTranslate(hairpinEl)
  const slices: InkSlice[] = []

  const polylines = Array.from(hairpinEl.querySelectorAll('polyline'))
  for (const pl of polylines) {
    const sw = Number.parseFloat(pl.getAttribute('stroke-width') ?? '') || 20
    const halfStroke = Math.max(10, sw * 0.6)
    const pts = parsePolylinePoints(pl.getAttribute('points') ?? '')
    for (let i = 0; i + 1 < pts.length; i++) {
      sliceLineSegment(
        pts[i].x + dx,
        pts[i].y + dy,
        pts[i + 1].x + dx,
        pts[i + 1].y + dy,
        halfStroke,
        8,
        slices
      )
    }
  }

  const paths = Array.from(hairpinEl.querySelectorAll('path'))
  for (const p of paths) {
    const sw = Number.parseFloat(p.getAttribute('stroke-width') ?? '') || 20
    const halfStroke = Math.max(10, sw * 0.6)
    const segs = parseSimplePathSegments(p.getAttribute('d') ?? '')
    for (const [x1, y1, x2, y2] of segs) {
      sliceLineSegment(x1 + dx, y1 + dy, x2 + dx, y2 + dy, halfStroke, 8, slices)
    }
  }

  if (slices.length > 0) return slices

  // Fallback to coarse bbox if hairpin uses unexpected primitives
  const r = getTransformedPrimitiveRect(hairpinEl as SVGGraphicsElement)
  if (!r) return []
  return [{ x0: r.x1, x1: r.x2, top: r.y1, bottom: r.y2 }]
}
