import { MeterSpec, TICKS_PER_QUARTER } from '../../core/types'
import { barBeatToTick, hasPickupMeasure, measureEndTick } from '../../core/tickMapper'
import {
  INSTRUMENT_ICON_SVG,
  InstrumentIconId,
  resolveStaffVisual,
} from '../../core/instrumentAssets'
import { findLastIndexAtOrBefore } from './timemapIndex'
import type { FrameLayout } from './placementSolver'
import type { OmittedStaffGap } from './trajectorySampler'

const SVG_NS = 'http://www.w3.org/2000/svg'
const XLINK_NS = 'http://www.w3.org/1999/xlink'

export interface StaffGeom {
  staffIdx: number
  label: string
  /** Top native staff line Y in world coordinates */
  topY: number
  /** Bottom native staff line Y in world coordinates */
  bottomY: number
  /** Center Y in world coordinates */
  centerY: number
  /** Native staff height (bottomY - topY), e.g. 720 for 5-line Verovio staff */
  height: number
  lineCount: number
}

interface StaffLineSpan {
  left: number
  right: number
  topY: number
  bottomY: number
  centerY: number
  height: number
  lineCount: number
}

export interface StaffSignatureEvent {
  tick: number
  mNum: number
  clefHref: string | null
  /** Relative Y of clef glyph from staff topY in Verovio world units (e.g. 540 for treble G2) */
  clefYRel: number
  /** Native Verovio glyph scale (e.g. 0.72) */
  clefScale: number
  /** Active accidental count (0 explicitly represents C major / cancellation) */
  keyCount: number
  keyAccidType: 'sharp' | 'flat' | null
  keyAccidHref: string | null
}

interface GutterRowHandle {
  staffIdx: number
  geom: StaffGeom
  iconId: InstrumentIconId
  events: StaffSignatureEvent[]
  lastEventIdx: number
  rowGroup: SVGGElement
  iconUse: SVGUseElement
  labelText: SVGTextElement
  sigGroup: SVGGElement
}

export interface StaffGutterController {
  gutterSvg: SVGSVGElement
  fadeDiv: HTMLDivElement
  rootGroup: SVGGElement
  bgRect: SVGRectElement
  dividerLine: SVGLineElement
  rows: GutterRowHandle[]
  /** Extra horizontal pixels needed beyond default when key signatures have 5–7 accidentals. */
  extraSignatureWidth: number
  /** Compact gutter width tightly fitted to the actual measured staff labels (falls back to maxWidth before measurement). */
  computePreferredWidth: (scale: number, maxWidth: number, minWidth?: number) => number
  updateLayout: (
    gutterWidth: number,
    svgHeight: number,
    scale: number,
    offsetY: number,
    layout?: Pick<FrameLayout, 'deltaY' | 'opacity' | 'visible'>
  ) => void
  /** Scale-aware placement update for dynamic directed playback and capture frames. */
  updateScaleAndPlacement: (
    scale: number,
    offsetY: number,
    svgH: number,
    layout: Pick<FrameLayout, 'deltaY' | 'opacity' | 'visible'>
  ) => void
  /** Render quiet Urtext omission indicators (`⋮ +N`) for omitted sounding staves in directed mode. */
  updateOmissions: (
    omissions: readonly OmittedStaffGap[] | undefined,
    scale: number,
    offsetY: number,
    svgH: number,
    layout: Pick<FrameLayout, 'deltaY'>
  ) => void
  updateLabels: (labels: readonly string[]) => void
  updateForTick: (tick: number) => void
}

/**
 * Standard engraved key-signature vertical positions (in staff spaces from top line = 0 to bottom line = 4;
 * half-integers represent spaces, e.g. 0.5 = top space, 2.0 = middle line, -0.5 = space above top line).
 */
const KEY_SIG_POSITIONS: Record<
  'treble' | 'bass' | 'alto' | 'tenor',
  { sharp: readonly number[]; flat: readonly number[] }
> = {
  // Treble (G2): F5, C5, G5, D5, A4, E5, B4 / Bb4, Eb5, Ab4, Db5, Gb4, Cb5, Fb4
  treble: {
    sharp: [0, 1.5, -0.5, 1, 2.5, 0.5, 2],
    flat: [2, 0.5, 2.5, 1, 3, 1.5, 3.5],
  },
  // Bass (F4): F3, C3, G3, D3, A2, E3, B2 / Bb2, Eb3, Ab2, Db3, Gb2, Cb3, Fb2
  bass: {
    sharp: [1, 2.5, 0.5, 2, 3.5, 1.5, 3],
    flat: [3, 1.5, 3.5, 2, 4, 2.5, 4.5],
  },
  // Alto (C3): F4, C4, G4, D4, A3, E4, B3 / Bb3, Eb4, Ab3, Db4, Gb3, Cb4, Fb3
  alto: {
    sharp: [0.5, 2, 0, 1.5, 3, 1, 2.5],
    flat: [2.5, 1, 3, 1.5, 3.5, 2, 4],
  },
  // Tenor (C4): F3, C4, G3, D4, A3, E4, B3 / Bb3, Eb4, Ab3, Db4, Gb3, Cb4, Fb3
  tenor: {
    sharp: [3, 1, 2.5, 0.5, 2, 0, 1.5],
    flat: [1.5, 0, 2, 0.5, 2.5, 1, 3],
  },
}

export function resolveKeySignatureStaffPositions(
  clefHref: string | null,
  clefYRel: number,
  staffHeight: number,
  accidType: 'sharp' | 'flat' | null,
  keyCount: number
): number[] {
  if (!accidType || keyCount <= 0) return []
  const count = Math.min(7, keyCount)
  let kind: 'treble' | 'bass' | 'alto' | 'tenor' = 'treble'
  if (clefHref?.includes('E062')) {
    kind = 'bass'
  } else if (clefHref?.includes('E05C')) {
    const ratio = staffHeight > 0 ? clefYRel / staffHeight : 0.5
    kind = ratio < 0.375 ? 'tenor' : 'alto'
  }
  return KEY_SIG_POSITIONS[kind][accidType].slice(0, count)
}

/** Read href / xlink:href compatibly across browsers and jsdom. */
function getSvgUseHref(el: Element): string | null {
  return el.getAttribute('href') ?? el.getAttributeNS(XLINK_NS, 'href') ?? el.getAttribute('xlink:href')
}

/** Parse Verovio's translate(x, y) and scale(sx, sy) transform string. */
function parseUseTransform(transform: string | null): {
  tx: number
  ty: number
  sx: number
  sy: number
} {
  if (!transform) return { tx: 0, ty: 0, sx: 1, sy: 1 }
  const tMatch = /translate\(\s*([+-]?[\d.eE+-]+)(?:[\s,]+([+-]?[\d.eE+-]+))?\s*\)/.exec(transform)
  const sMatch = /scale\(\s*([+-]?[\d.eE+-]+)(?:[\s,]+([+-]?[\d.eE+-]+))?\s*\)/.exec(transform)
  const tx = tMatch ? Number.parseFloat(tMatch[1]) : 0
  const ty = tMatch && tMatch[2] !== undefined ? Number.parseFloat(tMatch[2]) : 0
  const sx = sMatch ? Number.parseFloat(sMatch[1]) : 1
  const sy = sMatch ? Number.parseFloat(sMatch[2] ?? sMatch[1]) : 1
  return {
    tx: Number.isFinite(tx) ? tx : 0,
    ty: Number.isFinite(ty) ? ty : 0,
    sx: Number.isFinite(sx) && sx > 0 ? sx : 1,
    sy: Number.isFinite(sy) && sy > 0 ? sy : 1,
  }
}

