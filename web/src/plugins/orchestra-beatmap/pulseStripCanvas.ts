import { classifyPartFamily, FAMILY_DEFAULTS } from '../../core/musicXmlParser'
import type {
  BeatMapEvent, BeatMapFamily, BeatMapViewMode, MotifDef, MotifOccurrence, OrchestralFamilyId,
  PulseStripBlockMeta, PulseStripFrameSnapshot, PulseStripSceneSnapshot,
} from '../../core/types'
import type { PerformanceTimeline } from '../../core/performanceTimeline'
import { projectScoreIntervalToTimeline } from '../score-verovio/continuousScoreProjection'
import { NOTE_FLAG_PIZZ, NOTE_FLAG_PROMINENCE, NOTE_FLAG_UNPITCHED } from '../score-verovio/occurrencePassageModel'
import {
  blockAlert, bound, FAMILY_ORDER, indexBlockActivity, opacityStaffForEvent, visiblePulseRows, type XmlOverviewScene,
} from './pulseStripModel'

type StripScene = PulseStripSceneSnapshot | XmlOverviewScene

export interface PulseStripStats {
  mode: BeatMapViewMode
  revision: number
  perfTick: number
  timeSec: number
  playheadX: number
  gutterWidth: number
  visibleExpandedCount: number
  visibleFoldedCount: number
  activeFoldedTags: string[]
  renderedFoldedBlockIds: number[]
}

export type PulseCanvas = HTMLCanvasElement & { __fermataPulseStats?: Readonly<PulseStripStats> }

interface MotifSpan {
  tickStart: number
  tickEnd: number
  id: string
  color: string
  occurrence: MotifOccurrence
}

export function projectMotifs(motifs: MotifDef[], timeline: PerformanceTimeline) {
  const all: MotifSpan[] = []
  const byFamily = new Map<string, MotifSpan[]>()
  for (const { id, color, occurrences } of motifs) {
    for (const occurrence of occurrences) {
      const performed = projectScoreIntervalToTimeline(occurrence, timeline)
        .map(interval => ({ ...interval, id, color, occurrence }))
      all.push(...performed)
      for (const family of occurrence.target.families) {
        const list = byFamily.get(family) ?? []
        list.push(...performed)
        byFamily.set(family, list)
      }
    }
  }
  return { all, byFamily }
}

interface Palette {
  families: BeatMapFamily[]
  laneCode: (family: OrchestralFamilyId | 'keys') => string
  laneLabel?: (family: OrchestralFamilyId) => string
  motifs: ReturnType<typeof projectMotifs>
  motifStaffRosterHash?: string
  motifColors: Map<string, string>
  colorByMotif: boolean
  activeMotifId: string | null
}

function targetsBlock(occurrence: MotifOccurrence, block: PulseStripBlockMeta, staffRefs?: readonly string[]) {
  if (staffRefs && occurrence.staves?.length) {
    return occurrence.staves.some(ref => ref === block.partId || staffRefs.includes(ref))
  }
  const ids = occurrence.target.instruments
  return occurrence.target.families.includes(block.familyId) &&
    (!ids?.length || !block.instrumentId || ids.includes(block.instrumentId))
}

function targetsVoice(occurrence: MotifOccurrence, partId: string, staffRef: string, voice: string) {
  if (!occurrence.staves?.length) return true
  return occurrence.staves.some(ref => {
    if (ref !== staffRef && ref !== partId) return false
    const allowed = occurrence.voices?.[ref]
    return !allowed?.length || allowed.includes(voice)
  })
}

// Prefix maxima make the first overlapping span searchable even when a long
// interval contains many shorter ones. All intervals are half-open.
function intervalLookup<T extends { tickStart: number, tickEnd: number }>(spans: T[]) {
  const sorted = spans.slice().sort((a, b) => a.tickStart - b.tickStart)
  let latest = -Infinity
  const ends = Float64Array.from(sorted, span => latest = Math.max(latest, span.tickEnd))
  return (start: number, end: number) => {
    const span = sorted[bound(ends, start, true)]
    return span && span.tickStart < end ? span : undefined
  }
}

