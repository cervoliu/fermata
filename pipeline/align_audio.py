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
import hashlib
import json
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import librosa
import music21
import numpy as np
import pandas as pd
from music21 import chord, note, stream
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

PIPELINE_VERSION = "2.1.0"
TICKS_PER_QUARTER = 480
FS = 22050
FEATURE_RATE = 50  # 22050 / 50 == 441 samples exact integer hop


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def parse_measure_grid(
    score_path: Path,
    expand_repeats: bool = False,
) -> Tuple[List[dict], float, int]:
    """Parse canonical measure grid (m, offsetQl, tick, durQl) from MusicXML/MXL."""
    s = music21.converter.parse(str(score_path))
    if not isinstance(s, stream.Score):
        raise ValueError(f"Expected a multi-part Score in {score_path}, got {type(s).__name__}")
    if expand_repeats:
        try:
            expanded = s.expandRepeats()
            if isinstance(expanded, stream.Score):
                s = expanded
        except Exception:
            pass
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
    has_pickup = (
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
                "tick": int(round(m_off * TICKS_PER_QUARTER)),
                "durQl": m_ql,
            }
        )

    total_ql = grid[-1]["offsetQl"] + grid[-1]["durQl"]
    total_ticks = int(round(total_ql * TICKS_PER_QUARTER))
    return grid, total_ql, total_ticks


def extract_symbolic_notes(
    score_path: Path,
    total_ql: float,
    trim_leadin_ql: float = 0.0,
    expand_repeats: bool = False,
) -> Tuple[List[dict], List[dict]]:
    """Extract concert-pitch (occupancy_rows, attack_rows), filtering hidden/grace notes & merging ties."""
    s = music21.converter.parse(str(score_path))
    if not isinstance(s, stream.Score):
        raise ValueError(f"Expected a Score in {score_path}, got {type(s).__name__}")
    s.toSoundingPitch(inPlace=True)
    if expand_repeats:
        try:
            expanded = s.expandRepeats()
            if isinstance(expanded, stream.Score):
                s = expanded
        except Exception:
            pass

    if not s.parts:
        raise ValueError(f"No parts found in {score_path}")
    first_m = s.parts[0].getElementsByClass(stream.Measure).first()
    origin = (float(first_m.offset) if first_m is not None else 0.0) + trim_leadin_ql

    occupancy_rows: List[dict] = []
    attack_rows: List[dict] = []

    for part in s.parts:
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

    if not occupancy_rows:
        raise ValueError(f"No valid pitched notes found in {score_path}")
    return occupancy_rows, attack_rows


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


