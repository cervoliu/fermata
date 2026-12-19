import {
  AlignmentFile,
  AlignmentPoint,
  BeatMapEvent,
  BeatMapFamily,
  CommentaryEntry,
  DirectionFile,
  DiscoveredWorkRecording,
  FormSection,
  LyricLine,
  MeasureSegment,
  MeterSpec,
  MotifDef,
  MotifRole,
  MovementBundle,
  ReductionMapMeta,
  ScoreAnchor,
  SemanticTarget,
  WorkManifest,
} from './types'
import { barBeatToTick, measureEndTick, resolveScoreAnchor, upsertAlignmentPin } from './tickMapper'
import { buildPerformanceTimeline, scoreTickToPerfTick } from './performanceTimeline'
import { assertAlignmentPointsValid, assertMeterSpecValid } from './invariants'
import {
  extractMusicXmlFromMxlBuffer,
  normalizeFullScoreMusicXml,
  validateReductionMapMeta,
} from './fullScoreNormalizer'
import type { LocaleCode, MovementLocaleOverlay, WorkLocaleOverlay } from '../i18n/types'

interface RawFormSection {
  id: string
  label: string
  shortLabel: string
  key: string
  tempo?: string
  mStart: number
  mEnd: number
  color: string
  subs: Array<{
    id: string
    label: string
    rehearsalMark?: string
    mStart: number
    mEnd: number
    basis?: string
  }>
}

interface RawMotifDef {
  id: string
  code: string
  name: string
  color: string
  description: string
  prototypeId?: string
  occurrences: Array<{
    id: string
    start: ScoreAnchor
    end: ScoreAnchor
    staves?: string[]
    voices?: Record<string, string[]>
    target: SemanticTarget
    role?: MotifRole
    note?: string
  }>
}

interface RawMotifsFile {
  schemaVersion?: number
  staffRosterHash?: string
  motifs: RawMotifDef[]
}

interface RawCommentaryEntry {
  id: string
  mStart: number
  mEnd: number
  sectionId: string
  focus: SemanticTarget
  motifIds: string[]
  beginner: { title: string; body: string }
  advanced: { title: string; body: string; refs?: string[] }
}

interface RawBeatMapFile {
  families: BeatMapFamily[]
  events: Array<{
    mStart: number
    mEnd: number
    familyId: string
    intensity: number
    articulation: 'legato' | 'pizz' | 'spiccato' | 'triplet' | 'accent'
    motifId?: string
  }>
}

interface RawLyricLine {
  id: string
  mStart: number
  mEnd: number
  voice: string
  original: string
  translation: string
}

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`Failed to load ${url}: ${res.status}`)
  return (await res.json()) as T
}

function extractPartLabelsFromXml(musicXml: string): Record<string, string> {
  const map: Record<string, string> = {}
  try {
    const parser = new DOMParser()
    const doc = parser.parseFromString(musicXml, 'application/xml')
    doc.querySelectorAll('part-list > score-part').forEach((sp, idx) => {
      const id = sp.getAttribute('id') || `P${idx + 1}`
      const name = sp.querySelector('part-name')?.textContent?.trim() || `Part ${idx + 1}`
      map[id] = name
    })
  } catch {
    // Graceful fallback
  }
  return map
}

/**
 * Shared normalization for both manifest alignment files and imported pipeline/manual pins JSON.
 * Guarantees finite beat (default 1), exact movementEndTick preservation, and strict monotonicity.
 */
export function normalizeAlignmentPoints(
  rawPoints: AlignmentPoint[],
  meter: MeterSpec,
  maxDurationSec?: number,
  markAsPin?: boolean,
  segments?: readonly MeasureSegment[]
): AlignmentPoint[] {
  const timeline = buildPerformanceTimeline(meter, segments)
  const movementEndTick = timeline.totalPerfTicks
  const lastSegEnd = timeline.segments[timeline.segments.length - 1].endM
  let acc: AlignmentPoint[] = []
  for (const p of rawPoints) {
    if (!Number.isFinite(p.m) || !Number.isFinite(p.timeSec)) continue
    const beat = Number.isFinite(p.beat) ? p.beat : 1
    const isTerminalSentinel =
      p.m > meter.totalMeasures ||
      (p.m === lastSegEnd + 1 &&
        beat === 1 &&
        !timeline.segments.some((s) => s.startM <= p.m && p.m <= s.endM))
    const resolvedTick =
      Number.isFinite(p.tick) && p.tick >= 0 && p.tick <= movementEndTick
        ? Math.round(p.tick)
        : isTerminalSentinel
          ? movementEndTick
          : scoreTickToPerfTick(barBeatToTick(p.m, beat, meter), meter, timeline, {
              preferredPassIndex: p.pass,
            })
    acc = upsertAlignmentPin(
      acc,
      {
        ...p,
        beat,
        tick: resolvedTick,
        isPin: markAsPin !== undefined ? markAsPin : Boolean(p.isPin),
      },
      maxDurationSec,
      0
    )
  }
  if (acc.length >= 2) {
    assertAlignmentPointsValid(acc, meter, 'normalizeAlignmentPoints', segments)
  }
  return acc
}

