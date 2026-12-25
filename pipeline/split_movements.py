"""Split a continuous multi-movement classical audio file into per-movement tracks.

Supports three boundary modes:
  1. Explicit timestamps (--splits "13:39.5,22:07.75,28:36" or seconds)
  2. Standard CDDA CUE sheet (--cue album.cue)
  3. Automatic RMS-envelope silence-gap detection (--count N, optional --approx-durations)

Use --inspect to preview detected inter-movement gaps and RMS profiles without writing files.
Splitting defaults to lossless stream copy (-c copy) with zeroed timestamps (-avoid_negative_ts make_zero)
and automatic post-split ffprobe + boundary-RMS verification.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import subprocess
import sys
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Optional, Sequence

import numpy as np

from log_utils import log_stage, setup_logging

ENVELOPE_SR = 8000
DEFAULT_STEP_SEC = 0.25
DEFAULT_MIN_GAP_SEC = 2.0
DEFAULT_MAX_BLIP_SEC = 0.5
DEFAULT_LEAD_IN_SEC = 1.25
DEFAULT_MIN_TAIL_SEC = 1.0
DEFAULT_EDGE_MARGIN_SEC = 15.0
DEFAULT_MIN_MOVEMENT_SEC = 30.0

CONTAINER_BY_CODEC: dict[str, str] = {
    "aac": ".m4a",
    "alac": ".m4a",
    "flac": ".flac",
    "mp3": ".mp3",
    "opus": ".opus",
    "vorbis": ".ogg",
    "pcm_s16le": ".wav",
    "pcm_s24le": ".wav",
    "pcm_s32le": ".wav",
    "pcm_f32le": ".wav",
}


@dataclass(frozen=True)
class QuietGap:
    start: float
    end: float
    duration: float
    min_rms_db: float
    quietest_time: float


@dataclass(frozen=True)
class CueTrack:
    track_number: int
    title: str
    start_sec: float


@dataclass(frozen=True)
class MediaInfo:
    duration: float
    codec_name: str
    sample_rate: int
    channels: int
    bit_rate: Optional[int]


@dataclass(frozen=True)
class TrackVerification:
    index: int
    path: str
    start_sec: float
    end_sec: float
    duration_sec: float
    start_time_sec: float
    size_bytes: int
    codec_name: str
    sample_rate: int
    channels: int
    lead_rms_db: float
    onset_rms_db: float
    tail_rms_db: float
    warnings: list[str]


def parse_timestamp(text: str) -> float:
    """Parse seconds or [HH:]MM:SS[.fff] into non-negative float seconds."""
    raw = text.strip()
    if not raw:
        raise ValueError("Empty timestamp")
    parts = raw.split(":")
    if len(parts) == 1:
        val = float(parts[0])
    elif len(parts) == 2:
        minutes = int(parts[0])
        seconds = float(parts[1])
        if minutes < 0 or seconds < 0 or seconds >= 60:
            raise ValueError(f"Invalid MM:SS timestamp: {raw!r}")
        val = minutes * 60.0 + seconds
    elif len(parts) == 3:
        hours = int(parts[0])
        minutes = int(parts[1])
        seconds = float(parts[2])
        if hours < 0 or minutes < 0 or minutes >= 60 or seconds < 0 or seconds >= 60:
            raise ValueError(f"Invalid HH:MM:SS timestamp: {raw!r}")
        val = hours * 3600.0 + minutes * 60.0 + seconds
    else:
        raise ValueError(f"Invalid timestamp format: {raw!r}")
    if not math.isfinite(val) or val < 0:
        raise ValueError(f"Timestamp must be finite and >= 0: {raw!r}")
    return val


def format_timestamp(seconds: float) -> str:
    """Format seconds as M:SS.ss or H:MM:SS.ss."""
    total = max(0.0, seconds)
    hours = int(total // 3600)
    rem = total - hours * 3600
    minutes = int(rem // 60)
    secs = rem - minutes * 60
    if hours > 0:
        return f"{hours}:{minutes:02d}:{secs:05.2f}"
    return f"{minutes}:{secs:05.2f}"


def sanitize_filename(name: str, fallback: str = "track") -> str:
    """Convert an arbitrary track/movement title into a safe ASCII filename stem."""
    cleaned = re.sub(r"[^\w\-]+", "_", name.strip(), flags=re.ASCII)
    cleaned = re.sub(r"_+", "_", cleaned).strip("_").lower()
    return cleaned or fallback


def parse_cue_sheet(cue_text: str) -> list[CueTrack]:
    """Parse TRACK / TITLE / INDEX 01 entries from a standard CDDA CUE sheet."""
    tracks: list[CueTrack] = []
    current_num: Optional[int] = None
    current_title: Optional[str] = None
    current_start: Optional[float] = None

    def flush() -> None:
        if current_num is not None and current_start is not None:
            title = current_title or f"Track {current_num:02d}"
            tracks.append(CueTrack(current_num, title, current_start))

    track_re = re.compile(r"^\s*TRACK\s+(\d+)\s+AUDIO\b", re.IGNORECASE)
    title_re = re.compile(r'^\s*TITLE\s+(?:"([^"]*)"|(\S+))', re.IGNORECASE)
    index01_re = re.compile(r"^\s*INDEX\s+01\s+(\d+):(\d{2}):(\d{2})\b", re.IGNORECASE)

    for line in cue_text.splitlines():
        m_track = track_re.match(line)
        if m_track:
            flush()
            current_num = int(m_track.group(1))
            current_title = None
            current_start = None
            continue
        if current_num is None:
            continue
        m_title = title_re.match(line)
        if m_title and current_title is None:
            current_title = m_title.group(1) if m_title.group(1) is not None else m_title.group(2)
            continue
        m_idx = index01_re.match(line)
        if m_idx:
            mins, secs, frames = int(m_idx.group(1)), int(m_idx.group(2)), int(m_idx.group(3))
            if secs >= 60 or frames >= 75:
                raise ValueError(f"Invalid CUE INDEX 01 timecode: {line.strip()!r}")
            current_start = mins * 60.0 + secs + frames / 75.0

    flush()
    if not tracks:
        raise ValueError("No AUDIO tracks with INDEX 01 found in CUE sheet")
    return tracks


def validate_split_points(splits: Sequence[float], total_duration: float) -> list[float]:
    """Validate strictly increasing split timestamps inside (0, total_duration)."""
    validated: list[float] = []
    prev = 0.0
    for s in splits:
        if not math.isfinite(s) or s <= prev or s >= total_duration:
            raise ValueError(
                f"Split point {s:.3f}s out of strict order within (0, {total_duration:.3f}s) after {prev:.3f}s"
            )
        validated.append(float(s))
        prev = float(s)
    return validated


def compute_envelope(
    samples: np.ndarray,
    sample_rate: int = ENVELOPE_SR,
    step_sec: float = DEFAULT_STEP_SEC,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Compute per-window (start_time_s, rms_db, peak_db) from mono float samples in [-1, 1]."""
    chunk = max(1, int(round(sample_rate * step_sec)))
    n_frames = len(samples) // chunk
    if n_frames == 0:
        return np.array([], dtype=np.float64), np.array([], dtype=np.float64), np.array([], dtype=np.float64)
    trimmed = samples[: n_frames * chunk].reshape(n_frames, chunk)
    rms = np.sqrt(np.mean(trimmed * trimmed, axis=1))
    peak = np.max(np.abs(trimmed), axis=1)
    eps = 1e-6
    rms_db = np.where(rms > eps, 20.0 * np.log10(np.maximum(rms, eps)), -120.0)
    peak_db = np.where(peak > eps, 20.0 * np.log10(np.maximum(peak, eps)), -120.0)
    times = np.arange(n_frames, dtype=np.float64) * (chunk / float(sample_rate))
    return times, rms_db, peak_db


