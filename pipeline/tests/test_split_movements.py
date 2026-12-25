"""Unit and synthetic-audio integration tests for pipeline/split_movements.py."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

import numpy as np
import pytest

from split_movements import (
    QuietGap,
    choose_cut_point,
    compute_envelope,
    detect_quiet_gaps,
    estimate_adaptive_threshold_db,
    format_timestamp,
    main,
    parse_cue_sheet,
    parse_timestamp,
    sanitize_filename,
    select_movement_gaps,
    validate_split_points,
)


def test_parse_and_format_timestamp() -> None:
    assert parse_timestamp("819.50") == pytest.approx(819.5)
    assert parse_timestamp("13:39.5") == pytest.approx(819.5)
    assert parse_timestamp("1:02:15.25") == pytest.approx(3735.25)
    assert format_timestamp(819.5) == "13:39.50"
    assert format_timestamp(3735.25) == "1:02:15.25"

    for bad in ["", "-5", "12:60", "1:70:00", "1:2:3:4", "nan"]:
        with pytest.raises(ValueError):
            parse_timestamp(bad)


def test_sanitize_filename() -> None:
    assert sanitize_filename("I. Allegro con brio") == "i_allegro_con_brio"
    assert sanitize_filename("III. Poco allegretto (C minor)") == "iii_poco_allegretto_c_minor"
    assert sanitize_filename("   ") == "track"


def test_parse_cue_sheet() -> None:
    cue = """
PERFORMER "Berliner Philharmoniker"
TITLE "Brahms: Symphony No. 3"
FILE "sym3.flac" WAVE
  TRACK 01 AUDIO
    TITLE "I. Allegro con brio"
    INDEX 01 00:00:00
  TRACK 02 AUDIO
    TITLE "II. Andante"
    INDEX 00 13:37:00
    INDEX 01 13:39:37
  TRACK 03 AUDIO
    TITLE "III. Poco allegretto"
    INDEX 01 22:07:56
