import { assertMeterSpecValid, assertTimemapTicksValid, MAX_TOTAL_MEASURES } from '../../core/invariants'
import { buildPerformanceTimeline, type PerformanceTimeline } from '../../core/performanceTimeline'
import {
  barBeatToTick, measureEndTick, measureTicks, meterAtMeasure, meterSpecKey,
  minMeasureOf, ticksPerBeat, totalMovementTicks,
} from '../../core/tickMapper'
import { TICKS_PER_QUARTER, type MeasureSegment, type MeterSpec } from '../../core/types'
import type { TimemapTables } from './timemapIndex'

export interface ScoreOccurrence {
  readonly seq: number
  readonly linearM: number
  readonly urtextM: number
  readonly printedLabel: string
  readonly segmentIndex: number
  readonly passIndex: number
  readonly perfTickStart: number
  readonly perfTickEnd: number
  readonly scoreTickStart: number
  readonly scoreTickEnd: number
}

export interface ContinuousScoreProjection {
  readonly isIdentity: boolean
  readonly musicXml: string
  readonly meter: MeterSpec
  readonly occurrences: readonly ScoreOccurrence[]
  readonly totalPerfTicks: number
  /** Combine with the exact source XML identity when caching an engraving. */
  readonly segmentsKey: string
  readonly nominalSmoothingBarTicks: number
}

export function timelineKey(meter: MeterSpec, timeline: PerformanceTimeline): string {
  if (timeline.isIdentity) return 'identity'
  return meterSpecKey(meter) + '|' + timeline.segments.map(s => s.startM + '-' + s.endM).join(',')
}

export function canonicalSegmentsKey(meter: MeterSpec, segments?: readonly MeasureSegment[]): string {
  assertMeterSpecValid(meter)
  return timelineKey(meter, buildPerformanceTimeline(meter, segments))
}

function nominalTicks(m: number, meter: MeterSpec): number {
  return meterAtMeasure(m, meter).numerator * ticksPerBeat(meter, m)
}

function linearMeter(source: MeterSpec, bars: readonly ScoreOccurrence[]): MeterSpec {
  const initial = meterAtMeasure(bars[0].urtextM, source)
  let previous = initial
  const changes = []
  const irregularBars = []
  for (const { urtextM, linearM } of bars) {
    const active = meterAtMeasure(urtextM, source)
    if (active.numerator !== previous.numerator || active.denominator !== previous.denominator) {
      changes.push({ m: linearM, ...active })
      previous = active
    }
    const ticks = measureTicks(urtextM, source)
    if (ticks !== nominalTicks(urtextM, source)) irregularBars.push({ m: linearM, ticks })
  }
  return {
    ...initial, totalMeasures: bars.length,
    ...(changes.length ? { changes } : {}),
    ...(irregularBars.length ? { irregularBars } : {}),
  }
}

export function buildContinuousScoreProjection({
  musicXml, meter, segments, maxOccurrences = 10_000, maxExpandedXmlBytes = 64 * 1024 * 1024,
}: {
  musicXml: string
  meter: MeterSpec
  segments?: readonly MeasureSegment[]
  maxOccurrences?: number
  maxExpandedXmlBytes?: number
}): ContinuousScoreProjection {
  assertMeterSpecValid(meter)
  const limit = Math.min(maxOccurrences, MAX_TOTAL_MEASURES)
  const first = minMeasureOf(meter)
  const count = segments?.reduce((n, [a, b]) => n + b - a + 1, 0) ?? meter.totalMeasures - first + 1
  if (!(count <= limit)) throw new Error(`Score occurrence count ${count} exceeds limit ${limit}`)
  const timeline = buildPerformanceTimeline(meter, segments)
  const { isIdentity, totalPerfTicks } = timeline
  const occurrences: ScoreOccurrence[] = []
  const visits = new Map<number, number>()
  for (const s of timeline.segments) {
    for (let m = s.startM; m <= s.endM; m++) {
      const seq = occurrences.length
      const passIndex = (visits.get(m) ?? 0) + 1
      visits.set(m, passIndex)
      const scoreTickStart = barBeatToTick(m, 1, meter)
      const scoreTickEnd = measureEndTick(m, meter)
      const offset = s.perfTickStart - s.scoreTickStart
      occurrences.push({
        seq, linearM: isIdentity ? m : seq + 1, urtextM: m, printedLabel: String(m),
        segmentIndex: s.index, passIndex, scoreTickStart, scoreTickEnd,
        perfTickStart: scoreTickStart + offset, perfTickEnd: scoreTickEnd + offset,
      })
    }
  }
  const projected = isIdentity ? meter : linearMeter(meter, occurrences)
  assertMeterSpecValid(projected)
  for (const o of occurrences) {
    if (barBeatToTick(o.linearM, 1, projected) !== o.perfTickStart ||
        measureEndTick(o.linearM, projected) !== o.perfTickEnd ||
        o.perfTickEnd - o.perfTickStart !== measureTicks(o.urtextM, meter)) {
      throw new Error(`Inconsistent projected measure ${o.linearM}`)
    }
  }
  if (totalMovementTicks(projected) !== totalPerfTicks) throw new Error('Inconsistent projection duration')
  if (!isIdentity) {
    musicXml = unfold(musicXml, meter, occurrences, maxExpandedXmlBytes)
  }
  return {
    isIdentity, musicXml, meter: projected, occurrences, totalPerfTicks,
    segmentsKey: timelineKey(meter, timeline),
    nominalSmoothingBarTicks: nominalTicks(occurrences[0].urtextM, meter),
  }
}

