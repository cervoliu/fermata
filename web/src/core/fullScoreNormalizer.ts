import { unzipSync, strFromU8 } from 'fflate'
import { TICKS_PER_QUARTER, type MeterSpec, type ReductionMapMeta } from './types'
import { pickupTicks } from './tickMapper'

const MAX_DECOMPRESSED_XML_BYTES = 50 * 1024 * 1024
const MAX_CONTAINER_XML_BYTES = 1024 * 1024

function stripLeadingSlashes(p: string): string {
  return p.replace(/^\/+/, '').replace(/\\/g, '/')
}

function normalizeZipPath(p: string): string {
  return stripLeadingSlashes(p).toLowerCase()
}

/**
 * Extract MusicXML text from a compressed `.mxl` archive.
 * - Inspects ZIP central-directory headers first (0 bytes inflated) to pick exactly ONE entry (L-R1).
 * - Prefers exact declared pathname in `META-INF/container.xml` before unambiguous case-insensitive fallback (M-R6).
 * - Enforces pre- and post-inflation byte bounds before allocating large buffers (M-06).
 */
export function extractMusicXmlFromMxlBuffer(
  buf: Uint8Array,
  missingMsg = 'No MusicXML file found inside the .mxl archive.'
): string {
  // Pass 0: Inspect archive headers with zero inflation (retaining stored size & compression — M-06)
  const entries: Array<{
    name: string
    size: number
    originalSize: number
    compression: number
  }> = []
  unzipSync(buf, {
    filter: (file) => {
      entries.push({
        name: file.name,
        size: file.size,
        originalSize: file.originalSize,
        compression: file.compression,
      })
      return false
    },
  })

  const validateEntryBounds = (
    entry: { name: string; size: number; originalSize: number; compression: number },
    maxBytes: number,
    label: string
  ): void => {
    if (entry.compression === 0 && entry.size !== entry.originalSize) {
      throw new Error(`Malformed stored ZIP entry "${entry.name}" (${label}): size mismatch.`)
    }
    if (Math.max(entry.size, entry.originalSize) > maxBytes) {
      throw new Error(`Decompressed ${label} exceeds maximum supported size.`)
    }
  }

  // Select at most ONE container.xml entry (preferring exact case, rejecting ambiguous aliases — L-R1)
  const containerMatches = entries.filter(
    (e) => normalizeZipPath(e.name) === 'meta-inf/container.xml'
  )
  let chosenContainerEntry: (typeof entries)[number] | null = null
  if (containerMatches.length === 1) {
    validateEntryBounds(containerMatches[0], MAX_CONTAINER_XML_BYTES, 'container.xml')
    chosenContainerEntry = containerMatches[0]
  } else if (containerMatches.length > 1) {
    const literal = containerMatches.filter((e) => e.name === 'META-INF/container.xml')
    const exact =
      literal.length === 1
        ? literal
        : containerMatches.filter((e) => stripLeadingSlashes(e.name) === 'META-INF/container.xml')
    if (exact.length === 1) {
      validateEntryBounds(exact[0], MAX_CONTAINER_XML_BYTES, 'container.xml')
      chosenContainerEntry = exact[0]
    } else {
      throw new Error('Ambiguous duplicate META-INF/container.xml entries in .mxl archive.')
    }
  }

  let rawDeclaredRootPath: string | null = null
  if (chosenContainerEntry) {
    const chosenContainerName = chosenContainerEntry.name
    let inflatedOne = false
    const containerFiles = unzipSync(buf, {
      filter: (file) => {
        if (inflatedOne || file.name !== chosenContainerName) return false
        if (Math.max(file.size, file.originalSize) > MAX_CONTAINER_XML_BYTES) return false
        inflatedOne = true
        return true
      },
    })
    const containerEntry = containerFiles[chosenContainerName]
    if (containerEntry && containerEntry.byteLength <= MAX_CONTAINER_XML_BYTES) {
      try {
        const containerText = strFromU8(containerEntry)
        const parser = new DOMParser()
        const cDoc = parser.parseFromString(containerText, 'application/xml')
        if (!cDoc.querySelector('parsererror')) {
          const rootfiles = Array.from(cDoc.querySelectorAll('rootfile'))
          for (const rf of rootfiles) {
            const fullPath = rf.getAttribute('full-path')?.trim()
            if (fullPath) {
              rawDeclaredRootPath = fullPath
              break
            }
          }
        }
      } catch {
        // Fall back to extension scan below
      }
    }
  }

  // Pick exactly ONE score XML entry (M-R6 & L-01: literal match > unambiguous exact-case > unambiguous CI)
  let targetEntry: (typeof entries)[number] | null = null
  if (rawDeclaredRootPath) {
    const literalMatches = entries.filter((e) => e.name === rawDeclaredRootPath)
    if (literalMatches.length === 1) {
      targetEntry = literalMatches[0]
    } else if (literalMatches.length > 1) {
      throw new Error(`Ambiguous duplicate rootfile entries for "${rawDeclaredRootPath}".`)
    } else {
      const strippedDeclared = stripLeadingSlashes(rawDeclaredRootPath)
      const exactMatches = entries.filter((e) => stripLeadingSlashes(e.name) === strippedDeclared)
      if (exactMatches.length === 1) {
        targetEntry = exactMatches[0]
      } else if (exactMatches.length > 1) {
        throw new Error(`Ambiguous normalized rootfile aliases for "${rawDeclaredRootPath}".`)
      } else {
        const lowerDeclared = strippedDeclared.toLowerCase()
        const ciMatches = entries.filter((e) => normalizeZipPath(e.name) === lowerDeclared)
        if (ciMatches.length === 1) {
          targetEntry = ciMatches[0]
        } else if (ciMatches.length > 1) {
          throw new Error(`Ambiguous case-insensitive rootfile matches for "${rawDeclaredRootPath}".`)
        }
      }
    }
  }

  if (!targetEntry) {
    targetEntry =
      entries.find((e) => {
        const norm = normalizeZipPath(e.name)
        return (norm.endsWith('.musicxml') || norm.endsWith('.xml')) && !norm.startsWith('meta-inf/')
      }) ?? null
  }

  if (!targetEntry) {
    throw new Error(missingMsg)
  }
  validateEntryBounds(targetEntry, MAX_DECOMPRESSED_XML_BYTES, 'MusicXML')

  // Inflate ONLY the single chosen entry
  const chosenName = targetEntry.name
  let inflatedScore = false
  const targetFiles = unzipSync(buf, {
    filter: (file) => {
      if (inflatedScore || file.name !== chosenName) return false
      if (Math.max(file.size, file.originalSize) > MAX_DECOMPRESSED_XML_BYTES) return false
      inflatedScore = true
      return true
    },
  })

  const xmlBytes = targetFiles[chosenName]
  if (!xmlBytes) {
    throw new Error(missingMsg)
  }
  if (xmlBytes.byteLength > MAX_DECOMPRESSED_XML_BYTES) {
    throw new Error('Decompressed MusicXML exceeds maximum supported size.')
  }
  const text = strFromU8(xmlBytes)
  if (!text.trim()) {
    throw new Error(missingMsg)
  }
  return text
}

