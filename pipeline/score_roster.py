#!/usr/bin/env python3
"""Shared MusicXML staff roster, structural fingerprint, and exact sounding-interval extractor.

Used by both `inspect_score_facts.py` and `xcheck_cards.py` so direction authoring facts and
direction.json v2 validation share one single source of truth for:
  - canonical `StaffRef` (`P12` / `P12#2`) and rigid grand-staff topology
  - cross-language `staffRosterHash` (exact match with TypeScript `occurrencePassageModel.ts`)
  - exact 480-TPQ per-staff sounding intervals `[on_tick, off_tick)` (respecting ties, excluding
    rests, rest-fermatas, and zero-duration grace notes)
  - direction.json v2 anchor/pass/overlap/staff-ref/silence validation
"""

from __future__ import annotations

import hashlib
import math
import re
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from typing import Any, Callable

from meter import (
    CompiledMeasureGrid,
    bar_beat_to_tick,
    measure_ticks,
    ticks_per_beat,
    total_movement_ticks,
)

# 1-based General MIDI programs for true grand-staff instruments (Piano, Harpsichord, Celesta,
# Organs, Accordions, Orchestral Harp). Matches TS GRAND_STAFF_MIDI_PROGRAMS exactly.
GRAND_STAFF_MIDI_PROGRAMS = frozenset({1, 2, 3, 4, 5, 6, 7, 8, 9, 17, 18, 19, 20, 21, 22, 23, 24, 47})
GRAND_STAFF_NAME_RE = re.compile(
    r"\b(harp|harfe|arpa|piano|pianoforte|klavier|organ|orgel|celest[ae]|harpsichord|cembalo|marimba|vibraphone|accordion)\b",
    re.I,
)
STAFF_REF_RE = re.compile(r"^([^#\s]+)(?:#([1-9][0-9]*))?$")


@dataclass(frozen=True)
class PartRosterInfo:
    part_id: str
    label: str
    staff_count: int
    topology: str  # 'single' | 'grand' | 'divisi'
    midi_program: int
    instrument_sound: str
    instrument: str | None
    family: str
    first_staff_index: int  # 0-based flat staff index


@dataclass(frozen=True)
class StaffRosterEntry:
    ref: str
    part_id: str
    staff: int  # 1-based within part
    flat_index: int  # 0-based across full score
    label: str
    instrument: str | None
    family: str
    topology: str  # 'single' | 'grand' | 'divisi'
    rigid_group: str | None  # canonical partId for grand staves, else None


@dataclass(frozen=True)
class ScoreRoster:
    roster_hash: str
    parts: list[PartRosterInfo]
    staves: list[StaffRosterEntry]
    part_by_id: dict[str, PartRosterInfo]
    staff_by_ref: dict[str, StaffRosterEntry]


def _normalize_ws(text: str) -> str:
    return " ".join(text.strip().split())