function compileForm(raw: RawFormSection[], meter: MeterSpec): FormSection[] {
  return raw.map((sec) => ({
    ...sec,
    tickStart: barBeatToTick(sec.mStart, 1, meter),
    tickEnd: measureEndTick(sec.mEnd, meter),
    subs: sec.subs.map((sub) => ({
      ...sub,
      tickStart: barBeatToTick(sub.mStart, 1, meter),
      tickEnd: measureEndTick(sub.mEnd, meter),
    })),
  }))
}

function compileMotifs(raw: RawMotifDef[], meter: MeterSpec): MotifDef[] {
  return raw.map((motif) => ({
    ...motif,
    occurrences: motif.occurrences.map((occ) => {
      const tickStart = resolveScoreAnchor(occ.start, meter, 'start')
      const tickEnd = resolveScoreAnchor(occ.end, meter, 'end')
      if (tickEnd <= tickStart) {
        throw new Error(
          `Invalid motif span for ${motif.id}/${occ.id}: half-open end (${tickEnd}) must be strictly after start (${tickStart})`
        )
      }
      return {
        ...occ,
        ...(occ.staves ? { staves: [...occ.staves] } : {}),
        ...(occ.voices
          ? {
              voices: Object.fromEntries(
                Object.entries(occ.voices).map(([k, v]) => [k, [...v]])
              ),
            }
          : {}),
        tickStart,
        tickEnd,
      }
    }),
  }))
}

function compileCommentary(raw: RawCommentaryEntry[], meter: MeterSpec): CommentaryEntry[] {
  return raw.map((entry) => ({
    ...entry,
    tickStart: barBeatToTick(entry.mStart, 1, meter),
    tickEnd: measureEndTick(entry.mEnd, meter),
  }))
}

function compileBeatmap(raw: RawBeatMapFile, meter: MeterSpec): BeatMapEvent[] {
  return raw.events.map((ev) => ({
    ...ev,
    tickStart: barBeatToTick(ev.mStart, 1, meter),
    tickEnd: measureEndTick(ev.mEnd, meter),
  }))
}

function compileLyrics(raw: RawLyricLine[], meter: MeterSpec): LyricLine[] {
  return raw.map((line) => ({
    ...line,
    tickStart: barBeatToTick(line.mStart, 1, meter),
    tickEnd: measureEndTick(line.mEnd, meter),
  }))
}

function nonEmpty(val: string | undefined, fallback: string): string {
  return typeof val === 'string' && val.trim() !== '' ? val : fallback
}

/**
 * Load optional sparse text-only locale sidecars ONLY when declared in work.json `locales`.
 */
export async function loadLocaleOverlays(
  workBaseUrl: string,
  movementId: string,
  locale: LocaleCode,
  declaredLocales?: string[]
): Promise<{ work: WorkLocaleOverlay | null; movement: MovementLocaleOverlay | null }> {
  if (locale === 'en' || !declaredLocales?.includes(locale)) {
    return { work: null, movement: null }
  }
  const [workRes, mvtRes] = await Promise.all([
    fetch(`${workBaseUrl}/i18n/${locale}.json`)
      .then((r) => (r.ok ? (r.json() as Promise<WorkLocaleOverlay>) : null))
      .catch(() => null),
    fetch(`${workBaseUrl}/movements/${movementId}/i18n/${locale}.json`)
      .then((r) => (r.ok ? (r.json() as Promise<MovementLocaleOverlay>) : null))
      .catch(() => null),
  ])
  return { work: workRes, movement: mvtRes }
}