/**
 * Safely validate optional reduction-map timing metadata without throwing on malformed files.
 */
export function validateReductionMapMeta(raw: unknown): ReductionMapMeta | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const obj = raw as Record<string, unknown>
  const trimmedLeadInBars =
    typeof obj.trimmedLeadInBars === 'number' &&
    Number.isInteger(obj.trimmedLeadInBars) &&
    obj.trimmedLeadInBars >= 0 &&
    obj.trimmedLeadInBars <= 64
      ? obj.trimmedLeadInBars
      : 0
  const hasPickup = Boolean(obj.hasPickup)
  const pickupTrimQl =
    typeof obj.pickupTrimQl === 'number' && Number.isFinite(obj.pickupTrimQl) && obj.pickupTrimQl >= 0
      ? obj.pickupTrimQl
      : 0
  const pickupPadLeftQl =
    typeof obj.pickupPadLeftQl === 'number' &&
    Number.isFinite(obj.pickupPadLeftQl) &&
    obj.pickupPadLeftQl >= 0
      ? obj.pickupPadLeftQl
      : 0
  const totalMeasures =
    typeof obj.totalMeasures === 'number' &&
    Number.isInteger(obj.totalMeasures) &&
    obj.totalMeasures > 0
      ? obj.totalMeasures
      : undefined
  const schemaVersion =
    typeof obj.schemaVersion === 'number' && Number.isInteger(obj.schemaVersion)
      ? obj.schemaVersion
      : undefined

  return {
    schemaVersion,
    trimmedLeadInBars,
    hasPickup,
    pickupTrimQl,
    pickupPadLeftQl,
    totalMeasures,
  }
}

interface RhythmicNotation {
  type: string
  dots: number
}

const RHYTHMIC_TABLE: ReadonlyArray<{ ql: number; type: string; dots: number }> = [
  { ql: 6, type: 'whole', dots: 1 },
  { ql: 4, type: 'whole', dots: 0 },
  { ql: 3, type: 'half', dots: 1 },
  { ql: 2, type: 'half', dots: 0 },
  { ql: 1.5, type: 'quarter', dots: 1 },
  { ql: 1, type: 'quarter', dots: 0 },
  { ql: 0.75, type: 'eighth', dots: 1 },
  { ql: 0.5, type: 'eighth', dots: 0 },
  { ql: 0.375, type: '16th', dots: 1 },
  { ql: 0.25, type: '16th', dots: 0 },
  { ql: 0.1875, type: '32nd', dots: 1 },
  { ql: 0.125, type: '32nd', dots: 0 },
  { ql: 0.0625, type: '64th', dots: 0 },
]

function decomposeRestDuration(durDivs: number, divisions: number): Array<{ divs: number } & RhythmicNotation> {
  const out: Array<{ divs: number } & RhythmicNotation> = []
  let rem = durDivs
  let guard = 0
  while (rem > 0 && guard++ < 8) {
    const remQl = rem / divisions
    // Try exact match first
    let picked = RHYTHMIC_TABLE.find((r) => Math.abs(r.ql - remQl) < 1e-4)
    if (!picked) {
      picked = RHYTHMIC_TABLE.find((r) => r.ql <= remQl + 1e-4)
    }
    if (!picked) {
      out.push({ divs: rem, type: '64th', dots: 0 })
      break
    }
    const pieceDivs = Math.min(rem, Math.max(1, Math.round(picked.ql * divisions)))
    out.push({ divs: pieceDivs, type: picked.type, dots: picked.dots })
    rem -= pieceDivs
  }
  return out
}

function directChildrenByTag(parent: Element, tagName: string): Element[] {
  const out: Element[] = []
  for (const child of Array.from(parent.children)) {
    if (child.tagName === tagName) out.push(child)
  }
  return out
}

function directChildByTag(parent: Element, tagName: string): Element | null {
  for (const child of Array.from(parent.children)) {
    if (child.tagName === tagName) return child
  }
  return null
}

function measureHasAnySoundingNote(measureEl: Element): boolean {
  for (const child of Array.from(measureEl.children)) {
    if (child.tagName !== 'note') continue
    if (!directChildByTag(child, 'rest')) return true
  }
  return false
}

/** Parse a strict integer (rejecting fractional strings like "1.9" — H-R1). */
function parseStrictIntText(el: Element | null, label = 'value'): number | null {
  if (!el || el.textContent === null) return null
  const raw = el.textContent.trim()
  if (!raw) return null
  if (!/^[+-]?\d+$/.test(raw)) {
    throw new Error(`Unsupported non-integer ${label} "${raw}" in MusicXML pickup chronology.`)
  }
  const v = Number(raw)
  return Number.isSafeInteger(v) ? v : null
}

/** Parse a finite numeric value (preserving fractional <offset> values like "4.5" — M-R1). */
function parseFiniteNumberText(el: Element | null): number | null {
  if (!el || el.textContent === null) return null
  const raw = el.textContent.trim()
  if (!raw) return null
  const v = Number(raw)
  return Number.isFinite(v) ? v : null
}

function formatOffsetValue(val: number): string {
  const rounded = Math.round(val * 10000) / 10000
  return Number.isInteger(rounded) ? String(rounded) : String(rounded)
}

interface CumulativeAttributes {
  divisions: Element | null
  keys: Map<string, Element>
  times: Map<string, Element>
  staves: Element | null
  clefs: Map<string, Element>
  transposes: Map<string, Element>
}

function createEmptyAttributes(): CumulativeAttributes {
  return {
    divisions: null,
    keys: new Map(),
    times: new Map(),
    staves: null,
    clefs: new Map(),
    transposes: new Map(),
  }
}

