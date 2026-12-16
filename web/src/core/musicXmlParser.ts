import {
  BeatMapEvent,
  BeatMapFamily,
  MeterSpec,
  OrchestralFamilyId,
} from './types'
import { barBeatToTick, measureEndTick } from './tickMapper'

export interface ParsedMusicXmlInfo {
  title: string
  composer?: string
  timeSignature: string
  keySignature: string
  keyFifths: number
  keyMode: 'major' | 'minor'
  meter: MeterSpec
  partLabels: Record<string, string>
  beatmapFamilies: BeatMapFamily[]
  beatmapEvents: BeatMapEvent[]
}

const FAMILY_PALETTE = ['#2b7a9b', '#b6543d', '#5d7b61', '#a87b2d', '#7c5278', '#6b7280']

const FIFTHS_TO_MAJOR_EN: Record<number, string> = {
  [-7]: 'C♭ major',
  [-6]: 'G♭ major',
  [-5]: 'D♭ major',
  [-4]: 'A♭ major',
  [-3]: 'E♭ major',
  [-2]: 'B♭ major',
  [-1]: 'F major',
  0: 'C major',
  1: 'G major',
  2: 'D major',
  3: 'A major',
  4: 'E major',
  5: 'B major',
  6: 'F♯ major',
  7: 'C♯ major',
}

const FIFTHS_TO_MINOR_EN: Record<number, string> = {
  [-7]: 'A♭ minor',
  [-6]: 'E♭ minor',
  [-5]: 'B♭ minor',
  [-4]: 'F minor',
  [-3]: 'C minor',
  [-2]: 'G minor',
  [-1]: 'D minor',
  0: 'A minor',
  1: 'E minor',
  2: 'B minor',
  3: 'F♯ minor',
  4: 'C♯ minor',
  5: 'G♯ minor',
  6: 'D♯ minor',
  7: 'A♯ minor',
}

export function formatKeySignature(
  fifths: number,
  mode: 'major' | 'minor' = 'major',
  locale: string = 'en'
): string {
  const clamped = Number.isFinite(fifths) ? Math.max(-7, Math.min(7, fifths)) : 0
  const en =
    mode === 'minor'
      ? (FIFTHS_TO_MINOR_EN[clamped] ?? 'A minor')
      : (FIFTHS_TO_MAJOR_EN[clamped] ?? 'C major')
  if (locale === 'zh-CN') {
    return en.replace(' major', ' 大调').replace(' minor', ' 小调')
  }
  return en
}

export const FAMILY_DEFAULTS: Record<
  OrchestralFamilyId,
  { id: OrchestralFamilyId; label: string; color: string }
> = {
  vocal: { id: 'vocal', label: 'Vocal / Choir', color: '#7c5278' },
  woodwinds: { id: 'woodwinds', label: 'Woodwinds', color: '#5d7b61' },
  brass: { id: 'brass', label: 'Brass', color: '#a87b2d' },
  strings_high: { id: 'strings_high', label: 'Strings (High)', color: '#2b7a9b' },
  strings_low: { id: 'strings_low', label: 'Strings (Low)', color: '#b6543d' },
  harp_keys: { id: 'harp_keys', label: 'Harp / Keys', color: '#7c5278' },
  percussion: { id: 'percussion', label: 'Timpani / Perc.', color: '#8b8d94' },
  ensemble: { id: 'ensemble', label: 'Ensemble', color: '#6b7280' },
}

/**
 * Unified orchestral family classifier shared across BeatMap, Motif overlay
 * fallback, and external .mxl imports.
 * Compound instrument names (bass clarinet, bass trombone, bass drum, contrabass)
 * are checked BEFORE generic vocal "bass" to avoid misclassification.
 */