// Mirror pipeline/xcheck_cards.py classify_part in source order, before display
// aliases or desk splitting. Python's \b requires exactly one adjacent word
// character, including next to optional punctuation (e.g. hp\.?).
const pyWord = String.raw`[\p{L}\p{N}_]`
const pyBoundary = `(?:(?<!${pyWord})(?=${pyWord})|(?<=${pyWord})(?!${pyWord}))`

function pyRe(pattern: RegExp) {
  // These patterns use literal lowercase i. Python re.I also matches İ and ı.
  const source = pattern.source.replaceAll('i', '[iİı]')
    .replaceAll('\\s', String.raw`[\p{White_Space}\x1c-\x1f]`)
    .replaceAll('\\b', pyBoundary)
  return new RegExp(source, 'iu')
}

const INSTRUMENT_PATTERNS: [RegExp, OrchestralFamilyId][] = [
  [pyRe(/\bpicc(olo)?\b/), 'woodwinds'],
  [pyRe(/\bfl(ute|auto|öte|ote)?\b/), 'woodwinds'],
  [pyRe(/\b(english\s*horn|cor\s*anglais|englischhorn)\b/), 'woodwinds'],
  [pyRe(/\bob(oe|oa)?\b/), 'woodwinds'],
  [pyRe(/\bbass\s*clar(inet)?\b/), 'woodwinds'],
  [pyRe(/\b(clar(inet|inette)?|klarinette)\b/), 'woodwinds'],
  [pyRe(/\b(contrabassoon|kontrafagott|double\s*bassoon)\b/), 'woodwinds'],
  [pyRe(/\b(bassoon|fagott|fagotto)\b/), 'woodwinds'],
  [pyRe(/\b(horn|corno|cor\b|hörner|hrn)\b/), 'brass'],
  [pyRe(/\b(trumpet|tromba|trompete|tpt)\b/), 'brass'],
  [pyRe(/\b(trombone|posaune|tbn)\b/), 'brass'],
  [pyRe(/\btuba\b/), 'brass'],
  [pyRe(/\b(timp(ani)?|pauken?)\b/), 'percussion'],
  [pyRe(/\b(perc(ussion)?|drum|cymbal|triangle|becken|schlagwerk|glockenspiel)\b/), 'percussion'],
  [pyRe(/\b(harp|harfe|arpa|hp\.?)\b/), 'harp_keys'],
  [pyRe(/\b(piano|klavier|pianoforte)\b/), 'harp_keys'],
  [pyRe(/\bcelest[ae]\b/), 'harp_keys'],
  [pyRe(/\b(organ|orgel)\b/), 'harp_keys'],
  [pyRe(/\b(violin\s*2|violin\s*ii|vln\.?\s*2|vln\.?\s*ii|2\.?\s*violin)\b/), 'strings_high'],
  [pyRe(/\b(violin\s*1|violin\s*i\b|vln\.?\s*1|vln\.?\s*i\b|1\.?\s*violin)\b/), 'strings_high'],
  [pyRe(/\b(viola|bratsche|vla\.?)\b/), 'strings_low'],
  [pyRe(/\b(violoncello|cello|vc\.?|vlc\.?)\b/), 'strings_low'],
  [pyRe(/\b(contrabass|double\s*bass|kontrabass|cb\.?|kb\.?)\b/), 'strings_low'],
  [pyRe(/\bsoprano\b/), 'vocal'],
  [pyRe(/\b(alto|alt|contralto|mezzo)\b/), 'vocal'],
  [pyRe(/\btenor\b/), 'vocal'],
  [pyRe(/\b(bass\s*voice|baritone)\b/), 'vocal'],
  [pyRe(/\b(choir|chorus|chor)\b/), 'vocal'],
]