/** Half the height of a 1-line staff row, in Verovio units: half a staff space (a standard staff is 720). */
const ONE_LINE_HALF_HEIGHT = 90

/**
 * Extract native horizontal staff lines from direct <path> children of a <g class="staff">.
 * Coordinates are mapped into world space via `mapPoint(x, y)`.
 * Avoids `g.staff.getBBox()` which is distorted by ledger lines, high/low notes, and stems.
 */
export function extractStaffLineSpan(
  staffEl: Element,
  mapPoint: (x: number, y: number) => { x: number; y: number }
): StaffLineSpan | null {
  const ys: number[] = []
  let minX = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY

  for (const child of Array.from(staffEl.children)) {
    if (child.tagName.toLowerCase() !== 'path') continue
    const d = child.getAttribute('d')
    if (!d) continue
    // Verovio staff lines are horizontal segments: "M2302 596 L4946 596"
    const m = /^\s*M\s*([+-]?[\d.]+)[,\s]+([+-]?[\d.]+)\s+L\s*([+-]?[\d.]+)[,\s]+([+-]?[\d.]+)\s*$/i.exec(d)
    if (!m) continue
    const x1 = Number.parseFloat(m[1])
    const y1 = Number.parseFloat(m[2])
    const x2 = Number.parseFloat(m[3])
    const y2 = Number.parseFloat(m[4])
    if (Math.abs(y1 - y2) > 2 || Math.abs(x2 - x1) < 20) continue

    const p1 = mapPoint(x1, y1)
    const p2 = mapPoint(x2, y2)
    minX = Math.min(minX, p1.x, p2.x)
    maxX = Math.max(maxX, p1.x, p2.x)
    ys.push((p1.y + p2.y) * 0.5)
  }

  if (ys.length === 0 || !Number.isFinite(minX) || !Number.isFinite(maxX)) {
    return null
  }

  ys.sort((a, b) => a - b)
  const topY = ys[0]
  const bottomY = ys[ys.length - 1]
  const rawHeight = bottomY - topY
  // A 1-line percussion staff (rawHeight 0) is a thin row one staff space tall: its noteheads
  // straddle the line, and the ink table measures anything beyond, so a stroke never costs a full staff.
  const oneLine = rawHeight <= 10
  const centerY = (topY + bottomY) * 0.5

  return {
    left: minX,
    right: maxX,
    topY: oneLine ? centerY - ONE_LINE_HALF_HEIGHT : topY,
    bottomY: oneLine ? centerY + ONE_LINE_HALF_HEIGHT : bottomY,
    centerY,
    height: oneLine ? 2 * ONE_LINE_HALF_HEIGHT : rawHeight,
    lineCount: ys.length,
  }
}

/**
 * Inspect a Verovio <g class="keySig"> element to classify active key signature accidentals.
 * Explicitly distinguishes cancellation to 0 accidentals (e.g. only #E261 naturals or empty keySig)
 * from an absent keySig declaration.
 */
export function parseKeySigElement(keySigEl: Element): {
  keyCount: number
  keyAccidType: 'sharp' | 'flat' | null
  keyAccidHref: string | null
} {
  let sharpCount = 0
  let flatCount = 0
  let sharpHref: string | null = null
  let flatHref: string | null = null

  const uses = Array.from(keySigEl.querySelectorAll('g.keyAccid use, use'))
  const seen = new Set<Element>()
  for (const useEl of uses) {
    if (seen.has(useEl)) continue
    seen.add(useEl)
    const href = getSvgUseHref(useEl)
    if (!href) continue
    // SMuFL codes: E262 sharp, E263 double-sharp, E260 flat, E264 double-flat, E261 natural (ignored)
    if (href.includes('E262') || href.includes('E263')) {
      sharpCount++
      if (!sharpHref) sharpHref = href
    } else if (href.includes('E260') || href.includes('E264')) {
      flatCount++
      if (!flatHref) flatHref = href
    }
  }

  if (sharpCount > 0 && sharpCount >= flatCount) {
    return { keyCount: sharpCount, keyAccidType: 'sharp', keyAccidHref: sharpHref }
  }
  if (flatCount > 0) {
    return { keyCount: flatCount, keyAccidType: 'flat', keyAccidHref: flatHref }
  }
  // Explicit cancellation to C major / A minor (0 accidentals)
  return { keyCount: 0, keyAccidType: null, keyAccidHref: null }
}

/**
 * Build per-staff timelines of active clef & key-signature states across all measures in the continuous system.
 */
export function extractStaffSignatureTimelines(
  measureEls: readonly Element[],
  canonicalMeasureNums: readonly number[],
  staffGeoms: readonly StaffGeom[],
  meter: MeterSpec,
  mapPointForEl: (el: Element, x: number, y: number) => { x: number; y: number }
): StaffSignatureEvent[][] {
  const numStaves = staffGeoms.length
  const timelines: StaffSignatureEvent[][] = Array.from({ length: numStaves }, () => [])

  const running = staffGeoms.map(() => ({
    clefHref: null as string | null,
    clefYRel: 540,
    clefScale: 0.72,
    keyCount: 0,
    keyAccidType: null as 'sharp' | 'flat' | null,
    keyAccidHref: null as string | null,
  }))

  measureEls.forEach((mEl, idx) => {
    const mNum = canonicalMeasureNums[idx]
    if (mNum === undefined) return
    const barStart = barBeatToTick(mNum, 1, meter)
    const barEnd = measureEndTick(mNum, meter)
    const staffEls = Array.from(mEl.querySelectorAll(':scope > g.staff'))

    for (let s = 0; s < Math.min(numStaves, staffEls.length); s++) {
      const staffEl = staffEls[s]
      const sg = staffGeoms[s]
      const state = running[s]

      // Distinguish leading (pre-first-layer/note) vs mid-bar clef/key changes
      const firstLayer = staffEl.querySelector(':scope > g.layer')
      const clefs = Array.from(staffEl.querySelectorAll('g.clef'))
      const keySigs = Array.from(staffEl.querySelectorAll('g.keySig'))

      let openingChanged = false
      let midBarClef: { href: string; yRel: number; scale: number } | null = null

      for (const clefEl of clefs) {
        const useEl = clefEl.querySelector('use')
        if (!useEl) continue
        const href = getSvgUseHref(useEl)
        if (!href) continue
        const tf = parseUseTransform(useEl.getAttribute('transform'))
        const worldPt = mapPointForEl(clefEl, tf.tx, tf.ty)
        const yRel = worldPt.y - sg.topY

        const isInsideLayer = Boolean(firstLayer && firstLayer.contains(clefEl))
        if (isInsideLayer && idx > 0) {
          midBarClef = { href, yRel, scale: tf.sx }
        } else {
          if (state.clefHref !== href || Math.abs(state.clefYRel - yRel) > 1) {
            state.clefHref = href
            state.clefYRel = yRel
            state.clefScale = tf.sx
            openingChanged = true
          }
        }
      }

      for (const ksEl of keySigs) {
        const parsed = parseKeySigElement(ksEl)
        if (
          state.keyCount !== parsed.keyCount ||
          state.keyAccidType !== parsed.keyAccidType ||
          state.keyAccidHref !== parsed.keyAccidHref
        ) {
          state.keyCount = parsed.keyCount
          state.keyAccidType = parsed.keyAccidType
          state.keyAccidHref = parsed.keyAccidHref
          openingChanged = true
        }
      }

      if (openingChanged || timelines[s].length === 0) {
        pushSignatureEvent(timelines[s], {
          tick: barStart,
          mNum,
          ...state,
        })
      }

      if (midBarClef) {
        if (
          state.clefHref !== midBarClef.href ||
          Math.abs(state.clefYRel - midBarClef.yRel) > 1
        ) {
          state.clefHref = midBarClef.href
          state.clefYRel = midBarClef.yRel
          state.clefScale = midBarClef.scale
          const midTick = Math.max(barStart + 1, Math.floor((barStart + barEnd) * 0.5))
          pushSignatureEvent(timelines[s], {
            tick: midTick,
            mNum,
            ...state,
          })
        }
      }
    }
  })

  return timelines
}

