import type { StaffGeom } from './staffGutter'
import type { FrameLayout } from './placementSolver'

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
  /** Original uncondensed world-space top Y of this top-pinned element (for stacked headroom). */
  origTopY?: number
  /** Original uncondensed world-space bottom Y of this top-pinned element (for collision clearance). */
  origBottomY?: number
  /** Original uncondensed world-space height of this top-pinned element (for local headroom budget). */
  origHeight?: number
}

export interface BarLineBlockSpan {
  readonly start: number
  readonly end: number
  readonly topBaseNative: number
  readonly botBaseNative: number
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
  /** Pre-partitioned contiguous rigid blocks covering [startStaffIdx .. endStaffIdx]. */
  blocks: BarLineBlockSpan[]
}

export interface MeasureCondenseBinding {
  staves: Array<{ staffIdx: number; el: SVGGElement; baseTransform: string; nativeScaleY: number }>
  attachedEls: AttachedElementBinding[]
  topPinnedEls: TopPinnedElementBinding[]
  barLineSegments: BarLineSegmentBinding[]
  /** Per-staff upper ink top Y in this specific measure (populated only when topPinnedEls is non-empty). */
  staffUpperInkTopY?: Float32Array
  /** Per-staff flag indicating required non-note notation (dynamics, hairpins, ties, etc.) */
  staffHasRequiredNotation: boolean[]
  /** Any cross-staff endpoint pairs discovered (e.g. cross-staff slur/tie) */
  coupledPairs: Array<[number, number]>
  appliedVersion: number
}

export interface SystemCondenseBinding {
  leadingPath: BarLineSegmentBinding | null
  grpSyms: GrpSymBinding[]
  topPinnedEls: TopPinnedElementBinding[]
  appliedVersion: number
}

export interface MotifCondenseItem {
  staffIdx: number
  el: SVGRectElement
  appliedVersion: number
}

const TOP_PINNED_CLASSES = new Set(['mNum', 'tempo', 'reh'])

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
  mapBBox: (el: SVGGraphicsElement) => { top: number; bottom: number; centerY: number } | null,
  staffToBlockIdx?: Int32Array
): MeasureCondenseBinding {
  const staffCount = staffGeoms.length
  const staves: MeasureCondenseBinding['staves'] = []
  const attachedEls: AttachedElementBinding[] = []
  const topPinnedEls: TopPinnedElementBinding[] = []
  const barLineSegments: BarLineSegmentBinding[] = []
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
            barLineSegments.push({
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
            })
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
        origTopY: box && Number.isFinite(box.top) ? box.top : undefined,
        origBottomY: box && Number.isFinite(box.bottom) ? box.bottom : undefined,
        origHeight,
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
    if (ownerIdx === null) {
      const box = mapBBox(gEl)
      if (box) {
        ownerIdx = findNearestStaffIdx(box.centerY, staffGeoms)
      }
    }

    if (ownerIdx !== null && ownerIdx >= 0 && ownerIdx < staffCount) {
      attachedEls.push({
        el: gEl,
        staffIdx: ownerIdx,
        baseTransform: gEl.getAttribute('transform') ?? '',
        nativeScaleY: computeNativeScaleY(gEl, mapPoint),
      })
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

  return {
    staves,
    attachedEls,
    topPinnedEls,
    barLineSegments,
    staffHasRequiredNotation,
    coupledPairs,
    appliedVersion: -1,
  }
}

/**
 * Index system-level leading vertical barline and grand-staff braces (`g.grpSym`).
 */
export function indexSystemCondenseBinding(
  systemEl: SVGGElement | null,
  staffGeoms: readonly StaffGeom[],
  mapPoint: (el: Element, x: number, y: number) => { x: number; y: number },
  mapBBox: (el: SVGGraphicsElement) => { top: number; bottom: number; centerY: number } | null,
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
      topPinnedEls.push({
        el: gEl,
        baseTransform: gEl.getAttribute('transform') ?? '',
        nativeScaleY: computeNativeScaleY(gEl, mapPoint),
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
  const nextD = `M${seg.x.toFixed(1)} ${newY1.toFixed(1)} L${seg.x.toFixed(1)} ${newY2.toFixed(1)}`
  seg.pathEl.setAttribute('d', nextD)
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

  const TOP_PINNED_CLEARANCE_WORLD = 160
  let maxOp = 0
  for (let s = 0; s < layout.opacity.length; s++) {
    const op = layout.visible[s] ? layout.opacity[s] : 0
    if (op > maxOp) maxOp = op
  }

  // Lift all top-pinned markings in a measure as ONE rigid vertical group so stacked elements
  // (e.g. metronome `(♩ = ♩)` above `L'istesso tempo`, or rehearsal mark above tempo) never
  // compress into each other when clearing the topmost visible staff's upper ink.
  let measureTopLift = 0
  if (
    binding.topPinnedEls.length > 0 &&
    !layout.isIdentity &&
    maxOp > 0.002 &&
    binding.staffUpperInkTopY &&
    binding.staffUpperInkTopY.length === layout.opacity.length
  ) {
    let maxOrigBottomY = Number.NEGATIVE_INFINITY
    for (const pinned of binding.topPinnedEls) {
      if (pinned.origBottomY !== undefined && pinned.origBottomY > maxOrigBottomY) {
        maxOrigBottomY = pinned.origBottomY
      }
    }
    if (Number.isFinite(maxOrigBottomY)) {
      let remaining = maxOp
      let liftSum = 0
      let liftWeightSum = 0
      const placedBottomY = maxOrigBottomY + layout.topAnchorDeltaY
      for (let s = 0; s < layout.opacity.length && remaining > 1e-6; s++) {
        const w = layout.visible[s] ? layout.opacity[s] : 0
        if (w <= 0) continue
        const share = Math.min(remaining, w)
        const staffInkTopY = binding.staffUpperInkTopY[s] + layout.deltaY[s]
        const clearanceNeeded = Math.max(
          0,
          placedBottomY - (staffInkTopY - TOP_PINNED_CLEARANCE_WORLD)
        )
        liftSum += clearanceNeeded * share
        liftWeightSum += share
        remaining -= share
      }
      if (liftWeightSum > 0) {
        measureTopLift = liftSum / liftWeightSum
      }
    }
  }

  const sharedTopDeltaY = layout.topAnchorDeltaY - measureTopLift
  for (const pinned of binding.topPinnedEls) {
    applyTranslateY(pinned.el, pinned.baseTransform, sharedTopDeltaY * pinned.nativeScaleY)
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
  for (const pinned of sysBinding.topPinnedEls) {
    applyTranslateY(pinned.el, pinned.baseTransform, layout.topAnchorDeltaY * pinned.nativeScaleY)
  }
}

/**
 * Apply vertical FrameLayout to one motif background band rect.
 */
export function applyCondensationToMotifItem(
  item: MotifCondenseItem,
  layout: FrameLayout,
  version: number
): void {
  if (item.appliedVersion === version) return
  item.appliedVersion = version

  const op = layout.visible[item.staffIdx] ? (layout.opacity[item.staffIdx] ?? 1) : 0
  applyVisibilityOpacity(item.el, op)
  if (op > 0.002) {
    const dy = layout.deltaY[item.staffIdx] ?? 0
    if (Math.abs(dy) < 0.05) {
      item.el.removeAttribute('transform')
    } else {
      item.el.setAttribute('transform', `translate(0, ${dy.toFixed(1)})`)
    }
  }
}
