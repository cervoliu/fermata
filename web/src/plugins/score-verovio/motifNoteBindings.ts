import { extractScoreRosterFromXml } from './occurrencePassageModel'
import type { MotifDef, MotifOccurrence, StaffRef } from '../../core/types'
import { resolveTargetStaffIndices, type PartStaffMap } from './timemapIndex'
import type { ChordNoteIndex } from './verovioToolkit'

async function sha256Text(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

export interface MotifPaintIndex extends ChordNoteIndex {
  /** Mapping from Verovio `<g class="beam">` to all descendant note IDs in that beam group. */
  beamToNoteIds: Map<SVGGElement, string[]>
  /** Mapping from note ID to its containing `<g class="beam">` (if beamed). */
  noteToBeam: Map<string, SVGGElement>
  /** Mapping from note ID to its MusicXML voice string (from `<g class="layer" data-n="...">`, defaulting to `'1'`). */
  noteToVoice: Map<string, string>
}

export interface MotifPaintedState {
  noteColors: Map<string, string>
  chords: Set<SVGGElement>
  beams: Set<SVGGElement>
}

export function createEmptyMotifPaintedState(): MotifPaintedState {
  return {
    noteColors: new Map(),
    chords: new Set(),
    beams: new Set(),
  }
}

export interface StaffRosterLookup {
  readonly rosterHash: string
  readonly staffIndexByRef: ReadonlyMap<StaffRef, number>
}

/**
 * Bind guide references to the actual engraving, independently of optional
 * direction shots. A reduced score may reuse the full score's part IDs.
 */
export async function prepareScoreRoster(musicXml: string, verify: boolean) {
  const roster = extractScoreRosterFromXml(musicXml)
  let lookup: StaffRosterLookup | null = null
  if (verify && roster.canonicalText && globalThis.crypto?.subtle) {
    try {
      const digest = await sha256Text(roster.canonicalText)
      lookup = {
        rosterHash: digest.slice(0, 16),
        staffIndexByRef: new Map(roster.staves.map(staff => [staff.ref, staff.flatIndex])),
      }
    } catch {
      // An unverifiable roster can still be addressed by semantic targets.
    }
  }
  return { roster, lookup }
}

export interface MeasureMotifSlice {
  /** Canonical Urtext score tick span `[scoreTickStart, scoreTickEnd)` of this measure. */
  readonly scoreTickStart: number
  readonly scoreTickEnd: number
  /** Project a canonical Urtext score interval `[s, e)` into this rendered measure's timemap tick space. */
  readonly project: (scoreStart: number, scoreEnd: number) => { tickStart: number; tickEnd: number } | null
  /** Lookup rendered Verovio SVG note IDs for a given flat 0-based `staffIdx`. */
  readonly getStaffNoteIds: (staffIdx: number) => readonly string[]
}

/**
 * Resolve the exact flat staff indices (and optional voice filter per staff) for a MotifOccurrence.
 * Uses exact `staves` + `voices` when the rendered score's `rosterHash` matches `motifStaffRosterHash`
 * (Full Score), falling back to verified `target` on condensed score or synthetic test bundles.
 */
export function resolveMotifOccurrenceStaves(
  occ: MotifOccurrence,
  partStaffMap: PartStaffMap,
  staffRoster: StaffRosterLookup | null,
  motifStaffRosterHash?: string
): Array<{ staffIdx: number; allowedVoices: ReadonlySet<string> | null }> {
  const useExactStaves =
    Boolean(
      staffRoster &&
        motifStaffRosterHash &&
        staffRoster.rosterHash === motifStaffRosterHash &&
        occ.staves &&
        occ.staves.length > 0
    )

  if (useExactStaves && staffRoster && occ.staves) {
    const resolved: Array<{ staffIdx: number; allowedVoices: ReadonlySet<string> | null }> = []
    for (const ref of occ.staves) {
      const idx = staffRoster.staffIndexByRef.get(ref)
      if (idx === undefined) continue
      const voiceList = occ.voices?.[ref]
      resolved.push({
        staffIdx: idx,
        allowedVoices: voiceList && voiceList.length > 0 ? new Set(voiceList) : null,
      })
    }
    return resolved
  }

  return resolveTargetStaffIndices(occ.target, partStaffMap).map((staffIdx) => ({
    staffIdx,
    allowedVoices: null,
  }))
}

/**
 * Build a deterministic `noteId -> hexColor` map for persistent note-level motif coloring.
 * Shared single source of truth across ContinuousScoreView and PagedScoreView.
 */
export function buildNoteMotifColorMap(params: {
  motifs: readonly MotifDef[]
  motifStaffRosterHash?: string
  showMotifOverlay: boolean
  activeMotifId: string | null
  partStaffMap: PartStaffMap
  staffRoster: StaffRosterLookup | null
  noteOnsetTick: ReadonlyMap<string, number>
  noteToVoice: ReadonlyMap<string, string>
  measures: readonly MeasureMotifSlice[]
}): Map<string, string> {
  const colorMap = new Map<string, string>()
  if (!params.showMotifOverlay || params.motifs.length === 0) {
    return colorMap
  }

  for (const mSlice of params.measures) {
    for (const motif of params.motifs) {
      if (params.activeMotifId && params.activeMotifId !== motif.id) continue
      for (const occ of motif.occurrences) {
        if (occ.tickEnd <= mSlice.scoreTickStart || occ.tickStart >= mSlice.scoreTickEnd) {
          continue
        }
        const projected = mSlice.project(occ.tickStart, occ.tickEnd)
        if (!projected || projected.tickEnd <= projected.tickStart) continue

        const isFullBarCovered =
          occ.tickStart <= mSlice.scoreTickStart && occ.tickEnd >= mSlice.scoreTickEnd

        const resolvedTargets = resolveMotifOccurrenceStaves(
          occ,
          params.partStaffMap,
          params.staffRoster,
          params.motifStaffRosterHash
        )

        for (const { staffIdx, allowedVoices } of resolvedTargets) {
          const staffNotes = mSlice.getStaffNoteIds(staffIdx)
          if (staffNotes.length === 0) continue

          for (const nid of staffNotes) {
            if (allowedVoices) {
              const voice = params.noteToVoice.get(nid) ?? '1'
              if (!allowedVoices.has(voice)) continue
            }
            const nTick = params.noteOnsetTick.get(nid)
            if (nTick !== undefined) {
              if (nTick < projected.tickStart || nTick >= projected.tickEnd) continue
            } else if (!isFullBarCovered) {
              // Never let an unknown-onset note leak across a boundary measure
              continue
            }

            if (!colorMap.has(nid) || params.activeMotifId === motif.id) {
              colorMap.set(nid, motif.color)
            }
          }
        }
      }
    }
  }

  return colorMap
}

/**
 * Diffed, zero-reflow persistent SVG painter for motif-owned notes, uniform chords, and uniform beams.
 * Decoupled from 60fps active playback highlighting (`.fm-note-active` / `.fm-chord-active`), so
 * playback can flash and release without disturbing persistent motif ink.
 */
export function applyPersistentMotifPaint(
  nextColorMap: ReadonlyMap<string, string>,
  prevState: MotifPaintedState,
  index: MotifPaintIndex
): MotifPaintedState {
  const touchedChords = new Set<SVGGElement>()
  const touchedBeams = new Set<SVGGElement>()
  const nextNoteColors = new Map<string, string>()

  // 1. Remove motif classes from notes no longer colored
  for (const [id] of prevState.noteColors) {
    if (!nextColorMap.has(id)) {
      const el = index.noteMap.get(id)
      if (el) {
        el.classList.remove('fm-note-motif')
        el.style.removeProperty('--fm-motif-color')
      }
      const chord = index.noteToChord.get(id)
      if (chord) touchedChords.add(chord)
      const beam = index.noteToBeam.get(id)
      if (beam) touchedBeams.add(beam)
    }
  }

  // 2. Apply or update motif classes on owned notes
  for (const [id, color] of nextColorMap) {
    nextNoteColors.set(id, color)
    const prevColor = prevState.noteColors.get(id)
    if (prevColor !== color) {
      const el = index.noteMap.get(id)
      if (el) {
        el.style.setProperty('--fm-motif-color', color)
        el.classList.add('fm-note-motif')
      }
      const chord = index.noteToChord.get(id)
      if (chord) touchedChords.add(chord)
      const beam = index.noteToBeam.get(id)
      if (beam) touchedBeams.add(beam)
    }
  }

  // 3. Paint shared chord geometry (stem/flag/dots/artic) ONLY when every member shares the exact same motif color
  const nextChords = new Set<SVGGElement>(prevState.chords)
  for (const chord of touchedChords) {
    const members = index.chordToNoteIds.get(chord) ?? []
    let uniformColor: string | null = null
    if (members.length > 0) {
      const first = nextNoteColors.get(members[0])
      if (first) {
        let allSame = true
        for (let i = 1; i < members.length; i++) {
          if (nextNoteColors.get(members[i]) !== first) {
            allSame = false
            break
          }
        }
        if (allSame) uniformColor = first
      }
    }
    if (uniformColor) {
      chord.style.setProperty('--fm-motif-color', uniformColor)
      chord.classList.add('fm-chord-motif')
      nextChords.add(chord)
    } else {
      chord.classList.remove('fm-chord-motif')
      chord.style.removeProperty('--fm-motif-color')
      nextChords.delete(chord)
    }
  }

  // 4. Paint direct beam geometry ONLY when every beamed note shares the exact same motif color
  const nextBeams = new Set<SVGGElement>(prevState.beams)
  for (const beam of touchedBeams) {
    const members = index.beamToNoteIds.get(beam) ?? []
    let uniformColor: string | null = null
    if (members.length > 0) {
      const first = nextNoteColors.get(members[0])
      if (first) {
        let allSame = true
        for (let i = 1; i < members.length; i++) {
          if (nextNoteColors.get(members[i]) !== first) {
            allSame = false
            break
          }
        }
        if (allSame) uniformColor = first
      }
    }
    if (uniformColor) {
      beam.style.setProperty('--fm-motif-color', uniformColor)
      beam.classList.add('fm-beam-motif')
      nextBeams.add(beam)
    } else {
      beam.classList.remove('fm-beam-motif')
      beam.style.removeProperty('--fm-motif-color')
      nextBeams.delete(beam)
    }
  }

  return {
    noteColors: nextNoteColors,
    chords: nextChords,
    beams: nextBeams,
  }
}

/** Clear all persistent motif classes from an indexed SVG subtree. */
export function clearPersistentMotifPaint(
  prevState: MotifPaintedState,
  index: MotifPaintIndex
): MotifPaintedState {
  for (const [id] of prevState.noteColors) {
    const el = index.noteMap.get(id)
    if (el) {
      el.classList.remove('fm-note-motif')
      el.style.removeProperty('--fm-motif-color')
    }
  }
  for (const chord of prevState.chords) {
    chord.classList.remove('fm-chord-motif')
    chord.style.removeProperty('--fm-motif-color')
  }
  for (const beam of prevState.beams) {
    beam.classList.remove('fm-beam-motif')
    beam.style.removeProperty('--fm-motif-color')
  }
  return createEmptyMotifPaintedState()
}