/**
 * Pure field-by-field text-only overlay derivation.
 * Preserves bundle.musicXml reference identity (zero Verovio re-engraving on locale switch!)
 * and guarantees structural fields (ticks, measures, partIds, colors) can never be altered.
 */
export function applyLocaleOverlay(
  base: MovementBundle,
  workOv: WorkLocaleOverlay | null,
  mvtOv: MovementLocaleOverlay | null
): MovementBundle {
  if ((!workOv && !mvtOv) || base.isExternalImport) return base

  const nextWork: WorkManifest = workOv
    ? {
        ...base.work,
        title: nonEmpty(workOv.title, base.work.title),
        subtitle: workOv.subtitle ? nonEmpty(workOv.subtitle, base.work.subtitle ?? '') : base.work.subtitle,
        composer: nonEmpty(workOv.composer, base.work.composer),
        edition: workOv.edition ? nonEmpty(workOv.edition, base.work.edition ?? '') : base.work.edition,
      }
    : base.work

  if (!mvtOv) {
    return { ...base, work: nextWork }
  }

  const nextPartLabels: Record<string, string> = { ...base.partLabels }
  if (mvtOv.parts) {
    for (const [pid, label] of Object.entries(mvtOv.parts)) {
      if (typeof label === 'string' && label.trim() !== '') {
        nextPartLabels[pid] = label
      }
    }
  }

  return {
    ...base,
    work: nextWork,
    title: nonEmpty(mvtOv.movement?.title, base.title),
    keySignature: nonEmpty(mvtOv.movement?.keySignature, base.keySignature),
    historicalNote: mvtOv.movement?.historicalNote
      ? nonEmpty(mvtOv.movement.historicalNote, base.historicalNote ?? '')
      : base.historicalNote,
    partLabels: nextPartLabels,
    beatmapFamilies: base.beatmapFamilies.map((f) => ({
      ...f,
      label: nonEmpty(mvtOv.beatmapFamilies?.[f.id], f.label),
    })),
    form: base.form.map((sec) => {
      const secOv = mvtOv.form?.sections?.[sec.id]
      return {
        ...sec,
        label: nonEmpty(secOv?.label, sec.label),
        shortLabel: nonEmpty(secOv?.shortLabel, sec.shortLabel),
        key: nonEmpty(secOv?.key, sec.key),
        subs: sec.subs.map((sub) => {
          const subOv = mvtOv.form?.subs?.[sub.id]
          return {
            ...sub,
            label: nonEmpty(subOv?.label, sub.label),
            basis: subOv?.basis ? nonEmpty(subOv.basis, sub.basis ?? '') : sub.basis,
          }
        }),
      }
    }),
    motifs: base.motifs.map((m) => {
      const mo = mvtOv.motifs?.[m.id]
      return {
        ...m,
        name: nonEmpty(mo?.name, m.name),
        description: nonEmpty(mo?.description, m.description),
        occurrences: m.occurrences.map((occ) => ({
          ...occ,
          note:
            occ.id && mo?.occurrences?.[occ.id]?.note
              ? nonEmpty(mo.occurrences[occ.id].note, occ.note ?? '')
              : occ.note,
        })),
      }
    }),
    commentary: base.commentary.map((c) => {
      const co = mvtOv.commentary?.[c.id]
      return {
        ...c,
        beginner: {
          title: nonEmpty(co?.beginner?.title, c.beginner.title),
          body: nonEmpty(co?.beginner?.body, c.beginner.body),
        },
        advanced: {
          title: nonEmpty(co?.advanced?.title, c.advanced.title),
          body: nonEmpty(co?.advanced?.body, c.advanced.body),
          refs:
            Array.isArray(co?.advanced?.refs) && co.advanced.refs.length > 0
              ? co.advanced.refs
              : c.advanced.refs,
        },
      }
    }),
    lyrics: base.lyrics.map((l) => {
      const lo = mvtOv.lyrics?.[l.id]
      return {
        ...l,
        voice: nonEmpty(lo?.voice, l.voice),
        translation: nonEmpty(lo?.translation, l.translation),
      }
    }),
    defaultAlignment: mvtOv.movement?.demoRecordingLabel
      ? {
          ...base.defaultAlignment,
          label: nonEmpty(mvtOv.movement.demoRecordingLabel, base.defaultAlignment.label),
        }
      : base.defaultAlignment,
  }
}