function collectAttributesFromMeasure(measureEl: Element, acc: CumulativeAttributes): void {
  for (const attrEl of directChildrenByTag(measureEl, 'attributes')) {
    for (const child of Array.from(attrEl.children)) {
      const tag = child.tagName
      const numKey = child.getAttribute('number') ?? ''
      if (tag === 'divisions') acc.divisions = child.cloneNode(true) as Element
      else if (tag === 'key') acc.keys.set(numKey, child.cloneNode(true) as Element)
      else if (tag === 'time') acc.times.set(numKey, child.cloneNode(true) as Element)
      else if (tag === 'staves') acc.staves = child.cloneNode(true) as Element
      else if (tag === 'clef') acc.clefs.set(numKey || '1', child.cloneNode(true) as Element)
      else if (tag === 'transpose') acc.transposes.set(numKey, child.cloneNode(true) as Element)
    }
  }
}

function mergeMigratedAttributesIntoMeasure(
  doc: Document,
  targetMeasure: Element,
  migrated: CumulativeAttributes
): void {
  const existing = createEmptyAttributes()
  collectAttributesFromMeasure(targetMeasure, existing)

  let targetAttr = directChildByTag(targetMeasure, 'attributes')
  const needDiv = !existing.divisions && migrated.divisions
  const needStaves = !existing.staves && migrated.staves
  const missingKeys = Array.from(migrated.keys.entries()).filter(([k]) => !existing.keys.has(k))
  const missingTimes = Array.from(migrated.times.entries()).filter(([k]) => !existing.times.has(k))
  const missingClefs = Array.from(migrated.clefs.entries()).filter(([k]) => !existing.clefs.has(k))
  const missingTransposes = Array.from(migrated.transposes.entries()).filter(
    ([k]) => !existing.transposes.has(k)
  )

  if (
    !needDiv &&
    !needStaves &&
    missingKeys.length === 0 &&
    missingTimes.length === 0 &&
    missingClefs.length === 0 &&
    missingTransposes.length === 0
  ) {
    return
  }

  if (!targetAttr) {
    targetAttr = doc.createElement('attributes')
    const firstNonPrint = Array.from(targetMeasure.children).find((c) => c.tagName !== 'print')
    if (firstNonPrint) targetMeasure.insertBefore(targetAttr, firstNonPrint)
    else targetMeasure.appendChild(targetAttr)
  }

  // Insert in canonical MusicXML <attributes> child order:
  // divisions, key, time, staves, clef, transpose
  const orderedToInsert: Element[] = []
  if (needDiv && migrated.divisions) orderedToInsert.push(migrated.divisions.cloneNode(true) as Element)
  for (const [, el] of missingKeys) orderedToInsert.push(el.cloneNode(true) as Element)
  for (const [, el] of missingTimes) orderedToInsert.push(el.cloneNode(true) as Element)
  if (needStaves && migrated.staves) orderedToInsert.push(migrated.staves.cloneNode(true) as Element)
  for (const [, el] of missingClefs) orderedToInsert.push(el.cloneNode(true) as Element)
  for (const [, el] of missingTransposes) orderedToInsert.push(el.cloneNode(true) as Element)

  // Rebuild attributes children in canonical MusicXML schema order
  const combined = [...orderedToInsert, ...Array.from(targetAttr.children)]
  const rank = (tag: string): number => {
    switch (tag) {
      case 'footnote': return 0
      case 'level': return 1
      case 'divisions': return 2
      case 'key': return 3
      case 'time': return 4
      case 'staves': return 5
      case 'part-symbol': return 6
      case 'instruments': return 7
      case 'clef': return 8
      case 'staff-details': return 9
      case 'transpose': return 10
      default: return 11
    }
  }
  combined.sort((a, b) => rank(a.tagName) - rank(b.tagName))
  while (targetAttr.firstChild) targetAttr.removeChild(targetAttr.firstChild)
  for (const el of combined) targetAttr.appendChild(el)
}

function getDirectionTempoKey(dirEl: Element): string | null {
  const soundEl = directChildByTag(dirEl, 'sound')
  const tempoAttr = soundEl?.getAttribute('tempo')?.trim()
  if (tempoAttr) return `tempo:${tempoAttr}`
  const metro = dirEl.querySelector('direction-type > metronome')
  if (metro) {
    const unit = metro.querySelector('beat-unit')?.textContent?.trim() ?? ''
    const perMin = metro.querySelector('per-minute')?.textContent?.trim() ?? ''
    if (unit || perMin) return `metro:${unit}=${perMin}`
  }
  return null
}

function isPureTempoDirection(dirEl: Element): boolean {
  const dtypes = directChildrenByTag(dirEl, 'direction-type')
  const hasVisibleNonTempo = dtypes.some((dt) =>
    Array.from(dt.children).some((ch) => ch.tagName !== 'metronome' && ch.tagName !== 'words')
  )
  return !hasVisibleNonTempo && getDirectionTempoKey(dirEl) !== null
}

function buildExplicitRestElement(
  doc: Document,
  sourceNoteEl: Element,
  durDivs: number,
  notation: RhythmicNotation
): Element {
  const noteEl = doc.createElement('note')
  const restEl = doc.createElement('rest')
  noteEl.appendChild(restEl)

  const durEl = doc.createElement('duration')
  durEl.textContent = String(durDivs)
  noteEl.appendChild(durEl)

  const voiceEl = directChildByTag(sourceNoteEl, 'voice')
  if (voiceEl) noteEl.appendChild(voiceEl.cloneNode(true))

  const typeEl = doc.createElement('type')
  typeEl.textContent = notation.type
  noteEl.appendChild(typeEl)

  for (let d = 0; d < notation.dots; d++) {
    noteEl.appendChild(doc.createElement('dot'))
  }

  const staffEl = directChildByTag(sourceNoteEl, 'staff')
  if (staffEl) noteEl.appendChild(staffEl.cloneNode(true))

  return noteEl
}

interface TimelineItem {
  kind: 'note' | 'forward' | 'direction' | 'other'
  onset: number
  end: number
  isChord: boolean
  el: Element
  /** Original `<offset sound="...">` attribute preserved across rebasing (H-01 / M-R1) */
  offsetSoundAttr?: string | null
  /** Original playback anchor cursor when `<offset sound="no">` decouples sound from visual onset (M-R1) */
  soundOnset?: number | null
}

/**
 * Insert `<offset>` in canonical MusicXML `<direction>` child order:
 * after `<direction-type>`s and before `<footnote>`, `<level>`, `<voice>`, `<staff>`, `<sound>`.
 */