def estimate_adaptive_threshold_db(
    rms_db: np.ndarray,
    *,
    edge_frames: int = 0,
) -> float:
    """Estimate a quiet-gap RMS threshold from the recording's interior room-tone floor.

    In a 35-90 minute symphony, inter-movement pauses represent only ~0.3%-1.0% of
    total duration, so using a higher percentile (like p2) would land inside quiet
    pianissimo passages. Sampling around p0.3 of non-digital-silence interior frames
    locks onto the true hall noise floor (typically -68 to -55 dB).
    """
    interior = rms_db[edge_frames : len(rms_db) - edge_frames] if edge_frames * 2 < len(rms_db) else rms_db
    non_digital = interior[interior > -95.0]
    if len(non_digital) == 0:
        return -55.0
    floor = float(np.percentile(non_digital, 0.3))
    floor_clamped = min(max(floor, -68.0), -42.0)
    return round(floor_clamped + 8.0, 1)


def detect_quiet_gaps(
    times: np.ndarray,
    rms_db: np.ndarray,
    *,
    step_sec: float = DEFAULT_STEP_SEC,
    threshold_db: Optional[float] = None,
    min_gap_sec: float = DEFAULT_MIN_GAP_SEC,
    max_blip_sec: float = DEFAULT_MAX_BLIP_SEC,
    edge_margin_sec: float = DEFAULT_EDGE_MARGIN_SEC,
) -> tuple[float, list[QuietGap]]:
    """Detect quiet inter-movement spans, merging short rustle/cough blips inside a pause."""
    if len(times) == 0:
        return (threshold_db if threshold_db is not None else -55.0), []

    edge_frames = max(0, int(round(edge_margin_sec / step_sec)))
    used_threshold = (
        threshold_db
        if threshold_db is not None
        else estimate_adaptive_threshold_db(rms_db, edge_frames=edge_frames)
    )
    is_quiet = rms_db <= used_threshold

    # Merge short non-quiet blips (e.g. hall rustle/cough) between quiet spans
    max_blip_frames = max(0, int(round(max_blip_sec / step_sec)))
    if max_blip_frames > 0:
        merged = is_quiet.copy()
        idx = 0
        n = len(merged)
        while idx < n:
            if merged[idx]:
                idx += 1
                continue
            run_start = idx
            while idx < n and not merged[idx]:
                idx += 1
            run_len = idx - run_start
            if run_start > 0 and idx < n and run_len <= max_blip_frames:
                merged[run_start:idx] = True
        is_quiet = merged

    total_duration = float(times[-1]) + step_sec
    gaps: list[QuietGap] = []
    idx = 0
    n = len(is_quiet)
    while idx < n:
        if not is_quiet[idx]:
            idx += 1
            continue
        start_i = idx
        while idx < n and is_quiet[idx]:
            idx += 1
        end_i = idx
        start_t = float(times[start_i])
        end_t = float(times[end_i - 1]) + step_sec
        dur = end_t - start_t
        if dur < min_gap_sec:
            continue
        if start_t < edge_margin_sec or (total_duration - end_t) < edge_margin_sec:
            continue
        seg_db = rms_db[start_i:end_i]
        min_rel = int(np.argmin(seg_db))
        gaps.append(
            QuietGap(
                start=round(start_t, 3),
                end=round(end_t, 3),
                duration=round(dur, 3),
                min_rms_db=round(float(seg_db[min_rel]), 1),
                quietest_time=round(float(times[start_i + min_rel]), 3),
            )
        )
    return used_threshold, gaps


