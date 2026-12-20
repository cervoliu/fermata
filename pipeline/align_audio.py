#!/usr/bin/env python3
"""Zero-manual-tap audio-to-score alignment pipeline for fermata.

Reuses mature open-source MIR libraries directly:
  - music21: parse MusicXML/MXL in concert pitch, filter hidden/grace notes, merge tie chains
  - SyncToolbox csv_tools: compute symbolic Chroma (full occupancy) + DLNCO (true attacks only) at 50 Hz
  - SyncToolbox estimate_tuning + MrMsDTW (and anchor-constrained MrMsDTW)
  - librosa: load audio + noise-floor-adaptive sustained RMS & opening chroma-gated entrance detection

Console logs go to stderr via `log_utils.py`; machine-readable JSON goes to stdout / output file.
"""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import io
import json
import sys
import time
from pathlib import Path
from typing import Callable, Dict, List, Optional, Sequence, TextIO, Tuple

import librosa
import music21
import numpy as np
import pandas as pd
from music21 import chord, note, stream
from scipy.ndimage import minimum_filter1d, uniform_filter1d
from scipy.signal import butter, sosfiltfilt
from synctoolbox.dtw.mrmsdtw import sync_via_mrmsdtw, sync_via_mrmsdtw_with_anchors
from synctoolbox.dtw.utils import make_path_strictly_monotonic
from synctoolbox.feature.chroma import pitch_to_chroma, quantize_chroma
from synctoolbox.feature.csv_tools import df_to_pitch_features, df_to_pitch_onset_features
from synctoolbox.feature.dlnco import pitch_onset_features_to_DLNCO
from synctoolbox.feature.pitch import audio_to_pitch_features
from synctoolbox.feature.pitch_onset import audio_to_pitch_onset_features
from synctoolbox.feature.utils import estimate_tuning

from invariants import (
    assert_alignment_invariants,
    assert_closed_loop_quality,
    assert_nonzero_audio_energy,
)
from log_utils import log_stage, setup_logging
from meter import (
    CompiledMeasureGrid,
    _round_half_up,
    compile_measure_grid,
    extract_meter_spec_from_musicxml,
    measure_start_tick,
    measure_ticks,
    ticks_per_beat,
    total_movement_ticks,
    validate_meter_spec,
)
from repeat_structure import (
    MeasureSegment,
    coalesce_segments,
    load_musicxml_root,
    parse_repeat_graph,
    parse_segments_arg,
    total_segments_ticks,
    validate_segments,
)

PIPELINE_VERSION = "2.4.0"
TICKS_PER_QUARTER = 480
FS = 22050
FEATURE_RATE = 50  # 22050 / 50 == 441 samples exact integer hop
SYNC_HIGHPASS_HZ = 55.0
SYNC_AGC_WINDOW_SEC = 2.5
SYNC_AGC_TARGET_RMS = 0.12
SYNC_AGC_MAX_GAIN = 63.0  # ~+36 dB cap
DEFAULT_INTERIOR_FERMATA_STRETCH = 1.75
DEFAULT_TERMINAL_FERMATA_STRETCH = 2.0
MAX_FERMATA_STRETCH = 8.0
DEFAULT_SUBBAR_EPSILON_SEC = 0.10
SUBBAR_MIN_DT_SEC = 0.04
SUBBAR_MIN_DTICK = 15
PROGRESS_PREFIX = "FERMATA_PROGRESS "
SYNCTOOLBOX_PITCH_COUNT = 88  # midi_min=21 .. midi_max=108 inclusive


class ProgressReporter:
    """Emit monotonic, machine-readable JSON progress lines on stderr without disturbing logs."""

    def __init__(
        self,
        stream: Optional[TextIO] = None,
        min_delta: float = 0.005,
        min_interval_sec: float = 0.15,
    ) -> None:
        self._stream: TextIO = stream if stream is not None else sys.stderr
        self._min_delta = min_delta
        self._min_interval_sec = min_interval_sec
        self._last_progress = 0.0
        self._last_stage: Optional[str] = None
        self._last_emitted_progress = -1.0
        self._last_emit_time = 0.0
        self._audio_duration_sec: Optional[float] = None

    def set_audio_duration(self, duration_sec: float) -> None:
        if duration_sec > 0 and np.isfinite(duration_sec):
            self._audio_duration_sec = float(duration_sec)

    def emit(
        self,
        stage: str,
        progress: float,
        detail: Optional[str] = None,
        *,
        force: bool = False,
    ) -> float:
        raw = float(progress) if np.isfinite(progress) else 0.0
        clamped = max(self._last_progress, min(1.0, max(0.0, raw)))
        self._last_progress = clamped

        now = time.monotonic()
        stage_changed = stage != self._last_stage
        delta_ok = (clamped - self._last_emitted_progress) >= self._min_delta
        time_ok = (now - self._last_emit_time) >= self._min_interval_sec
        if not force and not stage_changed and clamped < 1.0 and not (delta_ok and time_ok):
            return clamped

        payload: Dict[str, object] = {
            "stage": stage,
            "progress": round(clamped, 4),
        }
        if detail:
            payload["detail"] = detail
        if self._audio_duration_sec is not None:
            payload["audioDurationSec"] = round(self._audio_duration_sec, 3)

        self._stream.write(f"{PROGRESS_PREFIX}{json.dumps(payload, separators=(',', ':'))}\n")
        self._stream.flush()
        self._last_stage = stage
        self._last_emitted_progress = clamped
        self._last_emit_time = now
        return clamped


class _DotProgressStream(io.TextIOBase):
    """Capture SyncToolbox's per-pitch stdout dots ('.') and forward exact sub-progress."""

    def __init__(self, total: int, on_step: Optional[Callable[[int, int], object]] = None) -> None:
        self._total = max(1, int(total))
        self._done = 0
        self._on_step = on_step

    def write(self, s: str) -> int:
        dots = s.count(".")
        if dots > 0:
            self._done = min(self._total, self._done + dots)
            if self._on_step is not None:
                self._on_step(self._done, self._total)
        return len(s)

    def flush(self) -> None:
        return None


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def parse_measure_grid(score_path: Path) -> Tuple[List[dict], float, int]:
    """Parse canonical Urtext measure grid (m, offsetQl, tick, durQl) from MusicXML/MXL."""
    s = music21.converter.parse(str(score_path))
    if not isinstance(s, stream.Score):
        raise ValueError(f"Expected a multi-part Score in {score_path}, got {type(s).__name__}")
    if not s.parts:
        raise ValueError(f"No parts found in {score_path}")

    p0 = s.parts[0]
    measures = list(p0.getElementsByClass(stream.Measure))
    if not measures:
        raise ValueError(f"No measures found in {score_path}")

    origin = float(measures[0].offset)
    m0 = measures[0]
    m0_bar_ql = float(m0.barDuration.quarterLength)
    m0_dur_ql = float(m0.duration.quarterLength)
    has_pickup = len(measures) > 1 and (
        m0.number == 0
        or float(m0.paddingLeft or 0.0) > 1e-4
        or (0.0 < m0_dur_ql < m0_bar_ql - 1e-4)
    )
    grid: List[dict] = []
    for idx, m in enumerate(measures):
        canonical_m = idx if has_pickup else (idx + 1)
        m_off = float(m.offset) - origin
        m_ql = float(m.duration.quarterLength)
        if m_ql <= 0:
            m_ql = float(m.barDuration.quarterLength)
        grid.append(
            {
                "m": int(canonical_m),
                "offsetQl": m_off,
                "tick": _round_half_up(m_off * TICKS_PER_QUARTER),
                "durQl": m_ql,
            }
        )

    total_ql = grid[-1]["offsetQl"] + grid[-1]["durQl"]
    total_ticks = _round_half_up(total_ql * TICKS_PER_QUARTER)
    return grid, total_ql, total_ticks


def extract_symbolic_notes(
    score_path: Path,
    total_ql: float,
    trim_leadin_ql: float = 0.0,
    trimmed_leadin_bars: int = 0,
    on_progress: Optional[Callable[[float], object]] = None,
) -> Tuple[List[dict], List[dict]]:
    """Extract concert-pitch (occupancy_rows, attack_rows), filtering hidden/grace notes & merging ties."""
    s = music21.converter.parse(str(score_path))
    if not isinstance(s, stream.Score):
        raise ValueError(f"Expected a Score in {score_path}, got {type(s).__name__}")
    s.toSoundingPitch(inPlace=True)

    if not s.parts:
        raise ValueError(f"No parts found in {score_path}")
    p0_measures = list(s.parts[0].getElementsByClass(stream.Measure))
    start_idx = max(0, min(trimmed_leadin_bars, len(p0_measures) - 1)) if p0_measures else 0
    origin = (float(p0_measures[start_idx].offset) if p0_measures else 0.0) + trim_leadin_ql

    occupancy_rows: List[dict] = []
    attack_rows: List[dict] = []

    total_parts = len(s.parts)
    for part_idx, part in enumerate(s.parts):
        inst_name = str(part.partName or part.id or "part").strip()
        # Track open tie chains per (voice_id, midi_pitch) -> index in occupancy_rows
        open_ties: Dict[Tuple[str, int], int] = {}

        for el in part.recurse().notes:
            if not isinstance(el, (note.Note, chord.Chord)) or el.duration.isGrace:
                continue
            if getattr(el, "notehead", "normal") in (None, "none") or el.style.hideObjectOnPrint:
                continue

            start_ql = float(el.getOffsetInHierarchy(part)) - origin
            dur_ql = float(el.quarterLength)
            if start_ql < -1e-4 or dur_ql <= 1e-4 or start_ql >= total_ql:
                continue
            start_ql = max(0.0, start_ql)
            dur_ql = min(dur_ql, total_ql - start_ql)
            vel = int(el.volume.velocity) if (el.volume and el.volume.velocity) else 80
            vel = max(1, min(127, vel))
            voice_id = (
                str(el.activeSite.id)
                if isinstance(el.activeSite, stream.Voice) and el.activeSite.id is not None
                else "v1"
            )

            sub_notes: List[note.Note] = list(el.notes) if isinstance(el, chord.Chord) else [el]
            for sn in sub_notes:
                midi_num = int(round(sn.pitch.midi))
                if not (21 <= midi_num <= 108):
                    continue
                t_obj = sn.tie or el.tie
                t_type = t_obj.type if t_obj is not None else None
                key = (voice_id, midi_num)

                if t_type in ("continue", "stop") and key in open_ties:
                    # Extend sustained harmonic occupancy; do NOT add a fake physical attack
                    prev_row = occupancy_rows[open_ties[key]]
                    prev_end = prev_row["start_ql"] + prev_row["dur_ql"]
                    new_end = max(prev_end, start_ql + dur_ql)
                    prev_row["dur_ql"] = min(total_ql - prev_row["start_ql"], new_end - prev_row["start_ql"])
                    if t_type == "stop":
                        open_ties.pop(key, None)
                    continue

                row = {
                    "start_ql": start_ql,
                    "dur_ql": dur_ql,
                    "pitch": midi_num,
                    "velocity": vel,
                    "instrument": inst_name,
                }
                row_idx = len(occupancy_rows)
                occupancy_rows.append(row)
                attack_rows.append(dict(row))

                if t_type == "start":
                    open_ties[key] = row_idx
                elif t_type == "continue":
                    open_ties[key] = row_idx
                else:
                    open_ties.pop(key, None)

        if on_progress is not None and total_parts > 0:
            on_progress((part_idx + 1) / float(total_parts))

    if not occupancy_rows:
        raise ValueError(f"No valid pitched notes found in {score_path}")
    return occupancy_rows, attack_rows


def _xml_local_tag(el) -> str:
    tag = str(el.tag)
    return tag.split("}", 1)[1] if "}" in tag else tag


def _xml_iter_children(el, name: str):
    return [c for c in el if _xml_local_tag(c) == name]


def _xml_find_child(el, name: str):
    for c in el:
        if _xml_local_tag(c) == name:
            return c
    return None


def _xml_child_text(el, name: str) -> Optional[str]:
    child = _xml_find_child(el, name)
    return child.text if child is not None else None


