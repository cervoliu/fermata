import type { StaffGeom } from './staffGutter'
import type { FrameLayout } from './placementSolver'
import { TOP_PINNED_CLEARANCE_WORLD } from './staffInkProfiles'

export interface AttachedElementBinding {
  el: SVGGElement
  staffIdx: number
  /** Post-collision transform baseline captured AFTER resolveDirCollisions() (M9) */
  baseTransform: string
  /** World-to-native Y multiplier for the element's coordinate space */
  nativeScaleY: number
}

export interface GrpSymBinding extends AttachedElementBinding {
  endStaffIdx: number
  /** True only when [staffIdx..endStaffIdx] belongs to a single rigid grand-staff block (e.g. Harp/Piano). */
  isRigidGrandBrace: boolean
}

export interface TopPinnedElementBinding {
  el: SVGGElement
  baseTransform: string
  nativeScaleY: number
  /** Original uncondensed world-space horizontal bounds of this top-pinned element. */
  origLeft?: number
  origRight?: number
  /** Original uncondensed world-space top Y of this top-pinned element (for stacked headroom). */
  origTopY?: number
  /** Original uncondensed world-space bottom Y of this top-pinned element (for collision clearance). */
  origBottomY?: number
  /** Original uncondensed world-space height of this top-pinned element (for local headroom budget). */
  origHeight?: number
  /** Optional per-element upper ink top Y per staff (used by system-level volta spans). */
  staffUpperInkTopY?: Float32Array
}

export interface BarLineBlockSpan {
  readonly start: number
  readonly end: number
  readonly topBaseNative: number
  readonly botBaseNative: number
}

/** Inter-staff expression/dynamic text box intersecting a vertical barline column (in native Y). */
export interface BarLineTextGap {
  readonly staffIdx: number
  readonly topNative: number
  readonly botNative: number
}

/** World-space single-staff text box collected during indexing for cross-measure barline gap checks. */
export interface MeasureTextBox {
  readonly staffIdx: number
  readonly left: number
  readonly right: number
  readonly top: number
  readonly bottom: number
}

export interface BarLineSegmentBinding {
  pathEl: SVGPathElement
  origD: string
  x: number
  origY1: number
  origY2: number
  startStaffIdx: number
  endStaffIdx: number
  nativeScaleY: number
  /** World X & top World Y captured at index time for cross-measure text-gap binding. */
  worldX?: number
  worldY1?: number
  /** Pre-partitioned contiguous rigid blocks covering [startStaffIdx .. endStaffIdx]. */
  blocks: BarLineBlockSpan[]
  /** Single-staff text boxes crossing this barline X column (barlines split cleanly around them). */
  textGaps?: BarLineTextGap[]
  /** Original top/bottom native Y per spanned staff (prevents text gaps from splitting inside a staff). */
  staffBoundsNative?: ReadonlyArray<{ readonly staffIdx: number; readonly topNative: number; readonly botNative: number }>
}

export interface MeasureCondenseBinding {
  staves: Array<{ staffIdx: number; el: SVGGElement; baseTransform: string; nativeScaleY: number }>
  attachedEls: AttachedElementBinding[]
  topPinnedEls: TopPinnedElementBinding[]
  /** Lower-staff replicas of authoritative system-top tempos, hidden in condensed mode and restored in identity mode. */
  suppressedEls?: Array<{ el: SVGGElement; baseTransform: string }>
  barLineSegments: BarLineSegmentBinding[]
  /** Per-staff upper ink top Y in this specific measure (populated only when topPinnedEls is non-empty). */
  staffUpperInkTopY?: Float32Array
  /** Per-staff flag indicating required non-note notation (dynamics, hairpins, ties, etc.) */
  staffHasRequiredNotation: boolean[]
  /** Any cross-staff endpoint pairs discovered (e.g. cross-staff slur/tie) */
  coupledPairs: Array<[number, number]>
  /** World-space single-staff text boxes owned by this measure (used for cross-measure barline gaps). */
  textBoxes?: MeasureTextBox[]
  appliedVersion: number
}

export interface SystemCondenseBinding {
  leadingPath: BarLineSegmentBinding | null
  grpSyms: GrpSymBinding[]
  topPinnedEls: TopPinnedElementBinding[]
  appliedVersion: number
}

const TOP_PINNED_CLASSES = new Set(['mNum', 'tempo', 'reh'])
const NON_TEXT_GRAPHIC_SELECTOR = 'path, line, rect, circle, ellipse, polygon, polyline, use'

function extractPureTextSignature(el: Element): string | null {
  if (el.querySelector('text') === null) return null
  if (el.querySelector(NON_TEXT_GRAPHIC_SELECTOR) !== null) return null
  const sig = (el.textContent ?? '').normalize('NFC').replace(/\s+/g, ' ').trim()
  return sig.length > 0 ? sig : null
}

function sameOptionalTstamp(a: string | null, b: string | null): boolean {
  const ta = a?.trim() ?? ''
  const tb = b?.trim() ?? ''
  if (!ta && !tb) return true
  if (!ta || !tb) return false
  const na = Number(ta)
  const nb = Number(tb)
  if (Number.isFinite(na) && Number.isFinite(nb)) return Math.abs(na - nb) <= 1e-6
  return ta === tb
}

/**
 * Identify lower-staff `<g class="dir|tempo">` markings inside a measure that are exact
 * same-timestamp, above-placed text replicas of an authoritative top-pinned `<g class="tempo">`.
 * shortcut: matches only when an authoritative staff-1 g.tempo exists, upgrade if explicit system-dir schema is added.
 */