function pushSignatureEvent(list: StaffSignatureEvent[], ev: StaffSignatureEvent): void {
  const prev = list[list.length - 1]
  if (prev && prev.tick === ev.tick) {
    list[list.length - 1] = ev
  } else {
    list.push(ev)
  }
}

const CLEF_SMUFL_CODE: Record<string, string> = {
  G: 'E050',
  F: 'E062',
  C: 'E05C',
  percussion: 'E069',
  TAB: 'E06D',
}

const CLEF_DEFAULT_LINE: Record<string, number> = {
  G: 2,
  F: 4,
  C: 3,
  percussion: 3,
  TAB: 3,
}

function findDefGlyphHref(defsEl: Element | null, smuflCode: string): string | null {
  if (!defsEl) return `#${smuflCode}`
  const match = defsEl.querySelector(`g[id^="${smuflCode}-"], g[id="${smuflCode}"]`)
  if (match) {
    const id = match.getAttribute('id')
    if (id) return `#${id}`
  }
  return null
}

/**
 * Authoritative chronological clef & key-signature timeline extracted directly from MusicXML
 * <attributes> in exact cursor order (tracking divisions, note durations, chords, backup, forward).
 *
 * Handles:
 * - Opening clefs/keys and courtesy/bar-start clef changes (immune to Verovio placing bar-2 clefs
 *   at the end of bar-1's SVG <g class="layer">).
 * - Multiple mid-bar clef or key changes at their exact canonical ticks.
 * - Explicit key-signature cancellation back to C major / A minor (<fifths>0</fifths>).
 * - Multi-staff parts with numbered or unnumbered <key> / <clef> elements.
 */
export function extractSignatureTimelinesFromMusicXml(
  musicXml: string,
  staffGeoms: readonly StaffGeom[],
  meter: MeterSpec,
  defsEl: Element | null
): StaffSignatureEvent[][] | null {
  if (staffGeoms.length === 0) return null
  try {
    const parser = new DOMParser()
    const doc = parser.parseFromString(musicXml, 'application/xml')
    const partEls = Array.from(doc.querySelectorAll('score-partwise > part, part'))
    if (partEls.length === 0) return null

    const numStaves = staffGeoms.length
    const timelines: StaffSignatureEvent[][] = Array.from({ length: numStaves }, () => [])
    const hasPickup = hasPickupMeasure(meter)

    const sharpHref = findDefGlyphHref(defsEl, 'E262')
    const flatHref = findDefGlyphHref(defsEl, 'E260')

    let globalStaffOffset = 0
    for (const partEl of partEls) {
      if (globalStaffOffset >= numStaves) break
      const stavesText = partEl.querySelector('attributes > staves')?.textContent
      const parsedStaves = stavesText ? Number.parseInt(stavesText, 10) : 1
      const partStaves = Math.min(
        numStaves - globalStaffOffset,
        Number.isFinite(parsedStaves) && parsedStaves > 0 ? Math.min(16, parsedStaves) : 1
      )

      const states = Array.from({ length: partStaves }, () => ({
        clefHref: null as string | null,
        clefYRel: 540,
        clefScale: 0.72,
        keyCount: 0,
        keyAccidType: null as 'sharp' | 'flat' | null,
        keyAccidHref: null as string | null,
      }))

      let divisions = 1
      const measureEls = Array.from(partEl.querySelectorAll(':scope > measure'))

      measureEls.forEach((mEl, seqIdx) => {
        const mNum = hasPickup ? seqIdx : seqIdx + 1
        const barStart = barBeatToTick(mNum, 1, meter)
        const barEnd = measureEndTick(mNum, meter)
        let cursorDiv = 0
        let prevNoteDiv = 0

        for (const child of Array.from(mEl.children)) {
          const tag = child.tagName.toLowerCase()
          if (tag === 'attributes') {
            const divText = child.querySelector(':scope > divisions')?.textContent
            if (divText) {
              const d = Number.parseFloat(divText)
              if (Number.isFinite(d) && d > 0) divisions = d
            }

            const tick = Math.max(
              barStart,
              Math.min(
                barEnd,
                barStart + Math.round((cursorDiv / Math.max(1e-6, divisions)) * TICKS_PER_QUARTER)
              )
            )

            const changedStaves = new Set<number>()

            // Apply <key> elements (unnumbered applies to all staves of this part)
            for (const keyEl of Array.from(child.querySelectorAll(':scope > key'))) {
              const fifthsText = keyEl.querySelector('fifths')?.textContent
              if (fifthsText === null || fifthsText === undefined) continue
              const fifths = Number.parseInt(fifthsText, 10)
              if (!Number.isFinite(fifths)) continue

              const numAttr = keyEl.getAttribute('number')
              const targetLocalStaves = numAttr
                ? [Math.max(0, Math.min(partStaves - 1, (Number.parseInt(numAttr, 10) || 1) - 1))]
                : Array.from({ length: partStaves }, (_, i) => i)

              for (const ls of targetLocalStaves) {
                const st = states[ls]
                const nextCount = Math.abs(fifths)
                const nextType: 'sharp' | 'flat' | null =
                  fifths > 0 ? 'sharp' : fifths < 0 ? 'flat' : null
                const nextHref =
                  nextType === 'sharp' ? sharpHref : nextType === 'flat' ? flatHref : null
                if (
                  st.keyCount !== nextCount ||
                  st.keyAccidType !== nextType ||
                  st.keyAccidHref !== nextHref
                ) {
                  st.keyCount = nextCount
                  st.keyAccidType = nextType
                  st.keyAccidHref = nextHref
                  changedStaves.add(ls)
                }
              }
            }

            // Apply <clef> elements
            for (const clefEl of Array.from(child.querySelectorAll(':scope > clef'))) {
              const sign = clefEl.querySelector('sign')?.textContent?.trim() ?? ''
              if (!sign) continue
              const smufl = CLEF_SMUFL_CODE[sign] ?? 'E050'
              const href = findDefGlyphHref(defsEl, smufl)
              const lineText = clefEl.querySelector('line')?.textContent
              const line = lineText
                ? Number.parseInt(lineText, 10) || (CLEF_DEFAULT_LINE[sign] ?? 2)
                : (CLEF_DEFAULT_LINE[sign] ?? 2)

              const numAttr = clefEl.getAttribute('number')
              const ls = Math.max(
                0,
                Math.min(partStaves - 1, (numAttr ? Number.parseInt(numAttr, 10) || 1 : 1) - 1)
              )
              const gs = globalStaffOffset + ls
              const sg = staffGeoms[gs]
              const lineStep = sg && sg.height > 0 ? sg.height / 4 : 180
              const yRel = (5 - line) * lineStep

              const st = states[ls]
              if (st.clefHref !== href || Math.abs(st.clefYRel - yRel) > 1) {
                st.clefHref = href
                st.clefYRel = yRel
                st.clefScale = 0.72
                changedStaves.add(ls)
              }
            }

            for (const ls of changedStaves) {
              const gs = globalStaffOffset + ls
              pushSignatureEvent(timelines[gs], {
                tick,
                mNum,
                ...states[ls],
              })
            }
          } else if (tag === 'note') {
            if (child.querySelector(':scope > grace')) continue
            const isChord = Boolean(child.querySelector(':scope > chord'))
            const durText = child.querySelector(':scope > duration')?.textContent
            const dur = durText ? Number.parseFloat(durText) : 0
            if (Number.isFinite(dur) && dur > 0) {
              if (!isChord) {
                prevNoteDiv = cursorDiv
                cursorDiv += dur
              } else {
                // Chord note shares onset with prevNoteDiv; keep cursorDiv unchanged
                void prevNoteDiv
              }
            }
          } else if (tag === 'backup') {
            const durText = child.querySelector(':scope > duration')?.textContent
            const dur = durText ? Number.parseFloat(durText) : 0
            if (Number.isFinite(dur) && dur > 0) {
              cursorDiv = Math.max(0, cursorDiv - dur)
            }
          } else if (tag === 'forward') {
            const durText = child.querySelector(':scope > duration')?.textContent
            const dur = durText ? Number.parseFloat(durText) : 0
            if (Number.isFinite(dur) && dur > 0) {
              cursorDiv += dur
            }
          }
        }

        // Guarantee every staff has an initial snapshot at opening measure
        if (seqIdx === 0) {
          for (let ls = 0; ls < partStaves; ls++) {
            const gs = globalStaffOffset + ls
            if (timelines[gs].length === 0) {
              pushSignatureEvent(timelines[gs], {
                tick: barStart,
                mNum,
                ...states[ls],
              })
            }
          }
        }
      })

      globalStaffOffset += partStaves
    }

    return timelines
  } catch {
    return null
  }
}