def compute_audio_sync_features(
    audio: np.ndarray,
    fs: int = FS,
    feature_rate: int = FEATURE_RATE,
    tuning_offset: Optional[int] = None,
) -> Tuple[np.ndarray, np.ndarray, int]:
    """Compute tuning-compensated SyncToolbox Chroma + DLNCO features at exact 50 Hz."""
    assert_nonzero_audio_energy(audio, label="alignment audio")
    if tuning_offset is None:
        tuning_offset = int(round(float(estimate_tuning(audio, fs))))
    f_pitch = audio_to_pitch_features(
        f_audio=audio, Fs=fs, feature_rate=feature_rate, tuning_offset=tuning_offset, verbose=False
    )
    f_chroma = pitch_to_chroma(f_pitch=f_pitch)
    f_chroma_quantized = quantize_chroma(f_chroma=f_chroma)

    f_pitch_onset = audio_to_pitch_onset_features(
        f_audio=audio, Fs=fs, tuning_offset=tuning_offset, verbose=False
    )
    f_dlnco = pitch_onset_features_to_DLNCO(
        f_peaks=f_pitch_onset,
        feature_rate=feature_rate,
        feature_sequence_length=f_chroma_quantized.shape[1],
        visualize=False,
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
    """Detect physical opening entrance & musical end without tripping on pre-music coughs
    or amputating ppp/morendo codas.
    """
    full_dur = len(y) / float(sr)
    hop = int(sr / FEATURE_RATE)  # 441 samples = 20ms
    rms = librosa.feature.rms(y=y, frame_length=2048, hop_length=hop)[0]
    rms_db = librosa.amplitude_to_db(rms, ref=np.max)

    # Estimate ambient room noise floor from the 10th percentile of the first 2 seconds (or whole track)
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

    # Preserve full tail by default unless explicit --end-sec is provided or long dead silence (>4s at noise floor) trails
    if end_sec_override is not None:
        end_sec = max(start_sec + 1.0, min(full_dur, end_sec_override))
    else:
        tail_gate_db = min(-38.0, noise_floor_db + 4.0)
        above = np.where(rms_db > tail_gate_db)[0]
        if len(above) > 0:
            last_active_sec = min(full_dur, (int(above[-1]) / float(FEATURE_RATE)) + 0.5)
            # Only trim dead trailing silence longer than 2.5s so ppp morendo decays remain intact
            end_sec = last_active_sec if (full_dur - last_active_sec) > 2.5 else full_dur
        else:
            end_sec = full_dur

    evidence = {
        "method": method,
        "noiseFloorDb": round(noise_floor_db, 1),
        "gateDb": round(gate_db, 1),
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


def safe_interp(x: float, xp: np.ndarray, fp: np.ndarray) -> float:
    """Deterministic interpolation collapsing any repeated xp coordinates."""
    if len(xp) == 0:
        return 0.0
    _, unique_idx = np.unique(xp, return_index=True)
    return float(np.interp(x, xp[unique_idx], fp[unique_idx]))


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


def audit_alignment(
    points: List[dict],
    total_ticks: int,
    duration_sec: float,
    y_full: np.ndarray,
    sr: int,
) -> dict:
    """Tempo-jump + non-circular silence-with-score / empty-waiting QA audit."""
    if len(points) < 2:
        return {"totalMeasures": 0, "highConfidenceRatio": 0.0, "anomalyCount": 0, "anomalies": []}

    hop = int(sr / FEATURE_RATE)
    rms = librosa.feature.rms(y=y_full, frame_length=2048, hop_length=hop)[0]
    rms_db = librosa.amplitude_to_db(rms, ref=np.max)
    noise_floor_db = float(np.percentile(rms_db, 5))

    bpms: List[float] = []
    for i in range(len(points) - 1):
        dt = max(1e-3, points[i + 1]["timeSec"] - points[i]["timeSec"])
        dq = max(1e-3, (points[i + 1]["tick"] - points[i]["tick"]) / float(TICKS_PER_QUARTER))
        bpms.append((dq / dt) * 60.0)

    bpm_arr = np.array(bpms, dtype=float)
    global_med_dt = float(
        np.median([points[i + 1]["timeSec"] - points[i]["timeSec"] for i in range(len(points) - 1)])
    )
    anomalies: List[dict] = []
    silence_bars: List[int] = []
    long_wait_bars: List[int] = []

    for i in range(len(bpms)):
        lo = max(0, i - 2)
        hi = min(len(bpms), i + 3)
        local_med = float(np.median(bpm_arr[lo:hi]))
        ratio = bpms[i] / max(local_med, 1e-3)
        conf = max(0.0, min(1.0, 1.0 - abs(np.log2(max(ratio, 1e-3)))))
        points[i]["confidence"] = round(conf, 3)

        t0 = points[i]["timeSec"]
        t1 = points[i + 1]["timeSec"]
        f0 = max(0, min(len(rms_db) - 1, int(t0 * FEATURE_RATE)))
        f1 = max(f0 + 1, min(len(rms_db), int(t1 * FEATURE_RATE)))
        bar_max_db = float(np.max(rms_db[f0:f1]))
        if bar_max_db < noise_floor_db + 3.0:
            silence_bars.append(int(points[i].get("m", i)))
        if (t1 - t0) > max(4.0, global_med_dt * 2.8):
            long_wait_bars.append(int(points[i].get("m", i)))

        if ratio > 1.45 or ratio < 0.65:
            anomalies.append(
                {
                    "m": points[i].get("m"),
                    "timeSec": points[i]["timeSec"],
                    "localBpm": round(bpms[i], 1),
                    "medianBpm": round(local_med, 1),
                    "ratio": round(ratio, 2),
                }
            )

    points[-1]["confidence"] = points[-2].get("confidence", 1.0)
    high_conf = sum(1 for p in points[:-1] if p.get("confidence", 1.0) >= 0.65)
    return {
        "totalMeasures": len(points) - 1,
        "highConfidenceRatio": round(high_conf / max(1, len(points) - 1), 4),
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
    expand_repeats: bool = False,
    logger=None,
) -> dict:
    log = logger or setup_logging("fermata.align")
    feat_path = feature_score_path or score_path

    with log_stage(log, f"parse score grid ({score_path.name}) & notes ({feat_path.name})"):
        grid, total_ql, total_ticks = parse_measure_grid(score_path, expand_repeats=expand_repeats)
        # If feature_score is the raw full score, check reduction-map.json for lead-in trim offset
        trim_ql = 0.0
        if feature_score_path is not None:
            rmap_path = reduction_map_path or score_path.with_suffix(".reduction-map.json")
            if rmap_path.exists():
                rmap = json.loads(rmap_path.read_text(encoding="utf-8"))
                trimmed_bars = int(rmap.get("trimmedLeadInBars", 0))
                trim_pickup_ql = float(rmap.get("pickupTrimQl", 0.0))
                bar_ql = float(grid[1]["durQl"]) if len(grid) > 1 else 1.5
                trim_ql = trimmed_bars * bar_ql + trim_pickup_ql
                log.info("Applied reduction-map lead-in offset %.2f qL to feature score", trim_ql)
        occupancy_rows, attack_rows = extract_symbolic_notes(
            feat_path, total_ql=total_ql, trim_leadin_ql=trim_ql, expand_repeats=expand_repeats
        )
        log.info(
            "Parsed %d measures (%d ticks), %d occupancy notes, %d physical attacks",
            len(grid),
            total_ticks,
            len(occupancy_rows),
            len(attack_rows),
        )

    with log_stage(log, f"load audio & detect musical window ({audio_path.name})"):
        y_full, sr_raw = librosa.load(str(audio_path), sr=FS, mono=True)
        sr = int(sr_raw)
        full_duration = len(y_full) / float(sr)
        opening_pcs = [r["pitch"] % 12 for r in attack_rows if r["start_ql"] <= 3.5]
        start_sec, end_sec, trim_evidence = detect_musical_window(
            y_full, sr, opening_pcs, start_sec_override, end_sec_override, log
        )
        y_win = y_full[int(round(start_sec * sr)) : int(round(end_sec * sr))]
        win_dur = len(y_win) / float(sr)

    with log_stage(log, "compute 50Hz symbolic + tuning-compensated audio features"):
        sym_chroma, sym_dlnco, sec_per_ql = compute_symbolic_sync_features(
            occupancy_rows=occupancy_rows,
            attack_rows=attack_rows,
            total_ql=total_ql,
            target_duration_sec=win_dur,
            feature_rate=FEATURE_RATE,
        )
        rec_chroma, rec_dlnco, tuning_cents = compute_audio_sync_features(
            y_win, fs=sr, feature_rate=FEATURE_RATE
        )
        log.info(
            "Features ready: sym=%s rec=%s tuningOffset=%+d cents",
            sym_chroma.shape,
            rec_chroma.shape,
            tuning_cents,
        )

    # Parse optional exterior anchors [[tick, absSec], ...] -> interior scaled symbolic sec & window-relative audio sec
    anchors_sec: Optional[List[Tuple[float, float]]] = None
    if anchors_path is not None and anchors_path.exists():
        raw_anchors = json.loads(anchors_path.read_text(encoding="utf-8"))
        converted: List[Tuple[float, float]] = []
        for pair in raw_anchors:
            a_tick, a_abs_sec = float(pair[0]), float(pair[1])
            s_sec = (a_tick / float(TICKS_PER_QUARTER)) * sec_per_ql
            r_sec = a_abs_sec - start_sec
            if 0.2 < s_sec < win_dur - 0.2 and 0.2 < r_sec < win_dur - 0.2:
                converted.append((s_sec, r_sec))
        converted.sort(key=lambda x: x[0])
        if converted:
            anchors_sec = converted
            log.info("Loaded %d interior alignment anchors from %s", len(converted), anchors_path)

    with log_stage(log, f"SyncToolbox MrMsDTW (threshold_rec={threshold_rec})"):
        wp = run_mrmsdtw(
            sym_chroma,
            sym_dlnco,
            rec_chroma,
            rec_dlnco,
            threshold_rec=threshold_rec,
            anchors_sec=anchors_sec,
        )

    sym_frames_sec = wp[0] / float(FEATURE_RATE)
    rec_frames_sec = (wp[1] / float(FEATURE_RATE)) + start_sec

    points: List[dict] = []
    for item in grid:
        sym_sec = item["offsetQl"] * sec_per_ql
        t = safe_interp(sym_sec, sym_frames_sec, rec_frames_sec)
        points.append(
            {
                "tick": item["tick"],
                "m": item["m"],
                "beat": 1,
                "timeSec": t,
                "note": f"m.{item['m']}",
            }
        )

    end_t = safe_interp(total_ql * sec_per_ql, sym_frames_sec, rec_frames_sec)
    points.append(
        {
            "tick": total_ticks,
            "m": grid[-1]["m"] + 1,
            "beat": 1,
            "timeSec": end_t,
            "note": "End",
        }
    )
    enforce_strict_monotonic_times(points, full_duration)

    qa = audit_alignment(points, total_ticks, full_duration, y_full, sr)
    if abs(tuning_cents) > 45:
        qa["tuningWarning"] = f"Large tuning offset detected ({tuning_cents:+d} cents)"

    payload = {
        "schemaVersion": 2,
        "recordingId": recording_id or audio_path.stem,
        "label": label or audio_path.stem,
        "durationSec": round(full_duration, 3),
        "globalDelayMs": 0,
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
            "status": "estimated",
            "pipelineVersion": PIPELINE_VERSION,
        },
        "qa": qa,
        "points": points,
    }
    assert_alignment_invariants(payload, expected_total_ticks=total_ticks)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    log.info(
        "Wrote alignment (%d points, highConf=%.1f%%, anomalies=%d) -> %s",
        len(points),
        qa["highConfidenceRatio"] * 100.0,
        qa["anomalyCount"],
        output_path,
    )
    return payload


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

        ya = ya_full[int(round(start_a * sr)) : int(round(end_a * sr))]
        yb = yb_full[int(round(start_b * sr)) : int(round(end_b * sr))]
        ca, da, tun_a = compute_audio_sync_features(ya, fs=sr, feature_rate=FEATURE_RATE)
        cb, db, tun_b = compute_audio_sync_features(yb, fs=sr, feature_rate=FEATURE_RATE)
        log.info("Cross-check tuning offsets: A=%+d cents, B=%+d cents", tun_a, tun_b)

    with log_stage(log, f"audio-to-audio MrMsDTW (threshold_rec={threshold_rec})"):
        wp_ab = run_mrmsdtw(ca, da, cb, db, threshold_rec=threshold_rec)

    ta_grid = (wp_ab[0] / float(FEATURE_RATE)) + start_a
    tb_grid = (wp_ab[1] / float(FEATURE_RATE)) + start_b

    pts_b_by_tick: Dict[int, float] = {}
    for p in align_b["points"]:
        if p["tick"] in pts_b_by_tick:
            raise ValueError(f"Duplicate tick {p['tick']} in {align_b_path}")
        pts_b_by_tick[p["tick"]] = p["timeSec"]

    total_a = max(1, len(align_a["points"]) - 1)
    errs_ms: List[float] = []
    worst: List[dict] = []
    out_of_range = 0
    for pa in align_a["points"][:-1]:
        tick = pa["tick"]
        if tick not in pts_b_by_tick:
            continue
        t_a = pa["timeSec"]
        if t_a < ta_grid[0] or t_a > ta_grid[-1]:
            out_of_range += 1
        tb_direct = safe_interp(t_a, ta_grid, tb_grid)
        err_ms = abs(tb_direct - pts_b_by_tick[tick]) * 1000.0
        errs_ms.append(err_ms)
        if err_ms > 250.0:
            worst.append(
                {
                    "m": pa.get("m"),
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
    parser.add_argument("--expand-repeats", action="store_true", help="Expand repeats when building reference timeline")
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
        report = cross_check_pair(
            a_audio, a_json, b_audio, b_json, threshold_rec=args.threshold_rec, logger=logger
        )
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
        expand_repeats=args.expand_repeats,
        logger=logger,
    )
    print(json.dumps(payload["qa"], ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