export function collectSuppressedSystemHeaderReplicas(
  mEl: Element,
  staffCount?: number
): SVGGElement[] {
  const topTempos: Array<{ sig: string; tstamp: string | null }> = []
  for (const child of Array.from(mEl.children)) {
    if (child.tagName.toLowerCase() !== 'g') continue
    const cls = (child.getAttribute('class') ?? '').trim().split(/\s+/)[0] ?? ''
    if (cls !== 'tempo') continue
    if ((child.getAttribute('data-place') ?? '').trim().toLowerCase() === 'below') continue
    if (child.hasAttribute('data-endid')) continue
    const rawStaff = (child.getAttribute('data-staff') ?? '').trim().split(/\s+/)[0] ?? ''
    const staffNum = rawStaff ? Number.parseInt(rawStaff, 10) : 1
    if (staffNum !== 1) continue
    const sig = extractPureTextSignature(child)
    if (sig) topTempos.push({ sig, tstamp: child.getAttribute('data-tstamp') })
  }
  if (topTempos.length === 0) return []

  const replicas: SVGGElement[] = []
  for (const child of Array.from(mEl.children)) {
    if (child.tagName.toLowerCase() !== 'g') continue
    const gEl = child as SVGGElement
    const cls = (gEl.getAttribute('class') ?? '').trim().split(/\s+/)[0] ?? ''
    if (cls !== 'dir' && cls !== 'tempo') continue
    if ((gEl.getAttribute('data-place') ?? '').trim().toLowerCase() === 'below') continue
    if (gEl.hasAttribute('data-endid')) continue
    const rawStaff = (gEl.getAttribute('data-staff') ?? '').trim().split(/\s+/)[0] ?? ''
    const staffNum = rawStaff ? Number.parseInt(rawStaff, 10) : Number.NaN
    if (!Number.isInteger(staffNum) || staffNum <= 1) continue
    if (staffCount !== undefined && staffNum > staffCount) continue
    const sig = extractPureTextSignature(gEl)
    if (!sig) continue
    const tstamp = gEl.getAttribute('data-tstamp')
    if (topTempos.some((t) => t.sig === sig && sameOptionalTstamp(t.tstamp, tstamp))) {
      replicas.push(gEl)
    }
  }
  return replicas
}

const VERTICAL_PATH_RE =
  /^\s*M\s*([+-]?[\d.]+)[,\s]+([+-]?[\d.]+)\s+L\s*([+-]?[\d.]+)[,\s]+([+-]?[\d.]+)\s*$/i

function parseVerticalPath(d: string | null): { x: number; y1: number; y2: number } | null {
  if (!d) return null
  const m = VERTICAL_PATH_RE.exec(d)
  if (!m) return null
  const x1 = Number.parseFloat(m[1])
  const y1 = Number.parseFloat(m[2])
  const x2 = Number.parseFloat(m[3])
  const y2 = Number.parseFloat(m[4])
  if (
    !Number.isFinite(x1) ||
    !Number.isFinite(y1) ||
    !Number.isFinite(x2) ||
    !Number.isFinite(y2)
  ) {
    return null
  }
  if (Math.abs(x1 - x2) > 2 || Math.abs(y2 - y1) < 10) return null
  return { x: (x1 + x2) * 0.5, y1: Math.min(y1, y2), y2: Math.max(y1, y2) }
}

function findNearestStaffIdx(worldY: number, staffGeoms: readonly StaffGeom[]): number {
  let bestIdx = 0
  let bestDist = Number.POSITIVE_INFINITY
  for (let i = 0; i < staffGeoms.length; i++) {
    const d = Math.abs(worldY - staffGeoms[i].centerY)
    if (d < bestDist) {
      bestDist = d
      bestIdx = i
    }
  }
  return bestIdx
}

function findStaffRangeForWorldY(
  topWorldY: number,
  botWorldY: number,
  staffGeoms: readonly StaffGeom[]
): { startStaffIdx: number; endStaffIdx: number } {
  const n = staffGeoms.length
  if (n === 0) return { startStaffIdx: 0, endStaffIdx: 0 }

  let startIdx = 0
  let bestStartDist = Number.POSITIVE_INFINITY
  let endIdx = n - 1
  let bestEndDist = Number.POSITIVE_INFINITY

  for (let i = 0; i < n; i++) {
    const dt = Math.abs(topWorldY - staffGeoms[i].topY)
    if (dt < bestStartDist) {
      bestStartDist = dt
      startIdx = i
    }
    const db = Math.abs(botWorldY - staffGeoms[i].bottomY)
    if (db < bestEndDist) {
      bestEndDist = db
      endIdx = i
    }
  }

  if (endIdx < startIdx) {
    const mid = findNearestStaffIdx((topWorldY + botWorldY) * 0.5, staffGeoms)
    return { startStaffIdx: mid, endStaffIdx: mid }
  }
  return { startStaffIdx: startIdx, endStaffIdx: endIdx }
}

function computeNativeScaleY(
  el: Element,
  mapPoint: (el: Element, x: number, y: number) => { x: number; y: number }
): number {
  const p0 = mapPoint(el, 0, 0)
  const p1 = mapPoint(el, 0, 1000)
  const dy = p1.y - p0.y
  return Math.abs(dy) > 1e-3 ? 1000 / dy : 1
}

function parseFirstStaffNumber(attr: string | null, staffCount: number): number | null {
  if (!attr) return null
  const firstToken = attr.trim().split(/\s+/)[0]
  if (!firstToken) return null
  const parsed = Number.parseInt(firstToken, 10)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > staffCount) return null
  return parsed - 1
}

