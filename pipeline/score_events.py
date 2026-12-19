#!/usr/bin/env python3
"""Canonical MusicXML note-event extractor, tie merger, and half-open anchor resolver.

Single source of truth for:
  - Per-staff / per-voice exact 480-TPQ note events (handling divisions, backup/forward,
    chords, ties, tuplets, grace notes, cues, rests, written vs concert MIDI transposition,
    pickup trimming, and canonical measure numbering).
  - Logical attack timelines (merging tied note chains while preserving chord tone sets).
  - Strict half-open `[start, end)` `ScoreAnchor` tick resolution (fractional-beat safe,
    matching TypeScript `barBeatToTick` / `resolveScoreAnchor`).
"""

from __future__ import annotations

from dataclasses import dataclass
import math
from typing import TYPE_CHECKING, Any
import xml.etree.ElementTree as ET

from meter import (
    CompiledMeasureGrid,
    bar_beat_to_tick,
    measure_ticks,
    ticks_per_beat,
    total_movement_ticks,
)

if TYPE_CHECKING:
    from score_roster import ScoreRoster

STEP_TO_SEMITONE = {
    "C": 0,
    "D": 2,
    "E": 4,
    "F": 5,
    "G": 7,
    "A": 9,
    "B": 11,
}

ALTER_TO_SYMBOL = {
    -2: "bb",
    -1: "b",
    0: "",
    1: "#",
    2: "##",
}

MIDI_PC_SHARP = ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"]


@dataclass(frozen=True)
class ScoreNoteEvent:
    source_note_key: str
    staff_ref: str
    flat_staff_index: int
    voice: str
    measure: int
    onset_tick: int
    release_tick: int
    written_pitch: str | None
    written_midi: int | None
    concert_midi: int | None
    is_chord_member: bool
    tie_start: bool
    tie_stop: bool
    is_grace: bool
    is_rest: bool
    is_cue: bool


@dataclass(frozen=True)
class LogicalAttack:
    staff_ref: str
    flat_staff_index: int
    voice: str
    measure: int
    onset_tick: int
    release_tick: int
    concert_midis: tuple[int, ...]  # sorted ascending distinct concert MIDI pitches at this onset
    written_pitches: tuple[str, ...]
    source_note_keys: tuple[str, ...]