function insertDirectionOffsetInOrder(
  doc: Document,
  dirEl: Element,
  offsetValue: number,
  soundAttr?: string | null
): void {
  const existing = directChildByTag(dirEl, 'offset')
  if (existing) dirEl.removeChild(existing)
  if (Math.abs(offsetValue) < 1e-6) return

  const offEl = doc.createElement('offset')
  if (soundAttr) offEl.setAttribute('sound', soundAttr)
  offEl.textContent = formatOffsetValue(offsetValue)

  const insertBeforeEl = Array.from(dirEl.children).find((c) => c.tagName !== 'direction-type')
  if (insertBeforeEl) dirEl.insertBefore(offEl, insertBeforeEl)
  else dirEl.appendChild(offEl)
}

/**
 * Compare an integer division span against an unrounded exact quarterLength*divisions target (H-R1):
 * exact (0) when `ql * divisions` is an integer, strictly < 0.5 otherwise (nearest representable integer only).
 */
function matchesExactQuarterLengthSpan(
  spanDivs: number,
  targetQl: number,
  divisions: number
): boolean {
  if (spanDivs <= 0) return false
  const exact = targetQl * divisions
  if (exact <= 0) return false
  const isInt = Math.abs(exact - Math.round(exact)) < 1e-6
  if (isInt) {
    return spanDivs === Math.round(exact)
  }
  return Math.abs(spanDivs - exact) < 0.5 - 1e-6
}

