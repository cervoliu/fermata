/**
 * Obstruction-aware per-(system, staff, side) control placement solver.
 *
 * Replaces ad-hoc multi-pass `g.dir` pushing with one unified constraint model:
 * - Every movable control (`g.dir`, `g.dynam`, `g.tempo`, `g.reh`) is solved
 *   against BOTH immutable notation obstacles (own-staff 5-line band, tight
 *   notehead/stem/flag/accidental/beam primitives, X-sliced hairpin arms) AND
 *   already-placed controls in the same `(system, staff, above|below)` lane.
 * - Uses exact merged forbidden vertical intervals `(u - pad - b, v + pad - a)`
 *   so every control moves by the exact minimum outward displacement in one
 *   deterministic pass (never oscillating, never pushing below-staff text up
 *   into notes).
 * - Evaluates bounded horizontal candidates (e.g. `p dim` side-by-side within
 *   true barline bounds, or hairpin-tip nudges) and prefers placements that
 *   clear the neighboring staff's 5-line corridor.
 */

import { extractStaffLineSpan } from './staffGutter'
import {
  extractHairpinSlices,
  extractNotationPrimitives,
  type InkRect,
  type InkSlice,
  measureControlVisualBBox,
  parseLocalTranslate,
} from './scoreInkGeometry'

type Placement = 'above' | 'below'

interface StaffSpan {
  key: string
  top: number
  bottom: number
  centerY: number
  hasStaffLines: boolean
}

interface MeasureRecord {
  el: Element
  x1: number
  x2: number
  staffEls: Map<string, Element>
  staffCoarseBoxes: Map<string, InkRect | null>
  staffPrimitives: Map<string, InkRect[]>
}

interface HairpinRecord {
  el: Element
  coarse: InkRect
  slices: InkSlice[] | null
}

interface ControlBox {
  el: SVGGElement
  measureRec: MeasureRecord | null
  origTransform: string
  domIdx: number
  origX: number
  origY: number
  origBottom: number
  x: number
  right: number
  w: number
  y: number
  bottom: number
  h: number
  isDynamGlyph: boolean
  totalShiftX: number
  totalShiftY: number
}

interface Interval {
  lo: number
  hi: number
}

const CONTROL_PAD_X = 36
const CONTROL_PAD_Y = 55
const STAFF_PAD_Y = 32
const NOTE_PAD_X = 24
const NOTE_PAD_Y = 36
const HAIRPIN_PAD_X = 24
const HAIRPIN_PAD_Y = 44
const HORIZ_GAP = 90
const SAME_ONSET_TOL = 180
const MAX_DYNAM_GLYPH_W = 950
const MAX_HAIRPIN_NUDGE_X = 260

function isValidCoord(v: number): boolean {
  return Number.isFinite(v) && v > -1e7 && v < 1e8
}

function getRawBox(el: Element): InkRect | null {
  try {
    const b = (el as SVGGraphicsElement).getBBox()
    if (!isValidCoord(b.x) || !isValidCoord(b.y) || (b.width <= 0 && b.height <= 0)) {
      return null
    }
    const { dx, dy } = parseLocalTranslate(el)
    return {
      x1: b.x + dx,
      x2: b.x + b.width + dx,
      y1: b.y + dy,
      y2: b.y + b.height + dy,
    }
  } catch {
    return null
  }
}

function mergeIntervals(intervals: Interval[]): Interval[] {
  if (intervals.length <= 1) return intervals
  intervals.sort((a, b) => a.lo - b.lo || a.hi - b.hi)
  const merged: Interval[] = [intervals[0]]
  for (let i = 1; i < intervals.length; i++) {
    const cur = intervals[i]
    const last = merged[merged.length - 1]
    if (cur.lo <= last.hi) {
      if (cur.hi > last.hi) last.hi = cur.hi
    } else {
      merged.push(cur)
    }
  }
  return merged
}

/**
 * Find exact nearest legal vertical shift `dy` in the outward direction
 * (`dy <= 0` for `'above'`, `dy >= 0` for `'below'`) outside all merged
 * forbidden open intervals `(lo, hi)`.
 */