/** Half-open bars, with the terminal frame held on the last bar. */
export function findOccurrenceAtPerfTick(p: ContinuousScoreProjection, tick: number): ScoreOccurrence | null {
  if (!Number.isFinite(tick) || tick < 0 || tick > p.totalPerfTicks) return null
  let lo = 0
  let hi = p.occurrences.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (p.occurrences[mid].perfTickEnd <= tick) lo = mid + 1
    else hi = mid
  }
  return p.occurrences[lo] ?? null
}

export function findOccurrenceByLinearM(p: ContinuousScoreProjection, linearM: number): ScoreOccurrence | null {
  return p.occurrences[linearM - p.occurrences[0].linearM] ?? null
}

export function projectScoreIntervalToOccurrence(
  start: number, end: number,
  occ: Pick<ScoreOccurrence, 'scoreTickStart' | 'scoreTickEnd' | 'perfTickStart'>,
) {
  const a = Math.max(start, occ.scoreTickStart)
  const b = Math.min(end, occ.scoreTickEnd)
  const offset = occ.perfTickStart - occ.scoreTickStart
  return a < b ? { tickStart: a + offset, tickEnd: b + offset } : null
}

/** Both compiled segments and individual bars translate ticks by a constant offset. */
export function projectScoreIntervalToTimeline(
  interval: { tickStart: number; tickEnd: number },
  timeline?: PerformanceTimeline,
) {
  const { tickStart, tickEnd } = interval
  if (!timeline || timeline.isIdentity) return [{ tickStart, tickEnd }]
  return timeline.segments.flatMap(seg =>
    projectScoreIntervalToOccurrence(tickStart, tickEnd, seg) ?? []
  )
}

function parse(xml: string): Document {
  const doc = new DOMParser().parseFromString(xml, 'application/xml')
  if (doc.getElementsByTagNameNS('*', 'parsererror').length) throw new Error('Malformed XML')
  return doc
}

function children(el: Element, name: string) {
  return Array.from(el.children).filter(c => c.localName === name)
}

function child(el: Element, name: string) {
  return Array.from(el.children).find(c => c.localName === name)
}

function value(el: Element, name: string) {
  return child(el, name)?.textContent?.trim()
}

function create(parent: Element, name: string, text?: string) {
  const el = parent.ownerDocument.createElementNS(parent.namespaceURI, name)
  if (text !== undefined) el.textContent = text
  return el
}

const order = ['footnote', 'level', 'divisions', 'key', 'time', 'staves', 'part-symbol',
  'instruments', 'clef', 'staff-details', 'transpose', 'for-part', 'directive', 'measure-style']
const tracked = new Set(['divisions', 'key', 'time', 'staves', 'clef', 'transpose'])
type State = Map<string, Element>

// An unnumbered key, meter or transposition replaces all staff overrides.
// An unnumbered clef, in contrast, applies to staff one.
function apply(state: State, el: Element) {
  const name = el.localName
  if (!tracked.has(name)) return
  const staff = el.getAttribute('number') ?? (name === 'clef' ? '1' : '')
  if (!staff) {
    for (const key of state.keys()) if (key.startsWith(name + ':')) state.delete(key)
  }
  state.set(name + ':' + staff, el)
}

interface Marker {
  index: number
  tick: number
  key: string
  kind: 'start' | 'stop' | 'continue'
  tie: boolean
}