function trimMeasureOpening(
  doc: Document,
  measureEl: Element,
  divisions: number,
  trimDivs: number,
  expectedPickupQl: number,
  migratedTempoDir: Element | null
): void {
  const headerEls: Element[] = []
  const trailerEls: Element[] = []
  const items: TimelineItem[] = []

  let cursor = 0
  let lastNonChordOnset = 0
  let sawAnyEvent = false

  for (const child of Array.from(measureEl.children)) {
    const tag = child.tagName
    if (tag === 'print' || tag === 'attributes') {
      if (sawAnyEvent && tag === 'attributes' && directChildByTag(child, 'divisions')) {
        throw new Error('Mid-measure <divisions> change in pickup bar is unsupported.')
      }
      if (!sawAnyEvent) headerEls.push(child)
      else items.push({ kind: 'other', onset: cursor, end: cursor, isChord: false, el: child })
      continue
    }
    if (tag === 'barline') {
      trailerEls.push(child)
      continue
    }
    if (tag === 'backup') {
      const dur = parseStrictIntText(directChildByTag(child, 'duration'), 'backup duration') ?? 0
      if (dur < 0) throw new Error('Negative <backup> duration in pickup bar.')
      cursor -= dur
      if (cursor < -1) {
        throw new Error(`Invalid <backup> cursor (${cursor}) in pickup bar.`)
      }
      cursor = Math.max(0, cursor)
      continue
    }
    if (tag === 'forward') {
      sawAnyEvent = true
      const dur = parseStrictIntText(directChildByTag(child, 'duration'), 'forward duration') ?? 0
      if (dur < 0) throw new Error('Negative <forward> duration in pickup bar.')
      const onset = cursor
      const end = cursor + dur
      cursor = end
      items.push({ kind: 'forward', onset, end, isChord: false, el: child })
      continue
    }
    if (tag === 'note') {
      sawAnyEvent = true
      const isGrace = directChildByTag(child, 'grace') !== null
      const isChord = directChildByTag(child, 'chord') !== null
      const isRest = directChildByTag(child, 'rest') !== null
      const dur = isGrace
        ? 0
        : (parseStrictIntText(directChildByTag(child, 'duration'), 'note duration') ?? 0)
      const onset = isChord ? lastNonChordOnset : cursor
      const end = onset + dur
      // M-07: Always update chord-root onset for every non-chord note (including grace notes);
      // advance cursor only for duration-bearing notes.
      if (!isChord) {
        lastNonChordOnset = onset
        if (!isGrace) {
          cursor = end
        }
      }
      if (!isRest && onset < trimDivs) {
        throw new Error(
          `Cannot trim pickup by ${trimDivs} divs: sounding/grace note starts at ${onset}.`
        )
      }
      items.push({ kind: 'note', onset, end, isChord, el: child })
      continue
    }
    if (tag === 'direction') {
      const offsetEl = directChildByTag(child, 'offset')
      const offset = parseFiniteNumberText(offsetEl) ?? 0
      const soundAttr = offsetEl?.getAttribute('sound') ?? null
      const resolvedVisualOnset = cursor + offset
      // M-R1: In MusicXML, `<offset sound="no">` (or omitted `sound`, default "no") applies only
      // to visual placement; any `<sound>` child applies at `cursor`, not `cursor + offset`.
      const hasSoundChild = directChildByTag(child, 'sound') !== null
      const soundAppliesOffset = soundAttr === 'yes'
      const resolvedSoundOnset =
        hasSoundChild && !soundAppliesOffset && Math.abs(offset) > 1e-6 ? cursor : null
      items.push({
        kind: 'direction',
        onset: resolvedVisualOnset,
        end: resolvedVisualOnset,
        isChord: false,
        el: child,
        offsetSoundAttr: soundAttr,
        soundOnset: resolvedSoundOnset,
      })
      continue
    }
    // Harmony, sound, bookmark, etc.
    if (!sawAnyEvent) headerEls.push(child)
    else items.push({ kind: 'other', onset: cursor, end: cursor, isChord: false, el: child })
  }

  // Filter, clip, and rebase retained items to shifted timeline [0, expectedPickupDivs]
  const retained: TimelineItem[] = []
  const seenDirectionKeysAtOnset = new Set<string>()
  let hasOpeningTempo = false

  for (const item of items) {
    if (item.kind === 'direction') {
      const visualKept = item.onset >= trimDivs - 1e-6
      const soundDecoupled = item.soundOnset !== null && item.soundOnset !== undefined
      const soundKept = soundDecoupled && item.soundOnset! >= trimDivs - 1e-6

      if (!visualKept && !soundKept) continue

      const clonedDir = item.el.cloneNode(true) as Element
      const offEl = directChildByTag(clonedDir, 'offset')
      if (offEl) clonedDir.removeChild(offEl)

      // M-R1 & M-01: If `<offset sound="no">` decoupled `<sound>` from visual placement, split `<sound>`
      // into a schema-valid `<direction>` (with empty `<direction-type><words/></direction-type>` and
      // `offsetSoundAttr: 'yes'` so any nonzero reconstructed offset applies to playback!).
      if (soundDecoupled) {
        const soundEl = directChildByTag(clonedDir, 'sound')
        if (soundEl) {
          clonedDir.removeChild(soundEl)
          if (soundKept) {
            const shiftedSoundOnset = Math.max(0, item.soundOnset! - trimDivs)
            const soundDir = doc.createElement('direction')
            const dirType = doc.createElement('direction-type')
            dirType.appendChild(doc.createElement('words'))
            soundDir.appendChild(dirType)
            soundDir.appendChild(soundEl)
            const tempoKey = getDirectionTempoKey(soundDir)
            const dedupeKey = tempoKey ? `${shiftedSoundOnset}:${tempoKey}` : null
            if (!dedupeKey || !seenDirectionKeysAtOnset.has(dedupeKey)) {
              if (dedupeKey) {
                seenDirectionKeysAtOnset.add(dedupeKey)
                if (shiftedSoundOnset === 0) hasOpeningTempo = true
              }
              retained.push({
                kind: 'direction',
                onset: shiftedSoundOnset,
                end: shiftedSoundOnset,
                isChord: false,
                el: soundDir,
                offsetSoundAttr: 'yes',
              })
            }
          }
        }
      }

      if (!visualKept) continue
      const shiftedOnset = Math.max(0, item.onset - trimDivs)
      const tempoKey = getDirectionTempoKey(clonedDir)
      if (tempoKey) {
        const dedupeKey = `${shiftedOnset}:${tempoKey}`
        if (seenDirectionKeysAtOnset.has(dedupeKey)) continue
        seenDirectionKeysAtOnset.add(dedupeKey)
        if (shiftedOnset === 0) hasOpeningTempo = true
      }
      const hasRemainingSound = directChildByTag(clonedDir, 'sound') !== null
      retained.push({
        kind: 'direction',
        onset: shiftedOnset,
        end: shiftedOnset,
        isChord: false,
        el: clonedDir,
        // M-01: Coincident visual+sound directions acquiring a nonzero reconstructed offset must
        // carry sound="yes" (even if original offset was an explicit `<offset sound="no">0</offset>`).
        offsetSoundAttr: hasRemainingSound ? 'yes' : item.offsetSoundAttr ?? null,
      })
      continue
    }

    if (item.kind === 'forward') {
      if (item.end <= trimDivs) continue
      const newOnset = Math.max(0, item.onset - trimDivs)
      const newEnd = item.end - trimDivs
      const newDur = newEnd - newOnset
      if (newDur <= 0) continue
      const cloned = item.el.cloneNode(true) as Element
      const durEl = directChildByTag(cloned, 'duration')
      if (durEl) durEl.textContent = String(newDur)
      retained.push({ kind: 'forward', onset: newOnset, end: newEnd, isChord: false, el: cloned })
      continue
    }

    if (item.kind === 'note') {
      const isRest = directChildByTag(item.el, 'rest') !== null
      if (isRest) {
        if (item.end <= trimDivs) continue
        if (item.onset < trimDivs && item.end > trimDivs) {
          const newOnset = 0
          const newEnd = item.end - trimDivs
          const parts = decomposeRestDuration(newEnd - newOnset, divisions)
          let acc = newOnset
          for (const part of parts) {
            const restNote = buildExplicitRestElement(doc, item.el, part.divs, part)
            retained.push({
              kind: 'note',
              onset: acc,
              end: acc + part.divs,
              isChord: false,
              el: restNote,
            })
            acc += part.divs
          }
          continue
        }
      }
      const newOnset = Math.max(0, item.onset - trimDivs)
      const newEnd = Math.max(newOnset, item.end - trimDivs)
      retained.push({
        kind: 'note',
        onset: newOnset,
        end: newEnd,
        isChord: item.isChord,
        el: item.el.cloneNode(true) as Element,
      })
      continue
    }

    if (item.onset >= trimDivs) {
      retained.push({
        kind: 'other',
        onset: item.onset - trimDivs,
        end: item.end - trimDivs,
        isChord: false,
        el: item.el.cloneNode(true) as Element,
      })
    }
  }

  // Carry forward opening tempo from dropped lead-in measure only if retained pickup has none
  if (!hasOpeningTempo && migratedTempoDir) {
    const tempoCopy = migratedTempoDir.cloneNode(true) as Element
    const offEl = directChildByTag(tempoCopy, 'offset')
    if (offEl) tempoCopy.removeChild(offEl)
    retained.unshift({
      kind: 'direction',
      onset: 0,
      end: 0,
      isChord: false,
      el: tempoCopy,
      offsetSoundAttr: null,
    })
  }

  // Pass 2: Rebuild measure XML with exact <backup>/<forward> cursor chronology.
  const retainedDirections = retained
    .filter((it) => it.kind === 'direction')
    .sort((a, b) => a.onset - b.onset)
  const retainedEvents = retained.filter((it) => it.kind !== 'direction')
  let dirIdx = 0

  const rebuilt: Element[] = [...headerEls]
  let outCursor = 0
  let maxEnd = 0

  const emitDirectionsStrictlyBefore = (upperBound: number) => {
    while (dirIdx < retainedDirections.length && retainedDirections[dirIdx].onset < upperBound - 1e-6) {
      const d = retainedDirections[dirIdx++]
      insertDirectionOffsetInOrder(doc, d.el, d.onset - outCursor, d.offsetSoundAttr)
      rebuilt.push(d.el)
    }
  }

  const emitDirectionsAtOrBefore = (upperBound: number) => {
    while (dirIdx < retainedDirections.length && retainedDirections[dirIdx].onset <= upperBound + 1e-6) {
      const d = retainedDirections[dirIdx++]
      insertDirectionOffsetInOrder(doc, d.el, d.onset - outCursor, d.offsetSoundAttr)
      rebuilt.push(d.el)
    }
  }

  emitDirectionsAtOrBefore(0)

  for (const item of retainedEvents) {
    if (item.isChord) {
      rebuilt.push(item.el)
      maxEnd = Math.max(maxEnd, item.end)
      continue
    }

    if (item.onset < outCursor) {
      const backupEl = doc.createElement('backup')
      const durEl = doc.createElement('duration')
      durEl.textContent = String(outCursor - item.onset)
      backupEl.appendChild(durEl)
      rebuilt.push(backupEl)
      outCursor = item.onset
    } else if (item.onset > outCursor) {
      emitDirectionsStrictlyBefore(item.onset)
      const fwdEl = doc.createElement('forward')
      const durEl = doc.createElement('duration')
      durEl.textContent = String(item.onset - outCursor)
      fwdEl.appendChild(durEl)
      rebuilt.push(fwdEl)
      outCursor = item.onset
    }

    if (item.end > outCursor) {
      emitDirectionsStrictlyBefore(item.end)
    } else {
      emitDirectionsAtOrBefore(outCursor)
    }

    rebuilt.push(item.el)
    if (item.kind === 'note' || item.kind === 'forward') {
      outCursor = item.end
      maxEnd = Math.max(maxEnd, item.end)
    }
  }

  emitDirectionsAtOrBefore(Number.POSITIVE_INFINITY)
  rebuilt.push(...trailerEls)

  // H-R1: Strict unrounded pickup span validation (never accept empty/zero-length or full-bar pickup!)
  if (!matchesExactQuarterLengthSpan(maxEnd, expectedPickupQl, divisions)) {
    throw new Error(
      `Normalized pickup bar span (${maxEnd} divs) does not match expected pickup (${expectedPickupQl * divisions} divs).`
    )
  }

  let verifyCursor = 0
  for (const el of rebuilt) {
    if (el.tagName === 'backup') {
      verifyCursor -= parseStrictIntText(directChildByTag(el, 'duration'), 'backup duration') ?? 0
      if (verifyCursor < 0) {
        throw new Error(`Rebuilt pickup bar produced negative cursor (${verifyCursor}).`)
      }
    } else if (el.tagName === 'forward') {
      verifyCursor += parseStrictIntText(directChildByTag(el, 'duration'), 'forward duration') ?? 0
    } else if (el.tagName === 'note') {
      if (!directChildByTag(el, 'chord') && !directChildByTag(el, 'grace')) {
        verifyCursor += parseStrictIntText(directChildByTag(el, 'duration'), 'note duration') ?? 0
      }
    }
  }

  while (measureEl.firstChild) measureEl.removeChild(measureEl.firstChild)
  for (const el of rebuilt) measureEl.appendChild(el)
}