def extract_score_roster(
    root: ET.Element,
    classify_fn: Callable[[str], tuple[str | None, str]],
) -> ScoreRoster:
    """Extract ordered parts, flat staff roster, rigid grand-staff topology, and `staffRosterHash`."""
    part_els_by_id: dict[str, ET.Element] = {}
    for p_el in root.findall("./part"):
        pid = (p_el.attrib.get("id") or "").strip()
        if pid:
            part_els_by_id[pid] = p_el

    parts: list[PartRosterInfo] = []
    staves: list[StaffRosterEntry] = []
    part_by_id: dict[str, PartRosterInfo] = {}
    staff_by_ref: dict[str, StaffRosterEntry] = {}
    canonical_lines: list[str] = []

    flat_idx = 0
    for sp in root.findall("./part-list/score-part"):
        pid = (sp.attrib.get("id") or "").strip()
        if not pid:
            continue
        label = _normalize_ws(sp.findtext("part-name", "") or "")
        inst_name = _normalize_ws(sp.findtext("./score-instrument/instrument-name", "") or "")
        inst_sound = _normalize_ws(sp.findtext("./score-instrument/instrument-sound", "") or "").lower()

        midi_prog = 0
        mp_txt = sp.findtext("./midi-instrument/midi-program")
        if mp_txt is not None:
            try:
                midi_prog = max(0, int(mp_txt.strip()))
            except ValueError:
                midi_prog = 0

        staff_count = 1
        p_el = part_els_by_id.get(pid)
        if p_el is not None:
            for st_el in p_el.findall("./measure/attributes/staves"):
                if st_el.text:
                    try:
                        staff_count = max(staff_count, int(st_el.text.strip()))
                    except ValueError:
                        pass

        is_grand = staff_count > 1 and (
            midi_prog in GRAND_STAFF_MIDI_PROGRAMS
            or bool(GRAND_STAFF_NAME_RE.search(f"{label} {inst_name} {inst_sound}"))
        )
        topology = "grand" if is_grand else ("divisi" if staff_count > 1 else "single")
        inst, fam = classify_fn(label or inst_name)

        p_info = PartRosterInfo(
            part_id=pid,
            label=label,
            staff_count=staff_count,
            topology=topology,
            midi_program=midi_prog,
            instrument_sound=inst_sound,
            instrument=inst,
            family=fam,
            first_staff_index=flat_idx,
        )
        parts.append(p_info)
        part_by_id[pid] = p_info

        id_tag = inst_sound or ("" if midi_prog > 0 else (label or inst_name).lower())
        canonical_lines.append(f"{pid}:{staff_count}:{topology}:{midi_prog}:{id_tag}")

        for s_num in range(1, staff_count + 1):
            ref = pid if staff_count == 1 else f"{pid}#{s_num}"
            entry = StaffRosterEntry(
                ref=ref,
                part_id=pid,
                staff=s_num,
                flat_index=flat_idx,
                label=label if staff_count == 1 else f"{label} ({s_num})",
                instrument=inst,
                family=fam,
                topology=topology,
                rigid_group=pid if topology == "grand" else None,
            )
            staves.append(entry)
            staff_by_ref[ref] = entry
            flat_idx += 1

    canonical = "\n".join(canonical_lines)
    roster_hash = hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:16]
    return ScoreRoster(
        roster_hash=roster_hash,
        parts=parts,
        staves=staves,
        part_by_id=part_by_id,
        staff_by_ref=staff_by_ref,
    )


def extract_staff_sounding_intervals(
    root: ET.Element,
    roster: ScoreRoster,
    grid: CompiledMeasureGrid,
    lead_in_bars: int = 0,
    has_pickup: bool = False,
) -> tuple[list[list[tuple[int, int]]], list[set[int]]]:
    """Extract merged exact 480-TPQ sounding intervals `[on, off)` and active bar sets per flat staff."""
    n_staves = len(roster.staves)
    raw_intervals: list[list[tuple[int, int]]] = [[] for _ in range(n_staves)]
    active_bars: list[set[int]] = [set() for _ in range(n_staves)]

    part_els_by_id: dict[str, ET.Element] = {}
    for p_el in root.findall("./part"):
        pid = (p_el.attrib.get("id") or "").strip()
        if pid:
            part_els_by_id[pid] = p_el

    min_m = grid.min_m
    max_m = grid.max_m

    for p_info in roster.parts:
        p_el = part_els_by_id.get(p_info.part_id)
        if p_el is None:
            continue
        divisions = 1
        for idx, m_el in enumerate(p_el.findall("./measure")):
            div_txt = m_el.findtext("./attributes/divisions")
            if div_txt is not None:
                try:
                    parsed = int(round(float(div_txt.strip())))
                    if parsed > 0:
                        divisions = parsed
                except ValueError:
                    pass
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
            for child in m_el:
                tag = child.tag
                if tag == "backup":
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

                    if is_rest or is_grace or dur_div <= 0:
                        continue

                    st_txt = child.findtext("staff")
                    st_num = 1
                    if st_txt:
                        try:
                            st_num = max(1, min(p_info.staff_count, int(st_txt.strip())))
                        except ValueError:
                            st_num = 1
                    flat_s = p_info.first_staff_index + (st_num - 1)
                    on_tick = m_start_tick + int(round((onset_div / divisions) * 480.0))
                    off_tick = m_start_tick + int(round(((onset_div + dur_div) / divisions) * 480.0))
                    on_tick = max(m_start_tick, min(m_end_tick, on_tick))
                    off_tick = max(on_tick, min(m_end_tick, off_tick))
                    if off_tick > on_tick:
                        raw_intervals[flat_s].append((on_tick, off_tick))
                        active_bars[flat_s].add(cm)

    merged: list[list[tuple[int, int]]] = []
    for ivs in raw_intervals:
        if not ivs:
            merged.append([])
            continue
        ivs.sort()
        out: list[tuple[int, int]] = [ivs[0]]
        for a, b in ivs[1:]:
            pa, pb = out[-1]
            if a <= pb:
                out[-1] = (pa, max(pb, b))
            else:
                out.append((a, b))
        merged.append(out)
    return merged, active_bars