function stripHash(idRef: string | null): string | null {
  if (!idRef) return null
  const trimmed = idRef.trim()
  if (!trimmed) return null
  return trimmed.startsWith('#') ? trimmed.slice(1) : trimmed
}

function applyTranslateY(el: Element, baseTransform: string, nativeDy: number): void {
  if (Math.abs(nativeDy) < 0.05) {
    if (baseTransform) el.setAttribute('transform', baseTransform)
    else el.removeAttribute('transform')
    return
  }
  const shift = `translate(0, ${nativeDy.toFixed(1)})`
  el.setAttribute('transform', baseTransform ? `${shift} ${baseTransform}` : shift)
}

function applyVisibilityOpacity(el: SVGElement, weight: number): void {
  if (weight <= 0.002) {
    if (el.style.display !== 'none') el.style.display = 'none'
    return
  }
  if (el.style.display === 'none') el.style.display = ''
  if (weight >= 0.998) {
    if (el.style.opacity !== '') el.style.opacity = ''
  } else {
    el.style.opacity = weight.toFixed(3)
  }
}

function buildBarLineBlockSpans(
  startStaffIdx: number,
  endStaffIdx: number,
  origY1: number,
  origY2: number,
  nativeScaleY: number,
  staffGeoms: readonly StaffGeom[],
  staffToBlockIdx?: Int32Array
): BarLineBlockSpan[] {
  const spans: BarLineBlockSpan[] = []
  let s = startStaffIdx
  while (s <= endStaffIdx) {
    const bStart = s
    let bEnd = s
    if (staffToBlockIdx && staffToBlockIdx.length > bStart) {
      const bId = staffToBlockIdx[bStart]
      while (bEnd + 1 <= endStaffIdx && staffToBlockIdx[bEnd + 1] === bId) {
        bEnd++
      }
    }
    const topBaseNative =
      origY1 + (staffGeoms[bStart].topY - staffGeoms[startStaffIdx].topY) * nativeScaleY
    const botBaseNative =
      origY2 + (staffGeoms[bEnd].bottomY - staffGeoms[endStaffIdx].bottomY) * nativeScaleY
    spans.push({ start: bStart, end: bEnd, topBaseNative, botBaseNative })
    s = bEnd + 1
  }
  return spans
}

/**
 * Index all condensable SVG bindings inside a single `<g class="measure">`.
 * MUST be called AFTER `resolveDirCollisions(worldEl)` so `baseTransform` captures
 * post-collision shifts (M9).
 */