const FAMILY_FALLBACK_PATTERNS: [RegExp, OrchestralFamilyId][] = [
  [pyRe(/\bwoodwinds?\b|\bww\.?/), 'woodwinds'],
  [pyRe(/\bbrass\b|\bbr\.?/), 'brass'],
  [pyRe(/strings?\s*\(high\)|\bhigh\s*str|\bvln\.?/), 'strings_high'],
  [pyRe(/strings?\s*\(low\)|\blow\s*str/), 'strings_low'],
  [pyRe(/\bharp|\bkeys?\b/), 'harp_keys'],
  [pyRe(/\bperc|\btimp/), 'percussion'],
  [pyRe(/\bvocal|\bvoice|\bchoir/), 'vocal'],
]

function authoredFamily(rawLabel: string): OrchestralFamilyId {
  return INSTRUMENT_PATTERNS.find(([pattern]) => pattern.test(rawLabel))?.[1]
    ?? FAMILY_FALLBACK_PATTERNS.find(([pattern]) => pattern.test(rawLabel))?.[1]
    ?? 'ensemble'
}

function indexOverview(overview: BeatMapEvent[]) {
  const byFamily = new Map<string, BeatMapEvent[]>()
  for (const event of overview) {
    const events = byFamily.get(event.familyId) ?? []
    events.push(event)
    byFamily.set(event.familyId, events)
  }
  return new Map(Array.from(byFamily, ([id, events]) => [id, intervalLookup(events)] as const))
}

function matchMotifs(
  scene: StripScene | null, layout: { motifs: MotifSpan[] }[], active: string | null, verified: boolean,
) {
  const motifMatch = new Int16Array(scene?.events.count ?? 0).fill(-1)
  const colors: { id: string, color: string }[] = []
  const eventSpans: MotifSpan[][] = []
  if (scene && layout.some(row => row.motifs.length)) {
    const buildLookup = (motifs: MotifSpan[]) => ({
      motifs,
      any: intervalLookup(motifs),
      active: active ? intervalLookup(motifs.filter(span => span.id === active)) : undefined,
    })
    // Filter before interval lookup so an overlapping occurrence on another
    // hand or voice cannot hide a valid match. Both painters use these spans.
    const lookups = scene.staffRefs.map(() => new Map<string, ReturnType<typeof buildLookup>>())
    const colorIndex = new Map<string, number>()
    const e = scene.events
    for (let i = 0; i < e.count; i++) {
      const block = e.blockIdx[i]
      const staff = e.staffIdx[i]
      const voice = verified ? e.voices[i] : ''
      const byVoice = lookups[staff]
      let lookup = byVoice.get(voice)
      if (!lookup) {
        const spans = layout[block].motifs
        lookup = buildLookup(verified ? spans.filter(span =>
          targetsVoice(span.occurrence, scene.blocks[block].partId, scene.staffRefs[staff], voice)
        ) : spans)
        byVoice.set(voice, lookup)
      }
      eventSpans[i] = lookup.motifs
      const match = lookup.active?.(e.onsetTick[i], e.offTick[i]) ?? lookup.any(e.onsetTick[i], e.offTick[i])
      if (!match) continue
      let index = colorIndex.get(match.id)
      if (index === undefined) {
        index = colors.length
        colors.push({ id: match.id, color: match.color })
        colorIndex.set(match.id, index)
      }
      motifMatch[i] = index
    }
  }
  return { motifMatch, colors, eventSpans }
}

function readStripTheme() {
  const style = typeof document === 'undefined' ? undefined : getComputedStyle(document.documentElement)
  const token = (name: string, fallback: string) => {
    const color = style?.getPropertyValue('--fm-' + name).trim() || fallback
    const rgb = /^rgb\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)\s*\)$/i.exec(color)
    if (rgb) return '#' + rgb.slice(1).map(c => Math.min(255, Number(c)).toString(16).padStart(2, '0')).join('')
    return color.startsWith('#') ? color.toLowerCase() : color
  }
  return {
    paper: token('paper', '#f7f5f0'),
    paperSubtle: token('paper-subtle', '#f1eee7'),
    paperElevated: token('paper-elevated', '#fbfaf7'),
    ink: token('ink', '#1e2024'),
    inkSecondary: token('ink-secondary', '#545861'),
    inkMuted: token('ink-muted', '#848890'),
    hairline: token('hairline', '#e2dfd5'),
    hairlineStrong: token('hairline-strong', '#cfcbb9'),
    accent: token('accent', '#2b7a9b'),
  }
}