def choose_cut_point(
    gap: QuietGap,
    times: Optional[np.ndarray] = None,
    rms_db: Optional[np.ndarray] = None,
    *,
    lead_in_sec: float = DEFAULT_LEAD_IN_SEC,
    min_tail_sec: float = DEFAULT_MIN_TAIL_SEC,
) -> float:
    """Pick a clean cut point inside a quiet gap, preserving reverb tail and next-movement lead-in."""
    lo = gap.start + min_tail_sec
    hi = gap.end - 0.25
    if lo >= hi:
        target = 0.5 * (gap.start + gap.end)
    else:
        target = min(max(gap.end - lead_in_sec, lo), hi)

    if times is not None and rms_db is not None and len(times) > 0:
        win_lo = max(lo if lo < hi else gap.start, target - 0.5)
        win_hi = min(hi if lo < hi else gap.end, target + 0.5)
        mask = (times >= win_lo) & (times <= win_hi)
        if np.any(mask):
            win_times = times[mask]
            win_db = rms_db[mask]
            target = float(win_times[int(np.argmin(win_db))])

    return round(target, 2)


def select_movement_gaps(
    gaps: Sequence[QuietGap],
    total_duration: float,
    count: int,
    *,
    approx_durations: Optional[Sequence[float]] = None,
    min_movement_sec: float = DEFAULT_MIN_MOVEMENT_SEC,
) -> list[QuietGap]:
    """Select the N-1 inter-movement gaps for an N-movement work."""
    needed = count - 1
    if needed <= 0:
        return []
    if len(gaps) < needed:
        raise ValueError(
            f"Only {len(gaps)} quiet gaps detected, but {needed} are needed for {count} movements. "
            "Try raising --threshold-db, lowering --min-gap, or passing --splits explicitly."
        )

    if approx_durations is not None:
        if len(approx_durations) != count:
            raise ValueError(f"--approx-durations has {len(approx_durations)} entries, expected {count}")
        approx_total = sum(approx_durations)
        if approx_total <= 0:
            raise ValueError("--approx-durations must sum to > 0")
        scale = total_duration / approx_total
        targets: list[float] = []
        acc = 0.0
        for d in approx_durations[:-1]:
            acc += d * scale
            targets.append(acc)

        chosen: list[QuietGap] = []
        used_indices: set[int] = set()
        for target in targets:
            best_idx: Optional[int] = None
            best_score = float("inf")
            for i, g in enumerate(gaps):
                if i in used_indices:
                    continue
                mid = 0.5 * (g.start + g.end)
                dist = abs(mid - target)
                # Favor proximity to expected cumulative duration, with mild bonus for longer/quieter pauses
                score = dist - min(g.duration, 8.0) * 1.5
                if score < best_score:
                    best_score = score
                    best_idx = i
            if best_idx is None:
                raise ValueError("Unable to match all expected movement boundaries to detected gaps")
            used_indices.add(best_idx)
            chosen.append(gaps[best_idx])

        chosen.sort(key=lambda g: g.start)
        # Ensure strict chronological spacing
        prev_t = 0.0
        for g in chosen:
            if g.start - prev_t < min_movement_sec:
                raise ValueError(
                    f"Matched gaps are too close together around {format_timestamp(g.start)}; inspect with --inspect"
                )
            prev_t = g.end
        return chosen

    # Unguided: pick N-1 most prominent gaps spaced at least min_movement_sec apart
    ranked = sorted(gaps, key=lambda g: (g.duration, -g.min_rms_db), reverse=True)
    selected: list[QuietGap] = []
    for g in ranked:
        if all(abs(g.start - s.start) >= min_movement_sec for s in selected):
            selected.append(g)
            if len(selected) == needed:
                break
    if len(selected) < needed:
        raise ValueError(
            f"Could not find {needed} quiet gaps spaced >= {min_movement_sec:.0f}s apart; "
            "pass --approx-durations or --splits."
        )
    selected.sort(key=lambda g: g.start)
    return selected


