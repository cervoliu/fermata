import {
  BeatMapEvent,
  BeatMapFamily,
  IrregularBar,
  MeterChange,
  MeterSpec,
  OrchestralFamilyId,
  TICKS_PER_QUARTER,
} from './types'
import { barBeatToTick, measureEndTick } from './tickMapper'
import { VALID_METER_DENOMINATORS } from './invariants'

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

interface BigRat {
  num: bigint
  den: bigint
}

function gcdBigInt(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a
  let y = b < 0n ? -b : b
  while (y !== 0n) {
    const t = x % y
    x = y
    y = t
  }
  return x === 0n ? 1n : x
}

function addRat(a: BigRat, b: BigRat): BigRat {
  const num = a.num * b.den + b.num * a.den
  const den = a.den * b.den
  const g = gcdBigInt(num, den)
  return { num: num / g, den: den / g }
}

function subRatClampZero(a: BigRat, b: BigRat): BigRat {
  const num = a.num * b.den - b.num * a.den
  if (num <= 0n) return { num: 0n, den: 1n }
  const den = a.den * b.den
  const g = gcdBigInt(num, den)
  return { num: num / g, den: den / g }
}

function maxRat(a: BigRat, b: BigRat): BigRat {
  return a.num * b.den >= b.num * a.den ? a : b
}

function ratQuartersToTicksHalfUp(q: BigRat): number {
  if (q.num <= 0n) return 0
  const scaledNum = q.num * BigInt(TICKS_PER_QUARTER)
  return Number((2n * scaledNum + q.den) / (2n * q.den))
}

function parseBeatsNumerator(raw: string | null | undefined): number | null {
  const txt = (raw ?? '').trim()
  if (!txt) return null
  const parts = txt.split('+').map((p) => p.trim())
  if (parts.length === 0 || parts.some((p) => !/^\d+$/.test(p))) return null
  const sum = parts.reduce((acc, p) => acc + Number.parseInt(p, 10), 0)
  return Number.isInteger(sum) && sum >= 1 && sum <= 64 ? sum : null
}

/**
 * Compute exact rational chronological span of a MusicXML <measure> in quarter notes,
 * tracking <backup>, <forward>, <chord>, and mid-measure <divisions> updates in document order.
 */
