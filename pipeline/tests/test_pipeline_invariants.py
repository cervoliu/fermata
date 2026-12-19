"""Musical & signal-physics invariant regression tests for the Python pipeline."""

from __future__ import annotations

import xml.etree.ElementTree as ET
from pathlib import Path

import numpy as np
import pytest
from music21 import chord, note, stream, tie
from music21.meter.base import TimeSignature

from align_audio import (
    TICKS_PER_QUARTER,
    _eval_pchip_tick_to_time,
    align_recording,
    audit_alignment,
    build_alignment_points,
    compute_audio_sync_features,
    compute_first_sounding_ql,
    enforce_strict_monotonic_times,
    extract_symbolic_notes,
    highpass_for_sync,
    parse_measure_grid,
    preprocess_audio_for_sync,
)
from invariants import (
    InvariantError,
    assert_alignment_invariants,
    assert_bar_duration_conservation,
    assert_nonzero_audio_energy,
)
from meter import compile_measure_grid
from reduce_study_score import classify_part, parse_key_timeline


def test_pickup_study_score_grid_and_explicit_tuplets(tmp_path: Path) -> None:
    xml = """<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">
  <part-list>
    <score-part id="P1"><part-name>Violin I</part-name></score-part>
  </part-list>
  <part id="P1">
    <measure number="0" implicit="yes">
      <attributes>
        <divisions>6</divisions>
        <key><fifths>-4</fifths></key>
        <time><beats>3</beats><beat-type>8</beat-type></time>
        <clef><sign>G</sign><line>2</line></clef>
      </attributes>
      <note><pitch><step>E</step><alter>-1</alter><octave>4</octave></pitch><duration>3</duration><type>eighth</type></note>
    </measure>
    <measure number="1">
      <note><pitch><step>A</step><alter>-1</alter><octave>4</octave></pitch><duration>9</duration><type>quarter</type><dot/></note>
    </measure>
    <measure number="2">
      <note><pitch><step>G</step><alter>1</alter><octave>4</octave></pitch><duration>1</duration><type>16th</type><time-modification><actual-notes>3</actual-notes><normal-notes>2</normal-notes></time-modification><notations><tuplet type="start"/></notations></note>
      <note><pitch><step>A</step><alter>1</alter><octave>4</octave></pitch><duration>1</duration><type>16th</type><time-modification><actual-notes>3</actual-notes><normal-notes>2</normal-notes></time-modification></note>
      <note><pitch><step>B</step><octave>4</octave></pitch><duration>1</duration><type>16th</type><time-modification><actual-notes>3</actual-notes><normal-notes>2</normal-notes></time-modification><notations><tuplet type="stop"/></notations></note>
      <note><pitch><step>G</step><alter>1</alter><octave>4</octave></pitch><duration>1</duration><type>16th</type><time-modification><actual-notes>3</actual-notes><normal-notes>2</normal-notes></time-modification><notations><tuplet type="start"/></notations></note>
      <note><pitch><step>A</step><alter>1</alter><octave>4</octave></pitch><duration>1</duration><type>16th</type><time-modification><actual-notes>3</actual-notes><normal-notes>2</normal-notes></time-modification></note>
      <note><pitch><step>B</step><octave>4</octave></pitch><duration>1</duration><type>16th</type><time-modification><actual-notes>3</actual-notes><normal-notes>2</normal-notes></time-modification><notations><tuplet type="stop"/></notations></note>
      <note><pitch><step>G</step><alter>1</alter><octave>4</octave></pitch><duration>1</duration><type>16th</type><time-modification><actual-notes>3</actual-notes><normal-notes>2</normal-notes></time-modification><notations><tuplet type="start"/></notations></note>
      <note><pitch><step>A</step><alter>1</alter><octave>4</octave></pitch><duration>1</duration><type>16th</type><time-modification><actual-notes>3</actual-notes><normal-notes>2</normal-notes></time-modification></note>
      <note><pitch><step>B</step><octave>4</octave></pitch><duration>1</duration><type>16th</type><time-modification><actual-notes>3</actual-notes><normal-notes>2</normal-notes></time-modification><notations><tuplet type="stop"/></notations></note>
    </measure>
  </part>
</score-partwise>
"""
    xml_path = tmp_path / "pickup_tuplet.musicxml"
    xml_path.write_text(xml, encoding="utf-8")

    grid, total_ql, total_ticks = parse_measure_grid(xml_path)
    assert len(grid) == 3
    assert grid[0]["m"] == 0
    assert grid[0]["tick"] == 0
    assert grid[1]["m"] == 1
    assert grid[1]["tick"] == 240
    assert grid[2]["m"] == 2
    assert grid[2]["tick"] == 960
    assert total_ql == pytest.approx(3.5)
    assert total_ticks == 1680

    root = ET.parse(xml_path).getroot()
    m2 = root.find("./part[@id='P1']/measure[@number='2']")
    assert m2 is not None
    assert len(m2.findall(".//notations/tuplet[@type='start']")) == 3
    assert len(m2.findall(".//notations/tuplet[@type='stop']")) == 3