def probe_media(path: Path) -> MediaInfo:
    """Inspect audio container duration and primary audio stream via ffprobe."""
    cmd = [
        "ffprobe",
        "-v",
        "error",
        "-select_streams",
        "a:0",
        "-show_entries",
        "format=duration,bit_rate:stream=codec_name,sample_rate,channels,bit_rate",
        "-of",
        "json",
        str(path),
    ]
    out = subprocess.check_output(cmd, text=True)
    data = json.loads(out)
    streams = data.get("streams") or []
    if not streams:
        raise RuntimeError(f"No audio stream found in {path}")
    st = streams[0]
    fmt = data.get("format") or {}
    bit_rate_raw = st.get("bit_rate") or fmt.get("bit_rate")
    return MediaInfo(
        duration=float(fmt["duration"]),
        codec_name=str(st["codec_name"]),
        sample_rate=int(st["sample_rate"]),
        channels=int(st["channels"]),
        bit_rate=int(bit_rate_raw) if bit_rate_raw is not None else None,
    )


def decode_mono_pcm(path: Path, sample_rate: int = ENVELOPE_SR) -> np.ndarray:
    """Decode audio track to mono float32 samples in [-1, 1] via ffmpeg pipe."""
    cmd = [
        "ffmpeg",
        "-v",
        "error",
        "-i",
        str(path),
        "-vn",
        "-ac",
        "1",
        "-ar",
        str(sample_rate),
        "-f",
        "s16le",
        "-",
    ]
    raw = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=True).stdout
    if not raw:
        return np.array([], dtype=np.float32)
    return np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0