def staff_is_sounding_in(intervals: list[tuple[int, int]], start_tick: int, end_tick: int) -> bool:
    for a, b in intervals:
        if b <= start_tick:
            continue
        if a >= end_tick:
            return False
        return True
    return False


def _resolve_direction_anchor(
    anchor: dict[str, Any],
    *,
    is_end: bool,
    grid: CompiledMeasureGrid,
    context: str,
    issues: list[str],
) -> int | None:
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
    max_beats = m_dur / float(tpb)
    if beat_f < 1.0 or beat_f > max_beats + 1e-6:
        issues.append(f"{context}: beat {beat_f} out of range for m.{m} (max {max_beats:g})")
        return None

    tick = bar_beat_to_tick(m, beat_f, grid)
    return max(0, min(total_ticks, tick))


def _expand_staff_ref(
    ref: str,
    roster: ScoreRoster,
    context: str,
    issues: list[str],
) -> tuple[str, list[int]] | None:
    """Resolve a canonical `StaffRef` (`P12` or `P12#2`) to `(canonical_unit_key, flat_staff_indices)`."""
    m = STAFF_REF_RE.match(ref)
    if not m:
        issues.append(f"{context}: malformed StaffRef '{ref}'")
        return None
    part_id = m.group(1)
    staff_str = m.group(2)
    p_info = roster.part_by_id.get(part_id)
    if p_info is None:
        issues.append(f"{context}: unknown MusicXML part '{part_id}' in StaffRef '{ref}'")
        return None

    if p_info.topology == "grand":
        if staff_str is not None:
            issues.append(
                f"{context}: grand-staff part '{part_id}' ({p_info.label}) must be referenced as '{part_id}', not '{ref}'"
            )
            return None
        return (part_id, [p_info.first_staff_index + k for k in range(p_info.staff_count)])

    if p_info.staff_count == 1:
        if staff_str is not None:
            issues.append(
                f"{context}: single-staff part '{part_id}' must be referenced as '{part_id}', not '{ref}'"
            )
            return None
        return (part_id, [p_info.first_staff_index])

    # Multi-staff orchestral divisi part
    if staff_str is None:
        return (part_id, [p_info.first_staff_index + k for k in range(p_info.staff_count)])
    st_num = int(staff_str)
    if st_num < 1 or st_num > p_info.staff_count:
        issues.append(
            f"{context}: staff index #{st_num} out of range for part '{part_id}' (has {p_info.staff_count} staves)"
        )
        return None
    return (f"{part_id}#{st_num}", [p_info.first_staff_index + (st_num - 1)])