@pytest.mark.parametrize(
    ("name", "expected"),
    [
        ("Bass Clarinet", "woodwinds"),
        ("Bass Trombone", "brass"),
        ("Bass Drum", "percussion"),
        ("Contrabass", "strings_low"),
        ("Double Bass", "strings_low"),
        ("Bratsche", "strings_low"),
        ("Fagott", "woodwinds"),
        ("Pauken", "percussion"),
        ("Geige I", "strings_high"),
        ("Soprano Solo", "vocal"),
    ],
)
def test_compound_and_multilingual_family_classification(name: str, expected: str) -> None:
    p = stream.Part()
    p.partName = name
    assert classify_part(p) == expected


def test_parse_key_timeline() -> None:
    tl = parse_key_timeline("0:-4, 39:5, 86:-4, 133:5, 210:-4")
    assert tl == [(0, -4), (39, 5), (86, -4), (133, 5), (210, -4)]


def test_single_voice_cross_bar_tie_merges_into_one_attack(tmp_path: Path) -> None:
    sc = stream.Score()
    p = stream.Part(id="P1")
    p.partName = "Violin I"
    m1 = stream.Measure(number=1)
    m1.insert(0.0, TimeSignature("3/8"))
    n1 = note.Note("A4", quarterLength=1.5)
    n1.tie = tie.Tie("start")
    m1.insert(0.0, n1)
    m2 = stream.Measure(number=2)
    n2 = note.Note("A4", quarterLength=1.5)
    n2.tie = tie.Tie("stop")
    m2.insert(0.0, n2)
    p.append([m1, m2])
    sc.insert(0.0, p)

    xml_path = tmp_path / "tie_test.musicxml"
    sc.write("musicxml", fp=str(xml_path))

    grid, total_ql, total_ticks = parse_measure_grid(xml_path)
    assert len(grid) == 2
    assert total_ticks == int(round(3.0 * TICKS_PER_QUARTER))

    occ, att = extract_symbolic_notes(xml_path, total_ql=total_ql)
    assert len(occ) == 1
    assert len(att) == 1
    assert occ[0]["dur_ql"] == pytest.approx(3.0)