def extract_fermata_events(
    score_path: Path,
    total_ql: float,
    trim_leadin_ql: float = 0.0,
    trimmed_leadin_bars: int = 0,
    measure_grid: Optional[List[dict]] = None,
) -> List[dict]:
    """Extract and deduplicate `<fermata>` markings (notes, rests, barlines) in score QL coordinates.

    When `measure_grid` is supplied, measure start offsets are anchored directly to the canonical
    grid so empty `<measure/>` elements and cross-part tuplet float drift cannot shift fermatas.
    """
    root = load_musicxml_root(score_path)
    raw_notes: List[Tuple[float, float, int, str]] = []
    raw_rests: List[Tuple[float, float, int, str]] = []
    raw_barlines: List[Tuple[float, int, str, str]] = []  # (ql, meas_idx, location, part_id)

    for part in _xml_iter_children(root, "part"):
        part_id = str(part.get("id") or "part")
        measures = _xml_iter_children(part, "measure")
        if not measures:
            continue
        start_idx = max(0, min(trimmed_leadin_bars, len(measures)))
        divisions = 1.0
        nominal_bar_ql = 4.0

        def _update_attrs(attr_el) -> None:
            nonlocal divisions, nominal_bar_ql
            div_txt = _xml_child_text(attr_el, "divisions")
            if div_txt:
                div_val = float(div_txt)
                if div_val > 0:
                    divisions = div_val
            time_el = _xml_find_child(attr_el, "time")
            if time_el is not None:
                beats_txt = _xml_child_text(time_el, "beats")
                btype_txt = _xml_child_text(time_el, "beat-type")
                if beats_txt and btype_txt:
                    try:
                        b_num = float(beats_txt.split("+")[0])
                        b_den = float(btype_txt)
                        if b_num > 0 and b_den > 0:
                            nominal_bar_ql = b_num * (4.0 / b_den)
                    except ValueError:
                        pass

        for skip_meas in measures[:start_idx]:
            for attr in _xml_iter_children(skip_meas, "attributes"):
                _update_attrs(attr)

        meas_offset_ql = -float(trim_leadin_ql)
        for kept_idx, meas in enumerate(measures[start_idx:]):
            if measure_grid is not None and kept_idx < len(measure_grid):
                cur_meas_start = float(measure_grid[kept_idx]["offsetQl"])
                cur_meas_dur = float(measure_grid[kept_idx]["durQl"])
            else:
                cur_meas_start = meas_offset_ql
                cur_meas_dur = 0.0

            cursor_ql = 0.0
            last_note_start_ql = 0.0
            max_cursor_ql = 0.0

            for child in meas:
                tag = _xml_local_tag(child)
                if tag == "attributes":
                    _update_attrs(child)
                elif tag == "backup":
                    dur_txt = _xml_child_text(child, "duration")
                    if dur_txt:
                        cursor_ql = max(0.0, cursor_ql - float(dur_txt) / divisions)
                elif tag == "forward":
                    dur_txt = _xml_child_text(child, "duration")
                    if dur_txt:
                        cursor_ql += float(dur_txt) / divisions
                        max_cursor_ql = max(max_cursor_ql, cursor_ql)
                elif tag == "note":
                    if _xml_find_child(child, "grace") is not None:
                        continue
                    is_chord = _xml_find_child(child, "chord") is not None
                    is_rest = _xml_find_child(child, "rest") is not None
                    dur_txt = _xml_child_text(child, "duration")
                    dur_ql = (float(dur_txt) / divisions) if dur_txt else 0.0
                    note_start = last_note_start_ql if is_chord else cursor_ql
                    if not is_chord:
                        last_note_start_ql = cursor_ql
                        cursor_ql += dur_ql
                        max_cursor_ql = max(max_cursor_ql, cursor_ql)
                    has_ferm = any(
                        bool(_xml_iter_children(nots, "fermata"))
                        for nots in _xml_iter_children(child, "notations")
                    )
                    if has_ferm:
                        eff_dur = dur_ql if dur_ql > 1e-4 else (cur_meas_dur if cur_meas_dur > 0 else nominal_bar_ql)
                        s_abs = cur_meas_start + note_start
                        e_abs = s_abs + max(0.0, eff_dur)
                        if is_rest:
                            raw_rests.append((s_abs, e_abs, kept_idx, part_id))
                        else:
                            raw_notes.append((s_abs, e_abs, kept_idx, part_id))
                elif tag == "barline":
                    if _xml_iter_children(child, "fermata"):
                        loc = (child.get("location") or "right").lower()
                        bar_span = cur_meas_dur if cur_meas_dur > 0 else (max_cursor_ql if max_cursor_ql > 0 else nominal_bar_ql)
                        bl_ql = cur_meas_start if loc == "left" else (cur_meas_start + bar_span)
                        raw_barlines.append((bl_ql, kept_idx, loc, part_id))

            if measure_grid is None:
                meas_offset_ql += max_cursor_ql if max_cursor_ql > 1e-4 else nominal_bar_ql

    # Step 1: Merge overlapping pitched-note fermatas independently so rest fermatas never pull
    # a sounding fermata's start backward or fuse two separate pitched fermatas.
    clipped_notes: List[Tuple[float, float, int, str]] = []
    for s_ql, e_ql, midx, pid in raw_notes:
        if e_ql <= 1e-4 or s_ql >= total_ql - 1e-4:
            continue
        cs, ce = max(0.0, s_ql), min(total_ql, e_ql)
        if ce > cs + 1e-4:
            clipped_notes.append((cs, ce, midx, pid))
    clipped_notes.sort(key=lambda x: (x[0], x[1]))

    merged_notes: List[dict] = []
    for s_ql, e_ql, midx, pid in clipped_notes:
        if merged_notes and s_ql < float(merged_notes[-1]["end_ql"]) - 1e-3:
            cur = merged_notes[-1]
            cur["end_ql"] = max(float(cur["end_ql"]), e_ql)
            cur["_parts"].add(pid)
        else:
            merged_notes.append(
                {
                    "start_ql": s_ql,
                    "end_ql": e_ql,
                    "hasNote": True,
                    "hasRest": False,
                    "hasBarline": False,
                    "measureIndex": midx,
                    "_parts": {pid},
                }
            )

    # Step 2: Attach overlapping rest fermatas to matching note fermatas (without extending start_ql),
    # and merge remaining standalone rest-only fermatas.
    unmatched_rests: List[Tuple[float, float, int, str]] = []
    for s_ql, e_ql, midx, pid in raw_rests:
        if e_ql <= 1e-4 or s_ql >= total_ql - 1e-4:
            continue
        cs, ce = max(0.0, s_ql), min(total_ql, e_ql)
        if ce <= cs + 1e-4:
            continue
        attached = False
        for nf in merged_notes:
            if cs < float(nf["end_ql"]) - 1e-3 and ce > float(nf["start_ql"]) + 1e-3:
                nf["hasRest"] = True
                nf["_parts"].add(pid)
                attached = True
        if not attached:
            unmatched_rests.append((cs, ce, midx, pid))

    unmatched_rests.sort(key=lambda x: (x[0], x[1]))
    merged_rests: List[dict] = []
    for s_ql, e_ql, midx, pid in unmatched_rests:
        if merged_rests and s_ql < float(merged_rests[-1]["end_ql"]) - 1e-3:
            cur = merged_rests[-1]
            cur["end_ql"] = max(float(cur["end_ql"]), e_ql)
            cur["_parts"].add(pid)
        else:
            merged_rests.append(
                {
                    "start_ql": s_ql,
                    "end_ql": e_ql,
                    "hasNote": False,
                    "hasRest": True,
                    "hasBarline": False,
                    "measureIndex": midx,
                    "_parts": {pid},
                }
            )

    # Step 3: Attach barline fermatas to matching note/rest fermatas on the same measure boundary,
    # or preserve them as standalone barline events keyed by (measureIndex, barlineLocation).
    standalone_barlines: Dict[Tuple[int, str], dict] = {}
    for bl_ql, midx, loc, pid in raw_barlines:
        if not (-1e-4 <= bl_ql <= total_ql + 1e-4):
            continue
        c_ql = max(0.0, min(total_ql, bl_ql))
        attached = False
        for ev_item in merged_notes + merged_rests:
            if int(ev_item["measureIndex"]) == midx and (
                float(ev_item["start_ql"]) - 1e-2 <= c_ql <= float(ev_item["end_ql"]) + 1e-2
            ):
                ev_item["hasBarline"] = True
                ev_item["_parts"].add(pid)
                attached = True
                break
        if not attached:
            bkey = (midx, loc)
            if bkey not in standalone_barlines:
                standalone_barlines[bkey] = {
                    "start_ql": c_ql,
                    "end_ql": c_ql,
                    "hasNote": False,
                    "hasRest": False,
                    "hasBarline": True,
                    "measureIndex": midx,
                    "barlineLocation": loc,
                    "_parts": {pid},
                }
            else:
                standalone_barlines[bkey]["_parts"].add(pid)

    all_events = merged_notes + merged_rests + list(standalone_barlines.values())
    all_events.sort(key=lambda item: (float(item["start_ql"]), float(item["end_ql"])))

    out: List[dict] = []
    for item in all_events:
        rec: dict = {
            "start_ql": round(float(item["start_ql"]), 6),
            "end_ql": round(float(item["end_ql"]), 6),
            "hasNote": bool(item["hasNote"]),
            "hasRest": bool(item["hasRest"]),
            "hasBarline": bool(item["hasBarline"]),
            "measureIndex": int(item["measureIndex"]),
            "partCount": len(item["_parts"]),
        }
        if "barlineLocation" in item:
            rec["barlineLocation"] = str(item["barlineLocation"])
        out.append(rec)
    return out


def project_fermata_events(
    urtext_grid: List[dict],
    urtext_fermatas: List[dict],
    segments: List[MeasureSegment],
) -> List[dict]:
    """Project Urtext fermata regions through performed measure segments."""
    if not urtext_fermatas:
        return []
    by_m = {int(row["m"]): row for row in urtext_grid}
    idx_to_m = {idx: int(row["m"]) for idx, row in enumerate(urtext_grid)}
    projected: List[dict] = []
    perf_offset_ql = 0.0

    for start_m, end_m in segments:
        if start_m not in by_m or end_m not in by_m:
            raise ValueError(f"Segment [{start_m}, {end_m}] references measure outside Urtext grid")
        seg_perf_start_ql = perf_offset_ql
        u_start = float(by_m[start_m]["offsetQl"])
        u_end = float(by_m[end_m]["offsetQl"]) + float(by_m[end_m]["durQl"])
        seg_len_ql = u_end - u_start
        shift = seg_perf_start_ql - u_start

        for ev in urtext_fermatas:
            es = float(ev["start_ql"])
            ee = float(ev["end_ql"])
            if ee <= es + 1e-6:
                owner_idx = ev.get("measureIndex")
                if isinstance(owner_idx, int) and owner_idx in idx_to_m:
                    owner_m = idx_to_m[owner_idx]
                    if start_m <= owner_m <= end_m:
                        projected.append({**ev, "start_ql": es + shift, "end_ql": ee + shift})
                elif u_start - 1e-4 <= es <= u_end + 1e-4:
                    projected.append({**ev, "start_ql": es + shift, "end_ql": ee + shift})
            else:
                if es >= u_end - 1e-4 or ee <= u_start + 1e-4:
                    continue
                cs = max(es, u_start)
                ce = min(ee, u_end)
                if ce - cs > 1e-4:
                    projected.append({**ev, "start_ql": cs + shift, "end_ql": ce + shift})

        perf_offset_ql += seg_len_ql

    return projected


class ScoreTimeMap:
    """Strictly increasing piecewise-linear map between performance score QL and symbolic synthesis QL.

    Canonical 480 TPQ integer ticks remain untouched; only symbolic feature synthesis time is
    warped across expanded `<fermata>` regions and inverted back identically after DTW.
    """

    def __init__(
        self,
        lead_rest_ql: float,
        total_ql: float,
        weighted_spans: Sequence[Tuple[float, float, float]] = (),
    ) -> None:
        lo = float(lead_rest_ql)
        hi = max(lo + 1e-3, float(total_ql))
        self.lead_rest_ql = lo
        self.total_ql = hi

        clipped: List[Tuple[float, float, float]] = []
        bps = {lo, hi}
        for s_ql, e_ql, factor in weighted_spans:
            f = float(factor)
            if not np.isfinite(f) or f <= 0.0:
                continue
            cs = max(lo, min(hi, float(s_ql)))
            ce = max(lo, min(hi, float(e_ql)))
            if ce - cs > 1e-6 and abs(f - 1.0) > 1e-6:
                clipped.append((cs, ce, f))
                bps.add(cs)
                bps.add(ce)

        sorted_bps = sorted(bps)
        score_knots: List[float] = [sorted_bps[0]]
        synth_knots: List[float] = [0.0]
        acc_synth = 0.0
        for a, b in zip(sorted_bps[:-1], sorted_bps[1:], strict=True):
            if b - a <= 1e-9:
                continue
            mid = 0.5 * (a + b)
            w = 1.0
            for cs, ce, f in clipped:
                if cs <= mid <= ce:
                    w = max(w, f)
            acc_synth += (b - a) * w
            score_knots.append(b)
            synth_knots.append(acc_synth)

        self.score_knots = np.asarray(score_knots, dtype=np.float64)
        self.synth_knots = np.asarray(synth_knots, dtype=np.float64)

    @property
    def total_synth_ql(self) -> float:
        return float(self.synth_knots[-1])

    def forward(self, q: float) -> float:
        return float(np.interp(float(q), self.score_knots, self.synth_knots))

    def forward_array(self, q: np.ndarray) -> np.ndarray:
        return np.interp(np.asarray(q, dtype=np.float64), self.score_knots, self.synth_knots)

    def inverse(self, s: float) -> float:
        return float(np.interp(float(s), self.synth_knots, self.score_knots))

    def inverse_array(self, s: np.ndarray) -> np.ndarray:
        return np.interp(np.asarray(s, dtype=np.float64), self.synth_knots, self.score_knots)


def pad_or_trim_frames(mat: np.ndarray, target_frames: int) -> np.ndarray:
    cur = mat.shape[1]
    if cur == target_frames:
        return mat
    if cur > target_frames:
        return mat[:, :target_frames]
    pad = np.zeros((mat.shape[0], target_frames - cur), dtype=mat.dtype)
    return np.concatenate([mat, pad], axis=1)


def compute_symbolic_sync_features(
    occupancy_rows: List[dict],
    attack_rows: List[dict],
    total_ql: float,
    target_duration_sec: float,
    feature_rate: int = FEATURE_RATE,
) -> Tuple[np.ndarray, np.ndarray, float]:
    """Compute SyncToolbox Chroma (from sustained occupancy) + DLNCO (from true attacks) at exact 50 Hz."""
    sec_per_ql = target_duration_sec / max(total_ql, 1e-6)
    target_frames = max(1, int(np.ceil(target_duration_sec * feature_rate)))

    df_occ = pd.DataFrame(
        {
            "start": [r["start_ql"] * sec_per_ql for r in occupancy_rows],
            "duration": [r["dur_ql"] * sec_per_ql for r in occupancy_rows],
            "pitch": [r["pitch"] for r in occupancy_rows],
            "velocity": [r["velocity"] for r in occupancy_rows],
            "instrument": [r["instrument"] for r in occupancy_rows],
        }
    )
    df_att = pd.DataFrame(
        {
            "start": [r["start_ql"] * sec_per_ql for r in attack_rows],
            "duration": [r["dur_ql"] * sec_per_ql for r in attack_rows],
            "pitch": [r["pitch"] for r in attack_rows],
            "velocity": [r["velocity"] for r in attack_rows],
            "instrument": [r["instrument"] for r in attack_rows],
        }
    )

    f_pitch = df_to_pitch_features(df=df_occ, feature_rate=feature_rate, ignore_velocity=False)
    f_chroma = pitch_to_chroma(f_pitch=f_pitch)
    f_chroma_quantized = pad_or_trim_frames(quantize_chroma(f_chroma=f_chroma), target_frames)

    f_pitch_onset = df_to_pitch_onset_features(df=df_att)
    f_dlnco = pitch_onset_features_to_DLNCO(
        f_peaks=f_pitch_onset,
        feature_rate=feature_rate,
        feature_sequence_length=target_frames,
        visualize=False,
    )
    return f_chroma_quantized, f_dlnco, sec_per_ql


def highpass_for_sync(
    audio: np.ndarray,
    fs: int = FS,
    cutoff_hz: float = SYNC_HIGHPASS_HZ,
) -> np.ndarray:
    """Zero-phase 4th-order Butterworth high-pass filter stripping <55 Hz hall/HVAC rumble."""
    arr = np.asarray(audio, dtype=np.float32)
    if arr.size <= 32 or cutoff_hz <= 0.0 or cutoff_hz >= fs * 0.45:
        return arr.copy()
    sos = butter(4, cutoff_hz, btype="highpass", fs=fs, output="sos")
    return sosfiltfilt(sos, arr).astype(np.float32)


def preprocess_audio_for_sync(
    audio: np.ndarray,
    fs: int = FS,
    tuning_offset: Optional[int] = None,
    window_sec: float = SYNC_AGC_WINDOW_SEC,
    target_rms: float = SYNC_AGC_TARGET_RMS,
    max_gain: float = SYNC_AGC_MAX_GAIN,
    already_highpassed: bool = False,
    on_progress: Optional[Callable[[float, str], object]] = None,
) -> Tuple[np.ndarray, int, dict]:
    """Validate energy, high-pass, estimate tuning pre-AGC, and apply bounded sliding-window RMS AGC."""
    assert_nonzero_audio_energy(audio, label="alignment audio")
    hp = np.asarray(audio, dtype=np.float32) if already_highpassed else highpass_for_sync(audio, fs=fs)
    assert_nonzero_audio_energy(hp, label="high-passed alignment audio")

    if tuning_offset is None:
        if on_progress is not None:
            on_progress(0.0, "tuning")
        tuning_offset = int(round(float(estimate_tuning(hp, fs))))

    win_samples = max(1, min(hp.size, int(round(window_sec * fs))))
    power_env = uniform_filter1d(hp.astype(np.float64) ** 2, size=win_samples, mode="reflect")
    local_rms = np.sqrt(np.maximum(power_env, 1e-12))
    raw_gain = target_rms / local_rms
    gain = np.minimum(max_gain, raw_gain)
    gain_cap_fraction = float(np.mean(raw_gain >= max_gain))

    y_agc = (hp.astype(np.float64) * gain).astype(np.float32)
    peak = float(np.max(np.abs(y_agc)))
    if peak > 0.98:
        y_agc = (y_agc * (0.98 / peak)).astype(np.float32)

    evidence = {
        "highpassHz": round(float(SYNC_HIGHPASS_HZ), 1),
        "agcWindowSec": round(float(window_sec), 2),
        "agcMaxGainDb": round(float(20.0 * np.log10(max(1.0, max_gain))), 1),
        "gainCapFraction": round(gain_cap_fraction, 4),
    }
    return y_agc, tuning_offset, evidence