def measure_window_rms_db(path: Path, start_sec: float, duration_sec: float) -> float:
    """Measure mono RMS dB over a short window of a written audio file."""
    cmd = [
        "ffmpeg",
        "-v",
        "error",
        "-ss",
        f"{max(0.0, start_sec):.3f}",
        "-t",
        f"{max(0.05, duration_sec):.3f}",
        "-i",
        str(path),
        "-vn",
        "-ac",
        "1",
        "-ar",
        str(ENVELOPE_SR),
        "-f",
        "s16le",
        "-",
    ]
    raw = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=True).stdout
    if len(raw) < 2:
        return -120.0
    arr = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
    rms = float(np.sqrt(np.mean(arr * arr)))
    return round(20.0 * math.log10(rms), 1) if rms > 1e-6 else -120.0


def render_rms_window(
    times: np.ndarray,
    rms_db: np.ndarray,
    peak_db: np.ndarray,
    center_sec: float,
    radius_sec: float = 5.0,
) -> list[str]:
    """Render an ASCII RMS/peak envelope slice around center_sec for visual boundary audit."""
    mask = (times >= center_sec - radius_sec) & (times <= center_sec + radius_sec)
    lines: list[str] = []
    for t, r_db, p_db in zip(times[mask], rms_db[mask], peak_db[mask], strict=True):
        bar = "#" * max(0, int((r_db + 75.0) / 2.0))
        lines.append(f"  {t:8.2f}s ({format_timestamp(float(t)):>8s}) | rms={r_db:6.1f}dB pk={p_db:6.1f}dB | {bar}")
    return lines


def resolve_output_ext(input_path: Path, codec_name: str, fmt: str) -> str:
    if fmt == "copy":
        in_ext = input_path.suffix.lower()
        if in_ext in {".m4a", ".flac", ".wav", ".mp3", ".opus", ".ogg"}:
            return in_ext
        return CONTAINER_BY_CODEC.get(codec_name, ".m4a")
    return f".{fmt}"