export function classifyPartFamily(
  name: string
): { id: OrchestralFamilyId; label: string; color: string } {
  const lower = name.trim().toLowerCase()
  if (!lower) return FAMILY_DEFAULTS.ensemble

  // 1. Compound & unambiguous orchestral families first
  if (
    /\b(bass\s+clarinet|contrabassoon|piccolo|picc\.?|flute|fl\.|flöte|oboe|ob\.|english\s+horn|cor\s+anglais|clarinet|cl\.|klarinette|bassoon|bsn\.?|fagott|sax|woodwind|ww\.)/.test(
      lower
    ) ||
    /木管|长笛|双簧管|单簧管|巴松|大管|短笛|英国管/.test(lower)
  ) {
    return FAMILY_DEFAULTS.woodwinds
  }
  if (
    /\b(bass\s+trombone|horn|hn\.|hörner|corno|trumpet|tpt\.?|trompete|cornet|trombone|tbn\.?|posaune|tuba|brass|br\.)/.test(
      lower
    ) ||
    /圆号|小号|长号|大号|铜管/.test(lower)
  ) {
    return FAMILY_DEFAULTS.brass
  }
  if (
    /\b(bass\s+drum|timpani|timp\.?|pauken|percussion|perc\.?|drum|cymbal|becken|triangle|glock|gong|tam-tam|bell)/.test(
      lower
    ) ||
    /定音鼓|打击乐|三角铁|钹|鼓/.test(lower)
  ) {
    return FAMILY_DEFAULTS.percussion
  }
  if (
    /\b(contrabass|double\s+bass|kontrabass|cb\.|violoncello|cello|vc\.|viola|vla\.?|bratsche|strings\s*\(low\)|low\s*str\.?|lower[\s-]strings)/.test(
      lower
    ) ||
    /大提琴|低音提琴|中提琴|大提|低音弦乐/.test(lower)
  ) {
    return FAMILY_DEFAULTS.strings_low
  }
  if (
    /\b(violin|vln\.?|geige|violino|strings\s*\(high\)|upper[\s-]strings|high\s*str\.?)/.test(
      lower
    ) ||
    /小提琴|一提|二提|高音弦乐/.test(lower)
  ) {
    return FAMILY_DEFAULTS.strings_high
  }
  if (
    /\b(harp|hp\.|harfe|piano|pno\.?|klavier|organ|celesta|harpsichord|keyboard)/.test(lower) ||
    /钢琴|竖琴|管风琴|钢片琴|键盘/.test(lower)
  ) {
    return FAMILY_DEFAULTS.harp_keys
  }
  if (
    /\b(soprano|mezzo|alto|contralto|tenor|baritone|bass|voice|choir|chorus|vocal|voc\.)\b/.test(
      lower
    ) ||
    /女高|女中|男高|男低|合唱|独唱|声乐/.test(lower)
  ) {
    return FAMILY_DEFAULTS.vocal
  }
  return { id: 'ensemble', label: name.trim() || 'Ensemble', color: '#6b7280' }
}

/**
 * Compute the true chronological span of a MusicXML <measure> in divisions,
 * accurately tracking <backup> and <forward> across polyphonic voices.
 */
function measureSpanInDivisions(mEl: Element): number {
  let cursor = 0
  let maxCursor = 0
  let lastNoteDur = 0
  for (const child of Array.from(mEl.children)) {
    const tag = child.tagName
    if (tag === 'note') {
      if (child.querySelector('grace')) continue
      const d = Number.parseInt(child.querySelector('duration')?.textContent ?? '0', 10)
      const dur = Number.isFinite(d) && d > 0 ? d : 0
      if (child.querySelector('chord')) {
        // Chord note shares onset with preceding note
        maxCursor = Math.max(maxCursor, cursor - lastNoteDur + dur)
      } else {
        cursor += dur
        lastNoteDur = dur
        maxCursor = Math.max(maxCursor, cursor)
      }
    } else if (tag === 'forward') {
      const d = Number.parseInt(child.querySelector('duration')?.textContent ?? '0', 10)
      if (Number.isFinite(d) && d > 0) {
        cursor += d
        lastNoteDur = 0
        maxCursor = Math.max(maxCursor, cursor)
      }
    } else if (tag === 'backup') {
      const d = Number.parseInt(child.querySelector('duration')?.textContent ?? '0', 10)
      if (Number.isFinite(d) && d > 0) {
        cursor = Math.max(0, cursor - d)
        lastNoteDur = 0
      }
    }
  }
  return maxCursor
}

/**
 * Deterministically parse any MusicXML document in the browser to extract:
 * title, composer, structured key/time signature, exact MeterSpec (with pickup detection),
 * part labels, and orchestral/chamber BeatMap families + events.
 */