"""
    tracks = parse_cue_sheet(cue)
    assert len(tracks) == 3
    assert tracks[0].start_sec == pytest.approx(0.0)
    assert tracks[1].title == "II. Andante"
    assert tracks[1].start_sec == pytest.approx(13 * 60 + 39 + 37 / 75.0)
    assert tracks[2].start_sec == pytest.approx(22 * 60 + 7 + 56 / 75.0)


def test_validate_split_points() -> None:
    assert validate_split_points([10.0, 20.5], 30.0) == [10.0, 20.5]
    with pytest.raises(ValueError):
        validate_split_points([20.0, 10.0], 30.0)
    with pytest.raises(ValueError):
        validate_split_points([0.0, 10.0], 30.0)
    with pytest.raises(ValueError):
        validate_split_points([10.0, 30.0], 30.0)


def _make_synthetic_symphony_envelope(step: float = 0.25) -> tuple[np.ndarray, np.ndarray]:
    """Build a 180s envelope with 3 movements separated by 5s pauses (one with a 0.25s cough blip)."""
    n = int(180.0 / step)
    times = np.arange(n, dtype=np.float64) * step
    rms_db = np.full(n, -22.0, dtype=np.float64)

    # Leading digital silence + trailing silence (should be ignored by edge margin)
    rms_db[times < 1.5] = -120.0
    rms_db[times >= 177.0] = -68.0

    # Gap 1: 58.0..64.0s with a single 0.25s rustle blip at 61.0s
    rms_db[(times >= 58.0) & (times < 64.0)] = -66.0
    rms_db[int(61.0 / step)] = -46.0

    # Internal brief dramatic pause inside Mvt 2 (1.0s, below min_gap=2.0)
    rms_db[(times >= 90.0) & (times < 91.0)] = -62.0

    # Gap 2: 118.0..123.0s
    rms_db[(times >= 118.0) & (times < 123.0)] = -67.0
    return times, rms_db


def test_detect_quiet_gaps_merges_blips_and_ignores_edges() -> None:
    times, rms_db = _make_synthetic_symphony_envelope()
    thresh, gaps = detect_quiet_gaps(
        times,
        rms_db,
        step_sec=0.25,
        min_gap_sec=2.0,
        max_blip_sec=0.5,
        edge_margin_sec=10.0,
    )
    assert thresh == pytest.approx(estimate_adaptive_threshold_db(rms_db, edge_frames=40))
    assert len(gaps) == 2
    assert gaps[0].start == pytest.approx(58.0)
    assert gaps[0].end == pytest.approx(64.0)
    assert gaps[1].start == pytest.approx(118.0)
    assert gaps[1].end == pytest.approx(123.0)


def test_adaptive_threshold_rejects_long_pianissimo_passages() -> None:
    """In a 40-min symphony where pauses are <1% of duration, -48 dB pp passages must not trigger gaps."""
    step = 0.25
    n = int(2400.0 / step)
    times = np.arange(n, dtype=np.float64) * step
    rms_db = np.full(n, -24.0, dtype=np.float64)
    # Long 20-second pianissimo passages at -48 dB (3% of total duration!)
    rms_db[(times >= 300.0) & (times < 320.0)] = -48.0
    rms_db[(times >= 900.0) & (times < 930.0)] = -49.0
    rms_db[(times >= 1600.0) & (times < 1630.0)] = -47.5
    # Two true 5-second inter-movement room-tone pauses at -66 dB (~0.4% of total duration)
    rms_db[(times >= 800.0) & (times < 805.0)] = -66.0
    rms_db[(times >= 1500.0) & (times < 1505.0)] = -65.5

    thresh, gaps = detect_quiet_gaps(times, rms_db, step_sec=step)
    assert thresh <= -55.0
    assert len(gaps) == 2
    assert [g.start for g in gaps] == [pytest.approx(800.0), pytest.approx(1500.0)]


def test_choose_cut_point_respects_lead_in_and_tail() -> None:
    gap = QuietGap(start=813.5, end=820.75, duration=7.25, min_rms_db=-70.8, quietest_time=815.25)
    cut = choose_cut_point(gap, lead_in_sec=1.25, min_tail_sec=1.0)
    assert cut == pytest.approx(819.5)

    short_gap = QuietGap(start=100.0, end=101.5, duration=1.5, min_rms_db=-65.0, quietest_time=100.75)
    short_cut = choose_cut_point(short_gap, lead_in_sec=1.25, min_tail_sec=1.0)
    assert short_gap.start < short_cut < short_gap.end


def test_select_movement_gaps_guided_vs_unguided() -> None:
    gaps = [
        QuietGap(40.0, 42.5, 2.5, -60.0, 41.0),    # internal GP
        QuietGap(120.0, 126.0, 6.0, -68.0, 123.0), # Mvt 1 -> 2
        QuietGap(240.0, 245.5, 5.5, -67.0, 242.5), # Mvt 2 -> 3
    ]
    unguided = select_movement_gaps(gaps, total_duration=360.0, count=3)
    assert [g.start for g in unguided] == [120.0, 240.0]

    guided = select_movement_gaps(gaps, total_duration=360.0, count=3, approx_durations=[122.0, 120.0, 118.0])
    assert [g.start for g in guided] == [120.0, 240.0]


def test_compute_envelope_basic() -> None:
    sr = 8000
    t = np.arange(sr * 2, dtype=np.float32) / sr
    tone = 0.5 * np.sin(2.0 * np.pi * 440.0 * t)
    silence = np.zeros(sr * 2, dtype=np.float32)
    samples = np.concatenate([tone, silence])
    times, rms_db, peak_db = compute_envelope(samples, sample_rate=sr, step_sec=0.5)
    assert len(times) == 8
    assert rms_db[0] > -12.0
    assert peak_db[0] > -8.0
    assert rms_db[-1] == pytest.approx(-120.0)


def test_end_to_end_cli_inspect_and_split_wav(tmp_path: Path) -> None:
    """Generate a synthetic 2-movement WAV via ffmpeg and verify --inspect + auto-split."""
    src = tmp_path / "symphony.wav"
    # 1.5s silence + 20s 440Hz tone + 4s silence + 20s 523Hz tone + 1.5s silence = 47s
    filter_complex = (
        "aevalsrc=0:s=16000:d=1.5[s0];"
        "sine=frequency=440:sample_rate=16000:duration=20,volume=0.25[m1];"
        "aevalsrc=0:s=16000:d=4.0[g1];"
        "sine=frequency=523.25:sample_rate=16000:duration=20,volume=0.25[m2];"
        "aevalsrc=0:s=16000:d=1.5[s1];"
        "[s0][m1][g1][m2][s1]concat=n=5:v=0:a=1[out]"
    )
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-filter_complex", filter_complex, "-map", "[out]", str(src)],
        check=True,
    )

    out_dir = tmp_path / "tracks"
    rc = main(
        [
            "-i",
            str(src),
            "-o",
            str(out_dir),
            "--count",
            "2",
            "--edge-margin",
            "5",
            "--names",
            "mvt1_test,mvt2_test",
            "--json",
        ]
    )
    assert rc == 0
    mvt1 = out_dir / "mvt1_test.wav"
    mvt2 = out_dir / "mvt2_test.wav"
    assert mvt1.is_file()
    assert mvt2.is_file()

    # Also verify inspect --json runs cleanly and returns the gap around 21.5..25.5s
    proc = subprocess.run(
        [
            "uv",
            "run",
            "--frozen",
            "python",
            "split_movements.py",
            "-i",
            str(src),
            "--inspect",
            "--count",
            "2",
            "--edge-margin",
            "5",
            "--json",
        ],
        cwd=Path(__file__).resolve().parents[1],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        check=True,
    )
    report = json.loads(proc.stdout)
    assert len(report["selected_gaps"]) == 1
    assert 21.0 <= report["selected_gaps"][0]["start"] <= 22.0
    assert 25.0 <= report["selected_gaps"][0]["end"] <= 26.0
    assert 23.0 <= report["suggested_splits_sec"][0] <= 25.0

    # CJK movement names fall back to distinct mvt1/mvt2 stems instead of overwriting track.wav
    cjk_dir = tmp_path / "cjk_tracks"
    assert main(["-i", str(src), "-o", str(cjk_dir), "--splits", "23.5", "--names", "第一乐章,第二乐章"]) == 0
    assert (cjk_dir / "mvt1.wav").is_file()
    assert (cjk_dir / "mvt2.wav").is_file()

    # Reject duplicate output stems and in-place source self-overwrite
    with pytest.raises(ValueError, match="Duplicate output track"):
        main(["-i", str(src), "-o", str(tmp_path / "dup"), "--splits", "23.5", "--names", "same,SAME"])
    with pytest.raises(ValueError, match="collides with input"):
        main(["-i", str(src), "-o", str(tmp_path), "--splits", "23.5", "--names", "symphony,other"])