export function solveNearestOutwardShift(
  forbidden: Interval[],
  place: Placement
): number {
  if (forbidden.length === 0) return 0
  const merged = mergeIntervals(forbidden)
  if (place === 'below') {
    let dy = 0
    for (const iv of merged) {
      if (iv.hi <= dy) continue
      if (iv.lo < dy) {
        dy = iv.hi
      } else {
        break
      }
    }
    return dy
  } else {
    let dy = 0
    for (let i = merged.length - 1; i >= 0; i--) {
      const iv = merged[i]
      if (iv.lo >= dy) continue
      if (iv.hi > dy) {
        dy = iv.lo
      } else {
        break
      }
    }
    return dy
  }
}

function computeMeasureHorizontalSpan(mEl: Element): { x1: number; x2: number } | null {
  // Prefer staff-line horizontal bounds (immune to overflowing directions/tempos)
  const firstStaff = mEl.querySelector(':scope > g.staff')
  if (firstStaff) {
    const sb = getRawBox(firstStaff)
    if (sb && sb.x2 > sb.x1) {
      return { x1: sb.x1, x2: sb.x2 }
    }
  }
  const mb = getRawBox(mEl)
  return mb && mb.x2 > mb.x1 ? { x1: mb.x1, x2: mb.x2 } : null
}

/**
 * Resolve collisions across all `<g class="dir">`, `<g class="dynam">`,
 * `<g class="tempo">`, and `<g class="reh">` markings inside `root`.
 *
 * Strictly idempotent: restores each element's original transform captured in
 * `dataset.fmOrigTransform` before computing placements.
 */