const spans = new Set(['slur', 'wedge', 'octave-shift', 'pedal', 'dashes', 'bracket', 'glissando', 'slide', 'wavy-line'])
const partScopedSpans = new Set(['slur', 'glissando', 'slide'])

function analyze(measures: Element[]) {
  const state: State = new Map()
  return measures.map(measure => {
    const entry = new Map(state)
    const leading: State = new Map()
    const events: { tick: number; el: Element }[] = []
    const markers: Marker[] = []
    let divisions = Number(state.get('divisions:')?.textContent ?? 1)
    let cursor = 0
    let lastOnset = 0
    let opening = true
    for (const el of measure.children) {
      const name = el.localName
      if (name === 'attributes') {
        for (const attr of el.children) {
          if (opening && cursor === 0) apply(leading, attr)
          events.push({ tick: cursor, el: attr })
          if (attr.localName === 'divisions') divisions = Number(attr.textContent)
        }
        continue
      }
      const duration = Number(value(el, 'duration') ?? 0) * TICKS_PER_QUARTER / divisions
      if (name === 'backup' || name === 'forward') {
        cursor += name === 'backup' ? -duration : duration
        opening = false
        continue
      }
      if (name !== 'note' && name !== 'direction') continue
      let onset = cursor
      if (name === 'note') {
        opening = false
        if (child(el, 'chord')) onset = lastOnset
        else {
          lastOnset = cursor
          cursor += duration
        }
      } else {
        onset += Number(value(el, 'offset') ?? 0) * TICKS_PER_QUARTER / divisions
      }
      const staff = value(el, 'staff') ?? '1'
      const pitch = child(el, 'pitch')
      for (const mark of el.getElementsByTagName('*')) {
        const tag = mark.localName
        const tie = tag === 'tie' || tag === 'tied'
        if (!isMarker(mark)) continue
        const type = mark.getAttribute('type') ?? ''
        const kind = ['stop', 'discontinue'].includes(type) ? 'stop'
          : ['continue', 'change'].includes(type) ? 'continue' : 'start'
        const key = tie && pitch
          ? [tag, staff, value(el, 'voice') ?? '1', value(pitch, 'step'),
             Number(value(pitch, 'alter') ?? 0), value(pitch, 'octave')].join('/')
          : partScopedSpans.has(tag)
            ? [tag, mark.getAttribute('number') ?? '1'].join('/')
            : [tag, staff, mark.getAttribute('number') ?? '1'].join('/')
        markers.push({ index: markers.length, key, tie, kind,
          tick: Math.round(onset + (tie && kind === 'start' ? duration : 0)) })
      }
    }
    // A later voice can back up and supply an earlier state change.
    events.sort((a, b) => a.tick - b.tick).forEach(e => apply(state, e.el))
    markers.sort((a, b) => a.tick - b.tick)
    return { entry, leading, exit: new Map(state), markers, measure }
  })
}

type SourceBar = ReturnType<typeof analyze>[number]

function reset(parent: Element, name: string) {
  const el = create(parent, name)
  if (name === 'key') el.append(create(el, 'fifths', '0'))
  if (name === 'transpose') el.append(create(el, 'diatonic', '0'), create(el, 'chromatic', '0'))
  if (name === 'staves') el.textContent = '1'
  if (name === 'clef') el.append(create(el, 'sign', 'G'), create(el, 'line', '2'))
  return el
}

function restoration(bar: SourceBar, outgoing: State) {
  const target = new Map(bar.entry)
  const actual = new Map(outgoing)
  for (const attr of bar.leading.values()) {
    apply(target, attr)
    apply(actual, attr)
  }
  const delta: Element[] = []
  for (const name of tracked) {
    const global = name + ':'
    const base = target.get(global)
    const previous = actual.get(global)
    const keys = [...new Set([...target.keys(), ...actual.keys()])]
      .filter(k => k.startsWith(global) && k !== global)
    // Restoring the base also clears every numbered override. Re-emit
    // inherited overrides after it, before any explicit opening changes.
    const stale = keys.some(k => !target.has(k))
    const changed = base !== previous && !base?.isEqualNode(previous ?? null)
    const restoreBase = !!base && (changed || stale)
    const cancelBase = !base && !!previous && ['key', 'transpose', 'staves'].includes(name)
    if (restoreBase || cancelBase) delta.push(base ?? reset(bar.measure, name))
    for (const key of keys) {
      if (bar.leading.has(key)) continue
      const desired = target.get(key)
      if (desired) {
        if (restoreBase || cancelBase || !desired.isEqualNode(actual.get(key) ?? null)) delta.push(desired)
      } else if (!restoreBase && !cancelBase && (name === 'key' || name === 'transpose' || name === 'clef')) {
        const attr = reset(bar.measure, name)
        const staffNum = key.slice(global.length)
        if (name !== 'clef' || staffNum !== '1' || target.has('staves:') || actual.has('staves:')) {
          attr.setAttribute('number', staffNum)
        }
        delta.push(attr)
      }
    }
  }
  return delta
}