export function prepareStrip(scene: StripScene | null, palette: Palette, overview: BeatMapEvent[]) {
  const custom = new Map(palette.families.map(f => [f.id, f]))
  const present = new Set<string>()
  if (scene && !overview.length) {
    for (const block of scene.blocks) present.add(block.familyId)
  } else {
    for (const f of palette.families) present.add(f.id)
    for (const event of overview) present.add(event.familyId)
  }
  const harpKeys = scene?.blocks.filter(block => block.familyId === 'harp_keys')
  const keysOnly = harpKeys?.length && harpKeys.every(({ instrumentId }) =>
    instrumentId === 'piano' || instrumentId === 'celesta' || instrumentId === 'organ')
  const lanes: (BeatMapFamily & { code: string })[] = FAMILY_ORDER.filter(id => present.has(id)).map(id => ({
    id, code: palette.laneCode(id === 'harp_keys' && keysOnly ? 'keys' : id),
    color: custom.get(id)?.color || FAMILY_DEFAULTS[id].color,
    label: custom.get(id)?.label || palette.laneLabel?.(id) || FAMILY_DEFAULTS[id].label,
  }))
  // Preserve authored non-orchestral lanes in imported overview maps.
  for (const id of present) {
    if (lanes.some(lane => lane.id === id)) continue
    const family = custom.get(id) ?? { id, label: id, color: '#6b7280' }
    lanes.push({ ...family, code: family.label.slice(0, 6) })
  }
  const laneIndex = new Map(lanes.map((lane, i) => [lane.id, i]))
  const counts = lanes.map(() => 0)
  const live = scene && 'sceneKey' in scene ? scene : null
  // Both painters use the resolved source roster. Its hash can differ from
  // the displayed XML after lead-in trimming, including in frozen captures.
  const verified = scene?.edition === 'full' && !!scene.rosterHash && scene.rosterHash === palette.motifStaffRosterHash
  const showMotifs = palette.colorByMotif || !!palette.activeMotifId
  const authored = overview.length && verified && showMotifs ? indexOverview(overview) : null
  const layout = (scene?.blocks ?? []).map(block => {
    const refs = verified ? scene.staffRefs.slice(block.startStaff, block.endStaff + 1) : undefined
    const candidates = overview.length
      ? [authoredFamily(block.authoredLabel ?? block.label), classifyPartFamily(block.label).id, block.familyId]
      : [block.familyId]
    const defaultFamily = candidates.find(id => laneIndex.has(id))
    const defaultLane = defaultFamily && laneIndex.get(defaultFamily)
    let lane = defaultLane
    let overrides: Map<MotifSpan, number> | undefined
    const motifs: MotifSpan[] = []
    if (showMotifs) {
      for (const span of palette.motifs.all) {
        const { occurrence, tickStart, tickEnd } = span
        if (!targetsBlock(occurrence, block, refs)) continue
        // A hand-authored map can place different occurrences of one part on
        // different lanes. An event in a later bar cannot establish a match.
        let spanLane = defaultLane
        if (authored && occurrence.staves?.length) {
          // Prefer the pipeline's lane for each staff, even when that lane is ensemble.
          const { families } = occurrence.target
          const overlaps = (id: string) => authored.get(id)?.(tickStart, tickEnd)
          const target = candidates.find(id => families.includes(id) && overlaps(id))
            ?? families.find(overlaps)
          if (target) spanLane = laneIndex.get(target)
        }
        if (spanLane === undefined) continue
        if (!motifs.length) lane = spanLane
        if (spanLane !== lane) (overrides ??= new Map()).set(span, spanLane)
        motifs.push(span)
      }
    }
    if (lane === undefined) return { lane: -1, rank: 0, motifs: [] }
    return { lane, rank: counts[lane]++, motifs, overrides }
  })
  for (const row of layout) {
    if (row.lane < 0) continue
    const count = counts[row.lane]
    row.rank = count > 1 ? (row.rank * 2) / (count - 1) - 1 : 0
  }
  const pigments = lanes.map(lane => {
    // Mix a little slate into pale pigments so short strokes hold up on paper.
    const hex = /^#([\da-f]{6})$/i.exec(lane.color)?.[1]
    if (!hex) return lane.color
    const rgb = [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16))
    const lightness = 0.21 * rgb[0] + 0.72 * rgb[1] + 0.07 * rgb[2]
    const mix = Math.min(1, 100 / Math.max(1, lightness - 32))
    return mix === 1 ? lane.color : `rgb(${rgb.map(c => Math.round(32 + (c - 32) * mix)).join(',')})`
  })
  const matches = matchMotifs(scene, layout, palette.activeMotifId, verified)
  const verifiedSpans = authored && scene
    ? verifiedLaneSpans(scene, layout, matches, lanes.length) : null
  return {
    lanes, laneIndex, layout, palette, pigments, overview, verifiedSpans, theme: readStripTheme(),
    activity: live && !overview.length ? indexBlockActivity(live) : [],
    ...matches,
  }
}