export function resolveControlCollisions(root: Element, skipEls?: ReadonlySet<Element>): void {
  const controlEls = Array.from(
    root.querySelectorAll<SVGGElement>('g.dir, g.dynam, g.tempo, g.reh')
  ).filter((el) => !skipEls?.has(el))
  if (controlEls.length === 0) return

  // Restore original transforms first so repeated calls are strictly idempotent
  for (const el of controlEls) {
    const orig = el.dataset.fmOrigTransform ?? (el.getAttribute('transform') ?? '')
    el.dataset.fmOrigTransform = orig
    if (orig) el.setAttribute('transform', orig)
    else el.removeAttribute('transform')
  }

  // Group systems deterministically
  const systemIds = new WeakMap<Element, number>()
  const systemElsById = new Map<number, Element | null>()
  let nextSystemId = 1
  const getSystemId = (sysEl: Element | null): number => {
    if (!sysEl) {
      if (!systemElsById.has(0)) systemElsById.set(0, null)
      return 0
    }
    let id = systemIds.get(sysEl)
    if (id === undefined) {
      id = nextSystemId++
      systemIds.set(sysEl, id)
      systemElsById.set(id, sysEl)
    }
    return id
  }

  // Per-system staff spans, ordered measures, and hairpins (built lazily once per system)
  interface SystemScene {
    staves: StaffSpan[]
    staffByKey: Map<string, StaffSpan>
    staffIndexByKey: Map<string, number>
    measures: MeasureRecord[]
    measureByEl: WeakMap<Element, MeasureRecord>
    hairpinsByStaff: Map<string, HairpinRecord[]>
  }

  const systemScenes = new Map<number, SystemScene>()

  const getSystemScene = (sysEl: Element | null, sysId: number): SystemScene => {
    let scene = systemScenes.get(sysId)
    if (scene) return scene

    const container = sysEl ?? root
    const measureEls = Array.from(container.querySelectorAll('g.measure'))
    const staves: StaffSpan[] = []
    const staffByKey = new Map<string, StaffSpan>()
    const staffIndexByKey = new Map<string, number>()

    const firstWithStaves = measureEls.find(
      (m) => m.querySelectorAll(':scope > g.staff').length > 0
    )
    const sampleStaffEls = firstWithStaves
      ? Array.from(firstWithStaves.querySelectorAll<SVGGElement>(':scope > g.staff'))
      : Array.from(container.querySelectorAll<SVGGElement>('g.staff'))

    for (let i = 0; i < sampleStaffEls.length; i++) {
      const sEl = sampleStaffEls[i]
      const key = sEl.getAttribute('data-n')?.trim() || String(i + 1)
      if (staffByKey.has(key)) continue
      const span = extractStaffLineSpan(sEl, (x, y) => ({ x, y }))
      let top: number
      let bottom: number
      let centerY: number
      if (span) {
        top = span.topY
        bottom = span.bottomY
        centerY = span.centerY
      } else {
        const sb = getRawBox(sEl)
        if (!sb) continue
        top = sb.y1
        bottom = sb.y2
        centerY = (sb.y1 + sb.y2) * 0.5
      }
      const entry: StaffSpan = {
        key,
        top,
        bottom,
        centerY,
        hasStaffLines: span !== null,
      }
      staffIndexByKey.set(key, staves.length)
      staves.push(entry)
      staffByKey.set(key, entry)
    }

    const measures: MeasureRecord[] = []
    const measureByEl = new WeakMap<Element, MeasureRecord>()
    const hairpinsByStaff = new Map<string, HairpinRecord[]>()

    for (const mEl of measureEls) {
      const hSpan = computeMeasureHorizontalSpan(mEl)
      const staffEls = new Map<string, Element>()
      let staffCursor = 0
      for (const ch of Array.from(mEl.children)) {
        const cls = (ch.getAttribute('class') ?? '').trim().split(/\s+/)[0] ?? ''
        if (cls === 'staff') {
          staffCursor++
          const key = ch.getAttribute('data-n')?.trim() || String(staffCursor)
          staffEls.set(key, ch)
        } else if (cls === 'hairpin') {
          const coarse = getRawBox(ch)
          if (!coarse) continue
          let sKey = ch.getAttribute('data-staff')?.trim().split(/\s+/)[0] ?? ''
          if (!sKey && staves.length > 0) {
            const cy = (coarse.y1 + coarse.y2) * 0.5
            let best = staves[0]
            let bestDist = Math.abs(cy - best.centerY)
            for (let k = 1; k < staves.length; k++) {
              const d = Math.abs(cy - staves[k].centerY)
              if (d < bestDist) {
                bestDist = d
                best = staves[k]
              }
            }
            sKey = best.key
          }
          if (!sKey) continue
          let list = hairpinsByStaff.get(sKey)
          if (!list) {
            list = []
            hairpinsByStaff.set(sKey, list)
          }
          list.push({ el: ch, coarse, slices: null })
        }
      }
      if (hSpan) {
        const rec: MeasureRecord = {
          el: mEl,
          x1: hSpan.x1,
          x2: hSpan.x2,
          staffEls,
          staffCoarseBoxes: new Map(),
          staffPrimitives: new Map(),
        }
        measures.push(rec)
        measureByEl.set(mEl, rec)
      }
    }

    measures.sort((a, b) => a.x1 - b.x1)
    scene = { staves, staffByKey, staffIndexByKey, measures, measureByEl, hairpinsByStaff }
    systemScenes.set(sysId, scene)
    return scene
  }

  const getStaffCoarseBox = (mRec: MeasureRecord, staffKey: string): InkRect | null => {
    if (mRec.staffCoarseBoxes.has(staffKey)) {
      return mRec.staffCoarseBoxes.get(staffKey) ?? null
    }
    const sEl = mRec.staffEls.get(staffKey)
    const box = sEl ? getRawBox(sEl) : null
    mRec.staffCoarseBoxes.set(staffKey, box)
    return box
  }

  const getStaffPrimitives = (mRec: MeasureRecord, staffKey: string): InkRect[] => {
    let prims = mRec.staffPrimitives.get(staffKey)
    if (prims) return prims
    const sEl = mRec.staffEls.get(staffKey)
    prims = sEl ? extractNotationPrimitives(sEl) : []
    mRec.staffPrimitives.set(staffKey, prims)
    return prims
  }

  // Binary search overlapping measures in a system for X interval [x1, x2]
  const queryOverlappingMeasures = (
    measures: MeasureRecord[],
    x1: number,
    x2: number
  ): MeasureRecord[] => {
    if (measures.length === 0) return []
    let lo = 0
    let hi = measures.length - 1
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (measures[mid].x2 < x1) lo = mid + 1
      else hi = mid
    }
    const out: MeasureRecord[] = []
    for (let i = lo; i < measures.length; i++) {
      const m = measures[i]
      if (m.x1 > x2) break
      if (m.x2 >= x1) out.push(m)
    }
    return out
  }

  // Partition controls into independent `(sysId, staffKey, place)` lanes
  const lanes = new Map<
    string,
    { sysId: number; staffKey: string; place: Placement; boxes: ControlBox[] }
  >()

  for (let domIdx = 0; domIdx < controlEls.length; domIdx++) {
    const el = controlEls[domIdx]
    if (el.style.display === 'none') continue
    const b = measureControlVisualBBox(el)
    if (!b || b.width <= 0) continue

    const sysEl = el.closest('g.system')
    const sysId = getSystemId(sysEl)
    const scene = getSystemScene(sysEl, sysId)

    const cls = (el.getAttribute('class') ?? '').trim().split(/\s+/)[0] ?? ''
    const centerY = b.y + b.height * 0.5

    let staffKey = el.getAttribute('data-staff')?.trim().split(/\s+/)[0] ?? ''
    let staffSpan: StaffSpan | undefined = staffKey ? scene.staffByKey.get(staffKey) : undefined

    if (!staffSpan && scene.staves.length > 0) {
      let best = scene.staves[0]
      let bestDist = Math.abs(centerY - best.centerY)
      for (let i = 1; i < scene.staves.length; i++) {
        const d = Math.abs(centerY - scene.staves[i].centerY)
        if (d < bestDist) {
          bestDist = d
          best = scene.staves[i]
        }
      }
      if (!staffKey) staffKey = best.key
      staffSpan = best
    }
    if (!staffKey) staffKey = '0'

    const rawPlace = el.getAttribute('data-place')?.trim().toLowerCase()
    const explicitPlace: Placement | null =
      rawPlace === 'above' || rawPlace === 'below' ? rawPlace : null
    const place: Placement =
      explicitPlace ??
      (staffSpan ? (centerY < staffSpan.centerY ? 'above' : 'below') : 'above')

    const isDynamGlyph =
      cls === 'dynam' &&
      (el.textContent ?? '').trim() === '' &&
      el.querySelector('use') !== null

    const mEl = el.closest('g.measure')
    const measureRec = mEl ? (scene.measureByEl.get(mEl) ?? null) : null
    const h = Math.max(80, b.height)

    const box: ControlBox = {
      el,
      measureRec,
      origTransform: el.dataset.fmOrigTransform ?? '',
      domIdx,
      origX: b.x,
      origY: b.y,
      origBottom: b.y + h,
      x: b.x,
      right: b.x + b.width,
      w: b.width,
      y: b.y,
      bottom: b.y + h,
      h,
      isDynamGlyph,
      totalShiftX: 0,
      totalShiftY: 0,
    }

    const laneKey = `${sysId}:${staffKey}:${place}`
    let lane = lanes.get(laneKey)
    if (!lane) {
      lane = { sysId, staffKey, place, boxes: [] }
      lanes.set(laneKey, lane)
    }
    lane.boxes.push(box)
  }

  const overlaps2D = (
    ax1: number,
    ax2: number,
    ay1: number,
    ay2: number,
    bx1: number,
    bx2: number,
    by1: number,
    by2: number,
    px: number,
    py: number
  ): boolean =>
    ax1 < bx2 + px && ax2 > bx1 - px && ay1 < by2 + py && ay2 > by1 - py

  // Solve each `(system, staff, placement)` lane
  for (const { sysId, staffKey, place, boxes } of lanes.values()) {
    const scene = systemScenes.get(sysId)!
    const staffSpan = scene.staffByKey.get(staffKey)
    const staffIdx = scene.staffIndexByKey.get(staffKey)
    const neighborSpan: StaffSpan | undefined =
      staffIdx !== undefined
        ? place === 'above'
          ? scene.staves[staffIdx - 1]
          : scene.staves[staffIdx + 1]
        : undefined
    const staffHairpins = scene.hairpinsByStaff.get(staffKey) ?? []

    // Transitive left-to-right sort with deterministic same-onset priority clustering
    boxes.sort((a, b) => a.origX - b.origX || a.domIdx - b.domIdx)
    let cStart = 0
    while (cStart < boxes.length) {
      let cEnd = cStart + 1
      const anchorX = boxes[cStart].origX
      while (cEnd < boxes.length && boxes[cEnd].origX - anchorX <= SAME_ONSET_TOL) {
        cEnd++
      }
      if (cEnd - cStart > 1) {
        const slice = boxes.slice(cStart, cEnd)
        slice.sort((a, b) => {
          if (place === 'below') {
            if (a.isDynamGlyph !== b.isDynamGlyph) return a.isDynamGlyph ? -1 : 1
            if (Math.abs(a.origY - b.origY) > 10) return a.origY - b.origY
          } else {
            if (Math.abs(a.origBottom - b.origBottom) > 10) return b.origBottom - a.origBottom
            if (a.isDynamGlyph !== b.isDynamGlyph) return a.isDynamGlyph ? -1 : 1
          }
          return a.origX - b.origX || a.domIdx - b.domIdx
        })
        for (let k = 0; k < slice.length; k++) boxes[cStart + k] = slice[k]
      }
      cStart = cEnd
    }

    const active: ControlBox[] = []

    const computeCandidate = (
      cur: ControlBox,
      candDx: number
    ): {
      dx: number
      dy: number
      neighborIntrusion: number
      hitHairpin: boolean
    } => {
      const cx1 = cur.origX + candDx
      const cx2 = cx1 + cur.w
      const cy1 = cur.origY
      const cy2 = cur.origBottom
      const forbidden: Interval[] = []

      // 1) Own-staff 5-line band exclusion (only enforce when actual staff lines were extracted)
      if (staffSpan && staffSpan.hasStaffLines) {
        if (place === 'below' && cy1 < staffSpan.bottom + STAFF_PAD_Y) {
          forbidden.push({ lo: -1e9, hi: staffSpan.bottom + STAFF_PAD_Y - cy1 })
        } else if (place === 'above' && cy2 > staffSpan.top - STAFF_PAD_Y) {
          forbidden.push({ lo: staffSpan.top - STAFF_PAD_Y - cy2, hi: 1e9 })
        }
      }

      // 2) Own-staff immutable notation primitives (broad-phase gated per overlapping measure!)
      const overlappingMeasures = queryOverlappingMeasures(
        scene.measures,
        cx1 - NOTE_PAD_X,
        cx2 + NOTE_PAD_X
      )
      for (const mRec of overlappingMeasures) {
        const coarse = getStaffCoarseBox(mRec, staffKey)
        if (!coarse) continue
        // Broad-phase check: could this control possibly hit any primitive in this staff cell?
        const coarseHits =
          cx1 < coarse.x2 + NOTE_PAD_X &&
          cx2 > coarse.x1 - NOTE_PAD_X &&
          (place === 'below'
            ? cy1 < coarse.y2 + NOTE_PAD_Y
            : cy2 > coarse.y1 - NOTE_PAD_Y)
        if (!coarseHits) continue

        const prims = getStaffPrimitives(mRec, staffKey)
        for (const p of prims) {
          if (cx1 >= p.x2 + NOTE_PAD_X || cx2 <= p.x1 - NOTE_PAD_X) continue
          // Only block primitives on the side of the staff or extending into our travel path
          if (place === 'below' && p.y2 + NOTE_PAD_Y <= cy1) continue
          if (place === 'above' && p.y1 - NOTE_PAD_Y >= cy2) continue
          forbidden.push({
            lo: p.y1 - NOTE_PAD_Y - cy2,
            hi: p.y2 + NOTE_PAD_Y - cy1,
          })
        }
      }

      // 3) Own-staff hairpin slices (broad-phase gated!)
      let hitHairpin = false
      for (const hp of staffHairpins) {
        if (cx1 >= hp.coarse.x2 + HAIRPIN_PAD_X || cx2 <= hp.coarse.x1 - HAIRPIN_PAD_X) continue
        if (
          (place === 'below' && hp.coarse.y2 + HAIRPIN_PAD_Y <= cy1) ||
          (place === 'above' && hp.coarse.y1 - HAIRPIN_PAD_Y >= cy2)
        ) {
          continue
        }
        if (hp.slices === null) {
          hp.slices = extractHairpinSlices(hp.el)
        }
        for (const sl of hp.slices) {
          if (cx1 >= sl.x1 + HAIRPIN_PAD_X || cx2 <= sl.x0 - HAIRPIN_PAD_X) continue
          if (cy1 < sl.bottom + HAIRPIN_PAD_Y && cy2 > sl.top - HAIRPIN_PAD_Y) {
            hitHairpin = true
          }
          forbidden.push({
            lo: sl.top - HAIRPIN_PAD_Y - cy2,
            hi: sl.bottom + HAIRPIN_PAD_Y - cy1,
          })
        }
      }

      // 4) Already-placed controls in this same lane
      for (const prev of active) {
        if (cx1 >= prev.right + CONTROL_PAD_X || cx2 <= prev.x - CONTROL_PAD_X) continue
        forbidden.push({
          lo: prev.y - CONTROL_PAD_Y - cy2,
          hi: prev.bottom + CONTROL_PAD_Y - cy1,
        })
      }

      const dy = solveNearestOutwardShift(forbidden, place)

      // Evaluate neighbor-staff 5-line intrusion (relevant for fixed-corridor Overview/Paged modes)
      let neighborIntrusion = 0
      if (neighborSpan) {
        const finalY1 = cy1 + dy
        const finalY2 = cy2 + dy
        if (place === 'below') {
          neighborIntrusion = Math.max(0, finalY2 - (neighborSpan.top - STAFF_PAD_Y))
        } else {
          neighborIntrusion = Math.max(0, neighborSpan.bottom + STAFF_PAD_Y - finalY1)
        }
      }

      return { dx: candDx, dy, neighborIntrusion, hitHairpin }
    }

    for (let idx = 0; idx < boxes.length; idx++) {
      const cur = boxes[idx]

      for (let i = active.length - 1; i >= 0; i--) {
        if (active[i].right + CONTROL_PAD_X <= cur.origX) {
          active.splice(i, 1)
        }
      }

      const baseCand = computeCandidate(cur, 0)
      let best = baseCand
      let preferHorizOverBase = false

      const mRight = cur.measureRec ? cur.measureRec.x2 : null
      const mLeft = cur.measureRec ? cur.measureRec.x1 : null

      const collidesUpcomingAt = (candX1: number, candX2: number, candY1: number, candY2: number): boolean => {
        for (let j = idx + 1; j < boxes.length; j++) {
          const nxt = boxes[j]
          if (nxt.origX >= candX2 + CONTROL_PAD_X) break
          if (
            overlaps2D(
              candX1,
              candX2,
              candY1,
              candY2,
              nxt.origX,
              nxt.origX + nxt.w,
              nxt.origY,
              nxt.origBottom,
              CONTROL_PAD_X,
              CONTROL_PAD_Y
            )
          ) {
            return true
          }
        }
        return false
      }

      // Candidate A: Horizontal side-by-side placement for same-onset `dynamGlyph + text` (e.g. `p dim`)
      if (!cur.isDynamGlyph) {
        let anchorDynam: ControlBox | null = null
        for (const prev of active) {
          if (
            prev.isDynamGlyph &&
            prev.w <= MAX_DYNAM_GLYPH_W &&
            Math.abs(cur.origX - prev.origX) <= SAME_ONSET_TOL &&
            overlaps2D(
              cur.origX,
              cur.origX + cur.w,
              cur.origY,
              cur.origBottom,
              prev.x,
              prev.right,
              prev.y,
              prev.bottom,
              CONTROL_PAD_X,
              CONTROL_PAD_Y
            )
          ) {
            if (!anchorDynam || prev.right > anchorDynam.right) {
              anchorDynam = prev
            }
          }
        }
        if (anchorDynam) {
          const candX1 = anchorDynam.right + HORIZ_GAP
          const candDx = candX1 - cur.origX
          const candX2 = candX1 + cur.w
          const insideBar = mRight === null || candX2 <= mRight - 30
          if (candDx > 0 && candDx <= MAX_DYNAM_GLYPH_W + HORIZ_GAP && insideBar) {
            const hCand = computeCandidate(cur, candDx)
            const blocksNext = collidesUpcomingAt(
              candX1,
              candX2,
              cur.origY + hCand.dy,
              cur.origBottom + hCand.dy
            )
            if (
              !blocksNext &&
              hCand.neighborIntrusion <= baseCand.neighborIntrusion &&
              Math.abs(hCand.dy) < Math.abs(baseCand.dy)
            ) {
              best = hCand
              preferHorizOverBase = true
            }
          }
        }
      }

      // Candidate B: Small bounded horizontal nudge to clear a hairpin tip or avoid neighbor-staff intrusion
      if (!preferHorizOverBase && (baseCand.hitHairpin || baseCand.neighborIntrusion > 0)) {
        const nudgeDeltas: number[] = []
        for (const hp of staffHairpins) {
          if (
            cur.origX < hp.coarse.x2 + HAIRPIN_PAD_X &&
            cur.origX + cur.w > hp.coarse.x1 - HAIRPIN_PAD_X
          ) {
            // Try nudging just left of hairpin start or just right of hairpin end
            const leftDx = hp.coarse.x1 - HAIRPIN_PAD_X - cur.w - cur.origX
            if (leftDx < 0 && Math.abs(leftDx) <= MAX_HAIRPIN_NUDGE_X) {
              if (mLeft === null || cur.origX + leftDx >= mLeft + 20) nudgeDeltas.push(leftDx)
            }
            const rightDx = hp.coarse.x2 + HAIRPIN_PAD_X - cur.origX
            if (rightDx > 0 && rightDx <= MAX_HAIRPIN_NUDGE_X) {
              if (mRight === null || cur.origX + rightDx + cur.w <= mRight - 20) {
                nudgeDeltas.push(rightDx)
              }
            }
          }
        }
        // Also try modest right nudge past a colliding same-onset control if base intrudes into neighbor
        if (baseCand.neighborIntrusion > 0) {
          for (const prev of active) {
            if (
              Math.abs(cur.origX - prev.origX) <= SAME_ONSET_TOL &&
              cur.origX < prev.right + CONTROL_PAD_X &&
              cur.origX + cur.w > prev.x - CONTROL_PAD_X
            ) {
              const rDx = prev.right + HORIZ_GAP - cur.origX
              if (rDx > 0 && rDx <= MAX_DYNAM_GLYPH_W && (mRight === null || cur.origX + rDx + cur.w <= mRight - 20)) {
                nudgeDeltas.push(rDx)
              }
            }
          }
        }

        for (const ndx of nudgeDeltas) {
          const cand = computeCandidate(cur, ndx)
          const cx1 = cur.origX + ndx
          const cx2 = cx1 + cur.w
          if (collidesUpcomingAt(cx1, cx2, cur.origY + cand.dy, cur.origBottom + cand.dy)) {
            continue
          }
          const betterCorridor = cand.neighborIntrusion + 5 < best.neighborIntrusion
          const sameCorridorMuchLessY =
            cand.neighborIntrusion <= best.neighborIntrusion + 5 &&
            Math.abs(cand.dy) + 80 < Math.abs(best.dy)
          if (betterCorridor || sameCorridorMuchLessY) {
            best = cand
          }
        }
      }

      cur.x = cur.origX + best.dx
      cur.right = cur.x + cur.w
      cur.y = cur.origY + best.dy
      cur.bottom = cur.origBottom + best.dy
      cur.totalShiftX = best.dx
      cur.totalShiftY = best.dy

      if (Math.abs(cur.totalShiftX) >= 0.5 || Math.abs(cur.totalShiftY) >= 0.5) {
        const shiftTransform = `translate(${cur.totalShiftX.toFixed(0)}, ${cur.totalShiftY.toFixed(0)})`
        cur.el.setAttribute(
          'transform',
          cur.origTransform ? `${shiftTransform} ${cur.origTransform}` : shiftTransform
        )
      }
      active.push(cur)
    }
  }
}