function measureSpanInQuarters(
  mEl: Element,
  initialDivisions: number
): { span: BigRat; divisions: number; timeSig: { numerator: number; denominator: number } | null } {
  let cursor: BigRat = { num: 0n, den: 1n }
  let maxCursor: BigRat = { num: 0n, den: 1n }
  let lastNoteStart: BigRat = { num: 0n, den: 1n }
  let divisions = Math.max(1, initialDivisions)
  let timeSig: { numerator: number; denominator: number } | null = null

  for (const child of Array.from(mEl.children)) {
    const tag = child.tagName
    if (tag === 'attributes') {
      const divTxt = child.querySelector(':scope > divisions')?.textContent?.trim() ?? ''
      if (/^\d+$/.test(divTxt)) {
        divisions = Math.max(1, Number.parseInt(divTxt, 10))
      }
      const tEl = child.querySelector(':scope > time')
      if (tEl) {
        const sn = parseBeatsNumerator(tEl.querySelector(':scope > beats')?.textContent)
        const sd = Number.parseInt(tEl.querySelector(':scope > beat-type')?.textContent ?? '', 10)
        if (sn !== null && Number.isInteger(sd) && VALID_METER_DENOMINATORS.has(sd)) {
          timeSig = { numerator: sn, denominator: sd }
        }
      }
    } else if (tag === 'note') {
      if (child.querySelector('grace')) continue
      const d = Number.parseInt(child.querySelector('duration')?.textContent ?? '0', 10)
      const dur = Number.isFinite(d) && d > 0 ? BigInt(d) : 0n
      const durQ: BigRat = { num: dur, den: BigInt(divisions) }
      if (child.querySelector('chord')) {
        maxCursor = maxRat(maxCursor, addRat(lastNoteStart, durQ))
      } else {
        lastNoteStart = cursor
        cursor = addRat(cursor, durQ)
        maxCursor = maxRat(maxCursor, cursor)
      }
    } else if (tag === 'forward') {
      const d = Number.parseInt(child.querySelector('duration')?.textContent ?? '0', 10)
      if (Number.isFinite(d) && d > 0) {
        cursor = addRat(cursor, { num: BigInt(d), den: BigInt(divisions) })
        maxCursor = maxRat(maxCursor, cursor)
      }
    } else if (tag === 'backup') {
      const d = Number.parseInt(child.querySelector('duration')?.textContent ?? '0', 10)
      if (Number.isFinite(d) && d > 0) {
        cursor = subRatClampZero(cursor, { num: BigInt(d), den: BigInt(divisions) })
      }
    }
  }
  return { span: maxCursor, divisions, timeSig }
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

  // Single-pass exact rational Measure Grid extraction (decoupling 480-TPQ bar ticks from meter display)
  const m0 = firstMeasures[0]
  const m0Res = measureSpanInQuarters(m0, 1)
  const numerator = m0Res.timeSig?.numerator ?? 4
  const denominator = m0Res.timeSig?.denominator ?? 4
  let divisions = m0Res.divisions

  const firstKey = firstPart.querySelector('attributes > key')
  const rawFifths = Number.parseInt(
    firstKey?.querySelector('fifths')?.textContent ?? '0',
    10
  )
  const keyFifths = Number.isFinite(rawFifths) ? Math.max(-7, Math.min(7, rawFifths)) : 0
  const rawMode = firstKey?.querySelector('mode')?.textContent?.trim().toLowerCase()
  const keyMode: 'major' | 'minor' = rawMode === 'minor' ? 'minor' : 'major'
  const keySignature = formatKeySignature(keyFifths, keyMode, 'en')

  const openTpb = Math.round((TICKS_PER_QUARTER * 4) / denominator)
  const openNominalTicks = numerator * openTpb
  const m0NumAttr = m0.getAttribute('number')?.trim() ?? ''
  const isImplicit = m0.getAttribute('implicit') === 'yes' || m0NumAttr === '0'
  const m0Ticks = ratQuartersToTicksHalfUp(m0Res.span)

  const hasPickup =
    firstMeasures.length > 1 &&
    (isImplicit || (m0Ticks > 0 && m0Ticks < openNominalTicks))
  const totalMeasures = Math.max(1, firstMeasures.length - (hasPickup ? 1 : 0))

  const changes: MeterChange[] = []
  const irregularBars: IrregularBar[] = []
  let activeNum = numerator
  let activeDen = denominator
  const orderedSigs: string[] = [`${numerator}/${denominator}`]

  if (hasPickup) {
    irregularBars.push({ m: 0, ticks: m0Ticks > 0 ? m0Ticks : openTpb })
  } else if (m0Ticks > 0 && m0Ticks !== openNominalTicks) {
    irregularBars.push({ m: 1, ticks: m0Ticks })
  }

  for (let seqIdx = 1; seqIdx < firstMeasures.length; seqIdx++) {
    const mEl = firstMeasures[seqIdx]
    const canonicalM = hasPickup ? seqIdx : seqIdx + 1
    if (canonicalM > totalMeasures) break

    const mRes = measureSpanInQuarters(mEl, divisions)
    divisions = mRes.divisions
    if (
      mRes.timeSig &&
      (mRes.timeSig.numerator !== activeNum || mRes.timeSig.denominator !== activeDen)
    ) {
      activeNum = mRes.timeSig.numerator
      activeDen = mRes.timeSig.denominator
      changes.push({ m: canonicalM, numerator: activeNum, denominator: activeDen })
      const sigStr = `${activeNum}/${activeDen}`
      if (!orderedSigs.includes(sigStr)) orderedSigs.push(sigStr)
    }

    const actualTicks = ratQuartersToTicksHalfUp(mRes.span)
    if (actualTicks > 0) {
      const nominalTicks = activeNum * Math.round((TICKS_PER_QUARTER * 4) / activeDen)
      if (actualTicks !== nominalTicks) {
        irregularBars.push({ m: canonicalM, ticks: actualTicks })
      }
    }
  }

  const meter: MeterSpec = {
    numerator,
    denominator,
    totalMeasures,
    ...(changes.length > 0 ? { changes } : {}),
    ...(irregularBars.length > 0 ? { irregularBars } : {}),
  }
  const timeSignatureDisplay = orderedSigs.join(' · ')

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
    timeSignature: timeSignatureDisplay,
    keySignature,
    keyFifths,
    keyMode,
    meter,
    partLabels,
    beatmapFamilies: Array.from(familyMap.values()),
    beatmapEvents,
  }
}