def test_runtime_signal_and_alignment_invariants_fail_fast() -> None:
    with pytest.raises(InvariantError):
        assert_nonzero_audio_energy(np.zeros(4410, dtype=np.float32), label="silent")
    with pytest.raises(InvariantError):
        assert_nonzero_audio_energy(np.array([0.1, np.nan, 0.2], dtype=np.float32), label="nan")

    # Bar-duration conservation catches drift
    assert_bar_duration_conservation([[0.5, 1.5], [0.5, 1.5]], [0.5, 1.5])
    with pytest.raises(InvariantError):
        assert_bar_duration_conservation([[0.5, 1.75]], [0.5, 1.5])

    # Strict monotonicity clamping & alignment schema enforcement
    pts = [
        {"tick": 0, "m": 0, "beat": 1, "timeSec": 0.0},
        {"tick": 240, "m": 1, "beat": 1, "timeSec": 0.0},
        {"tick": 960, "m": 2, "beat": 1, "timeSec": 10.0},
    ]
    enforce_strict_monotonic_times(pts, 10.0)
    assert pts[0]["timeSec"] < pts[1]["timeSec"] < pts[2]["timeSec"]

    payload = {
        "schemaVersion": 2,
        "recordingId": "test-rec",
        "label": "Test",
        "durationSec": 10.0,
        "points": pts,
    }
    assert_alignment_invariants(payload, expected_total_ticks=960)

    # Missing beat violates JSON Schema
    bad_payload = {
        "schemaVersion": 2,
        "recordingId": "bad",
        "label": "Bad",
        "durationSec": 10.0,
        "points": [
            {"tick": 0, "m": 0, "timeSec": 0.0},
            {"tick": 960, "m": 2, "timeSec": 10.0},
        ],
    }
    with pytest.raises(InvariantError):
        assert_alignment_invariants(bad_payload)