type Strip = ReturnType<typeof prepareStrip>
type LaneAlerts = Map<string, boolean>

function drawLanes(
  ctx: CanvasRenderingContext2D, strip: Strip, width: number, height: number, gutter: number,
  alerts: LaneAlerts[],
) {
  const laneH = height / Math.max(1, strip.lanes.length)
  const { theme } = strip
  ctx.globalAlpha = 1
  ctx.fillStyle = theme.paper
  ctx.fillRect(0, 0, width, height)
  ctx.fillStyle = theme.paperSubtle
  ctx.fillRect(0, 0, gutter, height)
  ctx.fillStyle = theme.hairline
  ctx.fillRect(gutter, 0, 1, height)
  ctx.font = '8.5px "JetBrains Mono", sans-serif'
  ctx.textBaseline = 'middle'
  const columns = laneH < 9.5 ? 2 : 1
  const narrow = gutter < (alerts.length ? 125 : 90)
  const alertX = narrow ? Math.floor(gutter * (alerts.length ? 0.49 : 1)) : 90
  const labelW = narrow ? (alertX - 16) / columns : 34
  const cellH = Math.min(9, columns * height / (strip.lanes.length + columns - 1) - 0.25)
  for (let i = 0; i < strip.lanes.length; i++) {
    const lane = strip.lanes[i]
    const cy = (i + 0.5) * laneH
    if (i > 0 && laneH >= 5) {
      ctx.fillStyle = theme.hairlineStrong
      ctx.globalAlpha = 0.45
      ctx.fillRect(gutter + 1, Math.floor(i * laneH), width - gutter - 1, 0.5)
      ctx.globalAlpha = 1
    }
    ctx.fillStyle = lane.color
    ctx.fillRect(10, cy - 1.25, 5, 2.5)
    const parity = i % columns
    // Fit the first/last labels inside the strip while leaving at least one cell
    // of vertical separation between successive rows in each parity column.
    const center = columns === 2 && strip.lanes.length > 1
      ? cellH / 2 + i * (height - cellH) / (strip.lanes.length - 1) : cy
    ctx.save()
    ctx.translate(0, center)
    ctx.scale(1, Math.min(1, cellH / 9))
    if (cellH >= 5.5) {
      ctx.fillStyle = theme.inkMuted
      ctx.fillText(lane.code, (narrow ? 16 : 20) + parity * labelW, 0, labelW - 2)
    }
    const tags = alerts[i]
    if (tags?.size) {
      const names = Array.from(tags.keys())
      const sounding = names.some(tag => tags.get(tag))
      const paired = columns === 2 && (alerts[i - 1]?.size || alerts[i + 1]?.size)
      const w = (gutter - 6 - alertX) / (paired ? 2 : 1)
      const x = alertX + (paired ? parity * w : 0)
      let label = names.slice(0, 2).join(' · ') + (names.length > 2 ? ' +' + (names.length - 2) : '')
      if (names.length > 1 && ctx.measureText(label).width > (w - 6) * 1.25) {
        label = names.length === 2 ? names.join('·').replace('Vln I·Vln II', 'Vln I/II')
          : names[0] + ' +' + (names.length - 1)
      }
      const pill = Math.min(w - 1, ctx.measureText(label).width + 7)
      ctx.fillStyle = theme.paperElevated
      ctx.strokeStyle = sounding ? theme.accent : theme.hairlineStrong
      ctx.lineWidth = 0.75
      ctx.beginPath()
      ctx.roundRect(x + 0.5, -4, pill, 8, 2)
      ctx.fill()
      ctx.stroke()
      ctx.fillStyle = sounding ? theme.ink : theme.inkSecondary
      ctx.fillText(label, x + 3, 0, pill - 5)
    }
    ctx.restore()
  }
}