function measureMaxSpanDivisions(measureEl: Element): number {
  let cursor = 0
  let maxEnd = 0
  for (const child of Array.from(measureEl.children)) {
    if (child.tagName === 'backup') {
      cursor = Math.max(
        0,
        cursor - (parseStrictIntText(directChildByTag(child, 'duration'), 'backup duration') ?? 0)
      )
    } else if (child.tagName === 'forward') {
      cursor += parseStrictIntText(directChildByTag(child, 'duration'), 'forward duration') ?? 0
      maxEnd = Math.max(maxEnd, cursor)
    } else if (child.tagName === 'note') {
      if (!directChildByTag(child, 'chord') && !directChildByTag(child, 'grace')) {
        cursor += parseStrictIntText(directChildByTag(child, 'duration'), 'note duration') ?? 0
        maxEnd = Math.max(maxEnd, cursor)
      }
    }
  }
  return maxEnd
}

/**
 * Clean up duplicate or negative-offset directions in a measure when no pickup trim occurred.
 */
function sanitizeOpeningDirections(measureEl: Element, migratedTempoDir: Element | null): void {
  let cursor = 0
  const seenKeys = new Set<string>()
  let hasOpeningTempo = false

  for (const child of Array.from(measureEl.children)) {
    if (child.tagName === 'backup') {
      cursor = Math.max(
        0,
        cursor - (parseStrictIntText(directChildByTag(child, 'duration'), 'backup duration') ?? 0)
      )
    } else if (child.tagName === 'forward') {
      cursor += parseStrictIntText(directChildByTag(child, 'duration'), 'forward duration') ?? 0
    } else if (child.tagName === 'note') {
      if (!directChildByTag(child, 'chord') && !directChildByTag(child, 'grace')) {
        cursor += parseStrictIntText(directChildByTag(child, 'duration'), 'note duration') ?? 0
      }
    } else if (child.tagName === 'direction') {
      const offset = parseFiniteNumberText(directChildByTag(child, 'offset')) ?? 0
      const resolvedOnset = cursor + offset
      if (resolvedOnset < -1e-6) {
        measureEl.removeChild(child)
        continue
      }
      const tempoKey = getDirectionTempoKey(child)
      if (tempoKey) {
        const dedupeKey = `${resolvedOnset}:${tempoKey}`
        if (seenKeys.has(dedupeKey)) {
          measureEl.removeChild(child)
          continue
        }
        seenKeys.add(dedupeKey)
        if (Math.abs(resolvedOnset) < 1e-6) hasOpeningTempo = true
      }
    }
  }

  if (!hasOpeningTempo && migratedTempoDir) {
    const copy = migratedTempoDir.cloneNode(true) as Element
    const offEl = directChildByTag(copy, 'offset')
    if (offEl) copy.removeChild(offEl)
    const firstEvent = Array.from(measureEl.children).find(
      (c) => c.tagName !== 'print' && c.tagName !== 'attributes'
    )
    if (firstEvent) measureEl.insertBefore(copy, firstEvent)
    else measureEl.appendChild(copy)
  }
}

const DEFAULT_INK_COLORS = new Set(['#000', '#000000', '#ff000000', 'black'])

function isNonDefaultColor(raw: string | null): boolean {
  if (!raw) return false
  const normalized = raw.trim().toLowerCase()
  if (!normalized) return false
  return !DEFAULT_INK_COLORS.has(normalized)
}

/**
 * Strip third-party analytical/editorial `<lyric>` overlays embedded in corpus scores
 * (e.g. OpenScore / MuseScore thematic motif markers encoded as `<lyric color="#FF0000">a</lyric>`
 * or hidden `<lyric print-object="no">`), while preserving standard vocal lyrics.
 */
function stripAnalyticalLyrics(doc: Document): void {
  for (const lyricEl of Array.from(doc.querySelectorAll('part > measure > note > lyric'))) {
    const isHidden = lyricEl.getAttribute('print-object')?.trim().toLowerCase() === 'no'
    const hasColoredLyric = isNonDefaultColor(lyricEl.getAttribute('color'))
    const hasColoredText =
      !hasColoredLyric &&
      Array.from(lyricEl.children).some(
        (ch) => ch.tagName === 'text' && isNonDefaultColor(ch.getAttribute('color'))
      )
    if (isHidden || hasColoredLyric || hasColoredText) {
      lyricEl.parentNode?.removeChild(lyricEl)
    }
  }
}

const PUNCTUATION_ONLY_WORDS_RE = /^[\s.,\-_•·]+$/

function isRecognizedSmuflMetronomeCode(code: number): boolean {
  return (code >= 0xeca2 && code <= 0xeca9) || code === 0xecb7
}

function isPunctuationOrLayoutPuaOnly(text: string): boolean {
  if (PUNCTUATION_ONLY_WORDS_RE.test(text)) return true
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    const isLayoutHackPua =
      code >= 0xe000 && code <= 0xf8ff && !isRecognizedSmuflMetronomeCode(code)
    if (!isLayoutHackPua && !PUNCTUATION_ONLY_WORDS_RE.test(text[i])) return false
  }
  return text.length > 0
}

