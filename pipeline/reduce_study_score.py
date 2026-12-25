#!/usr/bin/env python3
"""Automatic orchestral Study Score reducer for fermata.

Condenses a full orchestral MusicXML/MXL score (15-30 staves) into a clean
4-6 staff concert-pitch Study Score using music21's chordify() engine,
preserving melody + bass outer voices, per-pitch tie continuity, mid-piece
key/meter changes, orchestral re-entry cue labels, and canonical measure
numbering. Emits a companion `*.reduction-map.json` recording exported XML
part IDs and source-to-family mappings.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import zipfile
import xml.etree.ElementTree as ET
from collections import OrderedDict
from fractions import Fraction
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import music21
from music21 import chord, clef, duration, expressions, note, stream, tie
from music21.meter.base import TimeSignature

from invariants import assert_bar_duration_conservation
from log_utils import atomic_write_text, log_stage, setup_logging
from meter import TICKS_PER_QUARTER, _round_half_up, total_movement_ticks, validate_meter_spec
from repeat_structure import extract_repeat_structure, load_musicxml_root

FAMILY_SPECS: "OrderedDict[str, dict]" = OrderedDict(
    [
        ("vocal", {"name": "Vocal / Choir", "abbr": "Voc.", "clef": clef.TrebleClef, "priority": 0}),
        ("woodwinds", {"name": "Woodwinds", "abbr": "WW.", "clef": clef.TrebleClef, "priority": 1}),
        ("brass", {"name": "Brass", "abbr": "Br.", "clef": clef.TrebleClef, "priority": 2}),
        ("strings_high", {"name": "Strings (High)", "abbr": "Vln.", "clef": clef.TrebleClef, "priority": 1}),
        ("strings_low", {"name": "Strings (Low)", "abbr": "Low Str.", "clef": clef.BassClef, "priority": 1}),
        ("harp_keys", {"name": "Harp / Keys", "abbr": "Hp.", "clef": clef.TrebleClef, "priority": 3}),
        ("percussion", {"name": "Timpani / Perc.", "abbr": "Timp.", "clef": clef.BassClef, "priority": 4}),
    ]
)

# Compound orchestral names (bass clarinet, bass trombone, bass drum, contrabass)
# MUST appear before generic vocal "bass"; supports EN/DE/IT/FR orchestral scores.
FAMILY_PATTERNS: List[Tuple[str, re.Pattern[str]]] = [
    (
        "woodwinds",
        re.compile(
            r"\b(bass\s+clarinet|contrabassoon|picc\.?|flute|fl\.|flöte|oboe|ob\.|"
            r"english\s+horn|cor\s+anglais|clarinet|cl\.|klarinette|bassoon|bsn\.?|fagott|sax|woodwind)",
            re.I,
        ),
    ),
    (
        "brass",
        re.compile(
            r"\b(bass\s+trombone|horn|hn\.|hörner|corno|trumpet|tpt\.?|trompete|"
            r"cornet|trombone|tbn\.?|posaune|tuba|brass)",
            re.I,
        ),
    ),
    (
        "percussion",
        re.compile(
            r"\b(bass\s+drum|timpani|timp\.?|pauken|perc\.?|percussion|drum|"
            r"cymbal|becken|triangle|glock|gong|tam-tam|bell)",
            re.I,
        ),
    ),
    (
        "strings_low",
        re.compile(
            r"\b(contrabass|double\s+bass|kontrabass|cb\.|violoncello|cello|vc\.|"
            r"viola|vla\.?|bratsche|strings\s*\(low\)|low\s*str\.?)",
            re.I,
        ),
    ),
    (
        "strings_high",
        re.compile(r"\b(violin|vln\.?|geige|violino|strings\s*\(high\))", re.I),
    ),
    (
        "harp_keys",
        re.compile(r"\b(harp|hp\.|harfe|piano|pno\.?|klavier|celesta|organ|harpsichord)", re.I),
    ),
    (
        "vocal",
        re.compile(r"\b(soprano|mezzo|alto|contralto|tenor|baritone|bass|choir|chorus|voice|vocal)\b", re.I),
    ),
]

EXPRESSIBLE_TICKS = (
    1920,
    1440,
    960,
    720,
    480,
    360,
    320,
    240,
    180,
    160,
    120,
    90,
    80,
    60,
    40,
    30,
    20,
    15,
)


def classify_part(part: stream.Part) -> str:
    label = f"{part.partName or ''} {part.partAbbreviation or ''}"
    inst = part.getInstrument(returnDefault=False)
    if inst is not None and inst.instrumentName:
        label = f"{label} {inst.instrumentName}"
    for family, pat in FAMILY_PATTERNS:
        if pat.search(label):
            return family
    return "strings_high"


def short_cue(part: stream.Part) -> str:
    abbr = str(part.partAbbreviation or "").strip()
    if abbr:
        return abbr
    name = str(part.partName or part.id or "").strip()
    return name[:8]


def format_cue_label(active_cues: List[str]) -> str:
    """Compact sibling instrument pairs (e.g. Vln. I + Vln. II -> Vln. I–II) to avoid engraving collisions."""
    collapsed: List[str] = []
    skip_next = False
    for i, cur in enumerate(active_cues):
        if skip_next:
            skip_next = False
            continue
        if i + 1 < len(active_cues):
            nxt = active_cues[i + 1]
            if cur.endswith(" I") and nxt == f"{cur[:-2]} II":
                collapsed.append(f"{cur[:-2]} I–II")
                skip_next = True
                continue
        collapsed.append(cur)

    if len(collapsed) >= 3 and all(c in ("Vla.", "Vc.", "Cb.") for c in collapsed[:3]):
        return "Low Str."
    if len(collapsed) <= 2:
        return ", ".join(collapsed)
    return ", ".join(collapsed[:2]) + "+"


def measure_has_pitched_notes(m: Optional[stream.Measure]) -> bool:
    if m is None:
        return False
    return any(not isinstance(n, note.Unpitched) for n in m.recurse().notes)


def trim_chord_voices(ch: chord.Chord, max_notes: int) -> chord.Chord:
    """Keep top melody, bottom bass, and up to (max_notes - 2) inner pitches without octave duplicates."""
    pitches = sorted(ch.pitches, key=lambda p: p.midi)
    if len(pitches) <= max_notes:
        return ch
    top = pitches[-1]
    bottom = pitches[0]
    chosen = [bottom, top]
    used_pcs = {bottom.pitchClass, top.pitchClass}
    for p in reversed(pitches[1:-1]):
        if len(chosen) >= max_notes:
            break
        if p.pitchClass not in used_pcs:
            chosen.append(p)
            used_pcs.add(p.pitchClass)
    for p in reversed(pitches[1:-1]):
        if len(chosen) >= max_notes:
            break
        if p not in chosen:
            chosen.append(p)
    chosen.sort(key=lambda p: p.midi)
    out = chord.Chord(chosen, quarterLength=ch.quarterLength)
    out.expressions = list(ch.expressions)
    out.articulations = list(ch.articulations)
    return out


def split_expressible_ticks(ticks: int) -> List[int]:
    """Decompose an integer 480-TPQ duration into expressible MusicXML note/rest values."""
    parts: List[int] = []
    rem = ticks
    while rem > 0:
        d = duration.Duration(Fraction(rem, TICKS_PER_QUARTER))
        if d.type not in ("complex", "inexpressible"):
            parts.append(rem)
            break
        picked = rem
        for cand in EXPRESSIBLE_TICKS:
            if cand <= rem:
                picked = cand
                break
        parts.append(picked)
        rem -= picked
    return parts


def _ticks_fully_expressible(ticks: int) -> bool:
    if ticks <= 0:
        return True
    for step in split_expressible_ticks(ticks):
        if duration.Duration(Fraction(step, TICKS_PER_QUARTER)).type in ("complex", "inexpressible"):
            return False
    return True


def _snap_to_grid(ticks: int, grid: int, limit: int) -> int:
    snapped = ((ticks + grid // 2) // grid) * grid
    return max(0, min(limit, snapped))


def parse_key_timeline(spec: Optional[str]) -> Optional[List[Tuple[int, int]]]:
    """Parse segmented key-signature timeline like '0:-4,39:5,86:-4,133:5,210:-4' -> sorted (m, fifths)."""
    if not spec:
        return None
    pairs: List[Tuple[int, int]] = []
    for chunk in spec.split(","):
        chunk = chunk.strip()
        if not chunk:
            continue
        m_str, f_str = chunk.split(":", 1)
        pairs.append((int(m_str.strip()), int(f_str.strip())))
    pairs.sort(key=lambda x: x[0])
    return pairs or None


def extract_concert_key_timeline(
    parts: List[stream.Part],
    parts_measures: List[List[stream.Measure]],
    total_src_measures: int,
    override_fifths: Optional[int],
    key_timeline: Optional[List[Tuple[int, int]]],
    start_idx: int,
    has_pickup: bool,
    logger,
) -> Tuple[Dict[int, Optional[music21.key.KeySignature]], str]:
    """Extract concert KeySignature BEFORE toSoundingPitch() (avoids music21#2081/#2235).

    Supports:
    - `--key-timeline "0:-4,39:5,86:-4,133:5,210:-4"` (authoritative segmented key changes)
    - `--key-fifths -4` (single authoritative opening key override)
    - Default inference from a non-transposing part (strings/harp).
    """
    if key_timeline:
        ks_by_idx: Dict[int, Optional[music21.key.KeySignature]] = {}
        for idx in range(total_src_measures):
            rel_i = max(0, idx - start_idx)
            canonical_m = rel_i if has_pickup else (rel_i + 1)
            active_fifths = key_timeline[0][1]
            for km, kf in key_timeline:
                if canonical_m >= km:
                    active_fifths = kf
                else:
                    break
            ks_by_idx[idx] = music21.key.KeySignature(active_fifths)
        logger.info("Using authoritative --key-timeline (%d segments): %s", len(key_timeline), key_timeline)
        return ks_by_idx, "timeline-override"

    if override_fifths is not None:
        ks_override = music21.key.KeySignature(override_fifths)
        logger.info("Using authoritative --key-fifths=%d override", override_fifths)
        return {idx: ks_override for idx in range(total_src_measures)}, "override"

    non_transposing_idx = 0
    for idx, p in enumerate(parts):
        inst = p.getInstrument(returnDefault=False)
        trans = getattr(inst, "transposition", None) if inst is not None else None
        fam = classify_part(p)
        if trans is None and fam in ("strings_high", "strings_low", "harp_keys"):
            non_transposing_idx = idx
            break

    ref_ms = parts_measures[non_transposing_idx]
    ks_by_idx: Dict[int, Optional[music21.key.KeySignature]] = {}
    eff_ks: Optional[music21.key.KeySignature] = None
    for idx in range(total_src_measures):
        if idx < len(ref_ms):
            m_ks = ref_ms[idx].getElementsByClass(music21.key.KeySignature).first()
            if m_ks is not None:
                eff_ks = m_ks
        ks_by_idx[idx] = eff_ks

    logger.info(
        "Inferred concert key signature from non-transposing part '%s': fifths=%s",
        parts[non_transposing_idx].partName,
        eff_ks.sharps if eff_ks is not None else None,
    )
    return ks_by_idx, "inferred"


def detect_leadin_and_pickup(
    parts_measures: List[List[stream.Measure]],
    trim_leadin: bool,
    infer_rest_pickup: Optional[bool] = None,
) -> Tuple[int, bool, float, float]:
    """Return (start_index, has_pickup, pickup_trim_ql, pickup_padding_left_ql).

    `infer_rest_pickup`:
      - None (default): only infer a rest-padded pickup when all-rest MIDI lead-in bars were
        trimmed (`start_idx > 0`), so counted full-length MusicXML bars starting on a rest
        (e.g. Mahler 9 IV, Beethoven 5 I) are never misclassified as uncounted `m=0`.
      - True / False: explicitly force rest-padded pickup inference on or off.
    """
    n_measures = max((len(ms) for ms in parts_measures), default=0)
    start_idx = 0
    if trim_leadin:
        while start_idx < n_measures:
            if any(
                start_idx < len(ms) and measure_has_pitched_notes(ms[start_idx])
                for ms in parts_measures
            ):
                break
            start_idx += 1

    if start_idx >= n_measures:
        return 0, False, 0.0, 0.0
    if n_measures - start_idx <= 1:
        # A single retained measure is counted m.1 (with irregularBars if short), never an uncounted pickup m.0
        return start_idx, False, 0.0, 0.0

    # Native MusicXML anacrusis metadata first
    for ms in parts_measures:
        if start_idx >= len(ms):
            continue
        m = ms[start_idx]
        bar_ql = float(m.barDuration.quarterLength)
        actual_ql = float(m.duration.quarterLength)
        pad_left = float(m.paddingLeft or 0.0)
        if m.number == 0 or pad_left > 1e-4 or (0.0 < actual_ql < bar_ql - 1e-4):
            pad = pad_left if pad_left > 1e-4 else max(0.0, bar_ql - actual_ql)
            return start_idx, True, 0.0, pad

    allow_rest_pickup = (start_idx > 0) if infer_rest_pickup is None else infer_rest_pickup
    if not allow_rest_pickup:
        return start_idx, False, 0.0, 0.0

    # MIDI-import shared leading rest across ALL sounding notes/voices
    earliest_offsets: List[float] = []
    bar_ql = 0.0
    for ms in parts_measures:
        if start_idx >= len(ms):
            continue
        m = ms[start_idx]
        if bar_ql <= 0:
            bar_ql = float(m.barDuration.quarterLength)
        m_offsets = [
            float(el.getOffsetInHierarchy(m))
            for el in m.recurse().notes
            if not isinstance(el, note.Unpitched)
        ]
        if m_offsets:
            earliest_offsets.append(min(m_offsets))

    if earliest_offsets and bar_ql > 0:
        min_offset = min(earliest_offsets)
        if 0.0 < min_offset < bar_ql - 1e-4:
            return start_idx, True, min_offset, min_offset
    return start_idx, False, 0.0, 0.0


def build_condensed_measure(
    source_measures: List[Tuple[str, stream.Measure]],
    measure_num: int,
    target_ql: float,
    pickup_trim_ql: float,
    pickup_pad_left_ql: float,
    max_chord_notes: int,
    prev_cue: str,
    bars_since_cue: int,
    is_first: bool,
    emit_ks: Optional[music21.key.KeySignature],
    emit_ts: Optional[TimeSignature],
    staff_clef: clef.Clef,
) -> Tuple[stream.Measure, str, int]:
    out_m = stream.Measure(number=measure_num)
    if pickup_pad_left_ql > 1e-4:
        out_m.paddingLeft = pickup_pad_left_ql

    if is_first:
        out_m.insert(0.0, staff_clef)
    if emit_ks is not None:
        out_m.insert(0.0, music21.key.KeySignature(emit_ks.sharps))
    if emit_ts is not None:
        out_m.insert(0.0, TimeSignature(emit_ts.ratioString))

    target_ticks = max(1, _round_half_up(target_ql * TICKS_PER_QUARTER))

    active_cues: List[str] = []
    mini_score = stream.Score()
    for cue_label, src_m in source_measures:
        if not measure_has_pitched_notes(src_m):
            continue
        if cue_label not in active_cues:
            active_cues.append(cue_label)
        p = stream.Part()
        m_copy = stream.Measure()
        for el in src_m.recurse().notes:
            if not isinstance(el, (note.Note, chord.Chord)) or el.duration.isGrace:
                continue
            if getattr(el, "notehead", "normal") in (None, "none") or el.style.hideObjectOnPrint:
                continue
            off = float(el.getOffsetInHierarchy(src_m)) - pickup_trim_ql
            ql = float(el.quarterLength)
            if off < -1e-6:
                if off + ql <= 1e-6:
                    continue
                ql = off + ql
                off = 0.0
            if ql <= 1e-6:
                continue
            cloned = (
                chord.Chord([p_i.nameWithOctave for p_i in el.pitches], quarterLength=ql)
                if isinstance(el, chord.Chord)
                else note.Note(el.pitch.nameWithOctave, quarterLength=ql)
            )
            m_copy.insert(Fraction(_round_half_up(off * TICKS_PER_QUARTER), TICKS_PER_QUARTER), cloned)
        p.insert(0.0, m_copy)
        mini_score.insert(0.0, p)

    if not active_cues:
        cursor_tk = 0
        for step in split_expressible_ticks(target_ticks):
            out_m.insert(
                Fraction(cursor_tk, TICKS_PER_QUARTER),
                note.Rest(duration=duration.Duration(Fraction(step, TICKS_PER_QUARTER))),
            )
            cursor_tk += step
        return out_m, "", 99

    cue_str = format_cue_label(active_cues)
    # Require >= 2 bars spacing between cue labels (unless re-entering after silence) to prevent text collisions
    emitted_cue = prev_cue
    next_gap = bars_since_cue + 1
    if cue_str != prev_cue and (prev_cue == "" or bars_since_cue >= 2):
        te = expressions.TextExpression(cue_str)
        te.placement = "above"  # type: ignore[assignment]
        out_m.insert(0.0, te)
        emitted_cue = cue_str
        next_gap = 0

    chordified = mini_score.chordify()
    flat_elems = list(chordified.recurse().notesAndRests)

    # Precompute raw (off_tk, ql_tk, el) spans; if any cross-tuplet subdivision produces an
    # inexpressible sub-15-tick residual (e.g. simultaneous 14/8 vs 7/4), quantize that bar's
    # events onto the 15-tick (128th-note) grid so MusicXML export and bar-duration conservation hold.
    raw_spans: List[Tuple[int, int, note.GeneralNote]] = []
    probe_cursor = 0
    needs_grid_snap = False
    for el in flat_elems:
        off_tk = _round_half_up(float(el.getOffsetInHierarchy(chordified)) * TICKS_PER_QUARTER)
        ql_tk = _round_half_up(float(el.quarterLength) * TICKS_PER_QUARTER)
        if off_tk < probe_cursor:
            ql_tk -= probe_cursor - off_tk
            off_tk = probe_cursor
        if off_tk >= target_ticks or ql_tk <= 0:
            continue
        gap_tk = off_tk - probe_cursor
        ql_tk = min(ql_tk, target_ticks - off_tk)
        if not _ticks_fully_expressible(gap_tk) or not _ticks_fully_expressible(ql_tk):
            needs_grid_snap = True
        raw_spans.append((off_tk, ql_tk, el))
        probe_cursor = off_tk + ql_tk
    if probe_cursor < target_ticks and not _ticks_fully_expressible(target_ticks - probe_cursor):
        needs_grid_snap = True

    if needs_grid_snap and target_ticks % 15 == 0:
        snapped_spans: List[Tuple[int, int, note.GeneralNote]] = []
        snap_cursor = 0
        for off_tk, ql_tk, el in raw_spans:
            s_off = max(snap_cursor, _snap_to_grid(off_tk, 15, target_ticks))
            s_end = _snap_to_grid(off_tk + ql_tk, 15, target_ticks)
            if s_off >= target_ticks or s_end <= s_off:
                continue
            snapped_spans.append((s_off, s_end - s_off, el))
            snap_cursor = s_end
        raw_spans = snapped_spans

    cursor_tk = 0
    for off_tk, ql_tk, el in raw_spans:
        if off_tk < cursor_tk:
            ql_tk -= cursor_tk - off_tk
            off_tk = cursor_tk
        if off_tk >= target_ticks or ql_tk <= 0:
            continue
        if off_tk > cursor_tk:
            for step in split_expressible_ticks(off_tk - cursor_tk):
                out_m.insert(
                    Fraction(cursor_tk, TICKS_PER_QUARTER),
                    note.Rest(duration=duration.Duration(Fraction(step, TICKS_PER_QUARTER))),
                )
                cursor_tk += step
        ql_tk = min(ql_tk, target_ticks - cursor_tk)
        pieces = split_expressible_ticks(ql_tk)
        for p_idx, step in enumerate(pieces):
            nd = duration.Duration(Fraction(step, TICKS_PER_QUARTER))
            if isinstance(el, chord.Chord):
                trimmed = trim_chord_voices(el, max_chord_notes)
                # Build fresh chord per piece so ties never share mutable state across splits
                item: note.GeneralNote = chord.Chord(
                    [p_i.nameWithOctave for p_i in trimmed.pitches],
                    duration=nd,
                )
            elif isinstance(el, note.Note):
                item = note.Note(el.pitch.nameWithOctave, duration=nd)
            else:
                item = note.Rest(duration=nd)

            # Attach strictly balanced per-pitch ties only between split pieces inside this bar
            if len(pieces) > 1 and not isinstance(item, note.Rest):
                t_type = "start" if p_idx == 0 else ("stop" if p_idx == len(pieces) - 1 else "continue")
                if isinstance(item, chord.Chord):
                    for n_sub in item.notes:
                        n_sub.tie = tie.Tie(t_type)
                else:
                    item.tie = tie.Tie(t_type)
            out_m.insert(Fraction(cursor_tk, TICKS_PER_QUARTER), item)
            cursor_tk += step

    if cursor_tk < target_ticks:
        for step in split_expressible_ticks(target_ticks - cursor_tk):
            out_m.insert(
                Fraction(cursor_tk, TICKS_PER_QUARTER),
                note.Rest(duration=duration.Duration(Fraction(step, TICKS_PER_QUARTER))),
            )
            cursor_tk += step

    return out_m, emitted_cue, next_gap


def _postprocess_exported_score(
    input_path: Path,
    output_path: Path,
    kept_indices: List[int],
    has_pickup: bool,
) -> List[dict]:
    """Single-pass post-processing of exported MusicXML/MXL:
    1. Split non-full-measure `<type>whole</type>` rests into two `<type>half</type>` rests so
       music21 re-parses non-4/4 bars (e.g. 6/4, 9/4) with exact conserved duration.
    2. Copy `<repeat>` (all staves) and `<ending>` (top staff) barlines from source part[0].
    3. Return actual exported `<score-part>` IDs and names for `study.reduction-map.json`.
    """
    import copy

    src_root = load_musicxml_root(input_path)
    src_part = src_root.find("./part")
    src_measures = src_part.findall("./measure") if src_part is not None else []
    barlines_by_m: Dict[int, List[ET.Element]] = {}
    for rel_i, src_idx in enumerate(kept_indices):
        if src_idx >= len(src_measures):
            continue
        m_num = rel_i if has_pickup else (rel_i + 1)
        matching = [
            bl
            for bl in src_measures[src_idx].findall("./barline")
            if bl.find("./repeat") is not None or bl.find("./ending") is not None
        ]
        if matching:
            barlines_by_m[m_num] = matching

    is_mxl = output_path.suffix.lower() == ".mxl"
    entries: Dict[str, bytes] = {}
    xml_name = ""
    if is_mxl:
        with zipfile.ZipFile(output_path, "r") as zin:
            entries = {name: zin.read(name) for name in zin.namelist()}
        xml_name = next(
            n for n in entries if not n.startswith("META-INF/") and n.endswith((".xml", ".musicxml"))
        )
        root = ET.fromstring(entries[xml_name])
    else:
        root = ET.fromstring(output_path.read_bytes())

    changed = False
    parts = root.findall("./part")
    for p_idx, part in enumerate(parts):
        ms_by_num: Dict[int, ET.Element] = {}
        for ms in part.findall("./measure"):
            ns = ms.attrib.get("number", "")
            if ns.isdigit():
                ms_by_num[int(ns)] = ms
            for child in list(ms):
                if child.tag != "note":
                    continue
                rest_el = child.find("./rest")
                if rest_el is None or rest_el.attrib.get("measure") == "yes":
                    continue
                type_el = child.find("./type")
                dur_el = child.find("./duration")
                if type_el is None or type_el.text != "whole" or dur_el is None or not dur_el.text:
                    continue
                if not dur_el.text.strip().isdigit():
                    continue
                dur_val = int(dur_el.text.strip())
                if dur_val < 2 or dur_val % 2 != 0:
                    continue
                dur_el.text = str(dur_val // 2)
                type_el.text = "half"
                idx = list(ms).index(child)
                ms.insert(idx + 1, copy.deepcopy(child))
                changed = True

        for m_num, src_bls in barlines_by_m.items():
            target_ms = ms_by_num.get(m_num)
            if target_ms is None:
                continue
            for src_bl in src_bls:
                has_repeat = src_bl.find("./repeat") is not None
                has_ending = src_bl.find("./ending") is not None
                if not has_repeat and p_idx > 0:
                    continue
                bl_copy = copy.deepcopy(src_bl)
                if p_idx > 0 and has_ending:
                    for end_el in list(bl_copy.findall("./ending")):
                        bl_copy.remove(end_el)
                if bl_copy.attrib.get("location", "right") == "left":
                    target_ms.insert(0, bl_copy)
                else:
                    target_ms.append(bl_copy)
                changed = True

    if changed:
        updated_bytes = ET.tostring(root, encoding="utf-8", xml_declaration=True)
        if is_mxl:
            entries[xml_name] = updated_bytes
            with zipfile.ZipFile(output_path, "w", compression=zipfile.ZIP_DEFLATED) as zout:
                for name, data in entries.items():
                    zout.writestr(name, data)
        else:
            output_path.write_bytes(updated_bytes)

    return [
        {
            "xmlPartId": sp.attrib.get("id", ""),
            "partName": sp.findtext("part-name", ""),
            "partAbbreviation": sp.findtext("part-abbreviation", ""),
        }
        for sp in root.findall("./part-list/score-part")
    ]


def reduce_score(
    input_path: Path,
    output_path: Path,
    max_staves: int = 5,
    max_chord_notes: int = 3,
    trim_leadin: bool = True,
    infer_rest_pickup: Optional[bool] = None,
    key_fifths: Optional[int] = None,
    key_timeline: Optional[List[Tuple[int, int]]] = None,
    title: Optional[str] = None,
    composer: Optional[str] = None,
    logger=None,
) -> dict:
    log = logger or setup_logging("fermata.reduce")

    with log_stage(log, f"parse {input_path.name}"):
        src = music21.converter.parse(str(input_path))
        if not isinstance(src, stream.Score):
            raise ValueError(f"Expected a multi-part Score in {input_path}, got {type(src).__name__}")
        parts = list(src.parts)
        if not parts:
            raise ValueError(f"No parts found in {input_path}")
        parts_measures_pre = [list(p.getElementsByClass(stream.Measure)) for p in parts]
        total_src_measures = max(len(ms) for ms in parts_measures_pre)
        start_idx_pre, has_pickup_pre, _, _ = detect_leadin_and_pickup(
            parts_measures_pre, trim_leadin, infer_rest_pickup=infer_rest_pickup
        )
        ks_by_idx, key_source = extract_concert_key_timeline(
            parts,
            parts_measures_pre,
            total_src_measures,
            key_fifths,
            key_timeline,
            start_idx_pre,
            has_pickup_pre,
            log,
        )

    with log_stage(log, "toSoundingPitch"):
        src.toSoundingPitch(inPlace=True)
        parts = list(src.parts)
        parts_measures = [list(p.getElementsByClass(stream.Measure)) for p in parts]

    start_idx, has_pickup, pickup_trim_ql, pickup_pad_left_ql = detect_leadin_and_pickup(
        parts_measures, trim_leadin, infer_rest_pickup=infer_rest_pickup
    )
    kept_indices = list(range(start_idx, total_src_measures))
    log.info(
        "Measure grid: source=%d, trimmedLeadIn=%d, hasPickup=%s (padLeft=%.2f qL), kept=%d",
        total_src_measures,
        start_idx,
        has_pickup,
        pickup_pad_left_ql,
        len(kept_indices),
    )

    ref_measures = parts_measures[0]
    ts_by_idx: Dict[int, Optional[TimeSignature]] = {}
    eff_ts: Optional[TimeSignature] = None
    for idx in range(total_src_measures):
        if idx < len(ref_measures):
            m_ts = ref_measures[idx].getElementsByClass(TimeSignature).first()
            if m_ts is not None:
                eff_ts = m_ts
        ts_by_idx[idx] = eff_ts

    bar_target_ql: Dict[int, float] = {}
    for rel_i, src_idx in enumerate(kept_indices):
        ts_here = ts_by_idx.get(src_idx)
        nominal_ql = float(ts_here.barDuration.quarterLength) if ts_here else 4.0
        if rel_i == 0 and has_pickup:
            trim_val = pickup_trim_ql if pickup_trim_ql > 0 else pickup_pad_left_ql
            bar_target_ql[src_idx] = max(1 / TICKS_PER_QUARTER, nominal_ql - trim_val)
        else:
            ref_m = ref_measures[src_idx] if src_idx < len(ref_measures) else None
            # Preserve genuine irregular bars (short pickups/splits OR overfull cadenza bars > 0.05 qL
            # from nominal); ignore sub-tuplet integer rounding residuals (e.g. 476/480 qL on 4/4).
            if ref_m is not None and float(ref_m.duration.quarterLength) > 0 and abs(float(ref_m.duration.quarterLength) - nominal_ql) > 0.05:
                bar_target_ql[src_idx] = float(ref_m.duration.quarterLength)
            else:
                bar_target_ql[src_idx] = nominal_ql

    grouped: Dict[str, List[Tuple[str, List[stream.Measure]]]] = {k: [] for k in FAMILY_SPECS}
    source_part_mapping: List[dict] = []
    for p, ms in zip(parts, parts_measures, strict=True):
        fam = classify_part(p)
        grouped[fam].append((short_cue(p), ms))
        source_part_mapping.append({"sourceId": p.id, "sourceName": p.partName or "", "family": fam})

    active_families = []
    for fam, items in grouped.items():
        if not items:
            continue
        sounding_bars = sum(
            1
            for idx in kept_indices
            if any(idx < len(ms) and measure_has_pitched_notes(ms[idx]) for _, ms in items)
        )
        if sounding_bars > 0:
            active_families.append((fam, sounding_bars, FAMILY_SPECS[fam]["priority"]))

    if len(active_families) > max_staves:
        active_families.sort(key=lambda x: (x[2], -x[1]))
        chosen_set = {f for f, _, _ in active_families[:max_staves]}
        omitted_families = [f for f, _, _ in active_families[max_staves:]]
    else:
        chosen_set = {f for f, _, _ in active_families}
        omitted_families = []
    ordered_families = [f for f in FAMILY_SPECS if f in chosen_set]
    log.info("Selected families (%d/%d): %s (omitted: %s)", len(ordered_families), len(active_families), ordered_families, omitted_families)

    out_score = stream.Score()
    out_score.metadata = music21.metadata.Metadata()
    out_score.metadata.title = title or (src.metadata.title if src.metadata and src.metadata.title else input_path.stem)
    out_score.metadata.composer = composer or (src.metadata.composer if src.metadata and src.metadata.composer else "")

    with log_stage(log, "condense families"):
        for fam in ordered_families:
            spec = FAMILY_SPECS[fam]
            out_part = stream.Part(id=f"P_{fam}")
            out_part.partName = spec["name"]
            out_part.partAbbreviation = spec["abbr"]
            prev_cue = ""
            bars_since_cue = 99
            last_ks_sharps: Optional[int] = None
            last_ts_ratio: Optional[str] = None
            fam_parts = grouped[fam]

            for rel_i, src_idx in enumerate(kept_indices):
                m_num = rel_i if has_pickup else (rel_i + 1)
                this_trim = pickup_trim_ql if (rel_i == 0 and has_pickup) else 0.0
                this_pad = pickup_pad_left_ql if (rel_i == 0 and has_pickup) else 0.0
                src_ms = [(cue_label, ms[src_idx]) for cue_label, ms in fam_parts if src_idx < len(ms)]

                ks_cur = ks_by_idx.get(src_idx)
                ts_cur = ts_by_idx.get(src_idx)
                emit_ks = ks_cur if (ks_cur is not None and ks_cur.sharps != last_ks_sharps) else None
                emit_ts = ts_cur if (ts_cur is not None and ts_cur.ratioString != last_ts_ratio) else None
                if emit_ks is not None:
                    last_ks_sharps = emit_ks.sharps
                if emit_ts is not None:
                    last_ts_ratio = emit_ts.ratioString

                condensed_m, prev_cue, bars_since_cue = build_condensed_measure(
                    source_measures=src_ms,
                    measure_num=m_num,
                    target_ql=bar_target_ql[src_idx],
                    pickup_trim_ql=this_trim,
                    pickup_pad_left_ql=this_pad,
                    max_chord_notes=max_chord_notes,
                    prev_cue=prev_cue,
                    bars_since_cue=bars_since_cue,
                    is_first=(rel_i == 0),
                    emit_ks=emit_ks,
                    emit_ts=emit_ts,
                    staff_clef=spec["clef"](),
                )
                out_part.append(condensed_m)

            out_score.insert(0.0, out_part)

    expected_bar_qls = [bar_target_ql[idx] for idx in kept_indices]
    staves_bar_qls = [
        [float(m.duration.quarterLength) for m in p.getElementsByClass(stream.Measure)]
        for p in out_score.parts
    ]
    assert_bar_duration_conservation(staves_bar_qls, expected_bar_qls)
    log.info("Bar-duration conservation verified across %d staves x %d bars", len(staves_bar_qls), len(expected_bar_qls))

    first_ts = ts_by_idx.get(kept_indices[0]) if kept_indices else None
    open_num = int(first_ts.numerator) if first_ts is not None else 4
    open_den = int(first_ts.denominator) if first_ts is not None else 4
    total_counted = (len(kept_indices) - 1) if has_pickup else len(kept_indices)
    meter_changes: List[Dict[str, int]] = []
    irregular_bars: List[Dict[str, int]] = []
    active_sig = (open_num, open_den)
    for rel_i, src_idx in enumerate(kept_indices):
        m_num = rel_i if has_pickup else (rel_i + 1)
        ts_here = ts_by_idx.get(src_idx)
        if rel_i > 0 and ts_here is not None:
            sig = (int(ts_here.numerator), int(ts_here.denominator))
            if sig != active_sig:
                meter_changes.append({"m": m_num, "numerator": sig[0], "denominator": sig[1]})
                active_sig = sig
        actual_ticks = _round_half_up(bar_target_ql[src_idx] * TICKS_PER_QUARTER)
        nominal_ticks = active_sig[0] * ((TICKS_PER_QUARTER * 4) // active_sig[1])
        if m_num == 0 or actual_ticks != nominal_ticks:
            irregular_bars.append({"m": m_num, "ticks": max(1, actual_ticks)})
    meter_spec: Dict[str, object] = {
        "numerator": open_num,
        "denominator": open_den,
        "totalMeasures": max(1, total_counted),
    }
    if meter_changes:
        meter_spec["changes"] = meter_changes
    if irregular_bars:
        meter_spec["irregularBars"] = irregular_bars
    meter_issues = validate_meter_spec(meter_spec, context="reduced meter")
    if meter_issues:
        raise ValueError("; ".join(meter_issues))
    # Validate repeat structure BEFORE replacing score or reduction map on disk
    repeat_struct = extract_repeat_structure(
        input_path,
        trimmed_leadin_bars=start_idx,
        has_pickup=has_pickup,
    )
    expected_total_ticks = sum(_round_half_up(ql * TICKS_PER_QUARTER) for ql in expected_bar_qls)
    meter_total_ticks = total_movement_ticks(meter_spec)
    if expected_total_ticks != meter_total_ticks:
        raise ValueError(
            f"Reduced bar duration sum ({expected_total_ticks} ticks) disagrees with Measure Grid total ({meter_total_ticks} ticks)"
        )

    with log_stage(log, f"export {output_path.name}"):
        output_path.parent.mkdir(parents=True, exist_ok=True)
        fmt = "mxl" if output_path.suffix.lower() == ".mxl" else "musicxml"
        tmp_score = output_path.parent / f".{output_path.stem}.{os.getpid()}.part{output_path.suffix}"
        try:
            out_score.write(fmt, fp=str(tmp_score))
            exported_parts = _postprocess_exported_score(input_path, tmp_score, kept_indices, has_pickup)
            os.replace(tmp_score, output_path)
        except BaseException:
            tmp_score.unlink(missing_ok=True)
            raise

    reduction_map_path = output_path.with_suffix(".reduction-map.json")
    reduction_map = {
        "schemaVersion": 1,
        "sourceScore": input_path.name,
        "reducedScore": output_path.name,
        "keySignatureSource": key_source,
        "trimmedLeadInBars": start_idx,
        "hasPickup": has_pickup,
        "pickupTrimQl": pickup_trim_ql,
        "pickupPadLeftQl": pickup_pad_left_ql,
        "totalMeasures": len(kept_indices),
        "meter": meter_spec,
        "repeatStructure": repeat_struct.to_metadata_dict(),
        "exportedStaves": [
            {**exp, "family": fam} for exp, fam in zip(exported_parts, ordered_families, strict=True)
        ],
        "omittedFamilies": omitted_families,
        "sourceParts": source_part_mapping,
    }
    atomic_write_text(reduction_map_path, json.dumps(reduction_map, ensure_ascii=False, indent=2))
    log.info("Wrote reduction map -> %s", reduction_map_path)

    ordered_sigs: List[str] = [f"{open_num}/{open_den}"]
    for ch in meter_changes:
        s_str = f"{ch['numerator']}/{ch['denominator']}"
        if s_str not in ordered_sigs:
            ordered_sigs.append(s_str)
    return {
        "input_parts": len(parts),
        "output_staves": len(ordered_families),
        "families": ordered_families,
        "omitted_families": omitted_families,
        "key_source": key_source,
        "trimmed_leadin_bars": start_idx,
        "has_pickup": has_pickup,
        "pickup_pad_left_ql": pickup_pad_left_ql,
        "total_measures": len(kept_indices),
        "time_signature": " · ".join(ordered_sigs),
        "meter": meter_spec,
        "output": str(output_path),
        "reduction_map": str(reduction_map_path),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Automatically condense orchestral MusicXML/MXL into a 4-6 staff Study Score.")
    parser.add_argument("--input", "-i", required=True, type=Path, help="Input full orchestral .mxl or .musicxml")
    parser.add_argument("--output", "-o", required=True, type=Path, help="Output Study Score .mxl or .musicxml")
    parser.add_argument("--max-staves", type=int, default=5, help="Maximum staves in condensed Study Score (default: 5)")
    parser.add_argument("--max-chord-notes", type=int, default=3, help="Max simultaneous notes per chord per staff (default: 3)")
    parser.add_argument("--keep-empty-leadin", action="store_true", help="Do not trim all-rest leading MIDI bars")
    pickup_group = parser.add_mutually_exclusive_group()
    pickup_group.add_argument(
        "--infer-rest-pickup",
        dest="infer_rest_pickup",
        action="store_true",
        default=None,
        help="Force inferring an uncounted pickup (m=0) from a shared leading rest inside measure 1",
    )
    pickup_group.add_argument(
        "--no-rest-pickup",
        dest="infer_rest_pickup",
        action="store_false",
        help="Disable inferring an uncounted pickup (m=0) from a shared leading rest even after trimmed MIDI lead-in",
    )
    parser.add_argument("--key-fifths", type=int, default=None, help="Authoritative concert key fifths override (e.g. -4 for Ab major)")
    parser.add_argument(
        "--key-timeline",
        default=None,
        help="Segmented authoritative key timeline as 'm:fifths,...' (e.g. '0:-4,39:5,86:-4,133:5,210:-4')",
    )
    parser.add_argument("--title", default=None, help="Override score title")
    parser.add_argument("--composer", default=None, help="Override composer name")
    parser.add_argument("--log-level", default="INFO", help="Logging verbosity: DEBUG, INFO, WARNING, ERROR")
    parser.add_argument("--log-file", type=Path, default=None, help="Optional path for rotating debug log file")
    args = parser.parse_args()

    logger = setup_logging("fermata.reduce", level=args.log_level, log_file=args.log_file)
    stats = reduce_score(
        input_path=args.input,
        output_path=args.output,
        max_staves=args.max_staves,
        max_chord_notes=args.max_chord_notes,
        trim_leadin=not args.keep_empty_leadin,
        infer_rest_pickup=args.infer_rest_pickup,
        key_fifths=args.key_fifths,
        key_timeline=parse_key_timeline(args.key_timeline),
        title=args.title,
        composer=args.composer,
        logger=logger,
    )
    print(json.dumps(stats, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