function drawDots(ctx: CanvasRenderingContext2D, x: number, end: number, y: number, h: number, step = 6) {
  const radius = Math.min(1.9, h * 0.44)
  ctx.beginPath()
  for (let dot = x + 2; dot < end; dot += step) {
    ctx.moveTo(dot + radius, y)
    ctx.arc(dot, y, radius, 0, Math.PI * 2)
  }
  ctx.fill()
}

function eventMotif(spans: MotifSpan[], start: number, end: number, active: string | null) {
  let match: MotifSpan | undefined
  for (const span of spans) {
    if (span.tickEnd <= start || span.tickStart >= end) continue
    match = span
    if (!active || span.id === active) break
  }
  return match
}

export function drawFollow(
  ctx: CanvasRenderingContext2D | null, strip: Strip, scene: PulseStripSceneSnapshot,
  frame: PulseStripFrameSnapshot, width: number, height: number,
): PulseStripStats {
  const { gutterWidth, timeSec, staffOpacity, tx, scale, visWorldLeft, visWorldRight } = frame
  const { events, blocks } = scene
  const foldedStaff = (staff: number) => (staffOpacity[staff] ?? 1) < 0.5
  const { palette, layout, lanes } = strip
  const laneH = height / Math.max(1, lanes.length)
  const maxMarkH = Math.max(1, laneH - 0.4)
  const baseBarH = Math.min(maxMarkH, Math.max(2.6, Math.min(5, laneH * 0.54)))
  const rankOffset = laneH < 5.6 ? 0 : Math.min(1.6, laneH * 0.22)
  const alerts = lanes.map(() => new Map<string, boolean>())
  if (!frame.isTerminal) {
    for (const entry of strip.activity) {
      if (!foldedStaff(entry.opacityStaff)) continue
      const status = blockAlert(entry.activity, timeSec)
      if (!status) continue
      const b = blocks[entry.blockIdx]
      const lane = alerts[layout[b.blockIdx].lane]
      lane.set(b.shortTag, status === 'sounding' || !!lane.get(b.shortTag))
    }
  }
  if (ctx) {
    ctx.save()
    drawLanes(ctx, strip, width, height, gutterWidth, alerts)
    ctx.beginPath()
    ctx.rect(gutterWidth, 0, width - gutterWidth, height)
    ctx.clip()
  }

  const visible = visiblePulseRows(events, visWorldLeft, visWorldRight)
  let visibleExpandedCount = 0
  let visibleFoldedCount = 0
  const rendered = new Set<number>()
  // Paint expanded traces first, so a late expanded entrance never washes out a folded attack.
  for (let pass = 0; pass < 2; pass++) {
    for (const i of visible) {
      const folded = foldedStaff(opacityStaffForEvent(scene, i))
      if (folded !== (pass === 1)) continue
      const block = events.blockIdx[i]
      if (folded) {
        visibleFoldedCount++
        rendered.add(block)
      } else visibleExpandedCount++
      if (!ctx) continue

      const { lane, rank } = layout[block]
      const cy = (lane + 0.5) * laneH + rank * rankOffset
      const x0 = tx + events.worldXStart[i] * scale
      const x1 = tx + events.worldXEnd[i] * scale
      if (!folded) {
        ctx.fillStyle = strip.theme.inkMuted
        ctx.globalAlpha = 0.14
        ctx.fillRect(x0, Math.floor(cy), Math.max(1.5, x1 - x0), 1)
        continue
      }

      // Shorten marks symmetrically so ranked desks keep their exact centers.
      const room = 2 * Math.min(cy - lane * laneH, (lane + 1) * laneH - cy)
      const barH = Math.min(baseBarH, room)
      const flags = events.flags[i]
      const now = !frame.isTerminal && events.onsetSec[i] <= timeSec && timeSec < events.offSec[i]
      const motif = strip.colors[strip.motifMatch[i]]
      const dim = palette.activeMotifId && motif?.id !== palette.activeMotifId ? 0.28 : 1
      ctx.fillStyle = palette.colorByMotif && motif ? motif.color : strip.pigments[lane]
      ctx.globalAlpha = (now ? 0.92 : 0.78) * dim
      const w = Math.max(3.5, x1 - x0)
      if (flags & NOTE_FLAG_PIZZ) {
        const skip = Math.max(0, Math.floor((gutterWidth - x0) / 6))
        drawDots(ctx, x0 + skip * 6, Math.min(width + 2, x0 + w), cy, barH)
      } else {
        ctx.beginPath()
        ctx.roundRect(x0, cy - barH / 2, w, barH, 1)
        ctx.fill()
      }
      if (x0 >= gutterWidth - 1 && x0 <= width) {
        const strong = (flags & (NOTE_FLAG_UNPITCHED | NOTE_FLAG_PROMINENCE)) || events.dynamicLevel[i] >= 6.5
        const laneRoom = room - 0.2
        const h = Math.max(1, Math.min(maxMarkH, laneRoom, barH + (strong ? 3 : 2.2)))
        ctx.fillStyle = strip.theme.ink
        ctx.globalAlpha = 0.94 * dim
        ctx.fillRect(x0, cy - h / 2, strong ? 1.8 : 1.5, h)
      }
    }
  }
  ctx?.restore()
  return {
    mode: 'follow', revision: frame.revision, timeSec, perfTick: frame.perfTick,
    playheadX: frame.playheadX, gutterWidth, visibleExpandedCount, visibleFoldedCount,
    activeFoldedTags: alerts.flatMap(lane => Array.from(lane.keys())),
    renderedFoldedBlockIds: Array.from(rendered),
  }
}