export function parseMusicXmlMetadata(
  xmlText: string,
  fallbackTitle: string
): ParsedMusicXmlInfo {
  const parser = new DOMParser()
  const doc = parser.parseFromString(xmlText, 'application/xml')
  if (doc.querySelector('parsererror')) {
    throw new Error('Failed to parse MusicXML file. Please verify that the XML is well-formed.')
  }

  const workTitle =
    doc.querySelector('work > work-title')?.textContent?.trim() ||
    doc.querySelector('movement-title')?.textContent?.trim() ||
    fallbackTitle.replace(/\.(musicxml|mxl|xml)$/i, '')

  const composer =
    doc.querySelector('identification > creator[type="composer"]')?.textContent?.trim() ||
    undefined

  const scoreParts = Array.from(doc.querySelectorAll('part-list > score-part')).map(
    (sp, idx) => ({
      id: sp.getAttribute('id') || `P${idx + 1}`,
      name: sp.querySelector('part-name')?.textContent?.trim() || `Part ${idx + 1}`,
    })
  )

  const partLabels: Record<string, string> = {}
  for (const sp of scoreParts) {
    partLabels[sp.id] = sp.name
  }

  const partEls = Array.from(doc.querySelectorAll('score-partwise > part'))
  const firstPart = partEls[0]
  if (!firstPart) {
    throw new Error('No <part> elements found in MusicXML.')
  }

  const firstMeasures = Array.from(firstPart.querySelectorAll(':scope > measure'))
  if (firstMeasures.length === 0) {
    throw new Error('No <measure> elements found in MusicXML.')
  }

  // Extract initial divisions, time signature, and key signature (with mode)
  const firstTime = firstPart.querySelector('attributes > time')
  const numerator = Math.max(
    1,
    Number.parseInt(firstTime?.querySelector('beats')?.textContent ?? '4', 10) || 4
  )
  const denominator = Math.max(
    1,
    Number.parseInt(firstTime?.querySelector('beat-type')?.textContent ?? '4', 10) || 4
  )
  const firstDivisions = Math.max(
    1,
    Number.parseInt(
      firstPart.querySelector('attributes > divisions')?.textContent ?? '1',
      10
    ) || 1
  )
  const firstKey = firstPart.querySelector('attributes > key')
  const rawFifths = Number.parseInt(
    firstKey?.querySelector('fifths')?.textContent ?? '0',
    10
  )
  const keyFifths = Number.isFinite(rawFifths) ? Math.max(-7, Math.min(7, rawFifths)) : 0
  const rawMode = firstKey?.querySelector('mode')?.textContent?.trim().toLowerCase()
  const keyMode: 'major' | 'minor' = rawMode === 'minor' ? 'minor' : 'major'
  const keySignature = formatKeySignature(keyFifths, keyMode, 'en')

  // Detect opening pickup (anacrusis) using voice-accurate duration span
  const m0 = firstMeasures[0]
  const m0NumAttr = m0.getAttribute('number')?.trim() ?? ''
  const isImplicit = m0.getAttribute('implicit') === 'yes' || m0NumAttr === '0'
  const fullBarDivisions = firstDivisions * numerator * (4 / denominator)
  const m0Duration = measureSpanInDivisions(m0)

  const hasPickup = isImplicit || (m0Duration > 0 && m0Duration < fullBarDivisions * 0.92)
  const divPerBeat = firstDivisions * (4 / denominator)
  const pickupBeats = hasPickup
    ? Math.max(1, Math.min(numerator - 1, Math.round(m0Duration / Math.max(1, divPerBeat)) || 1))
    : 0
  const totalMeasures = Math.max(1, firstMeasures.length - (hasPickup ? 1 : 0))

  const meter: MeterSpec = {
    numerator,
    denominator,
    pickupBeats,
    totalMeasures,
  }

  // Decide BeatMap lanes: keep individual parts for small ensembles (<=5 parts), group by family for orchestras
  const useIndividualParts = scoreParts.length > 0 && scoreParts.length <= 5
  const familyMap = new Map<string, BeatMapFamily>()
  const partToFamily = new Map<string, string>()

  scoreParts.forEach((sp, idx) => {
    if (useIndividualParts) {
      const famId = sp.id
      const classified = classifyPartFamily(sp.name)
      familyMap.set(famId, {
        id: famId,
        label: sp.name,
        color: classified.id !== 'ensemble' ? classified.color : FAMILY_PALETTE[idx % FAMILY_PALETTE.length],
      })
      partToFamily.set(sp.id, famId)
    } else {
      const classified = classifyPartFamily(sp.name)
      if (!familyMap.has(classified.id)) {
        familyMap.set(classified.id, {
          id: classified.id,
          label: classified.label,
          color: classified.color,
        })
      }
      partToFamily.set(sp.id, classified.id)
    }
  })

  // Extract per-family per-measure activity & articulation from actual notes
  const familyBarActivity = new Map<
    string,
    Map<number, { notes: number; pizz: boolean; staccato: boolean; accent: boolean }>
  >()

  partEls.forEach((pEl, idx) => {
    const pid = pEl.getAttribute('id') || `P${idx + 1}`
    const famId = partToFamily.get(pid) ?? Array.from(familyMap.keys())[0] ?? 'ensemble'
    if (!familyBarActivity.has(famId)) {
      familyBarActivity.set(famId, new Map())
    }
    const barMap = familyBarActivity.get(famId)!

    const measures = Array.from(pEl.querySelectorAll(':scope > measure'))
    let inPizz = false
    measures.forEach((mEl, seqIdx) => {
      const canonicalM = hasPickup ? seqIdx : seqIdx + 1
      if (canonicalM > totalMeasures) return

      const words = Array.from(mEl.querySelectorAll('direction words'))
        .map((w) => w.textContent?.toLowerCase() ?? '')
        .join(' ')
      if (words.includes('pizz')) inPizz = true
      if (words.includes('arco')) inPizz = false

      let activeNotes = 0
      let hasStaccato = false
      let hasAccent = false
      for (const nEl of Array.from(mEl.querySelectorAll(':scope > note'))) {
        if (nEl.querySelector('rest')) continue
        activeNotes++
        if (nEl.querySelector('articulations > staccato')) hasStaccato = true
        if (nEl.querySelector('articulations > accent')) hasAccent = true
      }

      if (activeNotes > 0) {
        const prev = barMap.get(canonicalM) ?? {
          notes: 0,
          pizz: false,
          staccato: false,
          accent: false,
        }
        barMap.set(canonicalM, {
          notes: prev.notes + activeNotes,
          pizz: prev.pizz || inPizz,
          staccato: prev.staccato || hasStaccato,
          accent: prev.accent || hasAccent,
        })
      }
    })
  })

  // Merge contiguous active measures per family into clean BeatMapEvents
  const beatmapEvents: BeatMapEvent[] = []
  for (const [famId, barMap] of familyBarActivity.entries()) {
    const bars = Array.from(barMap.keys()).sort((a, b) => a - b)
    if (bars.length === 0) continue

    let runStart = bars[0]
    let runEnd = bars[0]
    let runNotes = barMap.get(bars[0])!.notes
    let runPizz = barMap.get(bars[0])!.pizz
    let runStacc = barMap.get(bars[0])!.staccato
    let runAccent = barMap.get(bars[0])!.accent

    const flush = () => {
      const len = Math.max(1, runEnd - runStart + 1)
      const avgNotes = runNotes / len
      const intensity = Math.max(0.25, Math.min(0.95, 0.25 + avgNotes * 0.14))
      const articulation: BeatMapEvent['articulation'] = runPizz
        ? 'pizz'
        : runStacc
          ? 'spiccato'
          : runAccent
            ? 'accent'
            : 'legato'
      beatmapEvents.push({
        mStart: runStart,
        mEnd: runEnd,
        tickStart: barBeatToTick(runStart, 1, meter),
        tickEnd: measureEndTick(runEnd, meter),
        familyId: famId,
        intensity: Number(intensity.toFixed(2)),
        articulation,
      })
    }

    for (let i = 1; i < bars.length; i++) {
      const m = bars[i]
      const info = barMap.get(m)!
      const sameArtic = info.pizz === runPizz && info.staccato === runStacc
      if (m === runEnd + 1 && sameArtic) {
        runEnd = m
        runNotes += info.notes
        runAccent = runAccent || info.accent
      } else {
        flush()
        runStart = m
        runEnd = m
        runNotes = info.notes
        runPizz = info.pizz
        runStacc = info.staccato
        runAccent = info.accent
      }
    }
    flush()
  }

  return {
    title: workTitle,
    composer,
    timeSignature: `${numerator}/${denominator}`,
    keySignature,
    keyFifths,
    keyMode,
    meter,
    partLabels,
    beatmapFamilies: Array.from(familyMap.values()),
    beatmapEvents,
  }
}