export function indexMeasureCondenseBinding(
  mEl: SVGGElement,
  staffGeoms: readonly StaffGeom[],
  noteToStaffIdx: ReadonlyMap<string, number>,
  restToStaffIdx: ReadonlyMap<string, number>,
  mapPoint: (el: Element, x: number, y: number) => { x: number; y: number },
  mapBBox: (
    el: SVGGraphicsElement
  ) => { left?: number; right?: number; top: number; bottom: number; centerY: number } | null,
  staffToBlockIdx?: Int32Array
): MeasureCondenseBinding {
  const staffCount = staffGeoms.length
  const staves: MeasureCondenseBinding['staves'] = []
  const attachedEls: AttachedElementBinding[] = []
  const topPinnedEls: TopPinnedElementBinding[] = []
  const suppressedEls: Array<{ el: SVGGElement; baseTransform: string }> = []
  const replicaSet = new Set<SVGGElement>(collectSuppressedSystemHeaderReplicas(mEl, staffCount))
  const barLineSegments: BarLineSegmentBinding[] = []
  const barLineMeta: Array<{ worldX: number; worldY1: number }> = []
  const textBoxes: Array<{
    staffIdx: number
    left: number
    right: number
    top: number
    bottom: number
  }> = []
  const staffHasRequiredNotation = new Array<boolean>(staffCount).fill(false)
  const coupledPairs: Array<[number, number]> = []

  let fallbackStaffCursor = 0

  for (const child of Array.from(mEl.children)) {
    const tag = child.tagName.toLowerCase()
    if (tag !== 'g') continue
    const gEl = child as SVGGElement
    const cls = (gEl.getAttribute('class') ?? '').trim().split(/\s+/)[0] ?? ''

    if (cls === 'staff') {
      const parsedIdx = parseFirstStaffNumber(gEl.getAttribute('data-n'), staffCount)
      const staffIdx = parsedIdx ?? fallbackStaffCursor
      fallbackStaffCursor++
      if (staffIdx >= 0 && staffIdx < staffCount) {
        staves.push({
          staffIdx,
          el: gEl,
          baseTransform: gEl.getAttribute('transform') ?? '',
          nativeScaleY: computeNativeScaleY(gEl, mapPoint),
        })
      }
      continue
    }

    if (cls === 'barLine') {
      const nativeScaleY = computeNativeScaleY(gEl, mapPoint)
      for (const blChild of Array.from(gEl.children)) {
        if (blChild.tagName.toLowerCase() === 'path') {
          const pathEl = blChild as SVGPathElement
          const origD = pathEl.getAttribute('d') ?? ''
          const parsed = parseVerticalPath(origD)
          if (parsed && staffCount > 0) {
            const pTop = mapPoint(pathEl, parsed.x, parsed.y1)
            const pBot = mapPoint(pathEl, parsed.x, parsed.y2)
            const { startStaffIdx, endStaffIdx } = findStaffRangeForWorldY(
              pTop.y,
              pBot.y,
              staffGeoms
            )
            // Verovio emits separate paths for staff bars and the bridges between them.
            // A text interruption can leave multiple short paths in the same gap.
            // Keep stroke opacity independent of the animated staff opacity.
            const tolerance = 2 / nativeScaleY
            const inGap = staffGeoms.some((staff, i) =>
              i + 1 < staffCount &&
              pTop.y >= staff.bottomY - tolerance &&
              pBot.y <= staffGeoms[i + 1].topY + tolerance
            )
            if (inGap) pathEl.setAttribute('stroke-opacity', '0.3')
            barLineSegments.push({
              pathEl,
              origD,
              x: parsed.x,
              origY1: parsed.y1,
              origY2: parsed.y2,
              startStaffIdx,
              endStaffIdx,
              nativeScaleY,
              worldX: pTop.x,
              worldY1: pTop.y,
              blocks: buildBarLineBlockSpans(
                startStaffIdx,
                endStaffIdx,
                parsed.y1,
                parsed.y2,
                nativeScaleY,
                staffGeoms,
                staffToBlockIdx
              ),
            })
            barLineMeta.push({ worldX: pTop.x, worldY1: pTop.y })
            continue
          }
        }
        // Non-vertical barline child (e.g. repeat dots): attach to nearest staff
        if (staffCount > 0) {
          const box = mapBBox(blChild as SVGGraphicsElement)
          if (box) {
            const owner = findNearestStaffIdx(box.centerY, staffGeoms)
            attachedEls.push({
              el: blChild as SVGGElement,
              staffIdx: owner,
              baseTransform: blChild.getAttribute('transform') ?? '',
              nativeScaleY,
            })
          }
        }
      }
      continue
    }

    // Only top-system markings (data-staff unset or data-staff="1") are top-pinned; mid-score
    // tempos (e.g. Mahler 9 m3 seq 109 <g class="tempo" data-staff="43">) attach to their own staff.
    const explicitStaffRef = parseFirstStaffNumber(gEl.getAttribute('data-staff'), staffCount)
    if (TOP_PINNED_CLASSES.has(cls) && (explicitStaffRef === null || explicitStaffRef === 0)) {
      const box = mapBBox(gEl)
      const origHeight =
        box && Number.isFinite(box.top) && Number.isFinite(box.bottom)
          ? Math.max(0, box.bottom - box.top)
          : undefined
      topPinnedEls.push({
        el: gEl,
        baseTransform: gEl.getAttribute('transform') ?? '',
        nativeScaleY: computeNativeScaleY(gEl, mapPoint),
        origLeft: box?.left !== undefined && Number.isFinite(box.left) ? box.left : undefined,
        origRight: box?.right !== undefined && Number.isFinite(box.right) ? box.right : undefined,
        origTopY: box && Number.isFinite(box.top) ? box.top : undefined,
        origBottomY: box && Number.isFinite(box.bottom) ? box.bottom : undefined,
        origHeight,
      })
      continue
    }

    if (replicaSet.has(gEl)) {
      suppressedEls.push({
        el: gEl,
        baseTransform: gEl.getAttribute('transform') ?? '',
      })
      continue
    }

    // Staff-attached control events (dynam, dir, hairpin, slur, tie, fermata, pedal, octave, trill...)
    // H5 6-step ownership hierarchy:
    //  1) explicit data-staff
    //  2) endpoint refs (data-startid / data-endid) resolved via noteToStaffIdx / restToStaffIdx
    //  3) bounding-box nearest-staff fallback
    if (staffCount === 0) continue

    let ownerIdx: number | null = parseFirstStaffNumber(gEl.getAttribute('data-staff'), staffCount)

    const startRef = stripHash(gEl.getAttribute('data-startid'))
    const endRef = stripHash(gEl.getAttribute('data-endid'))
    const startStaff =
      startRef !== null ? (noteToStaffIdx.get(startRef) ?? restToStaffIdx.get(startRef) ?? null) : null
    const endStaff =
      endRef !== null ? (noteToStaffIdx.get(endRef) ?? restToStaffIdx.get(endRef) ?? null) : null

    if (startStaff !== null && endStaff !== null && startStaff !== endStaff) {
      coupledPairs.push([startStaff, endStaff])
    }
    if (ownerIdx === null) {
      ownerIdx = startStaff ?? endStaff
    }
    let measuredBox: {
      left?: number
      right?: number
      top: number
      bottom: number
      centerY: number
    } | null = null
    if (ownerIdx === null) {
      measuredBox = mapBBox(gEl)
      if (measuredBox) {
        ownerIdx = findNearestStaffIdx(measuredBox.centerY, staffGeoms)
      }
    }

    if (ownerIdx !== null && ownerIdx >= 0 && ownerIdx < staffCount) {
      attachedEls.push({
        el: gEl,
        staffIdx: ownerIdx,
        baseTransform: gEl.getAttribute('transform') ?? '',
        nativeScaleY: computeNativeScaleY(gEl, mapPoint),
      })
      // Collect single-staff text controls for barline text-gap avoidance (prevents barlines striking words)
      if (
        (cls === 'dir' || cls === 'dynam' || cls === 'tempo') &&
        gEl.querySelector('text') !== null
      ) {
        const tb = measuredBox ?? mapBBox(gEl)
        if (
          tb &&
          tb.left !== undefined &&
          tb.right !== undefined &&
          Number.isFinite(tb.left) &&
          Number.isFinite(tb.right) &&
          Number.isFinite(tb.top) &&
          Number.isFinite(tb.bottom) &&
          tb.right > tb.left &&
          tb.bottom > tb.top
        ) {
          textBoxes.push({
            staffIdx: ownerIdx,
            left: tb.left - 42,
            right: tb.right + 42,
            top: tb.top - 40,
            bottom: tb.bottom + 40,
          })
        }
      }
      // M11: Count meaningful staff-attached notation as activity for that staff
      if (
        cls === 'dynam' ||
        cls === 'dir' ||
        cls === 'hairpin' ||
        cls === 'fermata' ||
        cls === 'pedal' ||
        cls === 'slur' ||
        cls === 'tie'
      ) {
        staffHasRequiredNotation[ownerIdx] = true
      }
    }
  }

  // Bind intersecting inter-staff text boxes onto each vertical barline segment in native Y coordinates
  if (textBoxes.length > 0 && barLineSegments.length > 0) {
    for (let bi = 0; bi < barLineSegments.length; bi++) {
      const seg = barLineSegments[bi]
      const meta = barLineMeta[bi]
      if (!meta || seg.endStaffIdx <= seg.startStaffIdx) continue
      const gaps: BarLineTextGap[] = []
      for (let ti = 0; ti < textBoxes.length; ti++) {
        const tb = textBoxes[ti]
        if (
          tb.left < meta.worldX &&
          tb.right > meta.worldX &&
          tb.staffIdx >= seg.startStaffIdx &&
          tb.staffIdx <= seg.endStaffIdx
        ) {
          gaps.push({
            staffIdx: tb.staffIdx,
            topNative: seg.origY1 + (tb.top - meta.worldY1) * seg.nativeScaleY,
            botNative: seg.origY1 + (tb.bottom - meta.worldY1) * seg.nativeScaleY,
          })
        }
      }
      if (gaps.length > 0) {
        seg.textGaps = gaps
        const bounds: Array<{ staffIdx: number; topNative: number; botNative: number }> = []
        for (let s = seg.startStaffIdx; s <= seg.endStaffIdx; s++) {
          bounds.push({
            staffIdx: s,
            topNative: seg.origY1 + (staffGeoms[s].topY - meta.worldY1) * seg.nativeScaleY,
            botNative: seg.origY1 + (staffGeoms[s].bottomY - meta.worldY1) * seg.nativeScaleY,
          })
        }
        seg.staffBoundsNative = bounds
      }
    }
  }

  return {
    staves,
    attachedEls,
    topPinnedEls,
    suppressedEls: suppressedEls.length > 0 ? suppressedEls : undefined,
    barLineSegments,
    staffHasRequiredNotation,
    coupledPairs,
    textBoxes: textBoxes.length > 0 ? textBoxes : undefined,
    appliedVersion: -1,
  }
}