def _extract_synctoolbox_audio_features(
    y_sync: np.ndarray,
    fs: int,
    feature_rate: int,
    tuning_offset: int,
    on_progress: Optional[Callable[[float, str], object]] = None,
) -> Tuple[np.ndarray, np.ndarray]:
    if on_progress is not None:
        on_progress(0.08, f"chroma 0/{SYNCTOOLBOX_PITCH_COUNT}")

    pitch_stream = _DotProgressStream(
        SYNCTOOLBOX_PITCH_COUNT,
        on_step=(
            (
                lambda done, total: on_progress(
                    min(0.52, 0.08 + 0.44 * (done / float(total))), f"chroma {done}/{total}"
                )
            )
            if on_progress is not None
            else None
        ),
    )
    with contextlib.redirect_stdout(pitch_stream):
        f_pitch = audio_to_pitch_features(
            f_audio=y_sync, Fs=fs, feature_rate=feature_rate, tuning_offset=tuning_offset, verbose=False
        )
    if on_progress is not None:
        on_progress(0.52, "chroma")
    f_chroma = pitch_to_chroma(f_pitch=f_pitch)
    f_chroma_quantized = quantize_chroma(f_chroma=f_chroma)

    if on_progress is not None:
        on_progress(0.56, f"onsets 0/{SYNCTOOLBOX_PITCH_COUNT}")
    onset_stream = _DotProgressStream(
        SYNCTOOLBOX_PITCH_COUNT,
        on_step=(
            (
                lambda done, total: on_progress(
                    min(0.96, 0.56 + 0.40 * (done / float(total))), f"onsets {done}/{total}"
                )
            )
            if on_progress is not None
            else None
        ),
    )
    with contextlib.redirect_stdout(onset_stream):
        f_pitch_onset = audio_to_pitch_onset_features(
            f_audio=y_sync, Fs=fs, tuning_offset=tuning_offset, verbose=False
        )
    if on_progress is not None:
        on_progress(0.96, "dlnco")
    f_dlnco = pitch_onset_features_to_DLNCO(
        f_peaks=f_pitch_onset,
        feature_rate=feature_rate,
        feature_sequence_length=f_chroma_quantized.shape[1],
        visualize=False,
    )
    if on_progress is not None:
        on_progress(1.0, "ready")
    return f_chroma_quantized, f_dlnco


def compute_audio_sync_features(
    audio: np.ndarray,
    fs: int = FS,
    feature_rate: int = FEATURE_RATE,
    tuning_offset: Optional[int] = None,
    already_highpassed: bool = False,
    on_progress: Optional[Callable[[float, str], object]] = None,
) -> Tuple[np.ndarray, np.ndarray, int]:
    """Compute tuning-compensated, HPF + bounded-AGC SyncToolbox Chroma + DLNCO features at 50 Hz."""
    y_sync, tuning_offset, _ = preprocess_audio_for_sync(
        audio,
        fs=fs,
        tuning_offset=tuning_offset,
        already_highpassed=already_highpassed,
        on_progress=on_progress,
    )
    f_chroma_quantized, f_dlnco = _extract_synctoolbox_audio_features(
        y_sync,
        fs=fs,
        feature_rate=feature_rate,
        tuning_offset=tuning_offset,
        on_progress=on_progress,
    )
    return f_chroma_quantized, f_dlnco, tuning_offset


def detect_musical_window(
    y: np.ndarray,
    sr: int,
    opening_pitch_classes: List[int],
    start_sec_override: Optional[float],
    end_sec_override: Optional[float],
    logger,
) -> Tuple[float, float, dict]:
    """Detect physical opening entrance & musical end on high-passed audio without tripping on
    pre-music coughs, post-music HVAC rumble, or amputating ppp/morendo codas.
    """
    full_dur = len(y) / float(sr)
    hop = int(sr / FEATURE_RATE)  # 441 samples = 20ms
    rms = librosa.feature.rms(y=y, frame_length=2048, hop_length=hop)[0]
    rms_db = librosa.amplitude_to_db(rms, ref=np.max)

    # Estimate ambient room noise floor from the 15th percentile of the first 2 seconds
    early_frames = min(len(rms_db), int(2.0 * FEATURE_RATE))
    noise_floor_db = float(np.percentile(rms_db[: max(10, early_frames)], 15))
    # Cap gate so quiet recordings aren't over-trimmed
    gate_db = min(-26.0, noise_floor_db + 12.0)

    method = "override"
    skipped_transients: List[float] = []

    if start_sec_override is not None:
        start_sec = max(0.0, min(full_dur - 1.0, start_sec_override))
    else:
        method = "sustained-rms+chroma"
        search_frames = min(len(rms_db), int(15.0 * FEATURE_RATE))
        sustain_frames = int(0.65 * FEATURE_RATE)  # 650ms sustained energy rejects brief pre-music coughs/breaths
        start_frame = 0
        # Build expected opening chroma vector from first ~2 bars of score
        expected_chroma = np.zeros(12, dtype=float)
        for pc in opening_pitch_classes:
            expected_chroma[pc % 12] += 1.0
        if np.linalg.norm(expected_chroma) > 0:
            expected_chroma /= np.linalg.norm(expected_chroma)

        # Compute lightweight STFT chroma over opening 15s for harmonic confirmation
        early_y = y[: min(len(y), int(15.5 * sr))]
        early_chroma = librosa.feature.chroma_stft(y=early_y, sr=sr, hop_length=hop)

        for i in range(0, max(1, search_frames - sustain_frames)):
            win = rms_db[i : i + sustain_frames]
            if float(np.mean(win >= gate_db)) >= 0.85:
                # Confirm harmonic overlap with expected opening pitches if available
                if np.linalg.norm(expected_chroma) > 0 and i + sustain_frames <= early_chroma.shape[1]:
                    mean_c = np.mean(early_chroma[:, i : i + sustain_frames], axis=1)
                    norm_c = float(np.linalg.norm(mean_c))
                    sim = float(np.dot(mean_c / norm_c, expected_chroma)) if norm_c > 1e-6 else 0.0
                    if sim < 0.30:
                        skipped_transients.append(round(i / float(FEATURE_RATE), 2))
                        continue
                # Walk back slightly to exact rise edge (first frame crossing floor + 6 dB)
                edge = i
                while edge > 0 and rms_db[edge - 1] > noise_floor_db + 6.0 and (i - edge) < 8:
                    edge -= 1
                start_frame = edge
                break
            elif rms_db[i] >= gate_db and (not skipped_transients or (i / FEATURE_RATE - skipped_transients[-1]) > 0.4):
                skipped_transients.append(round(i / float(FEATURE_RATE), 2))

        start_sec = start_frame / float(FEATURE_RATE)
        if skipped_transients:
            logger.info(
                "Opening detection skipped brief pre-music transient(s) at %ss -> locked start at %.3fs (floor=%.1fdB, gate=%.1fdB)",
                skipped_transients[:5],
                start_sec,
                noise_floor_db,
                gate_db,
            )

    # Preserve full tail unless explicit --end-sec is provided or confirmed quiet background (>=1.5s)
    # trails the last sustained musical activity. Estimate the tail noise floor independently ONLY
    # when the quietest trailing frames are genuinely atonal room ambience (spectral flatness >= 0.002),
    # so a digital-silence intro (-80 dB) cannot mask post-music hall ambience (-64 dB) while quiet
    # sustained tonal ppp/morendo chords (-48 to -65 dB) are never mistaken for noise.
    tail_probe_frames = min(len(rms_db), int(10.0 * FEATURE_RATE))
    tail_rms_slice = rms_db[-max(10, tail_probe_frames) :]
    tail_p15_db = float(np.percentile(tail_rms_slice, 15))
    tail_y = y[-min(len(y), int(10.0 * sr)) :]
    tail_sf = librosa.feature.spectral_flatness(y=tail_y, n_fft=2048, hop_length=hop)[0]
    sf_len = min(len(tail_sf), len(tail_rms_slice))
    quiet_mask = tail_rms_slice[-sf_len:] <= (tail_p15_db + 3.0)
    tail_flatness = float(np.median(tail_sf[-sf_len:][quiet_mask])) if np.any(quiet_mask) else 0.0
    is_atonal_tail_bg = tail_p15_db < -48.0 and tail_flatness >= 0.002
    tail_floor_db = max(noise_floor_db, tail_p15_db) if is_atonal_tail_bg else noise_floor_db
    tail_gate_db = min(-38.0, tail_floor_db + 5.0)
    tail_silence_sec = 0.0

    if end_sec_override is not None:
        end_sec = max(start_sec + 1.0, min(full_dur, end_sec_override))
    else:
        sustain_win = max(1, min(len(rms_db), int(0.5 * FEATURE_RATE)))
        sustained_active = uniform_filter1d((rms_db > tail_gate_db).astype(np.float64), size=sustain_win, mode="nearest")
        above = np.where(sustained_active >= 0.6)[0]
        if len(above) == 0:
            above = np.where(rms_db > tail_gate_db)[0]
        if len(above) > 0:
            last_active_frame = int(above[-1])
            last_active_sec = last_active_frame / float(FEATURE_RATE)
            raw_trailing_silence = max(0.0, full_dur - last_active_sec)
            post_start = min(len(rms_db), last_active_frame + int(0.4 * FEATURE_RATE))
            post_frames = rms_db[post_start:]
            tail_confirmed_quiet = len(post_frames) > 0 and float(np.median(post_frames)) <= tail_gate_db
            if raw_trailing_silence >= 1.5 and tail_confirmed_quiet:
                end_sec = min(full_dur, last_active_sec + 0.35)
                tail_silence_sec = max(0.0, full_dur - end_sec)
            else:
                end_sec = full_dur
        else:
            end_sec = full_dur

    evidence = {
        "method": method,
        "noiseFloorDb": round(noise_floor_db, 1),
        "gateDb": round(gate_db, 1),
        "tailFloorDb": round(tail_floor_db, 1),
        "tailGateDb": round(tail_gate_db, 1),
        "tailFlatness": round(tail_flatness, 5),
        "tailSilenceSec": round(tail_silence_sec, 3),
        "skippedTransientsSec": skipped_transients[:8],
        "startSec": round(start_sec, 3),
        "endSec": round(end_sec, 3),
        "fullDurationSec": round(full_dur, 3),
    }
    return start_sec, end_sec, evidence


def run_mrmsdtw(
    chroma1: np.ndarray,
    dlnco1: np.ndarray,
    chroma2: np.ndarray,
    dlnco2: np.ndarray,
    threshold_rec: int = 10000,
    anchors_sec: Optional[List[Tuple[float, float]]] = None,
) -> np.ndarray:
    """Run SyncToolbox MrMsDTW (optionally anchor-constrained) and return strictly monotonic path."""
    if anchors_sec:
        # SyncToolbox mutates the supplied anchor list in place -> pass a fresh copy
        anchors_copy = [(float(a), float(b)) for a, b in anchors_sec]
        wp = sync_via_mrmsdtw_with_anchors(
            f_chroma1=chroma1,
            f_chroma2=chroma2,
            f_onset1=dlnco1,
            f_onset2=dlnco2,
            input_feature_rate=FEATURE_RATE,
            step_weights=np.array([1.5, 1.5, 2.0]),
            threshold_rec=threshold_rec,
            anchor_pairs=anchors_copy,
            verbose=False,
        )
    else:
        wp = sync_via_mrmsdtw(
            f_chroma1=chroma1,
            f_chroma2=chroma2,
            f_onset1=dlnco1,
            f_onset2=dlnco2,
            input_feature_rate=FEATURE_RATE,
            step_weights=np.array([1.5, 1.5, 2.0]),
            threshold_rec=threshold_rec,
            verbose=False,
        )
    return make_path_strictly_monotonic(wp)