// Authored bars supply the texture and dynamics. Only matching notes in the
// verified score can supply the extent of a motif within those bars.
function verifiedLaneSpans(
  { events }: StripScene, layout: { lane: number, overrides?: Map<MotifSpan, number> }[],
  matches: ReturnType<typeof matchMotifs>, laneCount: number,
) {
  const lanes = Array.from({ length: laneCount }, (): MotifSpan[] => [])
  const last = lanes.map(() => new Map<MotifSpan, MotifSpan>())
  for (let i = 0; i < events.count; i++) {
    if (matches.motifMatch[i] < 0) continue
    const row = layout[events.blockIdx[i]]
    for (const span of matches.eventSpans[i]) {
      const tickStart = Math.max(events.onsetTick[i], span.tickStart)
      const tickEnd = Math.min(events.offTick[i], span.tickEnd)
      if (tickStart >= tickEnd) continue
      const lane = row.overrides?.get(span) ?? row.lane
      // Events are onset-sorted. Merge chords and adjacent notes without bridging rests.
      const previous = last[lane].get(span)
      if (previous && previous.tickEnd >= tickStart) {
        previous.tickEnd = Math.max(previous.tickEnd, tickEnd)
      } else {
        const clipped = { ...span, tickStart, tickEnd }
        lanes[lane].push(clipped)
        last[lane].set(span, clipped)
      }
    }
  }
  return lanes
}