/**
 * Associate single-staff expression/dynamic text boxes that extend horizontally across a neighboring
 * measure's barline (e.g. a direction in measure `m` protruding leftward across measure `m - 1`'s
 * terminating barline, or long text extending rightward into `m + 1`).
 * Runs once per engraving generation in O(M + T) via local horizontal sweep.
 */
export function attachCrossMeasureBarlineTextGaps(
  bindings: readonly MeasureCondenseBinding[],
  staffGeoms: readonly StaffGeom[]
): void {
  const n = bindings.length
  if (n <= 1) return

  for (let m = 0; m < n; m++) {
    const boxes = bindings[m].textBoxes
    if (!boxes || boxes.length === 0) continue

    for (let ti = 0; ti < boxes.length; ti++) {
      const tb = boxes[ti]
      // Check neighboring measures on both sides whose barlines fall inside [tb.left, tb.right]
      for (const dir of [-1, 1] as const) {
        for (let step = 1; step <= 4; step++) {
          const nb = m + dir * step
          if (nb < 0 || nb >= n) break
          const segs = bindings[nb].barLineSegments
          let anyInRange = false
          for (let bi = 0; bi < segs.length; bi++) {
            const seg = segs[bi]
            if (
              seg.endStaffIdx <= seg.startStaffIdx ||
              seg.worldX === undefined ||
              seg.worldY1 === undefined
            ) {
              continue
            }
            if (
              tb.left < seg.worldX &&
              tb.right > seg.worldX &&
              tb.staffIdx >= seg.startStaffIdx &&
              tb.staffIdx <= seg.endStaffIdx
            ) {
              anyInRange = true
              if (!seg.textGaps) seg.textGaps = []
              seg.textGaps.push({
                staffIdx: tb.staffIdx,
                topNative: seg.origY1 + (tb.top - seg.worldY1) * seg.nativeScaleY,
                botNative: seg.origY1 + (tb.bottom - seg.worldY1) * seg.nativeScaleY,
              })
              if (!seg.staffBoundsNative) {
                const bounds: Array<{ staffIdx: number; topNative: number; botNative: number }> = []
                for (let s = seg.startStaffIdx; s <= seg.endStaffIdx; s++) {
                  bounds.push({
                    staffIdx: s,
                    topNative: seg.origY1 + (staffGeoms[s].topY - seg.worldY1) * seg.nativeScaleY,
                    botNative: seg.origY1 + (staffGeoms[s].bottomY - seg.worldY1) * seg.nativeScaleY,
                  })
                }
                seg.staffBoundsNative = bounds
              }
            }
          }
          if (!anyInRange && step > 1) break
        }
      }
    }
  }
}

/**
 * Index system-level leading vertical barline and grand-staff braces (`g.grpSym`).
 */