/**
 * Load a canonical English WorkBundle movement and compile bar:beat annotations into integer ticks.
 */
export async function loadMovementBundle(
  workBaseUrl: string,
  movementId?: string,
  opts?: { strictMovement?: boolean }
): Promise<MovementBundle> {
  const manifest = await fetchJson<WorkManifest>(`${workBaseUrl}/work.json`)
  const mvt =
    movementId !== undefined
      ? manifest.movements.find((item) => item.id === movementId) ??
        (opts?.strictMovement ? undefined : manifest.movements[0])
      : manifest.movements[0]
  if (!mvt) {
    throw new Error(
      movementId !== undefined && opts?.strictMovement
        ? `Movement "${movementId}" not found in ${workBaseUrl}/work.json`
        : `No movement found in ${workBaseUrl}/work.json`
    )
  }
  assertMeterSpecValid(mvt.meter, `${mvt.id}.meter`)

  const mvtBase = `${workBaseUrl}/movements/${mvt.id}`
  const [musicXml, formRaw, motifsRaw, commentaryRaw, alignmentRaw, beatmapRaw, lyricsRaw] =
    await Promise.all([
      fetch(`${mvtBase}/${mvt.paths.score}`).then((r) => {
        if (!r.ok) throw new Error(`Failed to load score ${mvt.paths.score}`)
        return r.text()
      }),
      fetchJson<{ sections: RawFormSection[] }>(`${mvtBase}/${mvt.paths.form}`),
      fetchJson<RawMotifsFile>(`${mvtBase}/${mvt.paths.motifs}`),
      fetchJson<{ entries: RawCommentaryEntry[] }>(`${mvtBase}/${mvt.paths.commentary}`),
      fetchJson<AlignmentFile>(`${mvtBase}/${mvt.paths.alignment}`),
      mvt.paths.beatmap
        ? fetchJson<RawBeatMapFile>(`${mvtBase}/${mvt.paths.beatmap}`)
        : Promise.resolve({ families: [], events: [] }),
      mvt.paths.lyrics
        ? fetchJson<{ lines: RawLyricLine[] }>(`${mvtBase}/${mvt.paths.lyrics}`)
        : Promise.resolve({ lines: [] }),
    ])

  // Optional curated/agent-authored score direction (`guide/direction.json`, schemaVersion 2).
  // Distinguish absent (404 -> undefined) from present-but-invalid (warn loudly and ignore).
  const direction: DirectionFile | undefined = await fetch(`${mvtBase}/guide/direction.json`)
    .then(async (r) => {
      if (r.status === 404) return undefined
      if (!r.ok) {
        console.warn(`[workLoader] Failed to fetch guide/direction.json (HTTP ${r.status})`)
        return undefined
      }
      const raw: unknown = await r.json()
      if (
        raw &&
        typeof raw === 'object' &&
        (raw as DirectionFile).schemaVersion === 2 &&
        typeof (raw as DirectionFile).staffRosterHash === 'string' &&
        /^[0-9a-f]{16}$/.test((raw as DirectionFile).staffRosterHash) &&
        Array.isArray((raw as DirectionFile).shots) &&
        (raw as DirectionFile).shots.length > 0
      ) {
        return raw as DirectionFile
      }
      console.warn(
        `[workLoader] Ignoring invalid guide/direction.json (expected schemaVersion: 2 with 16-hex staffRosterHash and non-empty shots)`
      )
      return undefined
    })
    .catch((err) => {
      console.warn('[workLoader] Error reading guide/direction.json:', err)
      return undefined
    })

  // Optional reduction-map timing metadata: never fail Study loading if absent or invalid
  const reductionMap: ReductionMapMeta | undefined = mvt.paths.reductionMap
    ? await fetch(`${mvtBase}/${mvt.paths.reductionMap}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((raw) => validateReductionMapMeta(raw))
        .catch(() => undefined)
    : undefined

  const fullScoreRelPath = mvt.paths.fullDisplayScore
    ? mvt.paths.fullDisplayScore
    : mvt.paths.featureScore && mvt.paths.featureScore !== mvt.paths.score
      ? mvt.paths.featureScore
      : undefined
  const fullScoreUrl = fullScoreRelPath ? `${mvtBase}/${fullScoreRelPath}` : undefined
  const fullScorePreNormalized = Boolean(mvt.paths.fullDisplayScore)

  const normalizedPoints = normalizeAlignmentPoints(
    alignmentRaw.points,
    mvt.meter,
    alignmentRaw.durationSec,
    undefined,
    alignmentRaw.segments
  )

  return {
    work: manifest,
    movementId: mvt.id,
    title: mvt.title,
    tempoMarking: mvt.tempoMarking,
    keySignature: mvt.keySignature,
    timeSignature: mvt.timeSignature,
    historicalNote: mvt.historicalNote,
    meter: mvt.meter,
    enabledPlugins: mvt.enabledPlugins,
    musicXml,
    fullScoreUrl,
    fullScorePreNormalized,
    reductionMap,
    scoreMeasureOffset: 0,
    partLabels: extractPartLabelsFromXml(musicXml),
    isExternalImport: false,
    form: compileForm(formRaw.sections, mvt.meter),
    motifs: compileMotifs(motifsRaw.motifs, mvt.meter),
    ...(typeof motifsRaw.staffRosterHash === 'string' &&
    /^[0-9a-f]{16}$/.test(motifsRaw.staffRosterHash)
      ? { motifStaffRosterHash: motifsRaw.staffRosterHash }
      : {}),
    commentary: compileCommentary(commentaryRaw.entries, mvt.meter),
    beatmapFamilies: beatmapRaw.families,
    beatmapEvents: compileBeatmap(beatmapRaw, mvt.meter),
    lyrics: compileLyrics(lyricsRaw.lines, mvt.meter),
    ...(direction ? { direction } : {}),
    defaultAlignment: {
      ...alignmentRaw,
      points: normalizedPoints,
    },
  }
}

/**
 * Lazily fetch, decompress (if `.mxl`), and strictly normalize a movement's full orchestral score
 * so its measure grid and opening pickup align cleanly with `meter`.
 */
export async function loadFullScoreMusicXml(
  url: string,
  meter: MeterSpec,
  reductionMap?: ReductionMapMeta,
  preNormalized = false,
  signal?: AbortSignal
): Promise<string> {
  const res = await fetch(url, { signal })
  if (!res.ok) {
    throw new Error(`Failed to load full score (${res.status})`)
  }
  const lower = url.toLowerCase().split('?')[0]
  let rawXml: string
  if (lower.endsWith('.mxl')) {
    const buf = new Uint8Array(await res.arrayBuffer())
    rawXml = extractMusicXmlFromMxlBuffer(buf)
  } else {
    rawXml = await res.text()
  }
  if (!rawXml.trim()) {
    throw new Error('Full score response is empty.')
  }
  if (preNormalized) {
    return rawXml
  }
  return normalizeFullScoreMusicXml(rawXml, meter, reductionMap)
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i

/**
 * Discover local audio recordings and their effective merged alignments from
 * `FERMATA_WORKS_DIR/<workId>/movements/<movementId>/audio/`.
 * Returns empty silently on static builds.
 */
export async function fetchDiscoveredWorkRecordings(
  workId: string,
  movementId: string
): Promise<{ recordings: DiscoveredWorkRecording[]; warnings: string[] }> {
  try {
    const res = await fetch(
      `/api/works/${encodeURIComponent(workId)}/movements/${encodeURIComponent(movementId)}/recordings`,
      { cache: 'no-store' }
    )
    if (!res.ok) return { recordings: [], warnings: [] }
    const data = (await res.json()) as { recordings?: unknown; warnings?: unknown }
    const recordings = Array.isArray(data.recordings)
      ? data.recordings.filter(
          (r): r is DiscoveredWorkRecording =>
            Boolean(r) &&
            typeof r === 'object' &&
            typeof (r as DiscoveredWorkRecording).fileName === 'string' &&
            typeof (r as DiscoveredWorkRecording).audioUrl === 'string' &&
            typeof (r as DiscoveredWorkRecording).audioSha256 === 'string' &&
            SHA256_HEX_RE.test((r as DiscoveredWorkRecording).audioSha256)
        )
      : []
    const warnings = Array.isArray(data.warnings)
      ? data.warnings.filter((w): w is string => typeof w === 'string' && w.trim().length > 0)
      : []
    return { recordings, warnings }
  } catch {
    return { recordings: [], warnings: [] }
  }
}