def test_leading_rest_onset_anchoring_unclamped_and_clamped(tmp_path: Path) -> None:
    import soundfile as sf

    # 1) Unclamped case (Beethoven 5 I style: 2/4, eighth rest on beat 1 -> first_sounding_ql = 0.5)
    meter_2_4 = compile_measure_grid({"numerator": 2, "denominator": 4, "totalMeasures": 4})
    grid_2_4 = [
        {"m": i + 1, "pass": 1, "offsetQl": float(i * 2), "durQl": 2.0, "tick": i * 960}
        for i in range(4)
    ]
    # 0.60 s/ql (100 BPM), first sounding onset (ql=0.5) at t=0.80s -> m.1 beat 1 should extrapolate to 0.50s
    sym_ql = np.array([0.5, 2.0, 4.0, 6.0, 8.0], dtype=float)
    rec_sec = np.array([0.80, 1.70, 2.90, 4.10, 5.30], dtype=float)
    pts_unclamped, ev_unclamped = build_alignment_points(
        grid=grid_2_4,
        total_ql=8.0,
        total_ticks=3840,
        sym_frames_ql=sym_ql,
        rec_frames_sec=rec_sec,
        is_identity_segments=True,
        meter_grid=meter_2_4,
        first_sounding_ql=0.5,
    )
    assert ev_unclamped["firstSoundingTick"] == 240
    assert ev_unclamped["leadRestClampedToZero"] is False
    assert ev_unclamped["leadRestBackfilledSec"] == pytest.approx(0.50, abs=1e-3)
    assert len(pts_unclamped) == 5  # 4 barlines + End (no sub-bar clamp point needed)
    assert pts_unclamped[0]["timeSec"] == pytest.approx(0.50, abs=1e-3)
    assert pts_unclamped[1]["timeSec"] == pytest.approx(1.70, abs=1e-3)

    # 2) Clamped case (Mahler 9 IV style: 4/4, quarter rest on beat 1 -> first_sounding_ql = 1.0)
    meter_4_4 = compile_measure_grid({"numerator": 4, "denominator": 4, "totalMeasures": 4})
    grid_4_4 = [
        {"m": i + 1, "pass": 1, "offsetQl": float(i * 4), "durQl": 4.0, "tick": i * 1920}
        for i in range(4)
    ]
    # 3.10 s/ql (~19.4 BPM), first sounding onset (ql=1.0) at t=1.50s -> raw m.1 beat 1 is -1.60s -> clamped to 0.0s
    sym_ql_m9 = np.array([1.0, 4.0, 8.0, 12.0, 16.0], dtype=float)
    rec_sec_m9 = np.array([1.50, 10.80, 23.20, 35.60, 48.00], dtype=float)
    pts_clamped, ev_clamped = build_alignment_points(
        grid=grid_4_4,
        total_ql=16.0,
        total_ticks=7680,
        sym_frames_ql=sym_ql_m9,
        rec_frames_sec=rec_sec_m9,
        is_identity_segments=True,
        meter_grid=meter_4_4,
        first_sounding_ql=1.0,
    )
    assert ev_clamped["firstSoundingTick"] == 480
    assert ev_clamped["leadRestClampedToZero"] is True
    assert ev_clamped["leadRestBackfilledSec"] == pytest.approx(0.0, abs=1e-3)
    # Must contain m.1 beat 1 (0.0s), explicit m.1 beat 2 onset (1.50s), then m.2..End
    assert pts_clamped[0]["tick"] == 0 and pts_clamped[0]["timeSec"] == pytest.approx(0.0)
    assert pts_clamped[1]["tick"] == 480 and pts_clamped[1]["beat"] == 2 and pts_clamped[1]["timeSec"] == pytest.approx(1.50)
    assert pts_clamped[2]["tick"] == 1920 and pts_clamped[2]["timeSec"] == pytest.approx(10.80)

    enforce_strict_monotonic_times(pts_clamped, 52.0)
    sr = 22050
    t_axis = np.arange(int(52.0 * sr), dtype=np.float32) / float(sr)
    y_test = np.where(
        (t_axis >= 1.5) & (t_axis <= 48.0),
        0.2 * np.sin(2.0 * np.pi * 440.0 * t_axis),
        1e-4 * np.sin(2.0 * np.pi * 60.0 * t_axis),
    ).astype(np.float32)
    qa = audit_alignment(pts_clamped, total_ticks=7680, duration_sec=52.0, y_full=y_test, sr=sr)
    assert qa["totalMeasures"] == 4
    assert qa["anomalyCount"] == 0
    assert qa["silenceBarCount"] == 0

    payload = {
        "schemaVersion": 2,
        "recordingId": "m9-clamped",
        "label": "Test Clamped Leading Rest",
        "durationSec": 50.0,
        "points": pts_clamped,
    }
    assert_alignment_invariants(payload, expected_total_ticks=7680, min_m=1, max_m=4)

    # 3) End-to-end align_recording on a 4-bar 4/4 score with beat-1 quarter rest in m.1
    sc = stream.Score()
    p = stream.Part(id="P1")
    p.partName = "Violin I"
    pitches_by_bar = [
        [(1.0, "G#4", 3.0)],  # m.1: beat 1 rest, beat 2..4 G#4
        [(0.0, "B4", 2.0), (2.0, "A4", 2.0)],
        [(0.0, "F#4", 2.0), (2.0, "E4", 2.0)],
        [(0.0, "C#4", 4.0)],
    ]
    for idx, items in enumerate(pitches_by_bar, start=1):
        m = stream.Measure(number=idx)
        if idx == 1:
            m.insert(0.0, TimeSignature("4/4"))
            m.insert(0.0, note.Rest(quarterLength=1.0))
        for off, pname, ql in items:
            m.insert(off, note.Note(pname, quarterLength=ql))
        p.append(m)
    sc.insert(0.0, p)

    score_path = tmp_path / "leading_rest.musicxml"
    sc.write("musicxml", fp=str(score_path))
    _, total_ql, _ = parse_measure_grid(score_path)
    _, att = extract_symbolic_notes(score_path, total_ql=total_ql)
    assert compute_first_sounding_ql(att) == pytest.approx(1.0)

    # Synthesize 18s WAV at 60 BPM (1.0 s/ql): beat 1 rest at 1.0..2.0s, G#4 enters at t=2.0s, m.2 at t=5.0s
    dur_s = 18.0
    n_samples = int(dur_s * sr)
    audio = np.zeros(n_samples, dtype=np.float32)
    synth_events = [
        (2.0, 5.0, 415.30),   # m.1 beat 2..4 G#4
        (5.0, 7.0, 493.88),   # m.2 beat 1..2 B4
        (7.0, 9.0, 440.00),   # m.2 beat 3..4 A4
        (9.0, 11.0, 369.99),  # m.3 beat 1..2 F#4
        (11.0, 13.0, 329.63), # m.3 beat 3..4 E4
        (13.0, 17.0, 277.18), # m.4 beat 1..4 C#4
    ]
    for s0, s1, freq in synth_events:
        i0, i1 = int(s0 * sr), int(s1 * sr)
        tt = np.arange(i1 - i0, dtype=np.float32) / float(sr)
        env = np.minimum(1.0, tt / 0.03) * np.minimum(1.0, (s1 - s0 - tt) / 0.03)
        audio[i0:i1] += (0.3 * env * (np.sin(2 * np.pi * freq * tt) + 0.4 * np.sin(4 * np.pi * freq * tt))).astype(np.float32)

    audio_path = tmp_path / "leading_rest.wav"
    sf.write(str(audio_path), audio, sr)
    out_path = tmp_path / "leading_rest.json"

    res = align_recording(score_path=score_path, audio_path=audio_path, output_path=out_path)
    ev = res["inputBinding"]["leadTrimEvidence"]
    assert ev["firstSoundingTick"] == 480
    assert ev["startSec"] == pytest.approx(2.0, abs=0.25)
    # m.1 beat 1 must be backfilled near 1.0s (NOT anchored to the 2.0s first sounding onset!)
    assert res["points"][0]["m"] == 1
    assert res["points"][0]["timeSec"] == pytest.approx(1.0, abs=0.35)
    bar2_pt = next(p for p in res["points"] if p["m"] == 2 and abs(float(p["beat"]) - 1.0) < 1e-6)
    assert bar2_pt["timeSec"] == pytest.approx(5.0, abs=0.35)