def midi_to_name(midi: int) -> str:
    octave = (midi // 12) - 1
    return f"{MIDI_PC_SHARP[midi % 12]}{octave}"


def format_tick_anchor(tick: int, grid: CompiledMeasureGrid) -> str:
    """Format a 480-TPQ score tick as `m:beat` (e.g. `138:3`, `138:3.75`)."""
    total = total_movement_ticks(grid)
    if tick >= total:
        return f"{grid.max_m + 1}:1"
    lo = 0
    hi = len(grid.start_ticks) - 2
    idx = 0
    while lo <= hi:
        mid = (lo + hi) // 2
        if grid.start_ticks[mid] <= tick:
            idx = mid
            lo = mid + 1
        else:
            hi = mid - 1
    m = grid.min_m + idx
    offset = tick - grid.start_ticks[idx]
    tpb = ticks_per_beat(grid, m)
    beat = 1.0 + (offset / float(tpb))
    if abs(beat - round(beat)) < 1e-6:
        return f"{m}:{int(round(beat))}"
    return f"{m}:{beat:.4f}".rstrip("0").rstrip(".")


def parse_anchor_str(spec: str) -> dict[str, Any]:
    """Parse CLI anchor string `m` or `m:beat` (e.g. `138:3`, `138:3.75`) into a ScoreAnchor dict."""
    raw = spec.strip()
    if ":" not in raw:
        return {"m": int(raw), "beat": 1}
    m_part, b_part = raw.split(":", 1)
    b_val = float(b_part)
    return {"m": int(m_part), "beat": int(b_val) if b_val.is_integer() else b_val}


def resolve_score_anchor(
    anchor: dict[str, Any],
    *,
    is_end: bool,
    grid: CompiledMeasureGrid,
    context: str,
    issues: list[str],
) -> int | None:
    """Strict half-open ScoreAnchor resolver with exact fractional-beat tick validation."""
    m = anchor.get("m")
    beat = anchor.get("beat", 1)
    if not isinstance(m, int) or isinstance(m, bool):
        issues.append(f"{context}: invalid measure '{m}'")
        return None
    if not isinstance(beat, (int, float)) or isinstance(beat, bool) or not math.isfinite(float(beat)):
        issues.append(f"{context}: invalid beat '{beat}'")
        return None
    beat_f = float(beat)
    min_m = grid.min_m
    max_m = grid.max_m
    total_ticks = total_movement_ticks(grid)

    if is_end and m == max_m + 1:
        if abs(beat_f - 1.0) > 1e-9:
            issues.append(f"{context}: terminal end sentinel m.{m} must use beat 1 (got {beat_f})")
            return None
        return total_ticks

    if m < min_m or m > max_m:
        bound_desc = f"[{min_m}, {max_m + 1}]" if is_end else f"[{min_m}, {max_m}]"
        issues.append(f"{context}: measure {m} out of canonical range {bound_desc}")
        return None

    tpb = ticks_per_beat(grid, m)
    m_dur = measure_ticks(m, grid)
    offset = int(math.floor((beat_f - 1.0) * tpb + 0.5))
    if beat_f < 1.0 or offset < 0 or offset >= m_dur:
        issues.append(
            f"{context}: beat {beat_f:g} out of range for m.{m} "
            f"(offset {offset} outside [0, {m_dur}); use m.{m + 1}:1 for next barline)"
        )
        return None

    tick = bar_beat_to_tick(m, beat_f, grid)
    return max(0, min(total_ticks, tick))


def _parse_pitch(note_el: ET.Element, transpose_semitones: int) -> tuple[str | None, int | None, int | None]:
    pitch_el = note_el.find("pitch")
    if pitch_el is None:
        return None, None, None
    step = (pitch_el.findtext("step") or "").strip().upper()
    oct_txt = pitch_el.findtext("octave")
    if step not in STEP_TO_SEMITONE or oct_txt is None:
        return None, None, None
    try:
        octave = int(oct_txt.strip())
    except ValueError:
        return None, None, None
    alter_txt = pitch_el.findtext("alter")
    alter = 0
    if alter_txt is not None:
        try:
            alter = int(round(float(alter_txt.strip())))
        except ValueError:
            alter = 0
    written_midi = (octave + 1) * 12 + STEP_TO_SEMITONE[step] + alter
    concert_midi = written_midi + transpose_semitones
    alt_sym = ALTER_TO_SYMBOL.get(alter, f"{alter:+d}")
    return f"{step}{alt_sym}{octave}", written_midi, concert_midi


def _parse_ties(note_el: ET.Element) -> tuple[bool, bool]:
    tie_start = False
    tie_stop = False
    for t_el in note_el.findall("tie"):
        t_type = (t_el.attrib.get("type") or "").strip().lower()
        if t_type == "start":
            tie_start = True
        elif t_type == "stop":
            tie_stop = True
    for t_el in note_el.findall("./notations/tied"):
        t_type = (t_el.attrib.get("type") or "").strip().lower()
        if t_type == "start":
            tie_start = True
        elif t_type == "stop":
            tie_stop = True
    return tie_start, tie_stop


def extract_score_events(
    root: ET.Element,
    roster: ScoreRoster,
    grid: CompiledMeasureGrid,
    *,
    lead_in_bars: int = 0,
    has_pickup: bool = False,
) -> list[ScoreNoteEvent]:
    """Extract canonical 480-TPQ note events across all parts, staves, and voices."""
    part_els_by_id: dict[str, ET.Element] = {}
    for p_el in root.findall("./part"):
        pid = (p_el.attrib.get("id") or "").strip()
        if pid:
            part_els_by_id[pid] = p_el

    min_m = grid.min_m
    max_m = grid.max_m
    events: list[ScoreNoteEvent] = []

    for p_info in roster.parts:
        p_el = part_els_by_id.get(p_info.part_id)
        if p_el is None:
            continue
        divisions = 1
        transpose_semitones = 0

        for idx, m_el in enumerate(p_el.findall("./measure")):
            # Track attributes even during trimmed lead-in bars so divisions & transposition stay exact
            for attr_el in m_el.findall("./attributes"):
                div_txt = attr_el.findtext("divisions")
                if div_txt is not None:
                    try:
                        parsed = int(round(float(div_txt.strip())))
                        if parsed > 0:
                            divisions = parsed
                    except ValueError:
                        pass
                tr_el = attr_el.find("transpose")
                if tr_el is not None:
                    chrom_txt = tr_el.findtext("chromatic")
                    oct_chg_txt = tr_el.findtext("octave-change")
                    chrom = 0
                    oct_chg = 0
                    if chrom_txt is not None:
                        try:
                            chrom = int(round(float(chrom_txt.strip())))
                        except ValueError:
                            chrom = 0
                    if oct_chg_txt is not None:
                        try:
                            oct_chg = int(round(float(oct_chg_txt.strip())))
                        except ValueError:
                            oct_chg = 0
                    transpose_semitones = chrom + 12 * oct_chg

            if idx < lead_in_bars:
                continue
            rel = idx - lead_in_bars
            cm = rel if has_pickup else (rel + 1)
            if cm < min_m or cm > max_m:
                continue

            m_start_tick = bar_beat_to_tick(cm, 1.0, grid)
            m_dur_ticks = measure_ticks(cm, grid)
            m_end_tick = m_start_tick + m_dur_ticks

            cursor_div = 0
            last_onset_div = 0
            note_seq_in_bar = 0

            for child in m_el:
                tag = child.tag
                if tag == "attributes":
                    div_txt = child.findtext("divisions")
                    if div_txt is not None:
                        try:
                            parsed = int(round(float(div_txt.strip())))
                            if parsed > 0:
                                divisions = parsed
                        except ValueError:
                            pass
                    tr_el = child.find("transpose")
                    if tr_el is not None:
                        chrom = int(round(float(tr_el.findtext("chromatic") or "0")))
                        oct_chg = int(round(float(tr_el.findtext("octave-change") or "0")))
                        transpose_semitones = chrom + 12 * oct_chg
                elif tag == "backup":
                    d_txt = child.findtext("duration")
                    if d_txt:
                        try:
                            cursor_div = max(0, cursor_div - int(round(float(d_txt))))
                        except ValueError:
                            pass
                    last_onset_div = cursor_div
                elif tag == "forward":
                    d_txt = child.findtext("duration")
                    if d_txt:
                        try:
                            cursor_div += max(0, int(round(float(d_txt))))
                        except ValueError:
                            pass
                    last_onset_div = cursor_div
                elif tag == "note":
                    is_grace = child.find("grace") is not None
                    is_chord = child.find("chord") is not None
                    is_rest = child.find("rest") is not None
                    is_cue = child.find("cue") is not None
                    d_txt = child.findtext("duration")
                    dur_div = 0
                    if d_txt and not is_grace:
                        try:
                            dur_div = max(0, int(round(float(d_txt))))
                        except ValueError:
                            dur_div = 0

                    onset_div = last_onset_div if is_chord else cursor_div
                    if not is_chord and not is_grace:
                        last_onset_div = cursor_div
                        cursor_div += dur_div

                    st_txt = child.findtext("staff")
                    st_num = 1
                    if st_txt:
                        try:
                            st_num = max(1, min(p_info.staff_count, int(st_txt.strip())))
                        except ValueError:
                            st_num = 1
                    flat_s = p_info.first_staff_index + (st_num - 1)
                    staff_ref = roster.staves[flat_s].ref

                    voice_txt = (child.findtext("voice") or "").strip()
                    voice = voice_txt if voice_txt else "1"

                    on_tick = m_start_tick + int(round((onset_div / divisions) * 480.0))
                    off_tick = m_start_tick + int(round(((onset_div + dur_div) / divisions) * 480.0))
                    on_tick = max(m_start_tick, min(m_end_tick, on_tick))
                    off_tick = max(on_tick, min(m_end_tick, off_tick))

                    written_pitch, written_midi, concert_midi = (
                        (None, None, None) if is_rest else _parse_pitch(child, transpose_semitones)
                    )
                    tie_start, tie_stop = _parse_ties(child)

                    key = f"{staff_ref}:m{cm}:v{voice}:n{note_seq_in_bar}"
                    note_seq_in_bar += 1

                    events.append(
                        ScoreNoteEvent(
                            source_note_key=key,
                            staff_ref=staff_ref,
                            flat_staff_index=flat_s,
                            voice=voice,
                            measure=cm,
                            onset_tick=on_tick,
                            release_tick=off_tick,
                            written_pitch=written_pitch,
                            written_midi=written_midi,
                            concert_midi=concert_midi,
                            is_chord_member=is_chord,
                            tie_start=tie_start,
                            tie_stop=tie_stop,
                            is_grace=is_grace,
                            is_rest=is_rest,
                            is_cue=is_cue,
                        )
                    )

    return events


def build_logical_attacks(
    events: list[ScoreNoteEvent],
    *,
    merge_ties: bool = True,
) -> dict[tuple[str, str], list[LogicalAttack]]:
    """Group non-rest, non-grace, non-cue note events into ordered logical attacks per `(staffRef, voice)`.

    When `merge_ties=True`, tied continuations extend the preceding logical attack's release tick
    for matching pitch(es) instead of creating duplicate attacks.
    """
    by_line: dict[tuple[str, str], list[ScoreNoteEvent]] = {}
    for ev in events:
        if ev.is_rest or ev.is_grace or ev.is_cue or ev.release_tick <= ev.onset_tick:
            continue
        by_line.setdefault((ev.staff_ref, ev.voice), []).append(ev)

    result: dict[tuple[str, str], list[LogicalAttack]] = {}
    for line_key, line_events in by_line.items():
        # Group simultaneous chord notes by onset_tick
        by_onset: dict[int, list[ScoreNoteEvent]] = {}
        for ev in line_events:
            by_onset.setdefault(ev.onset_tick, []).append(ev)

        sorted_onsets = sorted(by_onset.keys())
        # Mutable builders for active attacks so tie continuations can extend release_tick
        builders: list[dict[str, Any]] = []
        # Map (concert_midi or -1 for unpitched) -> index of open tied builder
        open_ties: dict[int, int] = {}

        for onset in sorted_onsets:
            group = by_onset[onset]
            fresh_events: list[ScoreNoteEvent] = []
            next_open_ties: dict[int, int] = {}

            for ev in group:
                pkey = ev.concert_midi if ev.concert_midi is not None else -1
                if merge_ties and ev.tie_stop and pkey in open_ties:
                    b_idx = open_ties[pkey]
                    b = builders[b_idx]
                    if ev.release_tick > b["release_tick"]:
                        b["release_tick"] = ev.release_tick
                    b["keys"].append(ev.source_note_key)
                    if ev.tie_start:
                        next_open_ties[pkey] = b_idx
                else:
                    fresh_events.append(ev)

            if fresh_events:
                b_idx = len(builders)
                midis = sorted({e.concert_midi for e in fresh_events if e.concert_midi is not None})
                pitches = tuple(e.written_pitch for e in fresh_events if e.written_pitch is not None)
                rel_tick = max(e.release_tick for e in fresh_events)
                builders.append(
                    {
                        "staff_ref": fresh_events[0].staff_ref,
                        "flat_staff_index": fresh_events[0].flat_staff_index,
                        "voice": fresh_events[0].voice,
                        "measure": fresh_events[0].measure,
                        "onset_tick": onset,
                        "release_tick": rel_tick,
                        "midis": tuple(midis),
                        "pitches": pitches,
                        "keys": [e.source_note_key for e in fresh_events],
                    }
                )
                for ev in fresh_events:
                    if ev.tie_start:
                        pkey = ev.concert_midi if ev.concert_midi is not None else -1
                        next_open_ties[pkey] = b_idx

            # Carry forward any ties that are still open past this onset
            for pkey, b_idx in open_ties.items():
                if pkey not in next_open_ties and builders[b_idx]["release_tick"] > onset:
                    next_open_ties[pkey] = b_idx
            open_ties = next_open_ties

        result[line_key] = [
            LogicalAttack(
                staff_ref=b["staff_ref"],
                flat_staff_index=b["flat_staff_index"],
                voice=b["voice"],
                measure=b["measure"],
                onset_tick=b["onset_tick"],
                release_tick=b["release_tick"],
                concert_midis=b["midis"],
                written_pitches=b["pitches"],
                source_note_keys=tuple(b["keys"]),
            )
            for b in builders
        ]
    return result


def slice_attacks_in_span(
    attacks: list[LogicalAttack],
    start_tick: int,
    end_tick: int,
) -> list[LogicalAttack]:
    """Return logical attacks whose onset falls strictly inside half-open `[start_tick, end_tick)`."""
    return [a for a in attacks if start_tick <= a.onset_tick < end_tick]


def sounding_coverage_in_span(
    events: list[ScoreNoteEvent],
    staff_ref: str,
    voices: set[str] | None,
    start_tick: int,
    end_tick: int,
) -> tuple[float, int, list[tuple[int, int]]]:
    """Compute `(coverage_fraction, max_internal_gap_ticks, merged_intervals)` clipped to `[start_tick, end_tick)`."""
    span_dur = max(1, end_tick - start_tick)
    ivs: list[tuple[int, int]] = []
    for ev in events:
        if ev.is_rest or ev.is_grace or ev.is_cue:
            continue
        if ev.staff_ref != staff_ref:
            continue
        if voices is not None and ev.voice not in voices:
            continue
        a = max(start_tick, ev.onset_tick)
        b = min(end_tick, ev.release_tick)
        if b > a:
            ivs.append((a, b))
    if not ivs:
        return 0.0, span_dur, []
    ivs.sort()
    merged: list[tuple[int, int]] = [ivs[0]]
    for a, b in ivs[1:]:
        pa, pb = merged[-1]
        if a <= pb:
            merged[-1] = (pa, max(pb, b))
        else:
            merged.append((a, b))
    sound_ticks = sum(b - a for a, b in merged)
    max_gap = 0
    for i in range(len(merged) - 1):
        gap = merged[i + 1][0] - merged[i][1]
        if gap > max_gap:
            max_gap = gap
    return sound_ticks / float(span_dur), max_gap, merged