/**
 * Resolve staff display names in exact top-to-bottom staff order.
 * Prefers authoritative MusicXML `<part-list>` labels (`fallbackLabels`) when their count matches
 * `staffCount` because Verovio emits `<g class="label">` for bracketed/braced `<grpSym>` groups
 * out of visual Y order in `g.system`. Falls back to Y-sorted Verovio labels when needed.
 */
export function resolveStaffLabels(
  systemEl: Element | null,
  staffCount: number,
  fallbackLabels: readonly string[]
): string[] {
  const verovioItems: Array<{ text: string; y: number; domOrder: number }> = []
  if (systemEl) {
    let order = 0
    for (const child of Array.from(systemEl.children)) {
      if (child.classList.contains('label')) {
        const txt = child.textContent?.replace(/\s+/g, ' ').trim() ?? ''
        if (txt) {
          const textEl = child.querySelector('text')
          const rawY = Number.parseFloat(textEl?.getAttribute('y') ?? '')
          verovioItems.push({
            text: txt,
            y: Number.isFinite(rawY) ? rawY : order * 10000,
            domOrder: order,
          })
          order++
        }
      }
    }
  }
  verovioItems.sort((a, b) => a.y - b.y || a.domOrder - b.domOrder)
  const verovioLabels = verovioItems.map((it) => it.text)

  const hasExactFallback = fallbackLabels.length === staffCount && fallbackLabels.every(Boolean)
  const out: string[] = []
  for (let i = 0; i < staffCount; i++) {
    if (hasExactFallback) {
      out.push(fallbackLabels[i])
    } else if (verovioLabels.length === staffCount && verovioLabels[i]) {
      out.push(verovioLabels[i])
    } else if (fallbackLabels[i]) {
      out.push(fallbackLabels[i])
    } else if (verovioLabels[i]) {
      out.push(verovioLabels[i])
    } else {
      out.push(`Staff ${i + 1}`)
    }
  }
  return out
}

/**
 * Create the isolated static pinned left staff gutter (<svg class="fm-gutter-svg"> + CSS gradient fade)
 * inside `.fm-score-stage`. Clones only referenced SMuFL clef/accidental <defs> symbols with a unique
 * prefix so the gutter sits in its own paint surface completely decoupled from score scrolling.
 */