def dedup_warp_axis(xp: np.ndarray, fp: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
    """Deduplicate strictly monotonic interpolation axis once for fast vectorized queries."""
    if len(xp) == 0:
        return np.empty(0, dtype=float), np.empty(0, dtype=float)
    _, unique_idx = np.unique(xp, return_index=True)
    return xp[unique_idx], fp[unique_idx]


def safe_interp(x: float, xp: np.ndarray, fp: np.ndarray) -> float:
    """Deterministic interpolation collapsing any repeated xp coordinates."""
    if len(xp) == 0:
        return 0.0
    ux, uf = dedup_warp_axis(xp, fp)
    return float(np.interp(x, ux, uf))


def enforce_strict_monotonic_times(points: List[dict], max_duration_sec: float) -> None:
    """Guarantee strictly increasing rounded-ms timestamps within [0, max_duration_sec]."""
    n = len(points)
    if n < 2:
        return
    min_step = 0.01
    for i in range(n):
        lo = i * min_step
        hi = max(lo, max_duration_sec - (n - 1 - i) * min_step)
        t = round(max(lo, min(hi, float(points[i]["timeSec"]))), 3)
        if i > 0 and t <= points[i - 1]["timeSec"]:
            t = round(min(hi, points[i - 1]["timeSec"] + min_step), 3)
        points[i]["timeSec"] = t


def _pchip_endpoint_slope(h0: float, h1: float, d0: float, d1: float) -> float:
    if d0 <= 0.0:
        return 0.0
    denom = h0 + h1
    if denom <= 0.0:
        return d0
    slope = ((2.0 * h0 + h1) * d0 - h0 * d1) / denom
    if slope <= 0.0:
        return 0.0
    return min(3.0 * d0, slope)


def _build_time_pchip_table(
    knot_ticks: Sequence[int],
    knot_times: Sequence[float],
) -> Tuple[List[float], List[float]]:
    """Build Fritsch-Butland PCHIP (timeSec -> tick) segment durations and slopes matching `tickMapper.ts`."""
    n = len(knot_ticks)
    if n < 2:
        return [], [0.0] * n
    h = [max(0.0, float(knot_times[i + 1]) - float(knot_times[i])) for i in range(n - 1)]
    delta = [
        (float(knot_ticks[i + 1]) - float(knot_ticks[i])) / h[i]
        if h[i] > 1e-6 and knot_ticks[i + 1] > knot_ticks[i]
        else 0.0
        for i in range(n - 1)
    ]
    d = [0.0] * n
    if n == 2:
        d[0] = delta[0]
        d[1] = delta[0]
        return h, d
    for i in range(1, n - 1):
        if delta[i - 1] > 0.0 and delta[i] > 0.0:
            w1 = 2.0 * h[i] + h[i - 1]
            w2 = h[i] + 2.0 * h[i - 1]
            d[i] = (w1 + w2) / (w1 / delta[i - 1] + w2 / delta[i])
    d[0] = _pchip_endpoint_slope(h[0], h[1], delta[0], delta[1])
    d[n - 1] = _pchip_endpoint_slope(h[n - 2], h[n - 3], delta[n - 2], delta[n - 3])
    for i in range(n - 1):
        if delta[i] <= 0.0:
            d[i] = 0.0
            d[i + 1] = 0.0
    return h, d


def _eval_pchip_tick_to_time(
    knot_ticks: Sequence[int],
    knot_times: Sequence[float],
    query_tick: int,
    table: Optional[Tuple[List[float], List[float]]] = None,
) -> float:
    """Evaluate exact inverse of browser `timeToTick` (Fritsch-Butland PCHIP from timeSec -> tick)."""
    n = len(knot_ticks)
    if n == 0:
        return 0.0
    if n == 1 or query_tick <= knot_ticks[0]:
        return float(knot_times[0])
    if query_tick >= knot_ticks[-1]:
        return float(knot_times[-1])

    lo_idx = 0
    hi_idx = n - 1
    while lo_idx + 1 < hi_idx:
        mid = (lo_idx + hi_idx) >> 1
        if knot_ticks[mid] <= query_tick:
            lo_idx = mid
        else:
            hi_idx = mid

    t0 = float(knot_times[lo_idx])
    t1 = float(knot_times[hi_idx])
    q0 = float(knot_ticks[lo_idx])
    q1 = float(knot_ticks[hi_idx])
    if query_tick == knot_ticks[lo_idx]:
        return t0
    if query_tick == knot_ticks[hi_idx]:
        return t1
    if n <= 2 or t1 - t0 <= 1e-6 or q1 <= q0:
        return t0 + ((query_tick - q0) / max(1e-6, q1 - q0)) * (t1 - t0)

    h, d = table if table is not None else _build_time_pchip_table(knot_ticks, knot_times)
    hi_seg = h[lo_idx]
    if hi_seg <= 1e-6:
        return t0

    t_lo = t0
    t_hi = t1
    d0 = d[lo_idx]
    d1 = d[hi_idx]
    for _ in range(28):
        t_mid = 0.5 * (t_lo + t_hi)
        s = (t_mid - t0) / hi_seg
        s2 = s * s
        s3 = s2 * s
        val = (
            (2.0 * s3 - 3.0 * s2 + 1.0) * q0
            + (s3 - 2.0 * s2 + s) * hi_seg * d0
            + (-2.0 * s3 + 3.0 * s2) * q1
            + (s3 - s2) * hi_seg * d1
        )
        if val < query_tick:
            t_lo = t_mid
        else:
            t_hi = t_mid
    return t_hi


def simplify_subbar_candidates(
    start_tick: int,
    start_t: float,
    end_tick: int,
    end_t: float,
    cand_ticks: Sequence[int],
    cand_times: Sequence[float],
    epsilon_sec: float = DEFAULT_SUBBAR_EPSILON_SEC,
    min_dt_sec: float = SUBBAR_MIN_DT_SEC,
    min_dtick: int = SUBBAR_MIN_DTICK,
) -> List[Tuple[int, float]]:
    """Adaptive vertical-time-error Douglas-Peucker simplification over one measure span.

    Returns strictly interior `(tick, rounded_time_sec)` points whose linear interpolation stays
    within `epsilon_sec` of the 50 Hz DTW path where minimum tick/time separation permits.
    """
    if epsilon_sec <= 0.0 or not cand_ticks or end_tick <= start_tick or end_t <= start_t:
        return []

    pts: List[Tuple[int, float]] = [(start_tick, round(start_t, 3))]
    for tick, t in zip(cand_ticks, cand_times, strict=True):
        if start_tick < tick < end_tick:
            pts.append((int(tick), round(float(t), 3)))
    pts.append((end_tick, round(end_t, 3)))
    if len(pts) <= 2:
        return []

    kept_indices: set[int] = {0, len(pts) - 1}

    def _admissible(idx: int, a: int, b: int) -> bool:
        k, t = pts[idx]
        ka, ta = pts[a]
        kb, tb = pts[b]
        return (
            k - ka >= min_dtick
            and kb - k >= min_dtick
            and t - ta >= min_dt_sec
            and tb - t >= min_dt_sec
            and ta < t < tb
        )

    def _dp(a: int, b: int) -> None:
        if b - a <= 1:
            return
        ka, ta = pts[a]
        kb, tb = pts[b]
        dk = float(kb - ka)
        if dk <= 0.0:
            return
        best_idx = -1
        best_err = epsilon_sec
        for idx in range(a + 1, b):
            if not _admissible(idx, a, b):
                continue
            k, t = pts[idx]
            t_lin = ta + ((k - ka) / dk) * (tb - ta)
            err = abs(t - t_lin)
            if err > best_err:
                best_err = err
                best_idx = idx
        if best_idx >= 0:
            kept_indices.add(best_idx)
            _dp(a, best_idx)
            _dp(best_idx, b)

    _dp(0, len(pts) - 1)
    return [pts[i] for i in sorted(kept_indices) if 0 < i < len(pts) - 1]


def compute_first_sounding_ql(attack_rows: List[dict]) -> float:
    """Return earliest sounding attack offset (in quarter-lengths) across all parts (>= 0.0)."""
    if not attack_rows:
        return 0.0
    first_ql = min(float(r["start_ql"]) for r in attack_rows)
    return first_ql if first_ql > 1e-4 else 0.0


def build_alignment_points(
    grid: List[dict],
    total_ql: float,
    total_ticks: int,
    sym_frames_ql: np.ndarray,
    rec_frames_sec: np.ndarray,
    is_identity_segments: bool,
    meter_grid: Optional[CompiledMeasureGrid] = None,
    first_sounding_ql: float = 0.0,
    attack_ticks: Optional[Sequence[int]] = None,
    subbar_epsilon_sec: float = DEFAULT_SUBBAR_EPSILON_SEC,
    max_duration_sec: Optional[float] = None,
) -> Tuple[List[dict], dict]:
    """Map DTW warp path (sym_frames_ql -> rec_frames_sec) onto canonical measure grid points
    plus adaptive sub-bar curvature points when intra-bar warping deviates > `subbar_epsilon_sec`.

    When the score opens with an all-parts rest (`first_sounding_ql > 0`), DTW aligns
    `[first_sounding_ql, total_ql]` directly to `[start_sec, end_sec]`. Leading barlines with
    `offsetQl < first_sounding_ql` are extrapolated backward from `(first_sounding_ql, t_first)`
    at the local opening tempo and clamped to `>= 0.0`. If clamping occurs and `first_sounding_ql`
    falls strictly inside a measure, an explicit sub-bar point is inserted at `first_sounding_tick`
    so playback lands cleanly on the first sounding attack instead of lagging across the truncated rest.
    """
    ux_ql, uf_sec = dedup_warp_axis(sym_frames_ql, rec_frames_sec)
    interp_ql = lambda q: float(np.interp(q, ux_ql, uf_sec)) if len(ux_ql) > 0 else 0.0  # noqa: E731

    first_sounding_tick = _round_half_up(first_sounding_ql * TICKS_PER_QUARTER)
    has_lead_rest = first_sounding_ql > 1e-4
    lead_rest_clamped = False
    opening_sec_per_ql: Optional[float] = None
    t_first: Optional[float] = None
    backfilled_first_bar_sec: Optional[float] = None

    if has_lead_rest:
        t_first = interp_ql(first_sounding_ql)
        ref_ql = next(
            (float(item["offsetQl"]) for item in grid if float(item["offsetQl"]) >= first_sounding_ql + 1.0 - 1e-4),
            total_ql,
        )
        t_ref = interp_ql(ref_ql)
        opening_sec_per_ql = max(1e-3, (t_ref - t_first) / max(1e-3, ref_ql - first_sounding_ql))

    # Step 1: Assemble mandatory barline + clamped-onset + terminal points and normalize their
    # timestamps strictly monotonic FIRST so optional sub-bar points never shift barlines.
    mandatory: List[dict] = []
    bar_meta_by_start_tick: Dict[int, dict] = {}
    for idx, item in enumerate(grid):
        off_ql = float(item["offsetQl"])
        if has_lead_rest and off_ql < first_sounding_ql - 1e-4:
            assert t_first is not None and opening_sec_per_ql is not None
            t_raw = t_first - (first_sounding_ql - off_ql) * opening_sec_per_ql
            if t_raw < 0.0:
                lead_rest_clamped = True
                t = 0.0
            else:
                t = t_raw
            if idx == 0:
                backfilled_first_bar_sec = t
        else:
            t = interp_ql(off_ql)

        bar_start_tick = int(item["tick"])
        bar_end_tick = int(grid[idx + 1]["tick"]) if idx + 1 < len(grid) else total_ticks
        bar_meta_by_start_tick[bar_start_tick] = {
            "m": int(item["m"]),
            "pass": int(item["pass"]),
            "start_tick": bar_start_tick,
            "end_tick": bar_end_tick,
        }

        pt: dict = {
            "tick": bar_start_tick,
            "m": item["m"],
            "beat": 1,
            "timeSec": t,
            "note": f"m.{item['m']}" if item["pass"] == 1 else f"m.{item['m']} (pass {item['pass']})",
        }
        if not is_identity_segments:
            pt["pass"] = int(item["pass"])
        mandatory.append(pt)

        if has_lead_rest and lead_rest_clamped:
            assert t_first is not None
            if bar_start_tick < first_sounding_tick < bar_end_tick:
                tpb = ticks_per_beat(meter_grid, int(item["m"])) if meter_grid is not None else TICKS_PER_QUARTER
                raw_beat = 1.0 + (first_sounding_tick - bar_start_tick) / float(tpb)
                beat_val: int | float = (
                    int(round(raw_beat)) if abs(raw_beat - round(raw_beat)) < 1e-6 else round(raw_beat, 4)
                )
                onset_pt: dict = {
                    "tick": first_sounding_tick,
                    "m": item["m"],
                    "beat": beat_val,
                    "timeSec": t_first,
                    "note": f"m.{item['m']} beat {beat_val:g} (first sounding onset)",
                }
                if not is_identity_segments:
                    onset_pt["pass"] = int(item["pass"])
                mandatory.append(onset_pt)

    end_t = interp_ql(total_ql)
    mandatory.append(
        {
            "tick": total_ticks,
            "m": grid[-1]["m"] + 1,
            "beat": 1,
            "timeSec": end_t,
            "note": "End",
        }
    )

    if max_duration_sec is not None:
        enforce_strict_monotonic_times(mandatory, max_duration_sec)

    # Step 2: Adaptive sub-bar curvature sampling over symbolic attack ticks inside each sounding
    # mandatory interval, followed by global PCHIP residual verification so cross-barline tangent
    # bleed (e.g., after a fermata/ritardando) is also bounded within `subbar_epsilon_sec`.
    subbar_count = 0
    if subbar_epsilon_sec > 0.0 and attack_ticks is not None and len(attack_ticks) > 0 and len(ux_ql) >= 2:
        sorted_attacks = np.unique(np.asarray(attack_ticks, dtype=np.int64))

        def _make_subbar_point(k_tick: int, k_t: float, bar_meta: dict) -> dict:
            m_num = bar_meta["m"]
            pass_num = bar_meta["pass"]
            bar_start_tick = bar_meta["start_tick"]
            tpb = ticks_per_beat(meter_grid, m_num) if meter_grid is not None else TICKS_PER_QUARTER
            raw_beat = 1.0 + (k_tick - bar_start_tick) / float(tpb)
            b_val: int | float = (
                int(round(raw_beat)) if abs(raw_beat - round(raw_beat)) < 1e-6 else round(raw_beat, 4)
            )
            sub_pt: dict = {
                "tick": k_tick,
                "m": m_num,
                "beat": b_val,
                "timeSec": k_t,
                "note": (
                    f"m.{m_num} beat {b_val:g}"
                    if pass_num == 1
                    else f"m.{m_num} beat {b_val:g} (pass {pass_num})"
                ),
            }
            if not is_identity_segments:
                sub_pt["pass"] = pass_num
            return sub_pt

        # Collect all candidate interior ticks + DTW times and run per-interval linear DP first
        all_candidates: List[Tuple[int, float, dict]] = []
        points: List[dict] = []
        current_bar = bar_meta_by_start_tick[mandatory[0]["tick"]]
        for i in range(len(mandatory) - 1):
            p_a = mandatory[i]
            p_b = mandatory[i + 1]
            if int(p_a["tick"]) in bar_meta_by_start_tick:
                current_bar = bar_meta_by_start_tick[int(p_a["tick"])]
            points.append(p_a)

            seg_start_tick = int(p_a["tick"])
            seg_end_tick = int(p_b["tick"])
            # Never insert sub-bar points inside a leading all-parts rest
            if seg_end_tick <= first_sounding_tick:
                continue

            lo_pos = int(np.searchsorted(sorted_attacks, max(seg_start_tick + 1, first_sounding_tick), side="left"))
            hi_pos = int(np.searchsorted(sorted_attacks, seg_end_tick, side="left"))
            c_ticks = [int(tk) for tk in sorted_attacks[lo_pos:hi_pos]]
            if not c_ticks:
                continue

            c_qls = np.asarray(c_ticks, dtype=np.float64) / float(TICKS_PER_QUARTER)
            c_times = np.interp(c_qls, ux_ql, uf_sec).tolist()
            for tk, tm in zip(c_ticks, c_times, strict=True):
                all_candidates.append((tk, round(float(tm), 3), current_bar))

            kept = simplify_subbar_candidates(
                start_tick=seg_start_tick,
                start_t=float(p_a["timeSec"]),
                end_tick=seg_end_tick,
                end_t=float(p_b["timeSec"]),
                cand_ticks=c_ticks,
                cand_times=c_times,
                epsilon_sec=subbar_epsilon_sec,
            )
            for k_tick, k_t in kept:
                points.append(_make_subbar_point(k_tick, k_t, current_bar))
                subbar_count += 1
        points.append(mandatory[-1])

        # Global PCHIP refinement pass: per-segment, insert at most one worst offending candidate per
        # iteration (up to 4 sweeps) so cross-barline PCHIP tangent bleed stays <= subbar_epsilon_sec.
        if all_candidates and len(points) >= 3:
            for _ in range(4):
                k_ticks = [int(p["tick"]) for p in points]
                k_times = [float(p["timeSec"]) for p in points]
                table = _build_time_pchip_table(k_ticks, k_times)
                k_ticks_arr = np.asarray(k_ticks, dtype=np.int64)

                # Track worst offending admissible candidate per current spline segment
                worst_by_seg: Dict[int, Tuple[float, int, float, dict]] = {}
                for tk, tm, bar_meta in all_candidates:
                    seg_idx = int(np.searchsorted(k_ticks_arr, tk, side="right")) - 1
                    if seg_idx < 0 or seg_idx >= len(k_ticks) - 1:
                        continue
                    ka, kb = k_ticks[seg_idx], k_ticks[seg_idx + 1]
                    ta, tb = k_times[seg_idx], k_times[seg_idx + 1]
                    if tk == ka or tk == kb:
                        continue
                    if not (
                        tk - ka >= SUBBAR_MIN_DTICK
                        and kb - tk >= SUBBAR_MIN_DTICK
                        and tm - ta >= SUBBAR_MIN_DT_SEC
                        and tb - tm >= SUBBAR_MIN_DT_SEC
                        and ta < tm < tb
                    ):
                        continue
                    pred_t = _eval_pchip_tick_to_time(k_ticks, k_times, tk, table=table)
                    err = abs(tm - pred_t)
                    if err > subbar_epsilon_sec:
                        prev = worst_by_seg.get(seg_idx)
                        if prev is None or err > prev[0]:
                            worst_by_seg[seg_idx] = (err, tk, tm, bar_meta)
                if not worst_by_seg:
                    break
                # Insert new points in reverse segment order so indices stay valid
                for seg_idx in sorted(worst_by_seg.keys(), reverse=True):
                    _err, tk, tm, bar_meta = worst_by_seg[seg_idx]
                    points.insert(seg_idx + 1, _make_subbar_point(tk, tm, bar_meta))
                    subbar_count += 1
    else:
        points = mandatory

    evidence: dict = {
        "firstSoundingQl": round(first_sounding_ql, 4),
        "firstSoundingTick": int(first_sounding_tick),
        "subbarPointCount": subbar_count,
        "subbarEpsilonMs": round(subbar_epsilon_sec * 1000.0, 1),
    }
    if has_lead_rest:
        evidence["leadRestClampedToZero"] = lead_rest_clamped
        if backfilled_first_bar_sec is not None:
            evidence["leadRestBackfilledSec"] = round(backfilled_first_bar_sec, 3)
        if opening_sec_per_ql is not None:
            evidence["openingTempoBpm"] = round(60.0 / opening_sec_per_ql, 1)
    return points, evidence


def audit_alignment(
    points: List[dict],
    total_ticks: int,
    duration_sec: float,
    y_full: np.ndarray,
    sr: int,
    lead_rest_clamped: Optional[bool] = None,
    first_sounding_tick: Optional[int] = None,
) -> dict:
    """Tempo-jump + non-circular silence-with-score / empty-waiting QA audit."""
    if len(points) < 2:
        return {"totalMeasures": 0, "highConfidenceRatio": 0.0, "anomalyCount": 0, "anomalies": []}

    hop = int(sr / FEATURE_RATE)
    rms = librosa.feature.rms(y=y_full, frame_length=2048, hop_length=hop)[0]
    rms_db = librosa.amplitude_to_db(rms, ref=np.max)
    noise_floor_db = float(np.percentile(rms_db, 5))

    bar_indices = [i for i, p in enumerate(points) if abs(float(p.get("beat", 1)) - 1.0) < 1e-6]
    if len(bar_indices) < 2:
        bar_indices = list(range(len(points)))

    bpms: List[float] = []
    bar_dts: List[float] = []
    for k in range(len(bar_indices) - 1):
        i0 = bar_indices[k]
        i1 = bar_indices[k + 1]
        p0 = points[i0]
        p1 = points[i1]
        full_dt = max(1e-3, p1["timeSec"] - p0["timeSec"])
        bar_dts.append(full_dt)
        # When bar 0 was clamped at t=0 across a truncated leading rest and has an interior
        # first-sounding onset point, audit its musical tempo over the sounding portion.
        onset_p: Optional[dict] = None
        if k == 0 and i1 - i0 > 1 and p0["timeSec"] <= 0.02:
            if lead_rest_clamped is True and first_sounding_tick is not None and first_sounding_tick > 0:
                onset_p = next(
                    (points[j] for j in range(i0 + 1, i1) if int(points[j]["tick"]) == int(first_sounding_tick)),
                    None,
                )
            elif lead_rest_clamped is None:
                onset_p = points[i0 + 1]
        if onset_p is not None:
            dt = max(1e-3, p1["timeSec"] - onset_p["timeSec"])
            dq = max(1e-3, (p1["tick"] - onset_p["tick"]) / float(TICKS_PER_QUARTER))
        else:
            dt = full_dt
            dq = max(1e-3, (p1["tick"] - p0["tick"]) / float(TICKS_PER_QUARTER))
        bpms.append((dq / dt) * 60.0)

    bpm_arr = np.array(bpms, dtype=float)
    global_med_dt = float(np.median(bar_dts))
    anomalies: List[dict] = []
    silence_bars: List[int] = []
    long_wait_bars: List[int] = []

    for k in range(len(bpms)):
        i0 = bar_indices[k]
        i1 = bar_indices[k + 1]
        p0 = points[i0]
        p1 = points[i1]
        lo = max(0, k - 2)
        hi = min(len(bpms), k + 3)
        local_med = float(np.median(bpm_arr[lo:hi]))
        ratio = bpms[k] / max(local_med, 1e-3)
        conf = round(float(max(0.0, min(1.0, 1.0 - abs(np.log2(max(ratio, 1e-3)))))), 3)
        for j in range(i0, i1):
            points[j]["confidence"] = conf

        t0 = p0["timeSec"]
        t1 = p1["timeSec"]
        f0 = max(0, min(len(rms_db) - 1, int(t0 * FEATURE_RATE)))
        f1 = max(f0 + 1, min(len(rms_db), int(t1 * FEATURE_RATE)))
        bar_max_db = float(np.max(rms_db[f0:f1]))
        if bar_max_db < noise_floor_db + 3.0:
            silence_bars.append(int(p0.get("m", k)))
        if (t1 - t0) > max(4.0, global_med_dt * 2.8):
            long_wait_bars.append(int(p0.get("m", k)))

        if ratio > 1.45 or ratio < 0.65:
            anomalies.append(
                {
                    "m": p0.get("m"),
                    "timeSec": p0["timeSec"],
                    "localBpm": round(bpms[k], 1),
                    "medianBpm": round(local_med, 1),
                    "ratio": round(ratio, 2),
                }
            )

    points[-1]["confidence"] = points[bar_indices[-2]].get("confidence", 1.0)
    high_conf = sum(1 for idx in bar_indices[:-1] if points[idx].get("confidence", 1.0) >= 0.65)
    subbar_points = max(0, len(points) - len(bar_indices))
    return {
        "totalMeasures": len(bar_indices) - 1,
        "subbarPointCount": subbar_points,
        "highConfidenceRatio": round(high_conf / max(1, len(bar_indices) - 1), 4),
        "anomalyCount": len(anomalies),
        "anomalies": anomalies[:20],
        "silenceBarCount": len(silence_bars),
        "silenceBars": silence_bars[:10],
        "longWaitBarCount": len(long_wait_bars),
        "longWaitBars": long_wait_bars[:10],
        "medianQuarterBpm": round(float(np.median(bpm_arr)), 1),
        "durationSec": round(duration_sec, 3),
        "totalTicks": total_ticks,
    }


def assemble_performance_timeline(
    urtext_grid: List[dict],
    urtext_occ: List[dict],
    urtext_att: List[dict],
    segments: List[MeasureSegment],
    meter_grid: Optional[CompiledMeasureGrid] = None,
) -> Tuple[List[dict], List[dict], List[dict], float, int]:
    """Assemble monotonic performance grid and shifted symbolic notes for arbitrary Urtext measure segments.

    Uses canonical `CompiledMeasureGrid` bar durations when supplied (which already encode exact
    480-TPQ durations for both nominal and irregular bars) while preserving music21 `durQl` for DTW.
    """
    by_m = {int(row["m"]): row for row in urtext_grid}
    perf_grid: List[dict] = []
    perf_occ: List[dict] = []
    perf_att: List[dict] = []
    visit_counts: Dict[int, int] = {}
    perf_offset_ql = 0.0
    perf_tick_acc = 0

    for start_m, end_m in segments:
        if start_m not in by_m or end_m not in by_m:
            raise ValueError(f"Segment [{start_m}, {end_m}] references measure outside Urtext grid")
        seg_perf_start_ql = perf_offset_ql
        u_start = float(by_m[start_m]["offsetQl"])
        u_end = float(by_m[end_m]["offsetQl"]) + float(by_m[end_m]["durQl"])

        for m_num in range(start_m, end_m + 1):
            row = by_m[m_num]
            bar_ql = float(row["durQl"])
            bar_ticks = (
                measure_ticks(m_num, meter_grid)
                if meter_grid is not None
                else _round_half_up(bar_ql * TICKS_PER_QUARTER)
            )
            visit_counts[m_num] = visit_counts.get(m_num, 0) + 1
            perf_grid.append(
                {
                    "m": m_num,
                    "pass": visit_counts[m_num],
                    "offsetQl": perf_offset_ql,
                    "durQl": bar_ql,
                    "tick": perf_tick_acc,
                }
            )
            perf_offset_ql += bar_ql
            perf_tick_acc += bar_ticks

        shift = seg_perf_start_ql - u_start
        for r in urtext_occ:
            r_start = float(r["start_ql"])
            r_end = r_start + float(r["dur_ql"])
            if r_start >= u_end - 1e-4 or r_end <= u_start + 1e-4:
                continue
            cs = max(r_start, u_start)
            ce = min(r_end, u_end)
            if ce - cs > 1e-4:
                perf_occ.append({**r, "start_ql": cs + shift, "dur_ql": ce - cs})
        for r in urtext_att:
            r_start = float(r["start_ql"])
            if r_start < u_start - 1e-4 or r_start >= u_end - 1e-4:
                continue
            ce = min(r_start + float(r["dur_ql"]), u_end)
            dur = max(1e-3, ce - max(r_start, u_start))
            perf_att.append({**r, "start_ql": max(r_start, u_start) + shift, "dur_ql": dur})

    return perf_grid, perf_occ, perf_att, perf_offset_ql, perf_tick_acc


def mean_path_chroma_cosine(sym_chroma: np.ndarray, rec_chroma: np.ndarray, wp: np.ndarray) -> float:
    """Mean L2-normalized chroma cosine similarity along a DTW warp path."""
    if wp.shape[1] == 0:
        return 0.0
    si = np.clip(wp[0].astype(int), 0, sym_chroma.shape[1] - 1)
    ri = np.clip(wp[1].astype(int), 0, rec_chroma.shape[1] - 1)
    s_vecs = sym_chroma[:, si]
    r_vecs = rec_chroma[:, ri]
    dots = np.sum(s_vecs * r_vecs, axis=0)
    norms = np.linalg.norm(s_vecs, axis=0) * np.linalg.norm(r_vecs, axis=0) + 1e-8
    return float(np.mean(dots / norms))


def _warp_rows_with_time_map(rows: List[dict], time_map: ScoreTimeMap) -> List[dict]:
    """Map symbolic note rows from score QL to symbolic synthesis QL via `ScoreTimeMap`."""
    out: List[dict] = []
    for r in rows:
        s0 = float(r["start_ql"])
        e0 = s0 + float(r["dur_ql"])
        ws = time_map.forward(s0)
        we = time_map.forward(e0)
        out.append({**r, "start_ql": ws, "dur_ql": max(1e-4, we - ws)})
    return out


def _collect_bar_pitch_classes(attack_rows: List[dict], start_ql: float, end_ql: float) -> set[int]:
    return {
        int(r["pitch"]) % 12
        for r in attack_rows
        if start_ql - 1e-4 <= float(r["start_ql"]) < end_ql - 1e-4
    }


def _classify_fermatas(
    grid: List[dict],
    attack_rows: List[dict],
    fermata_events: List[dict],
    total_ql: float,
) -> Tuple[List[Tuple[float, float, float]], Optional[dict]]:
    """Partition sounding fermatas into interior spans and an optional genuine terminal hold.

    A fermata is classified as a terminal hold iff it is a sounding (`hasNote`) fermata starting
    in the final measure with NO distinct later pitched attacks after its onset. Any other sounding
    fermata (including an early-beat fermata in the final measure followed by ordinary notes) is
    classified as an interior fermata over its own `[start_ql, end_ql]` span only.
    """
    if not grid or not fermata_events:
        return [], None
    last_bar_start_ql = float(grid[-1]["offsetQl"])
    interior_spans: List[Tuple[float, float, float]] = []
    terminal_ev: Optional[dict] = None

    for ev in fermata_events:
        if not ev.get("hasNote"):
            continue
        s_ql = float(ev["start_ql"])
        e_ql = float(ev["end_ql"])
        if e_ql - s_ql <= 1e-3:
            continue
        is_in_last_bar = s_ql >= last_bar_start_ql - 1e-3 and e_ql <= total_ql + 1e-3
        has_later_attacks = any(float(r["start_ql"]) > s_ql + 0.1 for r in attack_rows)
        if is_in_last_bar and not has_later_attacks:
            terminal_ev = ev
        else:
            interior_spans.append((s_ql, e_ql, DEFAULT_INTERIOR_FERMATA_STRETCH))

    return interior_spans, terminal_ev


def refine_terminal_fermata_coda(
    grid: List[dict],
    attack_rows: List[dict],
    fermata_events: List[dict],
    total_ql: float,
    sym_frames_ql: np.ndarray,
    rec_frames_sec: np.ndarray,
    y_hp: np.ndarray,
    sr: int,
    start_sec: float,
    end_sec: float,
    explicit_anchors_ql: Sequence[float] = (),
) -> Optional[dict]:
    """Detect terminal `<fermata>` downbeat & preceding same-harmony coda re-attacks on pre-AGC audio.

    Returns refined coda `(score_ql, abs_sec)` anchors, derived terminal stretch factor, and
    diagnostic evidence when a confident acoustic match is found; otherwise returns `None`.
    """
    if len(grid) < 4 or not fermata_events or len(sym_frames_ql) < 2:
        return None

    last_bar = grid[-1]
    _interior, term_ev = _classify_fermatas(grid, attack_rows, fermata_events, total_ql)
    if term_ev is None:
        return None
    fermata_start_ql = float(term_ev["start_ql"])
    fermata_dur_ql = max(0.25, float(total_ql) - fermata_start_ql)

    final_pcs = _collect_bar_pitch_classes(attack_rows, fermata_start_ql, total_ql)
    if not final_pcs:
        return None

    # Walk backward to the first bar of the terminal same-harmony run (harmonic-change boundary),
    # bounded to [1, 5] bars before the final bar.
    last_idx = len(grid) - 1
    coda_start_idx = max(0, last_idx - 1)
    for idx in range(last_idx - 1, max(-1, last_idx - 6), -1):
        b_s = float(grid[idx]["offsetQl"])
        b_e = b_s + float(grid[idx]["durQl"])
        b_pcs = _collect_bar_pitch_classes(attack_rows, b_s, b_e)
        if b_pcs and not b_pcs.issubset(final_pcs) and not final_pcs.issubset(b_pcs):
            # idx has different harmony -> idx + 1 is the harmonic-change downbeat entering the coda
            coda_start_idx = min(last_idx - 1, idx + 1)
            break
        coda_start_idx = idx
    coda_start_idx = max(0, min(last_idx - 1, coda_start_idx))
    anchor_ql = float(grid[coda_start_idx]["offsetQl"])

    # Never override if the user explicitly supplied anchors inside the coda window
    if any(anchor_ql - 1e-3 <= float(aq) <= total_ql + 1e-3 for aq in explicit_anchors_ql):
        return None

    ux_ql, uf_sec = dedup_warp_axis(sym_frames_ql, rec_frames_sec)
    if len(ux_ql) < 2:
        return None
    anchor_t = float(np.interp(anchor_ql, ux_ql, uf_sec))
    if anchor_t < start_sec or end_sec - anchor_t < 2.0:
        return None

    # Estimate robust pre-coda local tempo (sec/qL) from up to 6 bars preceding anchor_ql
    pre_rates: List[float] = []
    for idx in range(max(0, coda_start_idx - 6), coda_start_idx):
        b_s = float(grid[idx]["offsetQl"])
        b_dur = float(grid[idx]["durQl"])
        if b_dur > 1e-4:
            dt = float(np.interp(b_s + b_dur, ux_ql, uf_sec)) - float(np.interp(b_s, ux_ql, uf_sec))
            if dt > 0.05:
                pre_rates.append(dt / b_dur)
    if not pre_rates:
        pre_rates.append(max(0.05, (end_sec - start_sec) / max(1.0, total_ql)))
    local_sec_per_ql = float(np.median(pre_rates))

    # Build ordered coda score attack groups from anchor_ql to fermata_start_ql:
    # only barlines with actual score downbeat attacks + strong interior re-attacks
    # (>= 50% of bar downbeat note count, >= 1.5 qL apart). Silent or tied-across barlines
    # are intentionally omitted so DP never forces a nonexistent acoustic peak.
    attack_groups: List[Tuple[float, float]] = [(anchor_ql, 1.0)]  # (ql, weight)
    for idx in range(coda_start_idx, len(grid)):
        b_s = float(grid[idx]["offsetQl"])
        b_e = b_s + float(grid[idx]["durQl"])
        bar_att = [r for r in attack_rows if b_s - 1e-4 <= float(r["start_ql"]) < b_e - 1e-4]
        by_off: Dict[float, int] = {}
        for r in bar_att:
            q_bin = round(float(r["start_ql"]) * 20.0) / 20.0
            by_off[q_bin] = by_off.get(q_bin, 0) + 1
        has_downbeat_attack = any(abs(q_bin - b_s) <= 0.15 for q_bin in by_off)
        downbeat_count = max(
            (cnt for q_bin, cnt in by_off.items() if abs(q_bin - b_s) <= 0.15),
            default=max(by_off.values(), default=1),
        )
        if idx > coda_start_idx and b_s <= fermata_start_ql + 1e-4 and has_downbeat_attack:
            is_term = abs(b_s - fermata_start_ql) <= 1e-3
            attack_groups.append((b_s, 1.6 if is_term else 1.0))
        if idx < last_idx:
            for q_bin in sorted(by_off.keys()):
                if q_bin > b_s + 1.49 and q_bin < b_e - 0.99 and q_bin < fermata_start_ql - 0.99:
                    if by_off[q_bin] >= max(3, int(round(0.5 * downbeat_count))):
                        if q_bin - attack_groups[-1][0] >= 1.49:
                            attack_groups.append((q_bin, 0.75))
    if abs(attack_groups[-1][0] - fermata_start_ql) > 1e-3:
        if any(abs(float(r["start_ql"]) - fermata_start_ql) <= 0.15 for r in attack_rows):
            attack_groups.append((fermata_start_ql, 1.6))
        else:
            return None

    if len(attack_groups) < 2:
        return None

    # Extract pre-AGC acoustic onset features on y_hp[seg_start : end_sec]
    seg_start_sec = max(start_sec, anchor_t - 1.0)
    i0 = max(0, int(round(seg_start_sec * sr)))
    i1 = min(len(y_hp), int(round(end_sec * sr)))
    if i1 - i0 < sr:
        return None
    y_seg = y_hp[i0:i1]
    hop = int(sr / FEATURE_RATE)
    rms = librosa.feature.rms(y=y_seg, frame_length=2048, hop_length=hop)[0]
    rms_db = librosa.amplitude_to_db(rms, ref=max(float(np.max(rms)), 1e-8))
    onset_env = librosa.onset.onset_strength(y=y_seg, sr=sr, hop_length=hop)
    n_frames = min(len(rms_db), len(onset_env))
    if n_frames < int(1.5 * FEATURE_RATE):
        return None
    rms_db = rms_db[:n_frames]
    onset_env = onset_env[:n_frames]

    prev_min = minimum_filter1d(rms_db, size=min(50, max(3, n_frames)), origin=min(24, (min(50, max(3, n_frames)) - 1) // 2))
    rise_db = np.maximum(0.0, rms_db - prev_min)
    flux_scale = max(float(np.percentile(onset_env, 90)), 1e-4)
    norm_flux = np.clip(onset_env / flux_scale, 0.0, 3.0)
    norm_rise = np.clip(rise_db / 12.0, 0.0, 2.5)
    prom = 0.65 * norm_flux + 0.35 * norm_rise

    # Lightweight STFT chroma for harmonic verification of the terminal hold
    seg_chroma = librosa.feature.chroma_stft(y=y_seg, sr=sr, hop_length=hop)
    expected_chroma = np.zeros(12, dtype=float)
    for pc in final_pcs:
        expected_chroma[pc % 12] = 1.0
    expected_chroma /= max(float(np.linalg.norm(expected_chroma)), 1e-8)

    # Candidate acoustic peaks (local maxima of onset_env within +/-0.30s)
    radius = 15
    candidates: List[Tuple[int, float, float]] = []  # (frame_idx, abs_sec, prominence)
    active_floor = min(-42.0, float(np.percentile(rms_db, 10)) + 6.0)
    for f_idx in range(radius, n_frames - radius):
        t_abs = seg_start_sec + f_idx / float(FEATURE_RATE)
        if t_abs <= anchor_t + 0.35 or t_abs >= end_sec - 0.8:
            continue
        if rms_db[f_idx] < active_floor:
            continue
        if onset_env[f_idx] >= float(np.max(onset_env[f_idx - radius : f_idx + radius + 1])) - 1e-9:
            if prom[f_idx] >= 0.35:
                candidates.append((f_idx, t_abs, float(prom[f_idx])))

    if not candidates:
        return None

    # Monotonic DP matching attack_groups[1:] to candidates (attack_groups[0] is fixed at anchor_t)
    m_groups = len(attack_groups)
    n_cands = len(candidates)
    neg_inf = -1e12
    dp = np.full((m_groups, n_cands), neg_inf, dtype=np.float64)
    back = np.full((m_groups, n_cands), -1, dtype=np.int32)
    ratios_mat = np.ones((m_groups, n_cands), dtype=np.float64)

    # Step j = 1 from pinned g_0 = (anchor_ql, anchor_t)
    dq1 = attack_groups[1][0] - attack_groups[0][0]
    w1 = attack_groups[1][1]
    max_r1 = 4.5 if m_groups == 2 else 4.0
    for i, (_f_idx, t_abs, p_val) in enumerate(candidates):
        dt = t_abs - anchor_t
        if dt <= 0.25:
            continue
        ratio = (dt / max(dq1, 0.1)) / local_sec_per_ql
        if 0.50 <= ratio <= max_r1:
            trans = -0.50 * abs(float(np.log2(max(ratio, 0.25))))
            dp[1, i] = w1 * p_val + trans
            ratios_mat[1, i] = ratio

    for j in range(2, m_groups):
        dq = attack_groups[j][0] - attack_groups[j - 1][0]
        wj = attack_groups[j][1]
        max_r = 4.5 if j == m_groups - 1 else 4.0
        for i, (_f_idx, t_abs, p_val) in enumerate(candidates):
            best_val = neg_inf
            best_prev = -1
            best_ratio = 1.0
            for prev_i in range(i):
                prev_score = dp[j - 1, prev_i]
                if prev_score <= neg_inf * 0.5:
                    continue
                dt = t_abs - candidates[prev_i][1]
                if dt <= 0.25:
                    continue
                ratio = (dt / max(dq, 0.1)) / local_sec_per_ql
                if not (0.50 <= ratio <= max_r):
                    continue
                prev_r = ratios_mat[j - 1, prev_i]
                trans = -0.50 * abs(float(np.log2(max(ratio, 0.25))))
                if ratio < prev_r:
                    trans -= 0.20 * float(np.log2(prev_r / ratio))
                cand_score = prev_score + wj * p_val + trans
                if cand_score > best_val:
                    best_val = cand_score
                    best_prev = prev_i
                    best_ratio = ratio
            dp[j, i] = best_val
            back[j, i] = best_prev
            ratios_mat[j, i] = best_ratio

    # Add terminal hold score at j = m_groups - 1
    nom_hold = max(0.25, fermata_dur_ql * local_sec_per_ql)
    final_scores: List[Tuple[float, int]] = []
    for i, (f_idx, t_abs, _p_val) in enumerate(candidates):
        base_score = dp[m_groups - 1, i]
        if base_score <= neg_inf * 0.5:
            continue
        hold_dur = end_sec - t_abs
        hold_ratio = hold_dur / nom_hold
        if not (0.75 <= hold_ratio <= 9.0):
            continue

        # Verify harmonic compatibility with final bar pitch classes
        c_lo = min(seg_chroma.shape[1] - 1, f_idx + int(0.25 * FEATURE_RATE))
        c_hi = max(c_lo + 1, min(seg_chroma.shape[1], n_frames - int(0.4 * FEATURE_RATE)))
        mean_c = np.mean(seg_chroma[:, c_lo:c_hi], axis=1)
        norm_c = float(np.linalg.norm(mean_c))
        chroma_sim = float(np.dot(mean_c / norm_c, expected_chroma)) if norm_c > 1e-6 else 0.0
        if chroma_sim < 0.35:
            continue

        # Penalize sharp spectral-flux re-attacks occurring well after the claimed terminal
        # fermata onset (do NOT penalize slow RMS crescendo swells / messa di voce on the final chord).
        post_lo = f_idx + int(0.75 * FEATURE_RATE)
        post_hi = n_frames - int(0.50 * FEATURE_RATE)
        post_pen = 0.0
        if post_hi > post_lo + 5:
            post_max_flux = float(np.max(norm_flux[post_lo:post_hi]))
            post_pen += 1.0 * max(0.0, post_max_flux - 1.0)

        total_score = base_score + 0.8 * chroma_sim - post_pen
        final_scores.append((total_score, i))

    if not final_scores:
        return None

    final_scores.sort(key=lambda x: -x[0])
    best_score, best_i = final_scores[0]
    best_t_peak = candidates[best_i][1]
    runner_score = next((sc for sc, idx in final_scores[1:] if abs(candidates[idx][1] - best_t_peak) > 0.5), None)
    if runner_score is None:
        if candidates[best_i][2] < 0.85:
            return None
        margin = float(candidates[best_i][2])
    else:
        margin = float(best_score - runner_score)
        if margin < 0.15:
            return None

    # Backtrack matched attack sequence
    matched: List[Tuple[float, float]] = [(anchor_ql, anchor_t)]
    chain_indices = [0] * m_groups
    chain_indices[m_groups - 1] = best_i
    for j in range(m_groups - 1, 1, -1):
        chain_indices[j - 1] = int(back[j, chain_indices[j]])

    for j in range(1, m_groups):
        cand_idx = chain_indices[j]
        f_idx, t_peak, _ = candidates[cand_idx]
        # Walk back slightly to exact rise edge (max 0.30s) on the terminal fermata attack
        t_refined = t_peak
        if j == m_groups - 1:
            search_lo = max(0, f_idx - 15)
            local_min_val = float(np.min(rms_db[search_lo : f_idx + 1]))
            edge = f_idx
            while edge > search_lo and rms_db[edge - 1] > local_min_val + 3.0:
                edge -= 1
            t_refined = seg_start_sec + edge / float(FEATURE_RATE)
        matched.append((attack_groups[j][0], t_refined))

    # Verify strict monotonicity and bounds
    for k in range(1, len(matched)):
        if matched[k][0] <= matched[k - 1][0] + 1e-4 or matched[k][1] <= matched[k - 1][1] + 0.15:
            return None

    t_final_edge = matched[-1][1]
    k_term = max(1.0, min(MAX_FERMATA_STRETCH, (end_sec - t_final_edge) / nom_hold))
    return {
        "anchors_ql_sec": matched,
        "terminal_span": (fermata_start_ql, float(total_ql), k_term),
        "evidence": {
            "fermataMeasure": int(last_bar["m"]),
            "codaStartMeasure": int(grid[coda_start_idx]["m"]),
            "terminalOnsetSec": round(t_final_edge, 3),
            "terminalHoldSec": round(end_sec - t_final_edge, 3),
            "inferredStretch": round(float(k_term), 3),
            "confidenceMargin": round(float(margin), 3),
            "matchedAttackCount": len(matched),
        },
    }


def align_recording(
    score_path: Path,
    audio_path: Path,
    output_path: Path,
    feature_score_path: Optional[Path] = None,
    reduction_map_path: Optional[Path] = None,
    recording_id: Optional[str] = None,
    label: Optional[str] = None,
    start_sec_override: Optional[float] = None,
    end_sec_override: Optional[float] = None,
    threshold_rec: int = 10000,
    anchors_path: Optional[Path] = None,
    repeat_mode: str = "auto",
    segments_override: Optional[List[MeasureSegment]] = None,
    subbar_epsilon_sec: float = DEFAULT_SUBBAR_EPSILON_SEC,
    logger=None,
    progress_reporter: Optional[ProgressReporter] = None,
) -> dict:
    log = logger or setup_logging("fermata.align")
    reporter = progress_reporter or ProgressReporter()
    feat_path = feature_score_path or score_path

    reporter.emit("parse_score", 0.02, score_path.name, force=True)
    with log_stage(log, f"parse score grid ({score_path.name}) & notes ({feat_path.name})"):
        urtext_grid, urtext_total_ql, urtext_total_ticks = parse_measure_grid(score_path)
        rmap_path = reduction_map_path or score_path.with_suffix(".reduction-map.json")
        rmap = json.loads(rmap_path.read_text(encoding="utf-8")) if rmap_path.exists() else None

        meter_spec: dict
        if isinstance(rmap, dict) and isinstance(rmap.get("meter"), dict):
            meter_spec = rmap["meter"]
        else:
            meter_spec = extract_meter_spec_from_musicxml(load_musicxml_root(score_path))

        meter_issues = validate_meter_spec(meter_spec, context=f"{score_path.name} meter")
        if meter_issues:
            raise ValueError("; ".join(meter_issues))
        meter_grid = compile_measure_grid(meter_spec)
        expected_bars = meter_grid.max_m - meter_grid.min_m + 1
        if len(urtext_grid) != expected_bars:
            raise ValueError(
                f"Score measure count ({len(urtext_grid)}) disagrees with Measure Grid ({expected_bars}) "
                f"for {score_path.name}"
            )
        # Anchor canonical numbering and integer ticks to the compiled Measure Grid (single source of truth)
        for idx, row in enumerate(urtext_grid):
            m_num = meter_grid.min_m + idx
            row["m"] = m_num
            exp_tick = measure_start_tick(m_num, meter_grid)
            if abs(float(row["offsetQl"]) * TICKS_PER_QUARTER - exp_tick) > 1.0:
                raise ValueError(
                    f"Score grid drift at m.{m_num}: grid offset={float(row['offsetQl']) * TICKS_PER_QUARTER:.2f} "
                    f"vs Measure Grid tick={exp_tick}"
                )
            row["tick"] = exp_tick
        expected_total = total_movement_ticks(meter_grid)
        if abs(urtext_total_ql * TICKS_PER_QUARTER - expected_total) > 1.0:
            raise ValueError(
                f"Score grid total_ticks={urtext_total_ticks} disagrees with Measure Grid total={expected_total} "
                f"for {score_path.name}"
            )
        urtext_total_ticks = expected_total

        min_m = meter_grid.min_m
        max_m = meter_grid.max_m
        trimmed_bars = int(rmap.get("trimmedLeadInBars", 0)) if isinstance(rmap, dict) else 0
        has_pickup = min_m == 0

        # Validate explicit --segments BEFORE and WITHOUT running automatic repeat extraction
        repeat_graph = None
        if segments_override is not None:
            seg_issues = validate_segments(segments_override, min_m, max_m, context="--segments")
            if seg_issues:
                raise ValueError("; ".join(seg_issues))
        else:
            repeat_graph = parse_repeat_graph(
                feat_path if feature_score_path is not None else score_path,
                trimmed_leadin_bars=trimmed_bars if feature_score_path is not None else 0,
                has_pickup=has_pickup,
            )

        # If feature_score is the raw full score, apply exact lead-in bar offset from feature_score itself
        trim_pickup_ql = 0.0
        feat_leadin_bars = 0
        if feature_score_path is not None and isinstance(rmap, dict):
            feat_leadin_bars = trimmed_bars
            trim_pickup_ql = float(rmap.get("pickupTrimQl", 0.0))
            log.info(
                "Applying reduction-map lead-in (%d bars + %.2f qL pickup trim) to feature score",
                feat_leadin_bars,
                trim_pickup_ql,
            )

        reporter.emit("parse_score", 0.06, f"notes ({feat_path.name})", force=True)
        urtext_occ, urtext_att = extract_symbolic_notes(
            feat_path,
            total_ql=urtext_total_ql,
            trim_leadin_ql=trim_pickup_ql,
            trimmed_leadin_bars=feat_leadin_bars,
            on_progress=lambda frac: reporter.emit("parse_score", 0.06 + 0.06 * frac),
        )
        urtext_fermatas = extract_fermata_events(
            feat_path,
            total_ql=urtext_total_ql,
            trim_leadin_ql=trim_pickup_ql,
            trimmed_leadin_bars=feat_leadin_bars,
            measure_grid=urtext_grid,
        )
        if not urtext_fermatas and feat_path != score_path:
            urtext_fermatas = extract_fermata_events(
                score_path,
                total_ql=urtext_total_ql,
                measure_grid=urtext_grid,
            )
        reporter.emit("parse_score", 0.12, f"{len(urtext_grid)} bars", force=True)
        log.info(
            "Parsed %d Urtext measures (%d ticks, hasRepeats=%s), %d occupancy notes, %d physical attacks, %d fermatas",
            len(urtext_grid),
            urtext_total_ticks,
            repeat_graph.has_repeats if repeat_graph is not None else "custom",
            len(urtext_occ),
            len(urtext_att),
            len(urtext_fermatas),
        )

    reporter.emit("load_audio", 0.12, audio_path.name, force=True)
    with log_stage(log, f"load audio & detect musical window ({audio_path.name})"):
        y_full, sr_raw = librosa.load(str(audio_path), sr=FS, mono=True)
        sr = int(sr_raw)
        full_duration = len(y_full) / float(sr)
        assert_nonzero_audio_energy(y_full, label="input audio")
        reporter.set_audio_duration(full_duration)
        reporter.emit("load_audio", 0.19, "detect window", force=True)
        y_hp = highpass_for_sync(y_full, fs=sr)
        urtext_first_ql = compute_first_sounding_ql(urtext_att)
        opening_pcs = [
            r["pitch"] % 12 for r in urtext_att if r["start_ql"] <= urtext_first_ql + 3.5
        ]
        start_sec, end_sec, trim_evidence = detect_musical_window(
            y_hp, sr, opening_pcs, start_sec_override, end_sec_override, log
        )
        y_win_hp = y_hp[int(round(start_sec * sr)) : int(round(end_sec * sr))]
        win_dur = len(y_win_hp) / float(sr)
        reporter.emit("load_audio", 0.22, f"{round(win_dur, 1)}s window", force=True)

    reporter.emit("audio_features", 0.22, "tuning", force=True)
    with log_stage(log, "compute tuning-compensated HPF+AGC 50Hz audio features"):
        def emit_feat_progress(frac: float, detail: str) -> float:
            return reporter.emit("audio_features", 0.22 + 0.50 * frac, detail)

        y_sync, tuning_cents, agc_evidence = preprocess_audio_for_sync(
            y_win_hp, fs=sr, already_highpassed=True, on_progress=emit_feat_progress
        )
        rec_chroma, rec_dlnco = _extract_synctoolbox_audio_features(
            y_sync,
            fs=sr,
            feature_rate=FEATURE_RATE,
            tuning_offset=tuning_cents,
            on_progress=emit_feat_progress,
        )
        nonzero_chroma_ratio = float(np.mean(np.sum(rec_chroma, axis=0) > 0.0)) if rec_chroma.shape[1] else 0.0
        agc_evidence["nonzeroChromaRatio"] = round(nonzero_chroma_ratio, 4)
        reporter.emit("audio_features", 0.72, f"tuning {tuning_cents:+d}c", force=True)
        log.info(
            "Audio features ready: rec=%s tuningOffset=%+d cents nonzeroChroma=%.1f%% gainCap=%.1f%%",
            rec_chroma.shape,
            tuning_cents,
            nonzero_chroma_ratio * 100.0,
            agc_evidence["gainCapFraction"] * 100.0,
        )

    effective_mode = "custom" if segments_override is not None else repeat_mode
    candidates: List[Tuple[str, List[MeasureSegment]]] = []
    if segments_override is not None:
        candidates = [("custom", list(segments_override))]
    elif repeat_graph is None or not repeat_graph.has_repeats:
        candidates = [("linear", [(min_m, max_m)])]
    elif repeat_mode == "take":
        candidates = [("take", list(repeat_graph.simulate_playback(take_repeats=True)))]
    elif repeat_mode == "skip":
        candidates = [("skip", list(repeat_graph.simulate_playback(take_repeats=False)))]
    else:
        candidates = [
            ("take", list(repeat_graph.simulate_playback(take_repeats=True))),
            ("skip", list(repeat_graph.simulate_playback(take_repeats=False))),
        ]

    raw_anchors = (
        json.loads(anchors_path.read_text(encoding="utf-8"))
        if anchors_path is not None and anchors_path.exists()
        else None
    )

    candidate_results: List[dict] = []
    num_candidates = max(1, len(candidates))
    cand_span = (0.94 - 0.72) / float(num_candidates)
    for cand_idx, (cand_name, cand_segs) in enumerate(candidates):
        c_start = 0.72 + cand_idx * cand_span
        c_dtw = c_start + 0.30 * cand_span
        c_end = c_start + cand_span
        cand_label = f"{cand_name} ({cand_idx + 1}/{num_candidates})" if num_candidates > 1 else cand_name

        c_grid, c_occ, c_att, c_total_ql, c_total_ticks = assemble_performance_timeline(
            urtext_grid, urtext_occ, urtext_att, cand_segs, meter_grid=meter_grid
        )
        expected_seg_ticks = total_segments_ticks(cand_segs, meter_grid)
        if c_total_ticks != expected_seg_ticks:
            raise ValueError(
                f"Assembled segment ticks ({c_total_ticks}) != Measure Grid segment ticks ({expected_seg_ticks})"
            )

        lead_rest_ql = compute_first_sounding_ql(c_att)
        c_fermatas = project_fermata_events(urtext_grid, urtext_fermatas, cand_segs)
        interior_fermata_spans, c_terminal_fermata = _classify_fermatas(
            c_grid, c_att, c_fermatas, c_total_ql
        )
        cand_time_map = ScoreTimeMap(
            lead_rest_ql=lead_rest_ql,
            total_ql=c_total_ql,
            weighted_spans=interior_fermata_spans,
        )
        if lead_rest_ql > 1e-4:
            log.info(
                "Leading all-parts rest detected: firstSoundingQl=%.3f (tick=%d); anchoring DTW start %.3fs to first sounding attack",
                lead_rest_ql,
                _round_half_up(lead_rest_ql * TICKS_PER_QUARTER),
                start_sec,
            )
        dtw_occ = _warp_rows_with_time_map(c_occ, cand_time_map)
        dtw_att = _warp_rows_with_time_map(c_att, cand_time_map)

        reporter.emit("align_dtw", c_start, f"symbolic {cand_label}", force=True)
        with log_stage(log, f"symbolic features & MrMsDTW ({cand_name}: {len(c_grid)} bars, {c_total_ticks} ticks)"):
            sym_chroma, sym_dlnco, sec_per_ql = compute_symbolic_sync_features(
                occupancy_rows=dtw_occ,
                attack_rows=dtw_att,
                total_ql=cand_time_map.total_synth_ql,
                target_duration_sec=win_dur,
                feature_rate=FEATURE_RATE,
            )
            anchors_sec: Optional[List[Tuple[float, float]]] = None
            accepted_manual_ql_sec: List[Tuple[float, float]] = []
            if raw_anchors:
                converted_pairs: List[Tuple[float, float, float, float]] = []
                for pair in raw_anchors:
                    a_tick, a_abs_sec = float(pair[0]), float(pair[1])
                    a_ql = a_tick / float(TICKS_PER_QUARTER)
                    s_sec = cand_time_map.forward(a_ql) * sec_per_ql
                    r_sec = a_abs_sec - start_sec
                    if 0.2 < s_sec < win_dur - 0.2 and 0.2 < r_sec < win_dur - 0.2:
                        converted_pairs.append((s_sec, r_sec, a_ql, a_abs_sec))
                converted_pairs.sort(key=lambda x: x[0])
                if converted_pairs:
                    anchors_sec = [(s, r) for s, r, _, _ in converted_pairs]
                    accepted_manual_ql_sec = [(q, t) for _, _, q, t in converted_pairs]

            reporter.emit("align_dtw", c_dtw, f"dtw {cand_label}", force=True)
            wp = run_mrmsdtw(
                sym_chroma,
                sym_dlnco,
                rec_chroma,
                rec_dlnco,
                threshold_rec=threshold_rec,
                anchors_sec=anchors_sec,
            )
            cos_score = mean_path_chroma_cosine(sym_chroma, rec_chroma, wp)
            reporter.emit("align_dtw", c_end, cand_label, force=True)
            log.info("Candidate %s chroma cosine=%.4f", cand_name, cos_score)
            cand_attack_ticks = sorted(
                {_round_half_up(float(r["start_ql"]) * TICKS_PER_QUARTER) for r in c_att}
            )
            if raw_anchors:
                for pair in raw_anchors:
                    a_tk = int(round(float(pair[0])))
                    if 0 < a_tk < c_total_ticks:
                        cand_attack_ticks.append(a_tk)
                cand_attack_ticks = sorted(set(cand_attack_ticks))

            candidate_results.append(
                {
                    "name": cand_name,
                    "segments": cand_segs,
                    "grid": c_grid,
                    "occ": c_occ,
                    "att": c_att,
                    "fermatas": c_fermatas,
                    "interior_spans": interior_fermata_spans,
                    "terminal_fermata": c_terminal_fermata,
                    "accepted_manual_anchors": accepted_manual_ql_sec,
                    "time_map": cand_time_map,
                    "total_ql": c_total_ql,
                    "total_ticks": c_total_ticks,
                    "sec_per_ql": sec_per_ql,
                    "lead_rest_ql": lead_rest_ql,
                    "attack_ticks": cand_attack_ticks,
                    "wp": wp,
                    "cosine": cos_score,
                }
            )

    reporter.emit("finalize", 0.94, "interpolate", force=True)
    best = max(candidate_results, key=lambda r: float(r["cosine"]))
    chosen_segments: List[MeasureSegment] = best["segments"]
    grid: List[dict] = best["grid"]
    best_occ: List[dict] = best["occ"]
    best_att: List[dict] = best["att"]
    best_fermatas: List[dict] = best["fermatas"]
    best_interior_spans: List[Tuple[float, float, float]] = best["interior_spans"]
    best_terminal_fermata: Optional[dict] = best["terminal_fermata"]
    best_manual_anchors: List[Tuple[float, float]] = best["accepted_manual_anchors"]
    best_time_map: ScoreTimeMap = best["time_map"]
    best_cosine: float = float(best["cosine"])
    total_ql: float = best["total_ql"]
    total_ticks: int = best["total_ticks"]
    sec_per_ql: float = best["sec_per_ql"]
    best_lead_rest_ql: float = best["lead_rest_ql"]
    best_attack_ticks: List[int] = best["attack_ticks"]
    wp: np.ndarray = best["wp"]

    sym_frames_ql = best_time_map.inverse_array((wp[0] / float(FEATURE_RATE)) / sec_per_ql)
    rec_frames_sec = (wp[1] / float(FEATURE_RATE)) + start_sec

    # Refine terminal `<fermata>` + same-harmony coda boundaries on the winning candidate
    explicit_anchors_ql = [q for q, _ in best_manual_anchors]
    coda_refinement = refine_terminal_fermata_coda(
        grid=grid,
        attack_rows=best_att,
        fermata_events=best_fermatas,
        total_ql=total_ql,
        sym_frames_ql=sym_frames_ql,
        rec_frames_sec=rec_frames_sec,
        y_hp=y_hp,
        sr=sr,
        start_sec=start_sec,
        end_sec=end_sec,
        explicit_anchors_ql=explicit_anchors_ql,
    )
    fermata_qa_evidence: Optional[dict] = None
    if coda_refinement is not None:
        refined_spans = list(best_interior_spans) + [coda_refinement["terminal_span"]]
        refined_time_map = ScoreTimeMap(
            lead_rest_ql=best_lead_rest_ql,
            total_ql=total_ql,
            weighted_spans=refined_spans,
        )
        ref_occ = _warp_rows_with_time_map(best_occ, refined_time_map)
        ref_att = _warp_rows_with_time_map(best_att, refined_time_map)
        ref_sym_chroma, ref_sym_dlnco, ref_sec_per_ql = compute_symbolic_sync_features(
            occupancy_rows=ref_occ,
            attack_rows=ref_att,
            total_ql=refined_time_map.total_synth_ql,
            target_duration_sec=win_dur,
            feature_rate=FEATURE_RATE,
        )

        # Preserve every accepted manual anchor with strict precedence over automatic coda anchors
        manual_converted: List[Tuple[float, float]] = []
        manual_feasible = True
        for a_ql, a_abs_sec in best_manual_anchors:
            s_sec = max(0.05, min(win_dur - 0.05, refined_time_map.forward(a_ql) * ref_sec_per_ql))
            r_sec = a_abs_sec - start_sec
            if not (0.05 <= r_sec <= win_dur - 0.05):
                manual_feasible = False
                break
            if manual_converted and (s_sec <= manual_converted[-1][0] + 0.02 or r_sec <= manual_converted[-1][1] + 0.02):
                manual_feasible = False
                break
            manual_converted.append((s_sec, r_sec))

        if manual_feasible:
            # Tag manual (priority 0) vs auto (priority 1) and keep only non-conflicting auto anchors
            tagged: List[Tuple[float, float, int]] = [(s, r, 0) for s, r in manual_converted]
            for a_ql, a_abs_sec in coda_refinement["anchors_ql_sec"]:
                s_sec = refined_time_map.forward(a_ql) * ref_sec_per_ql
                r_sec = a_abs_sec - start_sec
                if 0.2 < s_sec < win_dur - 0.2 and 0.2 < r_sec < win_dur - 0.2:
                    if all(abs(s_sec - ms) > 0.15 and abs(r_sec - mr) > 0.15 for ms, mr in manual_converted):
                        tagged.append((s_sec, r_sec, 1))
            tagged.sort(key=lambda x: (x[0], x[2]))

            ref_anchors_sec: List[Tuple[float, float]] = []
            for s_sec, r_sec, prio in tagged:
                if not ref_anchors_sec or (s_sec > ref_anchors_sec[-1][0] + 0.05 and r_sec > ref_anchors_sec[-1][1] + 0.05):
                    ref_anchors_sec.append((s_sec, r_sec))
                elif prio == 0:
                    manual_feasible = False
                    break

            if manual_feasible and ref_anchors_sec:
                ref_wp = run_mrmsdtw(
                    ref_sym_chroma,
                    ref_sym_dlnco,
                    rec_chroma,
                    rec_dlnco,
                    threshold_rec=threshold_rec,
                    anchors_sec=ref_anchors_sec,
                )
                ref_cosine = mean_path_chroma_cosine(ref_sym_chroma, rec_chroma, ref_wp)
                if ref_cosine >= best_cosine - 0.03:
                    sym_frames_ql = refined_time_map.inverse_array((ref_wp[0] / float(FEATURE_RATE)) / ref_sec_per_ql)
                    rec_frames_sec = (ref_wp[1] / float(FEATURE_RATE)) + start_sec
                    ref_ev: dict = {
                        **coda_refinement["evidence"],
                        "baselineCosine": round(best_cosine, 4),
                        "refinedCosine": round(ref_cosine, 4),
                    }
                    fermata_qa_evidence = ref_ev
                    log.info(
                        "Refined terminal fermata coda at m.%d: onset=%.3fs hold=%.2fs stretch=%.2fx (margin=%.2f, cos=%.4f->%.4f)",
                        ref_ev["fermataMeasure"],
                        ref_ev["terminalOnsetSec"],
                        ref_ev["terminalHoldSec"],
                        ref_ev["inferredStretch"],
                        ref_ev["confidenceMargin"],
                        best_cosine,
                        ref_cosine,
                    )
                else:
                    log.warning(
                        "Rejected terminal fermata refinement due to cosine drop (%.4f -> %.4f); keeping baseline",
                        best_cosine,
                        ref_cosine,
                    )
    elif best_terminal_fermata is not None and not best_manual_anchors:
        # Fallback: genuine terminal sounding hold (no later pitched attacks) without confident
        # acoustic onset lock -> conservative symbolic stretch only if cosine does not degrade.
        fb_span = (
            float(best_terminal_fermata["start_ql"]),
            float(total_ql),
            DEFAULT_TERMINAL_FERMATA_STRETCH,
        )
        fb_map = ScoreTimeMap(
            lead_rest_ql=best_lead_rest_ql,
            total_ql=total_ql,
            weighted_spans=list(best_interior_spans) + [fb_span],
        )
        fb_occ = _warp_rows_with_time_map(best_occ, fb_map)
        fb_att = _warp_rows_with_time_map(best_att, fb_map)
        fb_c, fb_d, fb_spq = compute_symbolic_sync_features(
            occupancy_rows=fb_occ,
            attack_rows=fb_att,
            total_ql=fb_map.total_synth_ql,
            target_duration_sec=win_dur,
            feature_rate=FEATURE_RATE,
        )
        fb_wp = run_mrmsdtw(fb_c, fb_d, rec_chroma, rec_dlnco, threshold_rec=threshold_rec)
        fb_cosine = mean_path_chroma_cosine(fb_c, rec_chroma, fb_wp)
        if fb_cosine >= best_cosine - 0.03:
            sym_frames_ql = fb_map.inverse_array((fb_wp[0] / float(FEATURE_RATE)) / fb_spq)
            rec_frames_sec = (fb_wp[1] / float(FEATURE_RATE)) + start_sec
            fermata_qa_evidence = {
                "fermataMeasure": int(grid[-1]["m"]),
                "inferredStretch": DEFAULT_TERMINAL_FERMATA_STRETCH,
                "fallback": "conservative_symbolic_stretch",
                "baselineCosine": round(best_cosine, 4),
                "refinedCosine": round(fb_cosine, 4),
            }

    is_identity_segments = len(chosen_segments) == 1 and chosen_segments[0] == (min_m, max_m)
    points, lead_rest_evidence = build_alignment_points(
        grid=grid,
        total_ql=total_ql,
        total_ticks=total_ticks,
        sym_frames_ql=sym_frames_ql,
        rec_frames_sec=rec_frames_sec,
        is_identity_segments=is_identity_segments,
        meter_grid=meter_grid,
        first_sounding_ql=best_lead_rest_ql,
        attack_ticks=best_attack_ticks,
        subbar_epsilon_sec=subbar_epsilon_sec,
        max_duration_sec=full_duration,
    )
    trim_evidence.update(lead_rest_evidence)
    trim_evidence["audioPreprocess"] = agc_evidence
    enforce_strict_monotonic_times(points, full_duration)

    reporter.emit("finalize", 0.96, "qa audit", force=True)
    qa = audit_alignment(
        points,
        total_ticks,
        full_duration,
        y_hp,
        sr,
        lead_rest_clamped=bool(lead_rest_evidence.get("leadRestClampedToZero", False)),
        first_sounding_tick=int(lead_rest_evidence.get("firstSoundingTick", 0)),
    )
    if abs(tuning_cents) > 45:
        qa["tuningWarning"] = f"Large tuning offset detected ({tuning_cents:+d} cents)"
    if fermata_qa_evidence is not None:
        qa["fermataCodaRefinement"] = fermata_qa_evidence
    if len(candidate_results) == 2:
        take_res = next(r for r in candidate_results if r["name"] == "take")
        skip_res = next(r for r in candidate_results if r["name"] == "skip")
        margin = abs(float(take_res["cosine"]) - float(skip_res["cosine"]))
        qa["repeatDetection"] = {
            "mode": "auto",
            "chosen": best["name"],
            "takeCosine": round(float(take_res["cosine"]), 4),
            "skipCosine": round(float(skip_res["cosine"]), 4),
            "margin": round(margin, 4),
        }
        if margin < 0.03:
            qa["repeatWarning"] = (
                f"Low repeat-detection confidence margin ({margin:.3f}); "
                f"verify whether recording took or skipped repeats"
            )

    payload: dict = {
        "schemaVersion": 2,
        "recordingId": recording_id or audio_path.stem,
        "label": label or audio_path.stem,
        "durationSec": round(full_duration, 3),
        "globalDelayMs": 0,
        **({"segments": [[a, b] for a, b in chosen_segments]} if not is_identity_segments else {}),
        "inputBinding": {
            "scoreSha256": sha256_file(score_path),
            "featureScoreSha256": sha256_file(feat_path),
            "audioSha256": sha256_file(audio_path),
            "sourceScore": score_path.name,
            "sourceFeatureScore": feat_path.name,
            "sourceAudio": audio_path.name,
            "tuningOffsetCents": tuning_cents,
            "thresholdRec": threshold_rec,
            "alignWindowSec": [round(start_sec, 3), round(end_sec, 3)],
            "leadTrimMethod": trim_evidence["method"],
            "leadTrimEvidence": trim_evidence,
            "repeatMode": effective_mode,
            "status": "estimated",
            "pipelineVersion": PIPELINE_VERSION,
        },
        "qa": qa,
        "points": points,
    }
    reporter.emit("finalize", 0.98, "write alignment", force=True)
    assert_alignment_invariants(payload, expected_total_ticks=total_ticks, min_m=min_m, max_m=max_m)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    reporter.emit("finalize", 0.99, "written", force=True)
    log.info(
        "Wrote alignment (%d points, mode=%s, highConf=%.1f%%, anomalies=%d) -> %s",
        len(points),
        effective_mode,
        qa["highConfidenceRatio"] * 100.0,
        qa["anomalyCount"],
        output_path,
    )
    return payload


def _alignments_have_equivalent_segments(align_a: dict, align_b: dict) -> bool:
    """Return True iff two alignments on the same score traverse the same playback segment order."""
    raw_a = align_a.get("segments")
    raw_b = align_b.get("segments")
    segs_a = coalesce_segments([(int(a), int(b)) for a, b in raw_a]) if isinstance(raw_a, list) and raw_a else None
    segs_b = coalesce_segments([(int(a), int(b)) for a, b in raw_b]) if isinstance(raw_b, list) and raw_b else None

    if segs_a is None and segs_b is None:
        return True
    if segs_a is not None and segs_b is not None:
        return segs_a == segs_b

    # One alignment omits `segments` (implicit full linear score) and the other supplies explicit segments:
    # equivalent iff explicit segments coalesce to one contiguous linear span matching start m and total ticks.
    explicit = segs_a if segs_a is not None else segs_b
    assert explicit is not None
    if len(explicit) != 1:
        return False
    pts_a = align_a.get("points") or []
    pts_b = align_b.get("points") or []
    if len(pts_a) < 2 or len(pts_b) < 2:
        return False
    return (
        int(pts_a[0]["m"]) == explicit[0][0]
        and int(pts_b[0]["m"]) == explicit[0][0]
        and int(pts_a[-1]["tick"]) == int(pts_b[-1]["tick"])
    )


def cross_check_pair(
    audio_a: Path,
    align_a_path: Path,
    audio_b: Path,
    align_b_path: Path,
    threshold_rec: int = 10000,
    logger=None,
) -> dict:
    """Closed-loop consistency check via direct tuning-compensated audio-to-audio MrMsDTW."""
    log = logger or setup_logging("fermata.align")
    align_a = json.loads(align_a_path.read_text(encoding="utf-8"))
    align_b = json.loads(align_b_path.read_text(encoding="utf-8"))

    if not _alignments_have_equivalent_segments(align_a, align_b):
        raise ValueError(
            f"Cannot run global audio-to-audio cross-check across mismatched repeat segments: "
            f"A={align_a.get('segments')} vs B={align_b.get('segments')}"
        )

    win_a = align_a.get("inputBinding", {}).get("alignWindowSec")
    win_b = align_b.get("inputBinding", {}).get("alignWindowSec")

    with log_stage(log, "load recordings & compute tuning-compensated features for cross-check"):
        ya_full, sr_raw = librosa.load(str(audio_a), sr=FS, mono=True)
        sr = int(sr_raw)
        yb_full, _ = librosa.load(str(audio_b), sr=FS, mono=True)
        start_a = float(win_a[0]) if win_a else 0.0
        end_a = float(win_a[1]) if win_a else len(ya_full) / float(sr)
        start_b = float(win_b[0]) if win_b else 0.0
        end_b = float(win_b[1]) if win_b else len(yb_full) / float(sr)

        ya_hp = highpass_for_sync(ya_full, fs=sr)
        yb_hp = highpass_for_sync(yb_full, fs=sr)
        ya = ya_hp[int(round(start_a * sr)) : int(round(end_a * sr))]
        yb = yb_hp[int(round(start_b * sr)) : int(round(end_b * sr))]
        ca, da, tun_a = compute_audio_sync_features(ya, fs=sr, feature_rate=FEATURE_RATE, already_highpassed=True)
        cb, db, tun_b = compute_audio_sync_features(yb, fs=sr, feature_rate=FEATURE_RATE, already_highpassed=True)
        log.info("Cross-check tuning offsets: A=%+d cents, B=%+d cents", tun_a, tun_b)

    with log_stage(log, f"audio-to-audio MrMsDTW (threshold_rec={threshold_rec})"):
        wp_ab = run_mrmsdtw(ca, da, cb, db, threshold_rec=threshold_rec)

    ta_grid = (wp_ab[0] / float(FEATURE_RATE)) + start_a
    tb_grid = (wp_ab[1] / float(FEATURE_RATE)) + start_b

    pts_a_bars = [p for p in align_a["points"][:-1] if abs(float(p.get("beat", 1)) - 1.0) < 1e-6]
    pts_b_bars = [p for p in align_b["points"][:-1] if abs(float(p.get("beat", 1)) - 1.0) < 1e-6]

    pts_b_by_tick: Dict[int, float] = {}
    for p in pts_b_bars:
        tick = int(p["tick"])
        if tick in pts_b_by_tick:
            raise ValueError(f"Duplicate tick {tick} in {align_b_path}")
        pts_b_by_tick[tick] = float(p["timeSec"])

    total_a = max(1, len(pts_a_bars))
    errs_ms: List[float] = []
    worst: List[dict] = []
    out_of_range = 0
    for pa in pts_a_bars:
        tick = int(pa["tick"])
        if tick not in pts_b_by_tick:
            continue
        t_a = float(pa["timeSec"])
        if t_a < ta_grid[0] or t_a > ta_grid[-1]:
            out_of_range += 1
        tb_direct = safe_interp(t_a, ta_grid, tb_grid)
        err_ms = abs(tb_direct - pts_b_by_tick[tick]) * 1000.0
        errs_ms.append(err_ms)
        if err_ms > 250.0:
            worst.append(
                {
                    "m": pa.get("m"),
                    "pass": pa.get("pass", 1),
                    "timeA": t_a,
                    "timeB": pts_b_by_tick[tick],
                    "errMs": round(err_ms, 1),
                }
            )

    arr = np.array(errs_ms, dtype=float)
    bind_a = align_a.get("inputBinding", {})
    bind_b = align_b.get("inputBinding", {})
    return {
        "scoreShaMatch": bool(bind_a.get("scoreSha256") and bind_a.get("scoreSha256") == bind_b.get("scoreSha256")),
        "tuningOffsetCentsA": tun_a,
        "tuningOffsetCentsB": tun_b,
        "comparedMeasures": len(errs_ms),
        "coveragePct": round(len(errs_ms) / float(total_a) * 100.0, 1),
        "outOfRangeCount": out_of_range,
        "medianLoopErrMs": round(float(np.median(arr)), 1) if len(arr) else None,
        "p90LoopErrMs": round(float(np.percentile(arr, 90)), 1) if len(arr) else None,
        "p95LoopErrMs": round(float(np.percentile(arr, 95)), 1) if len(arr) else None,
        "within100msPct": round(float(np.mean(arr <= 100.0) * 100.0), 1) if len(arr) else 0.0,
        "within250msPct": round(float(np.mean(arr <= 250.0) * 100.0), 1) if len(arr) else 0.0,
        "over250msCount": len(worst),
        "worstBars": sorted(worst, key=lambda x: -x["errMs"])[:10],
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Align orchestral audio to MusicXML/MXL via SyncToolbox MrMsDTW.")
    parser.add_argument("--score", "-s", type=Path, help="Canonical measure-grid .mxl/.musicxml (e.g. Study Score)")
    parser.add_argument("--feature-score", type=Path, default=None, help="Optional full orchestral .mxl for richer alignment features")
    parser.add_argument("--reduction-map", type=Path, default=None, help="Optional *.reduction-map.json specifying lead-in trim offset for --feature-score")
    parser.add_argument("--audio", "-a", type=Path, help="Input recording (.flac/.wav/.mp3/.m4a/.ogg)")
    parser.add_argument("--output", "-o", type=Path, help="Output fermata alignment JSON path")
    parser.add_argument("--recording-id", default=None, help="Recording ID in JSON")
    parser.add_argument("--label", default=None, help="Human-readable recording label")
    parser.add_argument("--start-sec", type=float, default=None, help="Explicit musical start timestamp in seconds")
    parser.add_argument("--end-sec", type=float, default=None, help="Explicit musical end timestamp in seconds")
    parser.add_argument("--threshold-rec", type=int, default=10000, help="SyncToolbox MrMsDTW threshold_rec (default: 10000)")
    parser.add_argument("--anchors", type=Path, default=None, help="Optional JSON file of [[tick, absSec], ...] interior anchors")
    parser.add_argument(
        "--repeats",
        choices=("auto", "take", "skip"),
        default="auto",
        help="Repeat handling mode: auto (2-candidate cosine detection), take, or skip (default: auto)",
    )
    parser.add_argument(
        "--segments",
        default=None,
        help="Explicit Urtext measure segments override, e.g. '1-72,1-70,73-226'",
    )
    parser.add_argument(
        "--subbar-epsilon-ms",
        type=float,
        default=DEFAULT_SUBBAR_EPSILON_SEC * 1000.0,
        help="Adaptive sub-bar curvature tolerance in ms (default: 100; 0 disables sub-bar sampling)",
    )
    parser.add_argument("--log-level", default="INFO", help="Logging verbosity: DEBUG, INFO, WARNING, ERROR")
    parser.add_argument("--log-file", type=Path, default=None, help="Optional path for rotating debug log file")
    parser.add_argument("--strict-qa", action="store_true", help="Fail non-zero if --cross-check median error > 250ms or coverage < 98%")
    parser.add_argument(
        "--cross-check",
        nargs=4,
        metavar=("AUDIO_A", "ALIGN_A", "AUDIO_B", "ALIGN_B"),
        help="Run dual-recording closed-loop verification between two aligned recordings",
    )
    args = parser.parse_args()

    logger = setup_logging("fermata.align", level=args.log_level, log_file=args.log_file)

    if args.cross_check:
        a_audio, a_json, b_audio, b_json = [Path(p) for p in args.cross_check]
        try:
            report = cross_check_pair(
                a_audio, a_json, b_audio, b_json, threshold_rec=args.threshold_rec, logger=logger
            )
        except ValueError as exc:
            print(f"[align] ERROR: {exc}", file=sys.stderr)
            raise SystemExit(1) from None
        print(json.dumps(report, ensure_ascii=False, indent=2))
        if args.strict_qa:
            assert_closed_loop_quality(report)
        return

    if not (args.score and args.audio and args.output):
        parser.error("--score, --audio, and --output are required unless --cross-check is used.")

    payload = align_recording(
        score_path=args.score,
        audio_path=args.audio,
        output_path=args.output,
        feature_score_path=args.feature_score,
        reduction_map_path=args.reduction_map,
        recording_id=args.recording_id,
        label=args.label,
        start_sec_override=args.start_sec,
        end_sec_override=args.end_sec,
        threshold_rec=args.threshold_rec,
        anchors_path=args.anchors,
        repeat_mode=args.repeats,
        segments_override=parse_segments_arg(args.segments) if args.segments else None,
        subbar_epsilon_sec=max(0.0, float(args.subbar_epsilon_ms) / 1000.0),
        logger=logger,
    )
    print(json.dumps(payload["qa"], ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