/**
 * Strip hidden `<direction print-object="no">` elements, MuseScore playback-tempo hack
 * directions whose only visual text is isolated punctuation (e.g. `<words>.</words>` paired
 * with `<sound tempo="15"/>`), and MuseScore standalone SMuFL Private Use Area layout hacks
 * (e.g. `<words font-family="Leland Text" font-size="99"></words>` fake braces/brackets/clefs
 * that render as missing-glyph tofu boxes on top of dynamics in browsers).
 * Recognised SMuFL metronome note glyphs (U+ECA2..U+ECA9, U+ECB7) are preserved for MEI upgrade.
 */
function stripHiddenAndPunctuationDirections(doc: Document): void {
  for (const dirEl of Array.from(doc.querySelectorAll('part > measure > direction'))) {
    if (dirEl.getAttribute('print-object')?.trim().toLowerCase() === 'no') {
      dirEl.parentNode?.removeChild(dirEl)
      continue
    }
    const dirTypes = directChildrenByTag(dirEl, 'direction-type')
    if (dirTypes.length === 0) continue

    let hasWords = false
    let onlyEmptyOrPunctuationWords = true
    for (const dt of dirTypes) {
      const children = Array.from(dt.children)
      if (children.length === 0) continue
      for (const ch of children) {
        if (ch.tagName !== 'words') {
          onlyEmptyOrPunctuationWords = false
          break
        }
        hasWords = true
        const isHidden = ch.getAttribute('print-object')?.trim().toLowerCase() === 'no'
        const txt = (ch.textContent ?? '').trim()
        if (!isHidden && txt.length > 0 && !isPunctuationOrLayoutPuaOnly(txt)) {
          onlyEmptyOrPunctuationWords = false
          break
        }
      }
      if (!onlyEmptyOrPunctuationWords) break
    }
    if (hasWords && onlyEmptyOrPunctuationWords) {
      dirEl.parentNode?.removeChild(dirEl)
    }
  }
}

function buildCoalesceDirectionSignature(dirEl: Element): string | null {
  const dirTypes = directChildrenByTag(dirEl, 'direction-type')
  if (dirTypes.length === 0) return null
  const parts: string[] = []
  for (const dt of dirTypes) {
    const children = Array.from(dt.children)
    if (children.length === 0) continue
    for (const ch of children) {
      if (ch.tagName === 'dynamics') {
        const dynTokens = Array.from(ch.children).map((d) =>
          d.tagName === 'other-dynamics'
            ? `other:${(d.textContent ?? '').trim()}`
            : d.tagName
        )
        if (dynTokens.length === 0) return null
        parts.push(`dyn:${dynTokens.join(',')}`)
      } else if (ch.tagName === 'words') {
        const txt = (ch.textContent ?? '').replace(/\s+/g, ' ').trim()
        const style = ch.getAttribute('font-style')?.trim() ?? ''
        const weight = ch.getAttribute('font-weight')?.trim() ?? ''
        parts.push(`w:${txt}|${style}|${weight}`)
      } else if (ch.tagName === 'metronome') {
        const units = Array.from(ch.children)
          .map((c) => `${c.tagName}:${(c.textContent ?? '').trim()}`)
          .join(',')
        const parens = ch.getAttribute('parentheses') ?? ''
        parts.push(`met:${parens}|${units}`)
      } else {
        // Spanners (`wedge`, `dashes`, `pedal`, `octave-shift`, `bracket`, `rehearsal`) are never coalesced
        return null
      }
    }
  }
  return parts.length > 0 ? parts.join(';') : null
}

/**
 * Coalesce exact visual duplicate `<direction>` markings at the same `(part, measure, staff,
 * placement, onset)` (e.g. MuseScore double-entered identical `<dynamics><f/></dynamics>` in
 * Brahms 3 m4 m.149 that would otherwise double-stack into the neighboring staff).
 * Distinct dynamics (e.g. `f` vs `fff`) and spanners are always preserved.
 */
function coalesceDuplicateDirections(doc: Document): void {
  for (const partEl of Array.from(doc.querySelectorAll('score-partwise > part'))) {
    for (const measureEl of directChildrenByTag(partEl, 'measure')) {
      let cursor = 0
      const seen = new Map<string, Element>()
      for (const child of Array.from(measureEl.children)) {
        const tag = child.tagName
        if (tag === 'backup') {
          const dur = Number.parseInt(directChildByTag(child, 'duration')?.textContent?.trim() ?? '0', 10)
          if (Number.isFinite(dur) && dur > 0) cursor = Math.max(0, cursor - dur)
        } else if (tag === 'forward') {
          const dur = Number.parseInt(directChildByTag(child, 'duration')?.textContent?.trim() ?? '0', 10)
          if (Number.isFinite(dur) && dur > 0) cursor += dur
        } else if (tag === 'note') {
          if (!directChildByTag(child, 'chord') && !directChildByTag(child, 'grace')) {
            const dur = Number.parseInt(directChildByTag(child, 'duration')?.textContent?.trim() ?? '0', 10)
            if (Number.isFinite(dur) && dur > 0) cursor += dur
          }
        } else if (tag === 'direction') {
          const sig = buildCoalesceDirectionSignature(child)
          if (!sig) continue
          const off = parseFiniteNumberText(directChildByTag(child, 'offset')) ?? 0
          const onset = Math.round((cursor + off) * 100) / 100
          const staff = directChildByTag(child, 'staff')?.textContent?.trim() ?? '1'
          const place = child.getAttribute('placement')?.trim().toLowerCase() ?? ''
          const key = `${staff}|${place}|${onset}|${sig}`
          const kept = seen.get(key)
          if (kept) {
            // Preserve `<sound>` if only the duplicate carried playback metadata
            const dupSound = directChildByTag(child, 'sound')
            if (dupSound && !directChildByTag(kept, 'sound')) {
              kept.appendChild(dupSound.cloneNode(true))
            }
            measureEl.removeChild(child)
          } else {
            seen.set(key, child)
          }
        }
      }
    }
  }
}

/**
 * Strictly normalize a raw full orchestral MusicXML (`paths.featureScore`) so its measure grid,
 * opening pickup duration, attributes, and directions align deterministically with the movement's
 * canonical `meter` and `reductionMap` timing metadata.
 *
 * Throws on any structural or chronological invariant failure so callers can atomically fall back
 * to the bundled condensed score.
 */