function inject(measure: Element, delta: Element[]) {
  if (!delta.length) return
  let attrs = Array.from(measure.children).find(el =>
    !['print', 'barline', 'bookmark', 'link'].includes(el.localName))
  if (attrs?.localName !== 'attributes') {
    const block = create(measure, 'attributes')
    measure.insertBefore(block, attrs ?? null)
    attrs = block
  }
  for (const el of [...delta].reverse()) {
    const rank = order.indexOf(el.localName)
    const next = Array.from(attrs.children).find(c => order.indexOf(c.localName) >= rank)
    attrs.insertBefore(el.cloneNode(true), next ?? null)
  }
}

function isMarker(el: Element) {
  return (spans.has(el.localName) || el.localName === 'tie' || el.localName === 'tied') &&
    el.getAttribute('type') !== 'let-ring'
}

// Match original endpoints in musical order. Only ties can cross a splice,
// and only at the exact release/attack tick of adjacent notes.
function repairSpans(bars: SourceBar[], occurrences: ScoreOccurrence[], first: number) {
  const keep = occurrences.map(() => new Set<number>())
  type Endpoint = { seq: number; index: number }
  const ties = new Map<string, Endpoint>()
  const open = new Map<string, Endpoint[]>()
  for (const o of occurrences) {
    const prev = occurrences[o.seq - 1]
    if (prev?.segmentIndex !== o.segmentIndex) open.clear()
    const markers = bars[o.urtextM - first].markers
    for (const mark of markers) {
      const endpoint = { seq: o.seq, index: mark.index }
      if (mark.tie) {
        const key = mark.key + '@' + (o.perfTickStart + mark.tick)
        if (mark.kind === 'start') ties.set(key, endpoint)
        else {
          const start = ties.get(key)
          if (start && (start.seq === o.seq || (start.seq === o.seq - 1 && mark.tick === 0))) {
            keep[start.seq].add(start.index)
            keep[o.seq].add(mark.index)
            ties.delete(key)
          }
        }
      } else if (mark.kind === 'start') open.set(mark.key, [endpoint])
      else {
        const group = open.get(mark.key)
        if (!group) continue
        group.push(endpoint)
        if (mark.kind === 'stop') {
          for (const e of group) keep[e.seq].add(e.index)
          open.delete(mark.key)
        }
      }
    }
  }
  return keep
}

const jumps = ['dacapo', 'dalsegno', 'segno', 'coda', 'tocoda', 'fine', 'forward-repeat']

function stripNavigation(root: Element) {
  for (const el of Array.from(root.getElementsByTagName('*'))) {
    if (el.localName === 'sound') for (const attr of jumps) el.removeAttribute(attr)
    if (el.localName === 'repeat') {
      const bar = el.parentElement
      const style = bar && child(bar, 'bar-style')
      if (style && ['light-heavy', 'heavy-light'].includes(style.textContent?.trim() ?? '')) {
        style.textContent = 'regular'
      }
    }
    if (el.localName === 'repeat' || el.localName === 'ending') el.remove()
  }
}

function rightBar(measure: Element) {
  return children(measure, 'barline').find(b => (b.getAttribute('location') ?? 'right') === 'right')
}

function clean(measure: Element, keep: Set<number>, final: boolean) {
  let index = 0
  for (const el of Array.from(measure.getElementsByTagName('*'))) {
    if (isMarker(el) && !keep.has(index++)) {
      const parent = el.parentElement!
      el.remove()
      if (!parent.childElementCount && ['notations', 'direction-type'].includes(parent.localName)) {
        const direction = parent.parentElement
        parent.remove()
        if (direction?.localName === 'direction' && !child(direction, 'direction-type') &&
            !child(direction, 'sound')) direction.remove()
      }
    }
  }
  if (final) {
    let bar = rightBar(measure)
    if (!bar) {
      bar = create(measure, 'barline')
      bar.setAttribute('location', 'right')
      measure.append(bar)
    }
    const style = child(bar, 'bar-style')
    if (style) style.textContent = 'light-heavy'
    else bar.prepend(create(bar, 'bar-style', 'light-heavy'))
  }
}