def validate_direction_file(
    doc: dict[str, Any],
    roster: ScoreRoster,
    sounding_intervals: list[list[tuple[int, int]]],
    grid: CompiledMeasureGrid,
    *,
    align_segments: list[list[int]] | None = None,
) -> tuple[list[str], list[str]]:
    """Validate direction.json v2 semantics against full score. Returns `(errors, warnings)`."""
    issues: list[str] = []
    warnings: list[str] = []

    if doc.get("staffRosterHash") != roster.roster_hash:
        issues.append(
            f"direction.json: staffRosterHash mismatch (file={doc.get('staffRosterHash')}, "
            f"full score={roster.roster_hash}); re-run inspect_score_facts.py to verify part IDs"
        )

    shots = doc.get("shots")
    if not isinstance(shots, list):
        return issues, warnings

    seen_ids: set[str] = set()
    # (shot_id, pass_filter_or_None, start_tick, end_tick)
    resolved_spans: list[tuple[str, int | None, int, int]] = []

    # Compute available pass counts per measure when alignment segments are supplied
    max_pass_in_align: int | None = None
    if align_segments:
        visit_counts: dict[int, int] = {}
        for seg in align_segments:
            if len(seg) == 2 and isinstance(seg[0], int) and isinstance(seg[1], int):
                for bar in range(seg[0], seg[1] + 1):
                    visit_counts[bar] = visit_counts.get(bar, 0) + 1
        max_pass_in_align = max(visit_counts.values(), default=1)

    for shot in shots:
        if not isinstance(shot, dict):
            continue
        sid = str(shot.get("id", "")).strip()
        if not sid:
            issues.append("direction.json: shot has blank id")
        elif sid in seen_ids:
            issues.append(f"direction.json: duplicate shot id '{sid}'")
        else:
            seen_ids.add(sid)

        start_tick = _resolve_direction_anchor(
            shot.get("start", {}),
            is_end=False,
            grid=grid,
            context=f"direction shot '{sid}' start",
            issues=issues,
        )
        end_tick = _resolve_direction_anchor(
            shot.get("end", {}),
            is_end=True,
            grid=grid,
            context=f"direction shot '{sid}' end",
            issues=issues,
        )
        if start_tick is not None and end_tick is not None:
            if end_tick <= start_tick:
                issues.append(
                    f"direction shot '{sid}': non-positive span (start tick {start_tick} >= end tick {end_tick})"
                )
            else:
                pass_filter = shot.get("pass")
                pass_int = pass_filter if isinstance(pass_filter, int) and not isinstance(pass_filter, bool) else None
                if pass_int is not None and max_pass_in_align is not None and pass_int > max_pass_in_align:
                    warnings.append(
                        f"DIRECTION_PASS_UNUSED: shot '{sid}' targets pass {pass_int}, "
                        f"but alignment only reaches pass {max_pass_in_align}"
                    )
                resolved_spans.append((sid, pass_int, start_tick, end_tick))

        intent = shot.get("intent", "focus")
        if intent == "overview":
            continue

        primary_refs = shot.get("primary") or []
        context_refs = shot.get("context") or []
        allow_silent = bool(shot.get("allowSilent", False))

        primary_staves: set[int] = set()
        primary_units: list[tuple[str, list[int]]] = []
        for ref in primary_refs:
            expanded = _expand_staff_ref(ref, roster, f"direction shot '{sid}' primary", issues)
            if expanded is None:
                continue
            unit_key, idxs = expanded
            overlap = [s for s in idxs if s in primary_staves]
            if overlap:
                issues.append(
                    f"direction shot '{sid}' primary: redundant/overlapping StaffRef '{ref}'"
                )
            primary_staves.update(idxs)
            primary_units.append((unit_key, idxs))

        context_staves: set[int] = set()
        context_units: list[tuple[str, list[int]]] = []
        for ref in context_refs:
            expanded = _expand_staff_ref(ref, roster, f"direction shot '{sid}' context", issues)
            if expanded is None:
                continue
            unit_key, idxs = expanded
            if any(s in primary_staves for s in idxs):
                issues.append(
                    f"direction shot '{sid}' context: StaffRef '{ref}' overlaps with primary"
                )
            if any(s in context_staves for s in idxs):
                issues.append(
                    f"direction shot '{sid}' context: redundant/overlapping StaffRef '{ref}'"
                )
            context_staves.update(idxs)
            context_units.append((unit_key, idxs))

        if start_tick is not None and end_tick is not None and end_tick > start_tick:
            silent_primaries: list[str] = []
            for unit_key, idxs in primary_units:
                # For grand staff (unit_key == partId with topology == 'grand'), either staff sounding counts.
                # For multi-staff divisi referenced as partId, check each individual staff.
                p_info = roster.part_by_id.get(unit_key)
                if p_info is not None and p_info.topology == "grand":
                    is_active = any(
                        staff_is_sounding_in(sounding_intervals[s], start_tick, end_tick) for s in idxs
                    )
                    if not is_active:
                        silent_primaries.append(unit_key)
                else:
                    for s in idxs:
                        if not staff_is_sounding_in(sounding_intervals[s], start_tick, end_tick):
                            silent_primaries.append(roster.staves[s].ref)

            if silent_primaries:
                if allow_silent:
                    warnings.append(
                        f"direction shot '{sid}': allowSilent=true permits silent primary ref(s) "
                        f"{silent_primaries}"
                    )
                else:
                    issues.append(
                        f"direction shot '{sid}': primary ref(s) {silent_primaries} have zero sounding notes "
                        f"in [{shot.get('start')}, {shot.get('end')}) (set allowSilent=true with note if intentional)"
                    )

            for unit_key, idxs in context_units:
                if not any(staff_is_sounding_in(sounding_intervals[s], start_tick, end_tick) for s in idxs):
                    warnings.append(
                        f"direction shot '{sid}': optional context ref '{unit_key}' is completely silent"
                    )

    # Pairwise overlap check under compatible pass selectors (touching endpoints allowed)
    for i in range(len(resolved_spans)):
        id_a, pass_a, sa, ea = resolved_spans[i]
        for j in range(i + 1, len(resolved_spans)):
            id_b, pass_b, sb, eb = resolved_spans[j]
            passes_compatible = pass_a is None or pass_b is None or pass_a == pass_b
            if not passes_compatible:
                continue
            if sa < eb and sb < ea:
                issues.append(
                    f"direction.json: shots '{id_a}' (pass={pass_a or 'all'}) and "
                    f"'{id_b}' (pass={pass_b or 'all'}) overlap on score ticks "
                    f"[{max(sa, sb)}, {min(ea, eb)})"
                )

    return issues, warnings