def test_adaptive_subbar_curvature_sampling_on_rubato_and_linear_bars() -> None:
    meter_4_4 = compile_measure_grid({"numerator": 4, "denominator": 4, "totalMeasures": 4})
    grid = [
        {"m": 1, "pass": 1, "offsetQl": 0.0, "durQl": 4.0, "tick": 0},
        {"m": 2, "pass": 1, "offsetQl": 4.0, "durQl": 4.0, "tick": 1920},
        {"m": 3, "pass": 1, "offsetQl": 8.0, "durQl": 4.0, "tick": 3840},
        {"m": 4, "pass": 1, "offsetQl": 12.0, "durQl": 4.0, "tick": 5760},
    ]
    # Bar 1: heavy rubato (Mahler 9 IV m.1 style: leading rest, slow sustain, wide 32nd grupetto)
    # Bar 2: heavy ritardando into m.3 (tests cross-barline PCHIP tangent bleed into m.3)
    # Bar 3 & Bar 4: steady 20 BPM linear tempo (Bar 4 flanked by steady tempo must emit ZERO sub-bar points)
    sym_ql = np.array([1.0, 1.75, 3.5, 3.625, 3.75, 3.875, 4.0, 6.5, 7.0, 7.5, 8.0, 10.0, 12.0, 14.0, 16.0], dtype=float)
    rec_sec = np.array([1.58, 3.44, 7.99, 8.73, 9.25, 9.94, 10.87, 17.55, 19.88, 22.90, 28.50, 34.50, 40.50, 46.50, 52.50], dtype=float)
    attack_ticks = [int(round(q * TICKS_PER_QUARTER)) for q in sym_ql[:-1]]

    pts, ev = build_alignment_points(
        grid=grid,
        total_ql=16.0,
        total_ticks=7680,
        sym_frames_ql=sym_ql,
        rec_frames_sec=rec_sec,
        is_identity_segments=True,
        meter_grid=meter_4_4,
        first_sounding_ql=1.0,
        attack_ticks=attack_ticks,
        subbar_epsilon_sec=0.10,
        max_duration_sec=56.0,
    )

    assert ev["subbarPointCount"] > 0
    # Bar 4 (steady linear bar flanked by steady tempo) must stay compact with zero sub-bar points
    bar4_sub = [p for p in pts if p["m"] == 4 and float(p["beat"]) > 1.0]
    assert bar4_sub == []

    # Bar 1 & Bar 2 must retain intra-bar curvature points so browser PCHIP tracks EVERY attack <= 100ms
    bar1_sub = [p for p in pts if p["m"] == 1 and float(p["beat"]) > 1.0]
    bar2_sub = [p for p in pts if p["m"] == 2 and float(p["beat"]) > 1.0]
    assert len(bar1_sub) >= 2
    assert len(bar2_sub) >= 1

    knot_ticks = [int(p["tick"]) for p in pts]
    knot_times = [float(p["timeSec"]) for p in pts]
    for ql, gt_t in zip(sym_ql, rec_sec, strict=True):
        tk = int(round(ql * TICKS_PER_QUARTER))
        pred_t = _eval_pchip_tick_to_time(knot_ticks, knot_times, tk)
        assert abs(pred_t - gt_t) <= 0.11, f"tick={tk}: PCHIP pred={pred_t:.3f}s vs gt={gt_t:.3f}s"

    payload = {
        "schemaVersion": 2,
        "recordingId": "rubato-subbar",
        "label": "Rubato Sub-bar Test",
        "durationSec": 56.0,
        "points": pts,
    }
    assert_alignment_invariants(payload, expected_total_ticks=7680, min_m=1, max_m=4)

    # Verify audit_alignment ignores optional sub-bar points when lead_rest_clamped=False
    sr = 22050
    t_axis = np.arange(int(45.0 * sr), dtype=np.float32) / float(sr)
    y_sig = (0.15 * np.sin(2.0 * np.pi * 440.0 * t_axis)).astype(np.float32)
    pts_no_lead = [
        {"tick": 0, "m": 1, "beat": 1, "timeSec": 0.0},
        {"tick": 960, "m": 1, "beat": 3, "timeSec": 5.0},
        {"tick": 1920, "m": 2, "beat": 1, "timeSec": 10.0},
        {"tick": 3840, "m": 3, "beat": 1, "timeSec": 20.0},
    ]
    qa = audit_alignment(
        pts_no_lead,
        total_ticks=3840,
        duration_sec=45.0,
        y_full=y_sig,
        sr=sr,
        lead_rest_clamped=False,
        first_sounding_tick=0,
    )
    assert qa["totalMeasures"] == 2
    assert qa["subbarPointCount"] == 1
    assert qa["anomalyCount"] == 0