export function indexSystemCondenseBinding(
  systemEl: SVGGElement | null,
  staffGeoms: readonly StaffGeom[],
  mapPoint: (el: Element, x: number, y: number) => { x: number; y: number },
  mapBBox: (
    el: SVGGraphicsElement
  ) => { left?: number; right?: number; top: number; bottom: number; centerY: number } | null,
  staffToBlockIdx?: Int32Array
): SystemCondenseBinding {
  const grpSyms: GrpSymBinding[] = []
  const topPinnedEls: TopPinnedElementBinding[] = []
  let leadingPath: BarLineSegmentBinding | null = null
  if (!systemEl || staffGeoms.length === 0) {
    return { leadingPath, grpSyms, topPinnedEls, appliedVersion: -1 }
  }

  for (const child of Array.from(systemEl.children)) {
    const tag = child.tagName.toLowerCase()
    if (tag === 'path' && !leadingPath) {
      const pathEl = child as SVGPathElement
      const origD = pathEl.getAttribute('d') ?? ''
      const parsed = parseVerticalPath(origD)
      if (parsed) {
        const nativeScaleY = computeNativeScaleY(pathEl, mapPoint)
        const pTop = mapPoint(pathEl, parsed.x, parsed.y1)
        const pBot = mapPoint(pathEl, parsed.x, parsed.y2)
        const { startStaffIdx, endStaffIdx } = findStaffRangeForWorldY(pTop.y, pBot.y, staffGeoms)
        leadingPath = {
          pathEl,
          origD,
          x: parsed.x,
          origY1: parsed.y1,
          origY2: parsed.y2,
          startStaffIdx,
          endStaffIdx,
          nativeScaleY,
          blocks: buildBarLineBlockSpans(
            startStaffIdx,
            endStaffIdx,
            parsed.y1,
            parsed.y2,
            nativeScaleY,
            staffGeoms,
            staffToBlockIdx
          ),
        }
      }
      continue
    }

    if (tag === 'g' && child.classList.contains('grpSym')) {
      const gEl = child as SVGGElement
      const box = mapBBox(gEl)
      if (box) {
        const { startStaffIdx, endStaffIdx } = findStaffRangeForWorldY(box.top, box.bottom, staffGeoms)
        // Only a symbol whose entire span belongs to ONE rigid grand-staff block stays visible
        // in directed mode; multi-staff orchestral section brackets are hidden to avoid slashing
        // across recomposed non-contiguous subsets.
        let isRigidGrandBrace = false
        if (
          staffToBlockIdx &&
          endStaffIdx > startStaffIdx &&
          endStaffIdx < staffToBlockIdx.length
        ) {
          const bId = staffToBlockIdx[startStaffIdx]
          isRigidGrandBrace = true
          for (let s = startStaffIdx + 1; s <= endStaffIdx; s++) {
            if (staffToBlockIdx[s] !== bId) {
              isRigidGrandBrace = false
              break
            }
          }
        }
        grpSyms.push({
          el: gEl,
          staffIdx: startStaffIdx,
          endStaffIdx,
          isRigidGrandBrace,
          baseTransform: gEl.getAttribute('transform') ?? '',
          nativeScaleY: computeNativeScaleY(gEl, mapPoint),
        })
      }
      continue
    }

    // Volta brackets (`<g class="ending">`) are system-level siblings of measures in Verovio SVG
    if (tag === 'g' && child.classList.contains('ending')) {
      const gEl = child as SVGGElement
      const box = mapBBox(gEl)
      const origHeight =
        box && Number.isFinite(box.top) && Number.isFinite(box.bottom)
          ? Math.max(0, box.bottom - box.top)
          : undefined
      topPinnedEls.push({
        el: gEl,
        baseTransform: gEl.getAttribute('transform') ?? '',
        nativeScaleY: computeNativeScaleY(gEl, mapPoint),
        origLeft: box?.left !== undefined && Number.isFinite(box.left) ? box.left : undefined,
        origRight: box?.right !== undefined && Number.isFinite(box.right) ? box.right : undefined,
        origTopY: box && Number.isFinite(box.top) ? box.top : undefined,
        origBottomY: box && Number.isFinite(box.bottom) ? box.bottom : undefined,
        origHeight,
      })
    }
  }

  return { leadingPath, grpSyms, topPinnedEls, appliedVersion: -1 }
}