export function createStaffGutterController(
  stageEl: HTMLElement,
  srcDefsEl: Element | null,
  instanceId: string,
  staffGeoms: readonly StaffGeom[],
  timelines: readonly StaffSignatureEvent[][],
  initialDisplayLabels?: readonly string[]
): StaffGutterController {
  const gutterSvg = document.createElementNS(SVG_NS, 'svg')
  gutterSvg.setAttribute('class', 'fm-gutter-svg')
  gutterSvg.setAttribute('width', '157')
  gutterSvg.setAttribute('height', '480')
  gutterSvg.setAttribute('viewBox', '0 0 157 480')

  const gutterDefs = document.createElementNS(SVG_NS, 'defs')
  gutterSvg.appendChild(gutterDefs)

  // Clone only the ~6-8 SMuFL clef/accidental symbols referenced by timelines (recursing nested <use>)
  const idPrefix = `fm-g-${instanceId}-`
  const hrefRemap = new Map<string, string>()

  const findSrcById = (id: string): Element | null => {
    if (!srcDefsEl || !id) return null
    for (const el of Array.from(srcDefsEl.querySelectorAll('[id]'))) {
      if (el.getAttribute('id') === id) return el
    }
    return null
  }

  const cloneSymbolByHref = (rawHref: string | null): void => {
    if (!rawHref || !rawHref.startsWith('#') || hrefRemap.has(rawHref)) return
    const srcId = rawHref.slice(1)
    const srcEl = findSrcById(srcId)
    if (!srcEl) return

    const newId = `${idPrefix}${srcId}`
    hrefRemap.set(rawHref, `#${newId}`)

    const cloned = srcEl.cloneNode(true) as Element
    cloned.setAttribute('id', newId)

    // Recursively clone & rewrite any nested <use href="#..."> or descendant ids
    const nestedUses = Array.from(cloned.querySelectorAll('use'))
    for (const u of nestedUses) {
      const ref = getSvgUseHref(u)
      if (ref && ref.startsWith('#')) {
        cloneSymbolByHref(ref)
        const mapped = hrefRemap.get(ref)
        if (mapped) {
          u.setAttribute('href', mapped)
          u.setAttributeNS(XLINK_NS, 'xlink:href', mapped)
        }
      }
    }
    for (const desc of Array.from(cloned.querySelectorAll('[id]'))) {
      const did = desc.getAttribute('id')
      if (did && !did.startsWith(idPrefix)) {
        desc.setAttribute('id', `${idPrefix}${did}`)
      }
    }

    gutterDefs.appendChild(cloned)
  }

  for (const list of timelines) {
    for (const ev of list) {
      cloneSymbolByHref(ev.clefHref)
      cloneSymbolByHref(ev.keyAccidHref)
    }
  }

  const remapHref = (rawHref: string | null): string | null => {
    if (!rawHref) return null
    return hrefRemap.get(rawHref) ?? rawHref
  }

  // Register only the instrument icon <symbol>s referenced by this score's staves
  const iconSymbolHrefs = new Map<InstrumentIconId, string>()
  const registerInstrumentIcon = (iconId: InstrumentIconId): string => {
    const existing = iconSymbolHrefs.get(iconId)
    if (existing) return existing

    const symId = `${idPrefix}inst-${iconId}`
    const href = `#${symId}`
    iconSymbolHrefs.set(iconId, href)

    const rawSvg = INSTRUMENT_ICON_SVG[iconId]
    if (!rawSvg) return href

    try {
      const parsed = new DOMParser().parseFromString(rawSvg, 'image/svg+xml')
      const srcSvg = parsed.documentElement
      if (srcSvg && srcSvg.tagName.toLowerCase() === 'svg') {
        const symbol = document.createElementNS(SVG_NS, 'symbol')
        symbol.setAttribute('id', symId)
        symbol.setAttribute('viewBox', srcSvg.getAttribute('viewBox') ?? '0 0 24 24')
        for (const attr of [
          'fill',
          'stroke',
          'stroke-width',
          'stroke-linecap',
          'stroke-linejoin',
        ]) {
          const val = srcSvg.getAttribute(attr)
          if (val !== null) symbol.setAttribute(attr, val)
        }
        for (const child of Array.from(srcSvg.children)) {
          symbol.appendChild(document.importNode(child, true))
        }
        gutterDefs.appendChild(symbol)
      }
    } catch {
      // Graceful fallback if SVG parsing fails in a constrained environment
    }
    return href
  }

  const rootGroup = document.createElementNS(SVG_NS, 'g')
  rootGroup.setAttribute('class', 'fm-staff-gutter')
  rootGroup.setAttribute('pointer-events', 'none')

  const bgRect = document.createElementNS(SVG_NS, 'rect')
  bgRect.setAttribute('x', '0')
  bgRect.setAttribute('y', '0')
  bgRect.setAttribute('fill', 'var(--fm-paper)')
  bgRect.style.stroke = 'none'
  rootGroup.appendChild(bgRect)

  const dividerLine = document.createElementNS(SVG_NS, 'line')
  dividerLine.setAttribute('y1', '0')
  dividerLine.setAttribute('stroke', 'none')
  dividerLine.setAttribute('stroke-width', '0')
  rootGroup.appendChild(dividerLine)

  const rows: GutterRowHandle[] = staffGeoms.map((geom, idx) => {
    const rowGroup = document.createElementNS(SVG_NS, 'g')
    rowGroup.setAttribute('data-gutter-staff', String(idx))

    const visual = resolveStaffVisual(geom.label)
    const iconHref = registerInstrumentIcon(visual.iconId)
    const iconUse = document.createElementNS(SVG_NS, 'use')
    iconUse.setAttribute('class', 'fm-gutter-icon')
    iconUse.setAttribute('data-instrument-icon', visual.iconId)
    iconUse.setAttribute('href', iconHref)
    iconUse.setAttributeNS(XLINK_NS, 'xlink:href', iconHref)
    iconUse.setAttribute('width', '20')
    iconUse.setAttribute('height', '20')
    iconUse.setAttribute('opacity', '0.88')
    iconUse.style.color = visual.color
    rowGroup.appendChild(iconUse)

    const labelText = document.createElementNS(SVG_NS, 'text')
    labelText.setAttribute('text-anchor', 'end')
    labelText.setAttribute('fill', 'var(--fm-ink-secondary)')
    labelText.setAttribute('font-family', 'var(--fm-font-serif)')
    labelText.style.stroke = 'none'
    labelText.textContent = initialDisplayLabels?.[idx] ?? geom.label
    rowGroup.appendChild(labelText)

    const sigGroup = document.createElementNS(SVG_NS, 'g')
    rowGroup.appendChild(sigGroup)

    rootGroup.appendChild(rowGroup)
    return {
      staffIdx: idx,
      geom,
      iconId: visual.iconId,
      events: timelines[idx] ?? [],
      lastEventIdx: -2,
      rowGroup,
      iconUse,
      labelText,
      sigGroup,
    }
  })

  const omissionsGroup = document.createElementNS(SVG_NS, 'g')
  omissionsGroup.setAttribute('class', 'fm-gutter-omissions')
  rootGroup.appendChild(omissionsGroup)

  gutterSvg.appendChild(rootGroup)
  stageEl.appendChild(gutterSvg)

  const fadeDiv = document.createElement('div')
  fadeDiv.className = 'fm-gutter-fade'
  fadeDiv.setAttribute('aria-hidden', 'true')
  stageEl.appendChild(fadeDiv)

  const maxKeyCount = Math.min(
    7,
    timelines.reduce(
      (max, list) => list.reduce((m, ev) => Math.max(m, ev.keyCount), max),
      0
    )
  )
  const sigColWidth = Math.max(30, Math.ceil(25 + maxKeyCount * 6.8 + 6))
  const extraSignatureWidth = Math.max(0, sigColWidth - 54)

  let curGutterW = 192 + extraSignatureWidth
  let curScale = 0.055
  let showSignatures = true
  let showIcons = true

  /** Cached em-width (`computedTextLength / REF_FONT_SIZE`) per row; invalidated only on label change. */
  const LABEL_REF_FONT_SIZE = 12
  const SIG_REF_MINI_H = 20
  const rowEmWidth = new Float64Array(rows.length).fill(Number.NaN)
  /** Em-width of the wider line when the label is wrapped onto two lines (= rowEmWidth if it cannot wrap). */
  const rowWrapEmWidth = new Float64Array(rows.length).fill(Number.NaN)
  const rowLabel = rows.map((row) => row.labelText.textContent ?? '')
  const rowWrapped = new Uint8Array(rows.length)
  const rowSigRenderedEvent: Array<StaffSignatureEvent | null> = new Array(rows.length).fill(null)
  const rowSigBuilt = new Uint8Array(rows.length)

  // Gutter glyphs follow the staff they label: the mini-staff matches it line for line, and the
  // icon and label scale with it (the label keeps a readable floor in fit-all overviews).
  const fiveLineHeights = staffGeoms.filter((g) => g.lineCount >= 5).map((g) => g.height).sort((a, b) => a - b)
  const fiveLineH = fiveLineHeights.length ? fiveLineHeights[fiveLineHeights.length >> 1] : 720
  const staffPxOf = (row: GutterRowHandle, scale: number) =>
    (row.geom.lineCount >= 5 ? row.geom.height : fiveLineH) * scale
  const iconSizeFor = (staffPx: number) => Math.max(12, staffPx * 0.6)
  const labelFontFor = (staffPx: number) => Math.max(9, staffPx * 0.5)
  const computeSigScale = (row: GutterRowHandle, scale: number): number =>
    staffPxOf(row, scale) / SIG_REF_MINI_H

  /** Where a long label wraps: before its transposition ("Horn 1–4 | in F (1)"), else at the space nearest the middle. */
  const wrapBreakOf = (txt: string): number => {
    const inIdx = txt.indexOf(' in ')
    if (inIdx > 0) return inIdx
    let best = -1
    for (let i = txt.indexOf(' '); i >= 0; i = txt.indexOf(' ', i + 1)) {
      if (best < 0 || Math.abs(i - txt.length / 2) < Math.abs(best - txt.length / 2)) best = i
    }
    return best
  }

  const setLabelLines = (row: GutterRowHandle, wrap: boolean) => {
    const i = row.staffIdx
    if (rowWrapped[i] === (wrap ? 1 : 0)) return
    rowWrapped[i] = wrap ? 1 : 0
    const txt = rowLabel[i]
    if (!wrap) {
      row.labelText.textContent = txt
      return
    }
    const brk = wrapBreakOf(txt)
    row.labelText.textContent = ''
    for (const line of [txt.slice(0, brk), txt.slice(brk + 1)]) {
      const tspan = document.createElementNS(SVG_NS, 'tspan')
      tspan.textContent = line
      row.labelText.appendChild(tspan)
    }
  }

  const measureRowEmWidth = (row: GutterRowHandle): number => {
    const cached = rowEmWidth[row.staffIdx]
    if (Number.isFinite(cached)) return cached
    // Never cache 0 while a row is hidden (display:none returns 0 in real browsers); retry on reveal.
    if (row.rowGroup.style.display === 'none') return 0
    const txt = rowLabel[row.staffIdx]
    if (!txt.trim()) return 0
    try {
      setLabelLines(row, false)
      row.labelText.setAttribute('font-size', String(LABEL_REF_FONT_SIZE))
      const textW = row.labelText.getComputedTextLength()
      if (Number.isFinite(textW) && textW > 0) {
        const em = textW / LABEL_REF_FONT_SIZE
        const brk = wrapBreakOf(txt)
        rowEmWidth[row.staffIdx] = em
        rowWrapEmWidth[row.staffIdx] =
          brk < 0
            ? em
            : Math.max(
                row.labelText.getSubStringLength(0, brk),
                row.labelText.getSubStringLength(brk + 1, txt.length - brk - 1)
              ) / LABEL_REF_FONT_SIZE
        return em
      }
      return 0
    } catch {
      // jsdom does not implement getComputedTextLength
      rowEmWidth[row.staffIdx] = 0
      return 0
    }
  }

  const ICON_MIN_LEFT_X = 12
  const ICON_TO_LABEL_GAP = 10
  let curIconColLeftX = ICON_MIN_LEFT_X

  // Each label takes its staff-relative size. One that does not fit wraps onto two lines (once the
  // staff is tall enough to hold them) and shrinks only as far as it must, never below 9 px.
  const fitLabel = (row: GutterRowHandle, scale: number) => {
    const staffPx = staffPxOf(row, scale)
    const iconSize = iconSizeFor(staffPx)
    // Account for scaled signature width so enlarged mini-staves/clefs NEVER overlap instrument labels
    const scaledSigW = showSignatures ? sigColWidth * computeSigScale(row, scale) : 0
    const rightX = showSignatures ? curGutterW - 4 - scaledSigW - 6 : curGutterW - 10
    const maxW = Math.max(36, rightX - (ICON_MIN_LEFT_X + iconSize + 7))
    const em = rowEmWidth[row.staffIdx]
    const target = labelFontFor(staffPx)
    if (!(em * target > maxW)) return { rightX, font: target, wrap: false, width: em * target }
    const wrap = target > 9 && rowWrapEmWidth[row.staffIdx] < em
    const lineEm = wrap ? rowWrapEmWidth[row.staffIdx] : em
    const font = Math.max(9, Math.min(target, maxW / lineEm))
    return { rightX, font, wrap, width: lineEm * font }
  }

  const computeIconColumnLeftX = (scale: number): number => {
    if (!showIcons) return ICON_MIN_LEFT_X
    let minCandidate = Number.POSITIVE_INFINITY
    for (let i = 0; i < rows.length; i++) {
      const em = rowEmWidth[i]
      if (!Number.isFinite(em) || em <= 0) continue
      const row = rows[i]
      const fit = fitLabel(row, scale)
      const candidate = fit.rightX - fit.width - ICON_TO_LABEL_GAP - iconSizeFor(staffPxOf(row, scale))
      if (candidate < minCandidate) minCandidate = candidate
    }
    if (!Number.isFinite(minCandidate)) return ICON_MIN_LEFT_X
    return Math.max(ICON_MIN_LEFT_X, Math.floor(minCandidate))
  }

  const fitRowIconAndLabel = (row: GutterRowHandle, scale: number, iconLeftX = curIconColLeftX) => {
    const staffPx = staffPxOf(row, scale)
    const iconSize = iconSizeFor(staffPx)

    if (showIcons) {
      row.iconUse.style.display = ''
      row.iconUse.setAttribute('x', String(iconLeftX))
      row.iconUse.setAttribute('y', (-iconSize * 0.5).toFixed(1))
      row.iconUse.setAttribute('width', iconSize.toFixed(1))
      row.iconUse.setAttribute('height', iconSize.toFixed(1))
    } else {
      row.iconUse.style.display = 'none'
    }

    measureRowEmWidth(row)
    const { rightX, font, wrap } = fitLabel(row, scale)
    setLabelLines(row, wrap)
    row.labelText.setAttribute('x', rightX.toFixed(1))
    row.labelText.setAttribute('font-size', font.toFixed(1))
    const baseline = font * 0.34
    if (!wrap) {
      row.labelText.setAttribute('y', baseline.toFixed(1))
      return
    }
    // Two lines centred on the staff, 1.1 em apart.
    const [first, second] = row.labelText.children
    first.setAttribute('x', rightX.toFixed(1))
    first.setAttribute('y', (baseline - font * 0.55).toFixed(1))
    second.setAttribute('x', rightX.toFixed(1))
    second.setAttribute('y', (baseline + font * 0.55).toFixed(1))
  }

  const applyRowSignatureTransform = (row: GutterRowHandle, scale: number) => {
    if (!showSignatures) {
      row.sigGroup.style.display = 'none'
      return
    }
    row.sigGroup.style.display = ''
    const sigScale = computeSigScale(row, scale)
    const anchorRightX = curGutterW - 4
    row.sigGroup.setAttribute(
      'transform',
      `translate(${anchorRightX.toFixed(1)}, 0) scale(${sigScale.toFixed(4)})`
    )
  }

  const renderRowSignature = (
    row: GutterRowHandle,
    ev: StaffSignatureEvent | null,
    scale: number
  ) => {
    if (!showSignatures || !ev) {
      if (rowSigBuilt[row.staffIdx]) {
        row.sigGroup.replaceChildren()
        rowSigBuilt[row.staffIdx] = 0
        rowSigRenderedEvent[row.staffIdx] = null
      }
      applyRowSignatureTransform(row, scale)
      return
    }

    // Build signature glyph DOM ONCE per signature event at canonical reference height SIG_REF_MINI_H,
    // anchored right-aligned at local x = 0 so scale changes only mutate one SVG transform attribute.
    if (!rowSigBuilt[row.staffIdx] || rowSigRenderedEvent[row.staffIdx] !== ev) {
      row.sigGroup.replaceChildren()
      rowSigRenderedEvent[row.staffIdx] = ev
      rowSigBuilt[row.staffIdx] = 1

      const miniH = SIG_REF_MINI_H
      const lineStep = miniH / 4
      const clefColLeft = -sigColWidth

      // 5 faint hairline mini-staff lines spanning continuously across clef + authentic key accidentals
      const lines = row.geom.lineCount >= 5 ? 5 : Math.max(1, row.geom.lineCount)
      for (let k = 0; k < lines; k++) {
        const ly = lines === 1 ? 0 : -miniH * 0.5 + k * lineStep
        const line = document.createElementNS(SVG_NS, 'line')
        line.setAttribute('x1', String(clefColLeft))
        line.setAttribute('x2', '0')
        line.setAttribute('y1', ly.toFixed(1))
        line.setAttribute('y2', ly.toFixed(1))
        line.setAttribute('stroke', 'var(--fm-hairline-strong)')
        line.setAttribute('stroke-width', '0.75')
        row.sigGroup.appendChild(line)
      }

      // Native cloned Verovio clef glyph positioned proportionally on the mini-staff
      const clefHref = remapHref(ev.clefHref)
      if (clefHref) {
        const relRatio = row.geom.height > 0 ? ev.clefYRel / row.geom.height : 0.75
        const glyphY = -miniH * 0.5 + relRatio * miniH
        const miniScale = (miniH / (row.geom.lineCount >= 5 ? Math.max(1, row.geom.height) : fiveLineH)) * ev.clefScale
        const use = document.createElementNS(SVG_NS, 'use')
        use.setAttribute('href', clefHref)
        use.setAttributeNS(XLINK_NS, 'xlink:href', clefHref)
        use.setAttribute(
          'transform',
          `translate(${(clefColLeft + 3).toFixed(1)}, ${glyphY.toFixed(1)}) scale(${miniScale.toFixed(5)})`
        )
        use.setAttribute('fill', 'var(--fm-ink-secondary)')
        use.style.stroke = 'none'
        row.sigGroup.appendChild(use)
      }

      // Authentic engraved key signature accidentals placed on exact clef-aware staff lines & spaces
      const accidHref = remapHref(ev.keyAccidHref)
      if (lines >= 5 && ev.keyCount > 0 && accidHref) {
        const positions = resolveKeySignatureStaffPositions(
          ev.clefHref,
          ev.clefYRel,
          row.geom.height,
          ev.keyAccidType,
          ev.keyCount
        )
        const accScale = (miniH / Math.max(1, row.geom.height)) * 0.72
        const clefLeadAdvance = Math.max(18, Math.round(miniH * 0.92))
        const accStartX = clefColLeft + 3 + clefLeadAdvance
        const accStep = Math.max(5.5, Math.min(6.8, miniH * 0.3))

        positions.forEach((pos, idx) => {
          const ax = accStartX + idx * accStep
          const ay = -miniH * 0.5 + pos * lineStep
          const accUse = document.createElementNS(SVG_NS, 'use')
          accUse.setAttribute('class', 'fm-gutter-key-accid')
          accUse.setAttribute('href', accidHref)
          accUse.setAttributeNS(XLINK_NS, 'xlink:href', accidHref)
          accUse.setAttribute(
            'transform',
            `translate(${ax.toFixed(1)}, ${ay.toFixed(1)}) scale(${accScale.toFixed(5)})`
          )
          accUse.setAttribute('fill', 'var(--fm-ink-secondary)')
          accUse.style.stroke = 'none'
          row.sigGroup.appendChild(accUse)
        })
      }
    }

    applyRowSignatureTransform(row, scale)
  }

  let curSvgH = 480
  const rowFittedScale = new Float64Array(rows.length).fill(Number.NaN)
  let allRowsFittedAtCurScale = false

  const getActiveEventForRow = (row: GutterRowHandle): StaffSignatureEvent | null =>
    row.lastEventIdx >= 0 && row.lastEventIdx < row.events.length
      ? row.events[row.lastEventIdx]
      : row.events[0] ?? null

  const syncScaleMetricsIfNeeded = (nextScale: number) => {
    if (!Number.isFinite(nextScale) || nextScale <= 0) return
    if (nextScale === curScale && allRowsFittedAtCurScale) return
    if (nextScale !== curScale) {
      curScale = nextScale
      allRowsFittedAtCurScale = false
    }

    // Cached em-width & geometric signature transforms make continuous per-frame updates O(S)
    // with zero synchronous DOM text reads or node allocations in both interactive and capture modes.
    const nextIconColLeftX = computeIconColumnLeftX(nextScale)
    const iconColChanged = nextIconColLeftX !== curIconColLeftX
    curIconColLeftX = nextIconColLeftX

    let hasUnfittedHidden = false
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]
      if (row.rowGroup.style.display === 'none') {
        if (rowFittedScale[i] !== nextScale || !Number.isFinite(rowEmWidth[i])) {
          hasUnfittedHidden = true
        }
        continue
      }
      if (!iconColChanged && rowFittedScale[i] === nextScale && Number.isFinite(rowEmWidth[i])) {
        continue
      }
      fitRowIconAndLabel(row, nextScale, curIconColLeftX)
      renderRowSignature(row, getActiveEventForRow(row), nextScale)
      rowFittedScale[i] = nextScale
    }
    if (!hasUnfittedHidden) {
      allRowsFittedAtCurScale = true
    }
  }

  const applyRowPlacement = (
    scale: number,
    offsetY: number,
    layout?: Pick<FrameLayout, 'deltaY' | 'opacity' | 'visible'>
  ) => {
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]
      const vis = layout ? layout.visible[i] > 0 : true
      const op = layout ? (layout.opacity[i] ?? 1) : 1
      if (!vis || op <= 0.002) {
        if (row.rowGroup.style.display !== 'none') row.rowGroup.style.display = 'none'
        continue
      }
      if (row.rowGroup.style.display === 'none') row.rowGroup.style.display = ''
      if (op >= 0.998) {
        if (row.rowGroup.style.opacity !== '') row.rowGroup.style.opacity = ''
      } else {
        row.rowGroup.style.opacity = op.toFixed(3)
      }
      const centerY = row.geom.centerY + (layout ? (layout.deltaY[i] ?? 0) : 0)
      const cy = centerY * scale + offsetY
      row.rowGroup.setAttribute('transform', `translate(0, ${cy.toFixed(2)})`)
    }
  }

  const syncGutterHeight = (svgHeight: number) => {
    if (svgHeight === curSvgH) return
    curSvgH = svgHeight
    const svgW = curGutterW + 1
    gutterSvg.setAttribute('height', String(svgHeight))
    gutterSvg.setAttribute('viewBox', `0 0 ${svgW} ${svgHeight}`)
    bgRect.setAttribute('height', String(svgHeight))
    dividerLine.setAttribute('y2', String(svgHeight))
    fadeDiv.style.height = `${svgHeight}px`
  }

  const updateLayout = (
    gutterWidth: number,
    svgHeight: number,
    scale: number,
    offsetY: number,
    layout?: Pick<FrameLayout, 'deltaY' | 'opacity' | 'visible'>
  ) => {
    curGutterW = gutterWidth
    curScale = scale
    curSvgH = svgHeight
    showSignatures = gutterWidth >= 120
    showIcons = gutterWidth >= 110

    const svgW = gutterWidth + 1
    gutterSvg.setAttribute('width', String(svgW))
    gutterSvg.setAttribute('height', String(svgHeight))
    gutterSvg.setAttribute('viewBox', `0 0 ${svgW} ${svgHeight}`)

    bgRect.setAttribute('width', String(gutterWidth))
    bgRect.setAttribute('height', String(svgHeight))
    dividerLine.setAttribute('x1', String(gutterWidth))
    dividerLine.setAttribute('x2', String(gutterWidth))
    dividerLine.setAttribute('y2', String(svgHeight))

    fadeDiv.style.left = `${gutterWidth}px`
    fadeDiv.style.height = `${svgHeight}px`

    applyRowPlacement(scale, offsetY, layout)

    let hasUnmeasured = false
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]
      measureRowEmWidth(row)
      if (!Number.isFinite(rowEmWidth[i])) hasUnmeasured = true
    }
    curIconColLeftX = computeIconColumnLeftX(scale)
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]
      fitRowIconAndLabel(row, scale, curIconColLeftX)
      renderRowSignature(row, getActiveEventForRow(row), scale)
      rowFittedScale[i] = scale
    }
    allRowsFittedAtCurScale = !hasUnmeasured
  }

  const updateScaleAndPlacement = (
    scale: number,
    offsetY: number,
    svgH: number,
    layout: Pick<FrameLayout, 'deltaY' | 'opacity' | 'visible'>
  ) => {
    syncGutterHeight(svgH)
    applyRowPlacement(scale, offsetY, layout)
    syncScaleMetricsIfNeeded(scale)
  }

  let lastOmissionKey = ''
  const updateOmissions = (
    omissions: readonly OmittedStaffGap[] | undefined,
    scale: number,
    offsetY: number,
    svgH: number,
    layout: Pick<FrameLayout, 'deltaY'>
  ) => {
    if (!omissions || omissions.length === 0) {
      if (lastOmissionKey !== '') {
        omissionsGroup.replaceChildren()
        lastOmissionKey = ''
      }
      return
    }

    const labelRightX = showSignatures ? curGutterW - sigColWidth - 10 : curGutterW - 10
    const parts: string[] = []
    const items: Array<{ y: number; text: string; title: string; opacity: number }> = []

    for (const gap of omissions) {
      if (gap.soundingCount <= 0 || gap.opacity <= 0.01) continue
      let y: number
      if (
        gap.position === 'between' &&
        gap.prevVisibleStaffIdx >= 0 &&
        gap.prevVisibleStaffIdx < rows.length &&
        gap.nextVisibleStaffIdx >= 0 &&
        gap.nextVisibleStaffIdx < rows.length
      ) {
        const prevRow = rows[gap.prevVisibleStaffIdx]
        const nextRow = rows[gap.nextVisibleStaffIdx]
        const prevBotPx = (prevRow.geom.bottomY + (layout.deltaY[gap.prevVisibleStaffIdx] ?? 0)) * scale + offsetY
        const nextTopPx = (nextRow.geom.topY + (layout.deltaY[gap.nextVisibleStaffIdx] ?? 0)) * scale + offsetY
        y = (prevBotPx + nextTopPx) * 0.5
      } else if (
        gap.position === 'above' &&
        gap.nextVisibleStaffIdx >= 0 &&
        gap.nextVisibleStaffIdx < rows.length
      ) {
        const nextRow = rows[gap.nextVisibleStaffIdx]
        const nextTopPx = (nextRow.geom.topY + (layout.deltaY[gap.nextVisibleStaffIdx] ?? 0)) * scale + offsetY
        y = Math.max(10, nextTopPx - 14)
      } else if (
        gap.position === 'below' &&
        gap.prevVisibleStaffIdx >= 0 &&
        gap.prevVisibleStaffIdx < rows.length
      ) {
        const prevRow = rows[gap.prevVisibleStaffIdx]
        const prevBotPx = (prevRow.geom.bottomY + (layout.deltaY[gap.prevVisibleStaffIdx] ?? 0)) * scale + offsetY
        y = Math.min(svgH - 8, prevBotPx + 14)
      } else {
        continue
      }

      const text = `⋮ +${gap.soundingCount}`
      const title = gap.soundingLabels.join(', ')
      const op = Number(gap.opacity.toFixed(2))
      parts.push(`${y.toFixed(1)}:${text}:${op}`)
      items.push({ y, text, title, opacity: op })
    }

    const nextKey = `${labelRightX}|${parts.join('|')}`
    if (nextKey === lastOmissionKey) return
    lastOmissionKey = nextKey
    omissionsGroup.replaceChildren()

    for (const item of items) {
      const g = document.createElementNS(SVG_NS, 'g')
      g.setAttribute('transform', `translate(0, ${item.y.toFixed(1)})`)
      g.setAttribute('opacity', (item.opacity * 0.78).toFixed(3))
      g.setAttribute('pointer-events', 'auto')

      // Subtle archival hairline tick connecting to the gutter divider
      const tick = document.createElementNS(SVG_NS, 'line')
      tick.setAttribute('x1', String(Math.max(labelRightX + 6, curGutterW - 18)))
      tick.setAttribute('x2', String(curGutterW - 2))
      tick.setAttribute('y1', '0')
      tick.setAttribute('y2', '0')
      tick.setAttribute('stroke', 'var(--fm-hairline-strong)')
      tick.setAttribute('stroke-width', '0.75')
      tick.setAttribute('stroke-dasharray', '2 2')
      g.appendChild(tick)

      const txt = document.createElementNS(SVG_NS, 'text')
      txt.setAttribute('x', String(labelRightX))
      txt.setAttribute('y', '3.2')
      txt.setAttribute('text-anchor', 'end')
      txt.setAttribute('font-family', 'var(--fm-font-serif)')
      txt.setAttribute('font-size', '10')
      txt.setAttribute('letter-spacing', '0.02em')
      txt.setAttribute('fill', 'var(--fm-ink-muted)')
      txt.style.stroke = 'none'
      txt.textContent = item.text
      g.appendChild(txt)

      const titleEl = document.createElementNS(SVG_NS, 'title')
      titleEl.textContent = item.title
      g.appendChild(titleEl)

      omissionsGroup.appendChild(g)
    }
  }

  const computePreferredWidth = (scale: number, maxWidth: number, minWidth = 132): number => {
    if (maxWidth < 120) return maxWidth
    let maxLabelW = 0
    let maxIconSize = 18
    let maxScaledSigW = sigColWidth
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]
      const em = measureRowEmWidth(row)
      if (!Number.isFinite(em) || em <= 0) continue
      const staffPx = staffPxOf(row, scale)
      const iconSize = iconSizeFor(staffPx)
      const refFontSize = labelFontFor(staffPx)
      const labelW = em * refFontSize
      if (labelW > maxLabelW) maxLabelW = labelW
      if (iconSize > maxIconSize) maxIconSize = iconSize
      const scaledSigW = sigColWidth * computeSigScale(row, scale)
      if (scaledSigW > maxScaledSigW) maxScaledSigW = scaledSigW
    }
    if (maxLabelW <= 0) return maxWidth
    const needed = Math.ceil(
      ICON_MIN_LEFT_X + maxIconSize + ICON_TO_LABEL_GAP + maxLabelW + 6 + maxScaledSigW + 4
    )
    return Math.max(minWidth, Math.min(maxWidth, needed))
  }

  const updateLabels = (labels: readonly string[]) => {
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]
      const next = labels[i] ?? row.geom.label
      if (rowLabel[i] !== next) {
        rowLabel[i] = next
        rowWrapped[i] = 0
        row.labelText.textContent = next
        rowEmWidth[i] = Number.NaN
      }
      measureRowEmWidth(row)
    }
    curIconColLeftX = computeIconColumnLeftX(curScale)
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]
      fitRowIconAndLabel(row, curScale, curIconColLeftX)
      if (!Number.isFinite(rowEmWidth[i])) {
        allRowsFittedAtCurScale = false
      }
      if (rowFittedScale[i] !== curScale) {
        renderRowSignature(row, getActiveEventForRow(row), curScale)
        rowFittedScale[i] = curScale
      }
    }
  }

  const updateForTick = (tick: number) => {
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]
      if (row.events.length === 0) continue
      const idx = Math.max(0, findLastIndexAtOrBefore(row.events, tick))
      if (idx !== row.lastEventIdx) {
        row.lastEventIdx = idx
        const sigScale =
          Number.isFinite(rowFittedScale[i]) && rowFittedScale[i] > 0
            ? rowFittedScale[i]
            : curScale
        renderRowSignature(row, row.events[idx], sigScale)
      }
    }
  }

  return {
    gutterSvg,
    fadeDiv,
    rootGroup,
    bgRect,
    dividerLine,
    rows,
    extraSignatureWidth,
    computePreferredWidth,
    updateLayout,
    updateScaleAndPlacement,
    updateOmissions,
    updateLabels,
    updateForTick,
  }
}