export function normalizeFullScoreMusicXml(
  rawXml: string,
  meter: MeterSpec,
  reductionMap?: ReductionMapMeta
): string {
  const parser = new DOMParser()
  const doc = parser.parseFromString(rawXml, 'application/xml')
  if (doc.querySelector('parsererror')) {
    throw new Error('Full score MusicXML failed XML parsing.')
  }

  const parts = Array.from(doc.querySelectorAll('score-partwise > part'))
  if (parts.length === 0) {
    throw new Error('Full score MusicXML contains no <part> elements.')
  }

  stripAnalyticalLyrics(doc)
  stripHiddenAndPunctuationDirections(doc)
  coalesceDuplicateDirections(doc)

  const pTicks = pickupTicks(meter)
  const hasPickup = pTicks > 0
  const expectedMeasures = meter.totalMeasures + (hasPickup ? 1 : 0)
  const leadInToTrim = reductionMap?.trimmedLeadInBars ?? 0
  const pickupTrimQl = hasPickup && reductionMap?.hasPickup ? reductionMap.pickupTrimQl : 0

  const firstPartMeasures = directChildrenByTag(parts[0], 'measure')
  const shouldTrimLeadIn =
    leadInToTrim > 0 && firstPartMeasures.length === expectedMeasures + leadInToTrim

  if (shouldTrimLeadIn) {
    for (const partEl of parts) {
      const ms = directChildrenByTag(partEl, 'measure')
      if (ms.length !== expectedMeasures + leadInToTrim) {
        throw new Error(
          `Part ${partEl.getAttribute('id') ?? '?'} has ${ms.length} measures; expected ${expectedMeasures + leadInToTrim}.`
        )
      }
      for (let i = 0; i < leadInToTrim; i++) {
        if (measureHasAnySoundingNote(ms[i])) {
          throw new Error(
            `Lead-in measure ${i + 1} in part ${partEl.getAttribute('id') ?? '?'} contains sounding notes.`
          )
        }
      }
    }
  } else if (firstPartMeasures.length !== expectedMeasures) {
    throw new Error(
      `Full score measure count (${firstPartMeasures.length}) does not match canonical movement (${expectedMeasures}).`
    )
  }

  const expectedPickupQl = hasPickup ? pTicks / TICKS_PER_QUARTER : 0
  const nominalBarQl = meter.numerator * (4 / meter.denominator)

  for (const partEl of parts) {
    const ms = directChildrenByTag(partEl, 'measure')
    const migratedAttrs = createEmptyAttributes()
    let migratedTempoDir: Element | null = null

    if (shouldTrimLeadIn) {
      for (let i = 0; i < leadInToTrim; i++) {
        collectAttributesFromMeasure(ms[i], migratedAttrs)
        for (const dirEl of directChildrenByTag(ms[i], 'direction')) {
          if (isPureTempoDirection(dirEl)) {
            migratedTempoDir = dirEl.cloneNode(true) as Element
          }
        }
        partEl.removeChild(ms[i])
      }
    }

    const retainedMeasures = directChildrenByTag(partEl, 'measure')
    if (retainedMeasures.length !== expectedMeasures) {
      throw new Error(
        `Retained measure count (${retainedMeasures.length}) mismatch in part ${partEl.getAttribute('id') ?? '?'}.`
      )
    }

    const firstMeasure = retainedMeasures[0]
    if (shouldTrimLeadIn) {
      mergeMigratedAttributesIntoMeasure(doc, firstMeasure, migratedAttrs)
      const printEl = directChildByTag(firstMeasure, 'print')
      if (printEl) {
        printEl.removeAttribute('new-page')
        printEl.removeAttribute('new-system')
      }
    }

    // Determine effective divisions in first retained measure (strict integer — H-R1)
    const divEl = firstMeasure.querySelector('attributes > divisions')
    const divisions = parseStrictIntText(divEl, 'divisions') ?? 1
    if (divisions <= 0) {
      throw new Error(`Invalid opening <divisions> (${divisions}) in full score.`)
    }

    if (hasPickup) {
      const spanDivs = measureMaxSpanDivisions(firstMeasure)
      const isPickupMatch = matchesExactQuarterLengthSpan(spanDivs, expectedPickupQl, divisions)
      const isNominalMatch = matchesExactQuarterLengthSpan(spanDivs, nominalBarQl, divisions)

      // H-R1: Reject ambiguous spans where nominal and pickup both match at coarse divisions
      if (isPickupMatch && isNominalMatch && Math.abs(expectedPickupQl - nominalBarQl) > 1e-6) {
        throw new Error(
          `Ambiguous opening bar span (${spanDivs} divs at divisions=${divisions}) matches both pickup and full bar.`
        )
      }

      if (isPickupMatch) {
        if (shouldTrimLeadIn) sanitizeOpeningDirections(firstMeasure, migratedTempoDir)
      } else if (pickupTrimQl > 0) {
        const exactTrim = pickupTrimQl * divisions
        if (Math.abs(exactTrim - Math.round(exactTrim)) >= 1e-6) {
          throw new Error(
            `Pickup trim (${pickupTrimQl} qL at divisions=${divisions}) is not representable as integer divisions.`
          )
        }
        const trimDivs = Math.round(exactTrim)
        if (
          trimDivs > 0 &&
          isNominalMatch &&
          matchesExactQuarterLengthSpan(spanDivs - trimDivs, expectedPickupQl, divisions)
        ) {
          trimMeasureOpening(
            doc,
            firstMeasure,
            divisions,
            trimDivs,
            expectedPickupQl,
            migratedTempoDir
          )
        } else {
          throw new Error(
            `Opening bar span (${spanDivs} divs) with trim (${trimDivs} divs) does not yield expected pickup (${expectedPickupQl * divisions} divs).`
          )
        }
      } else {
        throw new Error(
          `Opening bar span (${spanDivs} divs) does not match expected pickup (${expectedPickupQl * divisions} divs) and no pickupTrimQl was provided.`
        )
      }
    } else if (shouldTrimLeadIn) {
      sanitizeOpeningDirections(firstMeasure, migratedTempoDir)
    }

    // Set canonical display measure numbers
    retainedMeasures.forEach((mEl, idx) => {
      const mNum = hasPickup ? idx : idx + 1
      mEl.setAttribute('number', String(mNum))
      if (hasPickup && idx === 0) {
        mEl.setAttribute('implicit', 'yes')
      } else {
        mEl.removeAttribute('implicit')
      }
    })
  }

  return new XMLSerializer().serializeToString(doc)
}