function updateBarLineSegment(seg: BarLineSegmentBinding, layout: FrameLayout): void {
  if (layout.isIdentity) {
    if (seg.pathEl.style.display === 'none') seg.pathEl.style.display = ''
    if (seg.pathEl.style.opacity !== '') seg.pathEl.style.opacity = ''
    if (seg.pathEl.getAttribute('d') !== seg.origD) {
      seg.pathEl.setAttribute('d', seg.origD)
    }
    return
  }

  const segBlocks = seg.blocks
  let maxW = 0
  const bWeights = new Float32Array(segBlocks.length)
  for (let bi = 0; bi < segBlocks.length; bi++) {
    const blk = segBlocks[bi]
    let bw = 0
    for (let k = blk.start; k <= blk.end; k++) {
      const w = layout.visible[k] ? Math.max(0, Math.min(1, layout.opacity[k] ?? 0)) : 0
      if (w > bw) bw = w
    }
    bWeights[bi] = bw
    if (bw > maxW) maxW = bw
  }

  if (maxW <= 0.002) {
    if (seg.pathEl.style.display !== 'none') seg.pathEl.style.display = 'none'
    return
  }

  if (seg.pathEl.style.display === 'none') seg.pathEl.style.display = ''
  if (maxW >= 0.998) {
    if (seg.pathEl.style.opacity !== '') seg.pathEl.style.opacity = ''
  } else {
    seg.pathEl.style.opacity = maxW.toFixed(3)
  }

  // Normalize endpoint share budget to `maxW` (not 1) so full-group fade-outs (`fade-cut`) keep
  // exact outer barline height instead of collapsing onto the middle staff.
  let remTop = maxW
  let topSum = 0
  let topWSum = 0
  for (let bi = 0; bi < segBlocks.length && remTop > 1e-6; bi++) {
    const bw = bWeights[bi]
    if (bw <= 0) continue
    const share = Math.min(remTop, bw)
    const blk = segBlocks[bi]
    const y1Native = blk.topBaseNative + layout.deltaY[blk.start] * seg.nativeScaleY
    topSum += y1Native * share
    topWSum += share
    remTop -= share
  }

  let remBot = maxW
  let botSum = 0
  let botWSum = 0
  for (let bi = segBlocks.length - 1; bi >= 0 && remBot > 1e-6; bi--) {
    const bw = bWeights[bi]
    if (bw <= 0) continue
    const share = Math.min(remBot, bw)
    const blk = segBlocks[bi]
    const y2Native = blk.botBaseNative + layout.deltaY[blk.end] * seg.nativeScaleY
    botSum += y2Native * share
    botWSum += share
    remBot -= share
  }

  if (topWSum <= 0 || botWSum <= 0) {
    if (seg.pathEl.style.display !== 'none') seg.pathEl.style.display = 'none'
    return
  }

  const newY1 = topSum / topWSum
  const newY2 = botSum / botWSum
  const xStr = seg.x.toFixed(1)

  if (!seg.textGaps || seg.textGaps.length === 0 || newY2 <= newY1) {
    seg.pathEl.setAttribute('d', `M${xStr} ${newY1.toFixed(1)} L${xStr} ${newY2.toFixed(1)}`)
    return
  }

  // Split inter-staff barline bridges around intersecting expression/dynamic text boxes while
  // clipping padded gaps strictly outside every visible staff's 5 lines (so padding grazing a staff
  // line never suppresses a real inter-staff text split!).
  const activeGaps: Array<[number, number]> = []
  const staffBounds = seg.staffBoundsNative
  for (let i = 0; i < seg.textGaps.length; i++) {
    const g = seg.textGaps[i]
    const op = layout.visible[g.staffIdx] ? (layout.opacity[g.staffIdx] ?? 0) : 0
    if (op <= 0.05) continue
    const shift = layout.deltaY[g.staffIdx] * seg.nativeScaleY
    const lo = Math.max(newY1, g.topNative + shift)
    const hi = Math.min(newY2, g.botNative + shift)
    if (hi <= lo) continue

    // Subtract any overlapping visible staff intervals from [lo, hi]
    let pieces: Array<[number, number]> = [[lo, hi]]
    if (staffBounds) {
      for (let sb = 0; sb < staffBounds.length && pieces.length > 0; sb++) {
        const st = staffBounds[sb]
        if (!layout.visible[st.staffIdx] || (layout.opacity[st.staffIdx] ?? 0) <= 0.05) continue
        const sShift = layout.deltaY[st.staffIdx] * seg.nativeScaleY
        const sTop = st.topNative + sShift
        const sBot = st.botNative + sShift
        const nextPieces: Array<[number, number]> = []
        for (let p = 0; p < pieces.length; p++) {
          const [a, b] = pieces[p]
          if (b <= sTop || a >= sBot) {
            nextPieces.push([a, b])
          } else {
            if (a < sTop) nextPieces.push([a, sTop])
            if (b > sBot) nextPieces.push([sBot, b])
          }
        }
        pieces = nextPieces
      }
    }
    for (let p = 0; p < pieces.length; p++) {
      if (pieces[p][1] - pieces[p][0] > 4) {
        activeGaps.push(pieces[p])
      }
    }
  }

  if (activeGaps.length === 0) {
    seg.pathEl.setAttribute('d', `M${xStr} ${newY1.toFixed(1)} L${xStr} ${newY2.toFixed(1)}`)
    return
  }

  activeGaps.sort((a, b) => a[0] - b[0])
  let cursor = newY1
  let d = ''
  for (let i = 0; i < activeGaps.length; i++) {
    const [lo, hi] = activeGaps[i]
    if (lo > cursor) {
      d += `${d ? ' ' : ''}M${xStr} ${cursor.toFixed(1)} L${xStr} ${Math.min(lo, newY2).toFixed(1)}`
    }
    if (hi > cursor) cursor = hi
    if (cursor >= newY2) break
  }
  if (cursor < newY2) {
    d += `${d ? ' ' : ''}M${xStr} ${cursor.toFixed(1)} L${xStr} ${newY2.toFixed(1)}`
  }
  seg.pathEl.setAttribute(
    'd',
    d || `M${xStr} ${newY1.toFixed(1)} L${xStr} ${newY2.toFixed(1)}`
  )
}

function resolveTopAnchor(layout: FrameLayout): { ownerStaff: number; pinOpacity: number } {
  if (layout.topAnchorStaffIdx !== undefined) {
    const s = layout.topAnchorStaffIdx
    return {
      ownerStaff: s,
      pinOpacity: s >= 0 ? Math.max(0, Math.min(1, layout.topAnchorOpacity ?? 1)) : 0,
    }
  }
  for (let s = 0; s < layout.visible.length; s++) {
    const op = layout.visible[s] ? (layout.opacity[s] ?? 1) : 0
    if (op > 0.002) return { ownerStaff: s, pinOpacity: Math.min(1, op) }
  }
  return { ownerStaff: -1, pinOpacity: 0 }
}

/**
 * Apply vertical FrameLayout to one visible measure (zero DOM layout reads).
 */