def test_hpf_and_agc_preserve_ppp_coda_chroma_and_alignment(tmp_path: Path) -> None:
    import soundfile as sf

    sr = 22050
    # 6-bar 4/4 score: bars 1-2 forte, bars 3-6 extreme ppp (-56 dB) with distinct harmonic progression
    sc = stream.Score()
    p = stream.Part(id="P1")
    p.partName = "Strings"
    bar_chords = [
        (1, ["C4", "E4", "G4"]),
        (2, ["F4", "A4", "C5"]),
        (3, ["G4", "B4", "D5"]),
        (4, ["E4", "G4", "B4"]),
        (5, ["A4", "C5", "E5"]),
        (6, ["D4", "F#4", "A4"]),
    ]
    for m_num, pitches in bar_chords:
        m = stream.Measure(number=m_num)
        if m_num == 1:
            m.insert(0.0, TimeSignature("4/4"))
        m.insert(0.0, chord.Chord(pitches, quarterLength=4.0))
        p.append(m)
    sc.insert(0.0, p)

    score_path = tmp_path / "ppp_coda.musicxml"
    sc.write("musicxml", fp=str(score_path))

    # Synthesize 24s audio: 1.5s pre-roll, 2.5s/bar (15.0s music ending at 16.5s), then 7.5s <40Hz HVAC rumble
    dur_s = 24.0
    t_axis = np.arange(int(dur_s * sr), dtype=np.float64) / float(sr)
    # Continuous 30 Hz concert hall HVAC rumble at -32 dB (far louder than -55 dB ppp strings before HPF!)
    audio = 0.008 * np.sin(2.0 * np.pi * 30.0 * t_axis)
    freqs_map = {
        "C4": 261.63, "D4": 293.66, "E4": 329.63, "F4": 349.23, "F#4": 369.99,
        "G4": 392.00, "A4": 440.00, "B4": 493.88, "C5": 523.25, "D5": 587.33, "E5": 659.25,
    }
    bar_sec = 2.5
    music_start = 1.5
    for idx, (_m_num, pitches) in enumerate(bar_chords):
        s0 = music_start + idx * bar_sec
        s1 = s0 + bar_sec
        i0, i1 = int(s0 * sr), int(s1 * sr)
        tt = np.arange(i1 - i0, dtype=np.float64) / float(sr)
        env = np.minimum(1.0, tt / 0.05) * np.minimum(1.0, (bar_sec - tt) / 0.05)
        # Bars 1-2 loud (amp 0.25), bars 3-6 extreme ppp (amp 0.00045 ≈ -55 dB below bars 1-2)
        amp = 0.25 if idx < 2 else 0.00045
        for pname in pitches:
            f = freqs_map[pname]
            audio[i0:i1] += amp * env * (np.sin(2.0 * np.pi * f * tt) + 0.35 * np.sin(4.0 * np.pi * f * tt))

    y = audio.astype(np.float32)

    # 1) Verify 55 Hz HPF strips the 35 Hz rumble by > 14 dB in the post-music silence tail
    y_hp = highpass_for_sync(y, fs=sr)
    tail_raw_rms = float(np.sqrt(np.mean(y[int(18 * sr) :] ** 2)))
    tail_hp_rms = float(np.sqrt(np.mean(y_hp[int(18 * sr) :] ** 2)))
    assert tail_hp_rms < tail_raw_rms * 0.2

    # 2) Verify HPF+AGC recovers quantized SyncToolbox chroma in the -55 dB ppp tail
    y_win = y[int(1.5 * sr) : int(16.5 * sr)]
    y_sync, tuning, agc_ev = preprocess_audio_for_sync(y_win, fs=sr)
    assert abs(tuning) <= 5
    assert agc_ev["highpassHz"] == pytest.approx(55.0)
    rec_c, _rec_d, _ = compute_audio_sync_features(y_win, fs=sr)
    ppp_frames = rec_c[:, int(6.0 * 50) : int(14.5 * 50)]
    assert float(np.mean(np.sum(ppp_frames, axis=0) > 0.0)) > 0.90

    # 3) End-to-end align_recording aligns both loud and -55 dB ppp bars and trims 35 Hz post-music rumble
    audio_path = tmp_path / "ppp_coda.wav"
    sf.write(str(audio_path), y, sr)
    out_path = tmp_path / "ppp_coda.json"
    res = align_recording(score_path=score_path, audio_path=audio_path, output_path=out_path)

    win = res["inputBinding"]["alignWindowSec"]
    assert win[0] == pytest.approx(1.5, abs=0.25)
    assert win[1] < 18.0  # Must reject the 7.5s of 35 Hz HVAC rumble after 16.5s!
    assert res["qa"]["longWaitBarCount"] == 0
    assert res["qa"]["silenceBarCount"] == 0
    bar_pts = {p["m"]: p["timeSec"] for p in res["points"] if abs(float(p["beat"]) - 1.0) < 1e-6}
    for m_num in range(1, 7):
        expected_t = music_start + (m_num - 1) * bar_sec
        assert bar_pts[m_num] == pytest.approx(expected_t, abs=0.45), f"m.{m_num} drifted: {bar_pts[m_num]} vs {expected_t}"