const shared = new Set(['instrument', 'part', 'midi-instrument', 'midi-device', 'play',
  'instrument-change', 'instrument-link', 'virtual-instrument'])
const refs = new Set(['default-id', 'startid', 'endid', 'idref', 'idrefs', 'href', 'ref',
  'target', 'sameas', 'corresp', 'copyof', 'next', 'prev', 'plist', 'aria-labelledby', 'aria-describedby'])

function definitions(el: Element) {
  return Array.from(el.attributes).filter(a => a.name === 'xml:id' || (a.name === 'id' && !shared.has(el.localName)))
}

function scopeIds(measures: Element[][], occurrences: ScoreOccurrence[], used: Set<string>) {
  const ids = new Map<string, Map<number, string>>()
  const pending: { attr: Attr; seq: number }[] = []
  for (const part of measures) {
    part.forEach((measure, seq) => {
      for (const el of [measure, ...measure.getElementsByTagName('*')]) {
        for (const attr of definitions(el)) {
          const original = attr.value
          const base = original + '__occ' + seq
          let id = base
          let suffix = 1
          while (used.has(id)) id = base + '_' + suffix++
          used.add(id)
          let visits = ids.get(original)
          if (!visits) ids.set(original, visits = new Map())
          if (!visits.has(seq)) visits.set(seq, id)
          attr.value = id
        }
        for (const attr of el.attributes) {
          if (refs.has(attr.localName)) pending.push({ attr, seq })
        }
      }
    })
  }
  // Resolve after all parts: forward references and cross-measure links
  // should follow their own segment even if a previous pass was skipped.
  const locations = new Map<string, number[]>()
  for (const { attr, seq } of pending) {
    attr.value = attr.value.replace(/\S+/g, token => {
      const hash = token.startsWith('#') ? '#' : ''
      const original = token.slice(hash.length)
      const visits = ids.get(original)
      if (!visits) return token
      let id = visits.get(seq)
      if (!id) {
        let positions = locations.get(original)
        if (!positions) {
          positions = [...visits.keys()].sort((a, b) => a - b)
          locations.set(original, positions)
        }
        let lo = 0
        let hi = positions.length
        while (lo < hi) {
          const mid = (lo + hi) >>> 1
          if (positions[mid] < seq) lo = mid + 1
          else hi = mid
        }
        const before = positions[lo - 1]
        const after = positions[lo]
        const segment = occurrences[seq].segmentIndex
        if (occurrences[before]?.segmentIndex === segment) id = visits.get(before)
        else if (occurrences[after]?.segmentIndex === segment) id = visits.get(after)
        else id = visits.get(after === undefined || seq - before <= after - seq ? before : after)
      }
      return id ? hash + id : token
    })
  }
}