export function applyCondensationToMeasure(
  binding: MeasureCondenseBinding,
  layout: FrameLayout,
  version: number
): void {
  if (binding.appliedVersion === version) return
  binding.appliedVersion = version

  for (const s of binding.staves) {
    const op = layout.visible[s.staffIdx] ? (layout.opacity[s.staffIdx] ?? 1) : 0
    applyVisibilityOpacity(s.el, op)
    if (op > 0.002) {
      applyTranslateY(s.el, s.baseTransform, layout.deltaY[s.staffIdx] * s.nativeScaleY)
    }
  }

  for (const att of binding.attachedEls) {
    const op = layout.visible[att.staffIdx] ? (layout.opacity[att.staffIdx] ?? 1) : 0
    applyVisibilityOpacity(att.el, op)
    if (op > 0.002) {
      applyTranslateY(att.el, att.baseTransform, layout.deltaY[att.staffIdx] * att.nativeScaleY)
    }
  }

  if (binding.suppressedEls) {
    for (const sup of binding.suppressedEls) {
      if (layout.isIdentity) {
        applyVisibilityOpacity(sup.el, 1)
        applyTranslateY(sup.el, sup.baseTransform, 0)
      } else {
        applyVisibilityOpacity(sup.el, 0)
      }
    }
  }

  if (layout.isIdentity) {
    for (const pinned of binding.topPinnedEls) {
      applyVisibilityOpacity(pinned.el, 1)
      applyTranslateY(pinned.el, pinned.baseTransform, 0)
    }
  } else if (binding.topPinnedEls.length > 0) {
    const { ownerStaff, pinOpacity } = resolveTopAnchor(layout)
    if (ownerStaff < 0 || pinOpacity <= 0.002) {
      for (const pinned of binding.topPinnedEls) {
        applyVisibilityOpacity(pinned.el, 0)
      }
    } else {
      // Lift all top-pinned markings in a measure as ONE rigid vertical group using pure
      // immutable geometry of `ownerStaff` (never blending lift weights by staff opacity).
      let measureTopLift = 0
      if (binding.staffUpperInkTopY && ownerStaff < binding.staffUpperInkTopY.length) {
        let maxOrigBottomY = Number.NEGATIVE_INFINITY
        for (const pinned of binding.topPinnedEls) {
          if (pinned.origBottomY !== undefined && pinned.origBottomY > maxOrigBottomY) {
            maxOrigBottomY = pinned.origBottomY
          }
        }
        if (Number.isFinite(maxOrigBottomY)) {
          const placedBottomY = maxOrigBottomY + layout.topAnchorDeltaY
          const staffInkTopY = binding.staffUpperInkTopY[ownerStaff] + layout.deltaY[ownerStaff]
          measureTopLift = Math.max(
            0,
            placedBottomY - (staffInkTopY - TOP_PINNED_CLEARANCE_WORLD)
          )
        }
      }
      const sharedTopDeltaY = layout.topAnchorDeltaY - measureTopLift
      for (const pinned of binding.topPinnedEls) {
        applyVisibilityOpacity(pinned.el, pinOpacity)
        applyTranslateY(pinned.el, pinned.baseTransform, sharedTopDeltaY * pinned.nativeScaleY)
      }
    }
  }

  for (const seg of binding.barLineSegments) {
    updateBarLineSegment(seg, layout)
  }
}

/**
 * Apply vertical FrameLayout to system-level leading line and grand-staff braces.
 */
export function applyCondensationToSystem(
  sysBinding: SystemCondenseBinding,
  layout: FrameLayout,
  version: number
): void {
  if (sysBinding.appliedVersion === version) return
  sysBinding.appliedVersion = version

  if (sysBinding.leadingPath) {
    updateBarLineSegment(sysBinding.leadingPath, layout)
  }
  for (const gs of sysBinding.grpSyms) {
    if (layout.isIdentity) {
      applyVisibilityOpacity(gs.el, 1)
      applyTranslateY(gs.el, gs.baseTransform, 0)
      continue
    }
    if (!gs.isRigidGrandBrace) {
      applyVisibilityOpacity(gs.el, 0)
      continue
    }
    const op = layout.visible[gs.staffIdx] ? (layout.opacity[gs.staffIdx] ?? 1) : 0
    applyVisibilityOpacity(gs.el, op)
    if (op > 0.002) {
      applyTranslateY(gs.el, gs.baseTransform, layout.deltaY[gs.staffIdx] * gs.nativeScaleY)
    }
  }
  if (layout.isIdentity) {
    for (const pinned of sysBinding.topPinnedEls) {
      applyVisibilityOpacity(pinned.el, 1)
      applyTranslateY(pinned.el, pinned.baseTransform, 0)
    }
  } else if (sysBinding.topPinnedEls.length > 0) {
    const { ownerStaff, pinOpacity } = resolveTopAnchor(layout)
    if (ownerStaff < 0 || pinOpacity <= 0.002) {
      for (const pinned of sysBinding.topPinnedEls) {
        applyVisibilityOpacity(pinned.el, 0)
      }
    } else {
      for (const pinned of sysBinding.topPinnedEls) {
        let lift = 0
        if (
          pinned.origBottomY !== undefined &&
          pinned.staffUpperInkTopY &&
          ownerStaff < pinned.staffUpperInkTopY.length
        ) {
          const placedBottomY = pinned.origBottomY + layout.topAnchorDeltaY
          const staffInkTopY = pinned.staffUpperInkTopY[ownerStaff] + layout.deltaY[ownerStaff]
          lift = Math.max(0, placedBottomY - (staffInkTopY - TOP_PINNED_CLEARANCE_WORLD))
        }
        applyVisibilityOpacity(pinned.el, pinOpacity)
        applyTranslateY(pinned.el, pinned.baseTransform, (layout.topAnchorDeltaY - lift) * pinned.nativeScaleY)
      }
    }
  }
}