def split_audio_file(
    input_path: Path,
    output_dir: Path,
    splits: Sequence[float],
    media: MediaInfo,
    *,
    names: Optional[Sequence[str]] = None,
    titles: Optional[Sequence[str]] = None,
    artist: Optional[str] = None,
    album: Optional[str] = None,
    fmt: str = "copy",
    lead_in_sec: float = DEFAULT_LEAD_IN_SEC,
) -> list[TrackVerification]:
    """Cut input_path into len(splits) + 1 movement files and verify every output track."""
    validated = validate_split_points(splits, media.duration)
    boundaries: list[tuple[float, Optional[float]]] = []
    prev = 0.0
    for s in validated:
        boundaries.append((prev, s))
        prev = s
    boundaries.append((prev, None))

    total_tracks = len(boundaries)
    if names is not None and len(names) != total_tracks:
        raise ValueError(f"--names has {len(names)} entries, expected {total_tracks}")
    if titles is not None and len(titles) != total_tracks:
        raise ValueError(f"--titles has {len(titles)} entries, expected {total_tracks}")

    output_dir.mkdir(parents=True, exist_ok=True)
    ext = resolve_output_ext(input_path, media.codec_name, fmt)
    src_resolved = input_path.resolve()
    dst_paths: list[Path] = []
    seen_dsts: set[Path] = set()
    for idx in range(1, total_tracks + 1):
        stem = sanitize_filename(names[idx - 1], fallback=f"mvt{idx}") if names is not None else f"mvt{idx}"
        dst = output_dir / f"{stem}{ext}"
        resolved_dst = dst.resolve()
        if resolved_dst == src_resolved:
            raise ValueError(f"Output track path collides with input audio file: {dst}")
        if resolved_dst in seen_dsts:
            raise ValueError(f"Duplicate output track filename resolved for movement {idx}: {dst.name}")
        seen_dsts.add(resolved_dst)
        dst_paths.append(dst)

    verifications: list[TrackVerification] = []
    for idx, (start_s, end_s) in enumerate(boundaries, start=1):
        dst = dst_paths[idx - 1]
        tmp_dst = output_dir / f".{dst.stem}.{os.getpid()}.part{ext}"

        cmd: list[str] = ["ffmpeg", "-y", "-v", "error", "-ss", f"{start_s:.3f}"]
        if end_s is not None:
            cmd += ["-to", f"{end_s:.3f}"]
        cmd += ["-i", str(input_path), "-vn", "-sn", "-dn"]

        if fmt == "copy":
            cmd += ["-c:a", "copy"]
        elif fmt == "flac":
            cmd += ["-c:a", "flac"]
        elif fmt == "wav":
            cmd += ["-c:a", "pcm_s16le"]
        elif fmt == "m4a":
            cmd += ["-c:a", "aac", "-b:a", "256k"]
        else:
            raise ValueError(f"Unsupported output format: {fmt}")

        cmd += ["-avoid_negative_ts", "make_zero"]
        if ext in {".m4a", ".mp4"}:
            cmd += ["-movflags", "+faststart"]

        if titles is not None:
            cmd += ["-metadata", f"title={titles[idx - 1]}"]
        if artist:
            cmd += ["-metadata", f"artist={artist}"]
        if album:
            cmd += ["-metadata", f"album={album}"]
        cmd += ["-metadata", f"track={idx}/{total_tracks}"]
        cmd.append(str(tmp_dst))

        try:
            subprocess.run(cmd, check=True)
            os.replace(tmp_dst, dst)
        except BaseException:
            tmp_dst.unlink(missing_ok=True)
            raise

        # Post-split verification
        probe = json.loads(
            subprocess.check_output(
                [
                    "ffprobe",
                    "-v",
                    "error",
                    "-select_streams",
                    "a:0",
                    "-show_entries",
                    "format=duration,start_time,size:stream=codec_name,sample_rate,channels",
                    "-of",
                    "json",
                    str(dst),
                ],
                text=True,
            )
        )
        fmt_info = probe["format"]
        st_info = probe["streams"][0]
        dur = float(fmt_info["duration"])
        start_time = float(fmt_info.get("start_time") or 0.0)
        size_bytes = int(fmt_info["size"])

        lead_rms = measure_window_rms_db(dst, 0.0, min(0.5, dur))
        onset_start = min(max(0.5, lead_in_sec * 0.8), max(0.0, dur - 0.5))
        onset_rms = measure_window_rms_db(dst, onset_start, min(2.5, max(0.1, dur - onset_start)))
        tail_rms = measure_window_rms_db(dst, max(0.0, dur - 1.0), min(1.0, dur))

        warnings: list[str] = []
        if abs(start_time) > 0.05:
            warnings.append(f"non-zero start_time ({start_time:.3f}s)")
        if lead_rms > -35.0:
            warnings.append(f"loud opening in [0..0.5s] ({lead_rms:.1f}dB); check if onset was clipped")
        if tail_rms > -35.0:
            warnings.append(f"loud ending in final 1.0s ({tail_rms:.1f}dB); check if reverb tail was clipped")

        verifications.append(
            TrackVerification(
                index=idx,
                path=str(dst),
                start_sec=round(start_s, 3),
                end_sec=round(end_s if end_s is not None else media.duration, 3),
                duration_sec=round(dur, 3),
                start_time_sec=round(start_time, 6),
                size_bytes=size_bytes,
                codec_name=str(st_info["codec_name"]),
                sample_rate=int(st_info["sample_rate"]),
                channels=int(st_info["channels"]),
                lead_rms_db=lead_rms,
                onset_rms_db=onset_rms,
                tail_rms_db=tail_rms,
                warnings=warnings,
            )
        )

    return verifications


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        description="Inspect inter-movement pauses and losslessly split a multi-movement classical audio file."
    )
    p.add_argument("-i", "--input", required=True, type=Path, help="Input continuous audio/video file")
    p.add_argument("-o", "--output-dir", type=Path, help="Destination directory for split tracks (omit with --inspect)")
    p.add_argument("--inspect", action="store_true", help="Inspect detected quiet gaps and suggested cuts without writing files")
    p.add_argument("--inspect-window", type=float, default=0.0, help="Print ASCII RMS envelope +/- N seconds around each candidate gap")
    p.add_argument("--splits", type=str, help="Comma-separated explicit cut timestamps (seconds or MM:SS, e.g. '819.5,1327.75,1716.0')")
    p.add_argument("--cue", type=Path, help="Standard CDDA .cue file with TRACK/INDEX 01 boundaries")
    p.add_argument("--count", type=int, help="Expected number of movements for auto-detection")
    p.add_argument("--approx-durations", type=str, help="Comma-separated approximate movement durations (e.g. '13:45,8:29,6:32,9:03')")
    p.add_argument("--names", type=str, help="Comma-separated output filename stems (e.g. 'mvt1_allegro,mvt2_andante,...')")
    p.add_argument("--titles", type=str, help="Comma-separated metadata title tags per movement")
    p.add_argument("--artist", type=str, help="Optional artist metadata tag")
    p.add_argument("--album", type=str, help="Optional album metadata tag")
    p.add_argument("--format", choices=["copy", "flac", "wav", "m4a"], default="copy", help="Output audio codec (default: copy)")
    p.add_argument("--threshold-db", type=float, default=None, help="Manual RMS silence threshold in dB (default: adaptive room-tone floor + 8 dB)")
    p.add_argument("--min-gap", type=float, default=DEFAULT_MIN_GAP_SEC, help="Minimum inter-movement quiet duration in seconds (default: 2.0)")
    p.add_argument("--max-blip", type=float, default=DEFAULT_MAX_BLIP_SEC, help="Merge short rustle/cough blips <= N seconds inside a gap (default: 0.5)")
    p.add_argument("--lead-in", type=float, default=DEFAULT_LEAD_IN_SEC, help="Target quiet lead-in before each next movement in seconds (default: 1.25)")
    p.add_argument("--min-tail", type=float, default=DEFAULT_MIN_TAIL_SEC, help="Minimum quiet tail preserved after previous movement in seconds (default: 1.0)")
    p.add_argument("--edge-margin", type=float, default=DEFAULT_EDGE_MARGIN_SEC, help="Ignore quiet spans within N seconds of start/end (default: 15.0)")
    p.add_argument("--json", action="store_true", help="Emit machine-readable JSON summary to stdout")
    p.add_argument("--log-level", default="INFO", choices=["DEBUG", "INFO", "WARNING", "ERROR"])
    return p


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    logger = setup_logging("split_movements", level=args.log_level)

    input_path: Path = args.input
    if not input_path.is_file():
        parser.error(f"Input file not found: {input_path}")

    if not args.inspect and args.output_dir is None:
        parser.error("Provide -o/--output-dir to write split files, or --inspect for dry-run analysis")

    boundary_modes = sum(bool(x) for x in [args.splits, args.cue, args.count is not None])
    if boundary_modes > 1:
        parser.error("Choose only one boundary mode: --splits, --cue, or --count")
    if not args.inspect and boundary_modes == 0:
        parser.error("Splitting requires one of --splits, --cue, or --count")

    approx_durs: Optional[list[float]] = None
    if args.approx_durations:
        approx_durs = [parse_timestamp(part) for part in args.approx_durations.split(",") if part.strip()]
        if args.count is None and not args.splits and not args.cue:
            args.count = len(approx_durs)

    with log_stage(logger, "probe media"):
        media = probe_media(input_path)
    logger.info(
        "Input: %s | %s (%s Hz, %dch, %.2fs / %s)",
        input_path,
        media.codec_name,
        media.sample_rate,
        media.channels,
        media.duration,
        format_timestamp(media.duration),
    )

    names: Optional[list[str]] = (
        [n.strip() for n in args.names.split(",") if n.strip()] if args.names else None
    )
    titles: Optional[list[str]] = (
        [t.strip() for t in args.titles.split(",") if t.strip()] if args.titles else None
    )

    times = np.array([], dtype=np.float64)
    rms_db = np.array([], dtype=np.float64)
    peak_db = np.array([], dtype=np.float64)
    used_threshold: Optional[float] = args.threshold_db
    all_gaps: list[QuietGap] = []
    selected_gaps: list[QuietGap] = []
    splits: list[float] = []

    if args.cue:
        cue_tracks = parse_cue_sheet(args.cue.read_text(encoding="utf-8", errors="replace"))
        splits = [t.start_sec for t in cue_tracks[1:]]
        if names is None:
            names = [f"mvt{i}_{sanitize_filename(t.title)}" for i, t in enumerate(cue_tracks, start=1)]
        if titles is None:
            titles = [t.title for t in cue_tracks]
    elif args.splits:
        splits = [parse_timestamp(s) for s in args.splits.split(",") if s.strip()]
    else:
        with log_stage(logger, "compute RMS envelope"):
            samples = decode_mono_pcm(input_path, ENVELOPE_SR)
            times, rms_db, peak_db = compute_envelope(samples, ENVELOPE_SR, DEFAULT_STEP_SEC)
        used_threshold, all_gaps = detect_quiet_gaps(
            times,
            rms_db,
            step_sec=DEFAULT_STEP_SEC,
            threshold_db=args.threshold_db,
            min_gap_sec=args.min_gap,
            max_blip_sec=args.max_blip,
            edge_margin_sec=args.edge_margin,
        )
        logger.info("Detected %d candidate quiet gaps (threshold=%.1f dB)", len(all_gaps), used_threshold)
        if args.count is not None:
            selected_gaps = select_movement_gaps(
                all_gaps,
                media.duration,
                args.count,
                approx_durations=approx_durs,
            )
            splits = [
                choose_cut_point(
                    g,
                    times,
                    rms_db,
                    lead_in_sec=args.lead_in,
                    min_tail_sec=args.min_tail,
                )
                for g in selected_gaps
            ]

    if args.inspect:
        payload: dict[str, Any] = {
            "input": str(input_path),
            "media": asdict(media),
            "threshold_db": used_threshold,
            "detected_gaps": [asdict(g) for g in all_gaps],
            "selected_gaps": [asdict(g) for g in selected_gaps],
            "suggested_splits_sec": splits,
            "suggested_splits_formatted": [format_timestamp(s) for s in splits],
        }
        if args.json:
            print(json.dumps(payload, indent=2, ensure_ascii=False))
        else:
            print(f"Input: {input_path} ({format_timestamp(media.duration)}, {media.codec_name} {media.sample_rate}Hz)")
            if used_threshold is not None:
                print(f"Silence threshold: {used_threshold:.1f} dB | Candidate gaps: {len(all_gaps)}")
            for i, g in enumerate(all_gaps, start=1):
                mark = " *" if g in selected_gaps else ""
                print(
                    f"  Gap {i:2d}: {g.start:8.2f}s .. {g.end:8.2f}s "
                    f"({format_timestamp(g.start)} .. {format_timestamp(g.end)}, dur={g.duration:.2f}s, "
                    f"min={g.min_rms_db:.1f}dB){mark}"
                )
            if splits:
                print("Suggested splits:", ", ".join(f"{s:.2f}s ({format_timestamp(s)})" for s in splits))
            if args.inspect_window > 0 and len(times) > 0:
                targets = selected_gaps if selected_gaps else all_gaps
                for i, g in enumerate(targets, start=1):
                    mid = 0.5 * (g.start + g.end)
                    print(f"\n--- RMS profile around Gap {i} ({format_timestamp(mid)}) ---")
                    for line in render_rms_window(times, rms_db, peak_db, mid, args.inspect_window):
                        print(line)
        return 0

    with log_stage(logger, "split and verify tracks"):
        verifications = split_audio_file(
            input_path,
            args.output_dir,
            splits,
            media,
            names=names,
            titles=titles,
            artist=args.artist,
            album=args.album,
            fmt=args.format,
            lead_in_sec=args.lead_in,
        )

    if args.json:
        print(
            json.dumps(
                {
                    "input": str(input_path),
                    "output_dir": str(args.output_dir),
                    "splits_sec": splits,
                    "tracks": [asdict(v) for v in verifications],
                },
                indent=2,
                ensure_ascii=False,
            )
        )
    else:
        for v in verifications:
            warn_str = f" | WARN: {'; '.join(v.warnings)}" if v.warnings else ""
            print(
                f"Track {v.index}: {v.path} | {format_timestamp(v.duration_sec)} "
                f"({v.start_sec:.2f}s..{v.end_sec:.2f}s) | start={v.start_time_sec:.3f}s | "
                f"RMS lead={v.lead_rms_db:.1f}dB onset={v.onset_rms_db:.1f}dB tail={v.tail_rms_db:.1f}dB{warn_str}"
            )
    return 0


if __name__ == "__main__":
    sys.exit(main())