function unfold(xml: string, meter: MeterSpec, occurrences: ScoreOccurrence[], budget: number) {
  const doc = parse(xml)
  const root = doc.documentElement
  const parts = children(root, 'part')
  if (root.localName !== 'score-partwise' || !parts.length) throw new Error('Expected score-partwise with parts')
  const first = minMeasureOf(meter)
  const expected = meter.totalMeasures - first + 1
  const sources = parts.map(part => {
    const measures = children(part, 'measure')
    if (measures.length !== expected) {
      throw new Error(`Part ${part.getAttribute('id')} has ${measures.length} measures, expected ${expected}`)
    }
    return measures
  })
  // Verovio's MusicXML importer indexes parent measures by `measure@number` when attaching
  // cross-bar control events (e.g. `<tie>`). Give repeated occurrences unique `measure@number`
  // values (`"3 (2)"`) while keeping canonical Urtext `printedLabel` on `ScoreOccurrence`.
  const usedMeasureNumbers = new Set<string>()
  const xmlMeasureNumbers = occurrences.map(o => {
    const rawAttr = sources[0][o.urtextM - first].getAttribute('number')
    const base = rawAttr?.trim() || String(o.urtextM)
    if (rawAttr !== null) occurrences[o.seq] = { ...o, printedLabel: rawAttr }
    let candidate = o.passIndex > 1 ? `${base} (${o.passIndex})` : base
    let suffix = 2
    while (usedMeasureNumbers.has(candidate)) {
      candidate = `${base} (${o.passIndex}.${suffix++})`
    }
    usedMeasureNumbers.add(candidate)
    return candidate
  })

  const encoder = new TextEncoder()
  const serializer = new XMLSerializer()
  const size = (node: Node) => encoder.encode(serializer.serializeToString(node)).length
  const escapedAttrBytes = (v: string) =>
    encoder.encode(v.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[ch]!))).length
  const xmlMeasureNumberBytes = xmlMeasureNumbers.map(n => escapedAttrBytes(n))
  function check(bytes: number) {
    if (!(bytes <= budget)) throw new Error(`Expanded XML exceeds byte limit ${budget} (${bytes} bytes)`)
  }
  // Weigh individual measures, not an average: a single large bar can
  // account for almost all of the input and be repeated thousands of times.
  for (const measures of sources) for (const measure of measures) measure.remove()
  stripNavigation(root)
  const reserved = new Set<string>()
  for (const el of [root, ...root.getElementsByTagName('*')]) {
    for (const attr of definitions(el)) reserved.add(attr.value)
  }
  let estimate = size(doc)
  check(estimate)
  const plans = sources.map(measures => {
    const final = rightBar(measures[measures.length - 1])
    const heavy = final && value(final, 'bar-style') === 'light-heavy'
    for (const measure of measures) stripNavigation(measure)
    const sizes = measures.map(measure => {
      const hasNum = measure.hasAttribute('number')
      const origNumBytes = hasNum ? escapedAttrBytes(measure.getAttribute('number') ?? '') : -10 // ' number=""'
      return {
        bytes: size(measure),
        origNumBytes,
        ids: [measure, ...measure.getElementsByTagName('*')]
          .reduce((n, el) => n + definitions(el).length, 0),
      }
    })
    for (const o of occurrences) {
      const { bytes, origNumBytes, ids } = sizes[o.urtextM - first]
      const numDelta = Math.max(0, xmlMeasureNumberBytes[o.seq] - origNumBytes)
      estimate += bytes + numDelta + ids * ('__occ' + o.seq).length
      check(estimate)
    }
    const bars = analyze(measures)
    const deltas = occurrences.map(o => {
      const prev = occurrences[o.seq - 1]
      if (prev?.segmentIndex === o.segmentIndex) return []
      const delta = restoration(bars[o.urtextM - first], prev ? bars[prev.urtextM - first].exit : new Map())
      for (const el of delta) estimate += size(el)
      check(estimate)
      return delta
    })
    return { bars, deltas, heavy }
  })
  const output = plans.map(({ bars, deltas, heavy }, i) => {
    const keep = repairSpans(bars, occurrences, first)
    return occurrences.map(o => {
      const measure = bars[o.urtextM - first].measure.cloneNode(true) as Element
      measure.setAttribute('number', xmlMeasureNumbers[o.seq])
      inject(measure, deltas[o.seq])
      clean(measure, keep[o.seq], !!heavy && o.seq === occurrences.length - 1)
      parts[i].append(measure)
      return measure
    })
  })
  scopeIds(output, occurrences, reserved)
  const result = serializer.serializeToString(doc)
  check(encoder.encode(result).length)
  return result
}

export function assertContinuousEngravingMatchesProjection(
  svg: string, timemap: TimemapTables, projection: ContinuousScoreProjection,
): void {
  const doc = parse(svg)
  const measures = doc.querySelectorAll('g.measure')
  if (measures.length !== projection.occurrences.length) {
    throw new Error(`SVG measure count ${measures.length} differs from projection ${projection.occurrences.length}`)
  }
  const ids = new Map<string, Element | null>()
  for (const el of doc.querySelectorAll('[id]')) {
    const id = el.getAttribute('id')!
    ids.set(id, ids.has(id) ? null : el)
  }
  function requireId(id: string, kind: string) {
    const el = ids.get(id)
    if (!id.trim() || !el || !el.matches(kind)) throw new Error(`Missing or duplicate SVG ${kind} ID "${id}"`)
  }
  for (const el of measures) requireId(el.getAttribute('id') ?? '', 'g.measure')
  for (const [name, entries] of Object.entries(timemap)) {
    assertTimemapTicksValid(entries, projection.meter, name)
    if (entries.at(-1)?.tick > projection.totalPerfTicks) throw new Error('Timemap tick exceeds projection')
  }
  for (const state of timemap.soundingStates) for (const id of state.notesOn) requireId(id, 'g.note')
  for (const anchor of timemap.onsetAnchors) {
    for (const id of anchor.attackIds) requireId(id, 'g.note')
    for (const id of anchor.restIds) requireId(id, 'g.rest, g.mRest')
  }
}