/** Static overview layer. Only its DOM playhead moves during playback. */
export function drawOverview(
  ctx: CanvasRenderingContext2D, strip: Strip, scene: StripScene | null,
  width: number, height: number, left: number, totalTicks: number,
) {
  const { lanes, palette, overview, verifiedSpans } = strip
  const laneH = height / Math.max(1, lanes.length)
  const pxPerTick = (width - left) / totalTicks
  ctx.save()
  drawLanes(ctx, strip, width, height, left, [])
  const segment = (
    lane: number, start: number, end: number, intensity: number,
    articulation: BeatMapEvent['articulation'], motifId?: string, eventIdx?: number,
  ) => {
    const family = lanes[lane]
    const cy = (lane + 0.5) * laneH
    const h = Math.max(1, laneH * (0.3 + 0.4 * intensity))
    const paint = (lo: number, hi: number, fill: string, alpha: number) => {
      const x = left + lo * pxPerTick
      const w = Math.max(2.5, (hi - lo) * pxPerTick)
      ctx.fillStyle = fill
      ctx.globalAlpha = alpha
      if (articulation === 'pizz' || articulation === 'spiccato') {
        drawDots(ctx, x, x + w, cy, h, articulation === 'pizz' ? 6 : 4.5)
      } else {
        ctx.beginPath()
        ctx.roundRect(x, cy - h / 2, w, h, 1)
        ctx.fill()
      }
    }
    const spans = eventIdx === undefined
      ? verifiedSpans?.[lane] ?? palette.motifs.byFamily.get(family.id) ?? []
      : strip.eventSpans[eventIdx] ?? []
    const active = palette.activeMotifId
    const familyAlpha = 0.35 + intensity * 0.5
    if (!palette.colorByMotif && !verifiedSpans) {
      const dim = active && eventMotif(spans, start, end, active)?.id !== active
      paint(start, end, family.color, familyAlpha * (dim ? 0.28 : 1))
      return
    }
    if (palette.colorByMotif) paint(start, end, strip.theme.inkMuted, active ? 0.1 : 0.22)
    else paint(start, end, family.color, familyAlpha * 0.28)
    let matched = false
    for (const span of spans) {
      if (span.tickEnd <= start || span.tickStart >= end) continue
      if (!palette.colorByMotif && span.id !== active) continue
      matched = true
      const alpha = active && active !== span.id ? 0.22 : 0.88
      paint(Math.max(start, span.tickStart), Math.min(end, span.tickEnd),
        palette.colorByMotif ? span.color : family.color, palette.colorByMotif ? alpha : familyAlpha)
    }
    const color = !verifiedSpans && motifId && palette.motifColors.get(motifId)
    if (!matched && color) paint(start, end, color, active && active !== motifId ? 0.22 : 0.85)
  }
  if (overview.length) {
    for (const ev of overview) {
      segment(strip.laneIndex.get(ev.familyId)!, ev.tickStart, ev.tickEnd, ev.intensity, ev.articulation, ev.motifId)
    }
  } else if (scene) {
    const { events } = scene
    for (let i = 0; i < events.count; i++) {
      const b = events.blockIdx[i]
      const intensity = events.dynamicLevel[i] < 0 ? 0.5 : Math.min(1, events.dynamicLevel[i] / 8)
      segment(strip.layout[b].lane, events.onsetTick[i], events.offTick[i], intensity,
        events.flags[i] & NOTE_FLAG_PIZZ ? 'pizz' : 'legato', undefined, i)
    }
  }
  ctx.restore()
}
