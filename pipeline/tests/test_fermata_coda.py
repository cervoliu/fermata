from __future__ import annotations

import logging
import sys
from pathlib import Path

import numpy as np
import pytest
import soundfile as sf
from music21 import chord, expressions, stream
from music21.meter.base import TimeSignature

PIPELINE_DIR = Path(__file__).resolve().parents[1]
if str(PIPELINE_DIR) not in sys.path:
    sys.path.insert(0, str(PIPELINE_DIR))

from align_audio import (  # noqa: E402
    ScoreTimeMap,
    _classify_fermatas,
    align_recording,
    detect_musical_window,
    extract_fermata_events,
    highpass_for_sync,
    project_fermata_events,
    refine_terminal_fermata_coda,
)
from invariants import assert_alignment_invariants  # noqa: E402


def _null_logger() -> logging.Logger:
    log = logging.getLogger("test.fermata_coda")
    log.handlers.clear()
    log.addHandler(logging.NullHandler())
    return log


def test_detect_musical_window_trims_room_ambience_after_digital_silence_intro() -> None:
    sr = 22050
    dur_s = 16.0
    n = int(dur_s * sr)
    rng = np.random.default_rng(42)
    t = np.arange(n, dtype=np.float64) / float(sr)

    # First 2.0s: exact digital silence (-80 dB); 2.0..10.0s: forte 440Hz tone; 10.0..16.0s: -64 dB hall noise
    y = np.zeros(n, dtype=np.float64)
    i_start, i_end = int(2.0 * sr), int(10.0 * sr)
    y[i_start:i_end] = 0.25 * np.sin(2.0 * np.pi * 440.0 * t[i_start:i_end])
    # -64 dB broadband room ambience after music ends
    y[i_end:] = rng.normal(0.0, 0.25 * (10.0 ** (-64.0 / 20.0)), size=n - i_end)
    y_hp = highpass_for_sync(y.astype(np.float32), fs=sr)

    start_sec, end_sec, ev = detect_musical_window(y_hp, sr, [9], None, None, _null_logger())
    assert start_sec == pytest.approx(2.0, abs=0.2)
    assert end_sec < 11.0, f"Expected -64 dB room ambience to be trimmed, got end_sec={end_sec}"
    assert ev["tailSilenceSec"] > 4.5
    assert ev["tailFloorDb"] > ev["noiseFloorDb"]


def test_detect_musical_window_trims_two_second_confirmed_silence_and_preserves_morendo() -> None:
    sr = 22050
    # Case A: 2.1s of confirmed dead silence at the end -> trimmed before padding
    n_a = int(12.0 * sr)
    t_a = np.arange(n_a, dtype=np.float64) / float(sr)
    y_a = np.zeros(n_a, dtype=np.float64)
    y_a[int(1.0 * sr) : int(9.8 * sr)] = 0.2 * np.sin(2.0 * np.pi * 330.0 * t_a[int(1.0 * sr) : int(9.8 * sr)])
    _, end_a, ev_a = detect_musical_window(highpass_for_sync(y_a.astype(np.float32), fs=sr), sr, [4], None, None, _null_logger())
    assert end_a < 10.5
    assert ev_a["tailSilenceSec"] > 1.5

    # Case B: quiet ppp morendo sustained all the way to EOF -> NOT amputated
    n_b = int(12.0 * sr)
    t_b = np.arange(n_b, dtype=np.float64) / float(sr)
    y_b = np.zeros(n_b, dtype=np.float64)
    y_b[int(1.0 * sr) : int(5.0 * sr)] = 0.25 * np.sin(2.0 * np.pi * 440.0 * t_b[int(1.0 * sr) : int(5.0 * sr)])
    # -42 dB ppp sustain continuing cleanly to the end of the file
    y_b[int(5.0 * sr) :] = 0.002 * np.sin(2.0 * np.pi * 440.0 * t_b[int(5.0 * sr) :])
    _, end_b, _ = detect_musical_window(highpass_for_sync(y_b.astype(np.float32), fs=sr), sr, [9], None, None, _null_logger())
    assert end_b == pytest.approx(12.0, abs=0.05)


def test_extract_and_project_fermata_events_notes_rests_barlines_and_repeats(tmp_path: Path) -> None:
    xml = """<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">
  <part-list>
    <score-part id="P1"><part-name>Violin I</part-name></score-part>
    <score-part id="P2"><part-name>Cello</part-name></score-part>
  </part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>2</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>8</duration><type>whole</type></note>
    </measure>
    <measure number="2">
      <note><pitch><step>G</step><octave>4</octave></pitch><duration>8</duration><type>whole</type>
        <notations><fermata type="upright"/></notations>
      </note>
      <barline location="right"><fermata type="upright"/></barline>
    </measure>
    <measure number="3">
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>8</duration><type>whole</type>
        <notations><fermata type="upright"/></notations>
      </note>
    </measure>
  </part>
  <part id="P2">
    <measure number="1">
      <attributes><divisions>2</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <note><pitch><step>C</step><octave>3</octave></pitch><duration>8</duration><type>whole</type></note>
    </measure>
    <measure number="2">
      <note><pitch><step>G</step><octave>2</octave></pitch><duration>8</duration><type>whole</type>
        <notations><fermata type="upright"/></notations>
      </note>
    </measure>
    <measure number="3">
      <note><pitch><step>C</step><octave>3</octave></pitch><duration>4</duration><type>half</type></note>
      <note><rest/><duration>4</duration><type>half</type>
        <notations><fermata type="upright"/></notations>
      </note>
    </measure>
  </part>
</score-partwise>
"""
    score_path = tmp_path / "fermata_test.musicxml"
    score_path.write_text(xml, encoding="utf-8")

    # Full score: m.2 fermata [4, 8] (merged note + barline across 2 parts) and m.3 fermata [8, 12] (note + rest)
    ev = extract_fermata_events(score_path, total_ql=12.0)
    assert len(ev) == 2
    assert ev[0]["start_ql"] == pytest.approx(4.0)
    assert ev[0]["end_ql"] == pytest.approx(8.0)
    assert ev[0]["hasNote"] is True
    assert ev[0]["hasBarline"] is True
    assert ev[0]["partCount"] == 2

    assert ev[1]["start_ql"] == pytest.approx(8.0)
    assert ev[1]["end_ql"] == pytest.approx(12.0)
    assert ev[1]["hasNote"] is True
    assert ev[1]["hasRest"] is True
    assert ev[1]["partCount"] == 2

    # With trimmed_leadin_bars=1, measure 2 shifts to [0, 4] and measure 3 shifts to [4, 8]
    ev_trim = extract_fermata_events(score_path, total_ql=8.0, trimmed_leadin_bars=1)
    assert len(ev_trim) == 2
    assert ev_trim[0]["start_ql"] == pytest.approx(0.0)
    assert ev_trim[1]["start_ql"] == pytest.approx(4.0)

    # Project across a repeated segment [(1, 2), (1, 3)] -> m.2 fermata appears twice + m.3 once
    urtext_grid = [
        {"m": 1, "offsetQl": 0.0, "durQl": 4.0, "tick": 0},
        {"m": 2, "offsetQl": 4.0, "durQl": 4.0, "tick": 1920},
        {"m": 3, "offsetQl": 8.0, "durQl": 4.0, "tick": 3840},
    ]
    proj = project_fermata_events(urtext_grid, ev, [(1, 2), (1, 3)])
    assert len(proj) == 3
    assert [round(p["start_ql"], 3) for p in proj] == [4.0, 12.0, 16.0]


def test_score_time_map_roundtrip_and_overlap_handling() -> None:
    tmap = ScoreTimeMap(
        lead_rest_ql=1.0,
        total_ql=20.0,
        weighted_spans=[(4.0, 8.0, 2.0), (6.0, 10.0, 3.0), (16.0, 20.0, 4.5)],
    )
    # Expected synth length:
    # [1,4]=3*1=3, [4,6]=2*2=4, [6,10]=4*3=12, [10,16]=6*1=6, [16,20]=4*4.5=18 -> total 43.0
    assert tmap.total_synth_ql == pytest.approx(43.0)
    queries = np.linspace(1.0, 20.0, 77)
    warped = tmap.forward_array(queries)
    assert np.all(np.diff(warped) > 0.0)
    recovered = tmap.inverse_array(warped)
    assert np.allclose(recovered, queries, atol=1e-9)


def test_terminal_fermata_4_5x_same_harmony_coda_alignment(tmp_path: Path) -> None:
    """Regression test: >2.0x (4.5x) final fermata preceded by identical-harmony re-attack bars."""
    sr = 22050
    sc = stream.Score()
    p = stream.Part(id="P1")
    p.partName = "Strings"

    # 6 bars in 4/4:
    # m.1: F major, m.2: G major, m.3: D minor (distinct harmonic progression)
    # m.4: C major (beat 1), m.5: C major (beat 1 + beat 3 re-attack), m.6: C major with <fermata>
    bar_defs = [
        (1, [(0.0, 4.0, ["F3", "A3", "C4", "F4"], False)]),
        (2, [(0.0, 4.0, ["G3", "B3", "D4", "G4"], False)]),
        (3, [(0.0, 4.0, ["D3", "F3", "A3", "D4"], False)]),
        (4, [(0.0, 4.0, ["C3", "E3", "G3", "C4"], False)]),
        (5, [(0.0, 2.0, ["C3", "E3", "G3", "C4"], False), (2.0, 2.0, ["C3", "E3", "G3", "C4"], False)]),
        (6, [(0.0, 4.0, ["C3", "E3", "G3", "C4"], True)]),
    ]
    for m_num, events in bar_defs:
        m = stream.Measure(number=m_num)
        if m_num == 1:
            m.insert(0.0, TimeSignature("4/4"))
        for off, dur, pitches, has_fermata in events:
            ch = chord.Chord(pitches, quarterLength=dur)
            if has_fermata:
                ch.expressions.append(expressions.Fermata())
            m.insert(off, ch)
        p.append(m)
    sc.insert(0.0, p)

    score_path = tmp_path / "fermata_coda.musicxml"
    sc.write("musicxml", fp=str(score_path))

    # Synthesize audio:
    # 1.5s digital silence intro
    # m.1..m.4: 2.0s each (1.5 -> 9.5s)
    # m.5: ritardando 3.2s total (beat 1 at 9.5s for 1.5s, beat 3 at 11.0s for 1.7s, slight breath before m.6)
    # m.6 (fermata): 9.0s (4.5x nominal 2.0s bar!) from 12.7s -> 21.7s with a crescendo swell
    # 21.7s -> 27.0s: -62 dB post-music room ambience
    freqs = {
        "C3": 130.81, "D3": 146.83, "E3": 164.81, "F3": 174.61, "G3": 196.00,
        "A3": 220.00, "B3": 246.94, "C4": 261.63, "D4": 293.66, "E4": 329.63,
        "F4": 349.23, "G4": 392.00,
    }
    dur_s = 27.0
    n_samples = int(dur_s * sr)
    rng = np.random.default_rng(7)
    audio = np.zeros(n_samples, dtype=np.float64)

    def add_chord(t0: float, dur: float, pitches: list[str], amp: float = 0.20, swell: bool = False) -> None:
        i0, i1 = int(t0 * sr), int((t0 + dur) * sr)
        tt = np.arange(i1 - i0, dtype=np.float64) / float(sr)
        env = np.minimum(1.0, tt / 0.04) * np.minimum(1.0, np.maximum(0.0, (dur - tt) / 0.12))
        if swell:
            # Crescendo/decrescendo swell on the sustained fermata chord (like Brahms 3 m1)
            env *= 0.65 + 0.55 * np.sin(np.pi * np.clip(tt / dur, 0.0, 1.0))
        sig = np.zeros_like(tt)
        for pn in pitches:
            f = freqs[pn]
            sig += np.sin(2.0 * np.pi * f * tt) + 0.35 * np.sin(4.0 * np.pi * f * tt)
        audio[i0:i1] += (amp / len(pitches)) * env * sig

    add_chord(1.5, 1.92, ["F3", "A3", "C4", "F4"])
    add_chord(3.5, 1.92, ["G3", "B3", "D4", "G4"])
    add_chord(5.5, 1.92, ["D3", "F3", "A3", "D4"])
    add_chord(7.5, 1.90, ["C3", "E3", "G3", "C4"])
    add_chord(9.5, 1.42, ["C3", "E3", "G3", "C4"])
    add_chord(11.0, 1.55, ["C3", "E3", "G3", "C4"])
    add_chord(12.7, 9.0, ["C3", "E3", "G3", "C4"], amp=0.22, swell=True)
    # Post-music -62 dB hall room noise after 21.7s
    i_tail = int(21.7 * sr)
    audio[i_tail:] += rng.normal(0.0, 0.22 * (10.0 ** (-62.0 / 20.0)), size=n_samples - i_tail)

    audio_path = tmp_path / "fermata_coda.wav"
    sf.write(str(audio_path), audio.astype(np.float32), sr)
    out_path = tmp_path / "fermata_coda.json"

    res = align_recording(score_path=score_path, audio_path=audio_path, output_path=out_path)
    assert_alignment_invariants(res, expected_total_ticks=6 * 1920, min_m=1, max_m=6)

    # Trailing -62 dB hall noise must be excluded from alignWindowSec
    win = res["inputBinding"]["alignWindowSec"]
    assert win[1] < 23.0

    # Terminal fermata coda refinement must have fired with ~4.5x inferred stretch
    coda_ev = res["qa"].get("fermataCodaRefinement")
    assert isinstance(coda_ev, dict)
    assert coda_ev["fermataMeasure"] == 6
    assert coda_ev["inferredStretch"] >= 3.0

    bar_pts = {p["m"]: p["timeSec"] for p in res["points"] if abs(float(p["beat"]) - 1.0) < 1e-6}
    assert bar_pts[4] == pytest.approx(7.5, abs=0.35)
    assert bar_pts[5] == pytest.approx(9.5, abs=0.35)
    assert bar_pts[6] == pytest.approx(12.7, abs=0.35)


def test_refine_terminal_fermata_skips_rest_only_and_explicit_coda_anchors() -> None:
    grid = [
        {"m": i + 1, "offsetQl": float(i * 4), "durQl": 4.0, "tick": i * 1920}
        for i in range(5)
    ]
    att = [{"start_ql": float(i * 4), "dur_ql": 4.0, "pitch": 60} for i in range(5)]
    sym_ql = np.linspace(0.0, 20.0, 50)
    rec_sec = np.linspace(0.0, 20.0, 50)
    y_hp = np.zeros(22050 * 20, dtype=np.float32)

    # Rest-only terminal fermata -> must return None (no fabricated hard anchors)
    rest_only = [{"start_ql": 16.0, "end_ql": 20.0, "hasNote": False, "hasRest": True, "hasBarline": False, "partCount": 4}]
    assert (
        refine_terminal_fermata_coda(
            grid=grid, attack_rows=att, fermata_events=rest_only, total_ql=20.0,
            sym_frames_ql=sym_ql, rec_frames_sec=rec_sec, y_hp=y_hp, sr=22050,
            start_sec=0.0, end_sec=20.0,
        )
        is None
    )

    # Explicit user anchor inside coda -> must return None (respect user --anchors precedence)
    note_ferm = [{"start_ql": 16.0, "end_ql": 20.0, "hasNote": True, "hasRest": False, "hasBarline": False, "partCount": 4}]
    assert (
        refine_terminal_fermata_coda(
            grid=grid, attack_rows=att, fermata_events=note_ferm, total_ql=20.0,
            sym_frames_ql=sym_ql, rec_frames_sec=rec_sec, y_hp=y_hp, sr=22050,
            start_sec=0.0, end_sec=20.0,
            explicit_anchors_ql=[16.0],
        )
        is None
    )


@pytest.mark.parametrize("sustain_db", [-48.0, -55.0, -65.0])
def test_detect_musical_window_preserves_quiet_sustained_tonal_endings(sustain_db: float) -> None:
    """Digital-silence intro + quiet sustained tonal chord (-48/-55/-65 dB) to EOF must NOT be trimmed."""
    sr = 22050
    dur_s = 12.0
    n = int(dur_s * sr)
    t = np.arange(n, dtype=np.float64) / float(sr)
    y = np.zeros(n, dtype=np.float64)
    # 1s digital silence, 4s forte tone, then 7s quiet sustained tonal chord until EOF
    y[int(1.0 * sr) : int(5.0 * sr)] = 0.25 * np.sin(2.0 * np.pi * 440.0 * t[int(1.0 * sr) : int(5.0 * sr)])
    amp = 0.25 * (10.0 ** (sustain_db / 20.0))
    for f in (261.63, 329.63, 392.0):
        y[int(5.0 * sr) :] += (amp / 3.0) * np.sin(2.0 * np.pi * f * t[int(5.0 * sr) :])
    _, end_sec, _ = detect_musical_window(
        highpass_for_sync(y.astype(np.float32), fs=sr), sr, [9], None, None, _null_logger()
    )
    assert end_sec == pytest.approx(dur_s, abs=0.05)


def test_extract_fermata_handles_empty_measure_rest_overlap_namespaces_and_barline_ownership(tmp_path: Path) -> None:
    # Default XML namespace, empty measure 2, secondary <notations> block,
    # overlapping whole-measure rest fermata + beat-4 note fermata, and standalone right barline fermata
    xml = """<?xml version="1.0" encoding="UTF-8"?>
<score-partwise xmlns="http://www.musicxml.org/ns/musicxml" version="3.1">
  <part-list>
    <score-part id="P1"><part-name>Violin</part-name></score-part>
    <score-part id="P2"><part-name>Cello</part-name></score-part>
  </part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>2</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>8</duration><type>whole</type></note>
      <barline location="right"><fermata type="upright"/></barline>
    </measure>
    <measure number="2"/>
    <measure number="3">
      <note><pitch><step>G</step><octave>4</octave></pitch><duration>6</duration><type>half</type></note>
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>2</duration><type>quarter</type>
        <notations><tied type="stop"/></notations>
        <notations><fermata type="upright"/></notations>
      </note>
    </measure>
  </part>
  <part id="P2">
    <measure number="1">
      <attributes><divisions>2</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <note><pitch><step>C</step><octave>3</octave></pitch><duration>8</duration><type>whole</type></note>
    </measure>
    <measure number="2"/>
    <measure number="3">
      <note><rest/><duration>8</duration><type>whole</type>
        <notations><fermata type="upright"/></notations>
      </note>
    </measure>
  </part>
</score-partwise>
"""
    score_path = tmp_path / "edge_fermata.musicxml"
    score_path.write_text(xml, encoding="utf-8")

    ev = extract_fermata_events(score_path, total_ql=12.0)
    assert len(ev) == 2
    # Event 0: standalone barline fermata at end of m.1 (QL 4.0, measureIndex 0)
    assert ev[0]["hasBarline"] is True
    assert ev[0]["hasNote"] is False
    assert ev[0]["start_ql"] == pytest.approx(4.0)
    assert ev[0]["measureIndex"] == 0

    # Event 1: m.3 note fermata starts at beat 4 (QL 11.0, NOT pulled back to 8.0 by P2's whole rest!)
    assert ev[1]["hasNote"] is True
    assert ev[1]["hasRest"] is True
    assert ev[1]["start_ql"] == pytest.approx(11.0)
    assert ev[1]["end_ql"] == pytest.approx(12.0)

    # Adjacent segments [(1, 1), (2, 3)] must emit m.1's right-barline fermata ONCE (not twice!)
    urtext_grid = [
        {"m": 1, "offsetQl": 0.0, "durQl": 4.0, "tick": 0},
        {"m": 2, "offsetQl": 4.0, "durQl": 4.0, "tick": 1920},
        {"m": 3, "offsetQl": 8.0, "durQl": 4.0, "tick": 3840},
    ]
    proj = project_fermata_events(urtext_grid, ev, [(1, 1), (2, 3)])
    barline_proj = [p for p in proj if p["hasBarline"] and not p["hasNote"]]
    assert len(barline_proj) == 1
    assert barline_proj[0]["start_ql"] == pytest.approx(4.0)


def test_classify_fermatas_keeps_early_final_bar_fermata_as_interior() -> None:
    grid = [
        {"m": 1, "offsetQl": 0.0, "durQl": 4.0, "tick": 0},
        {"m": 2, "offsetQl": 4.0, "durQl": 4.0, "tick": 1920},
    ]
    # Final bar m.2 has a beat-1 fermata [4, 5] followed by ordinary attacks at beats 2..4
    att = [
        {"start_ql": 0.0, "dur_ql": 4.0, "pitch": 60},
        {"start_ql": 4.0, "dur_ql": 1.0, "pitch": 67},
        {"start_ql": 5.0, "dur_ql": 3.0, "pitch": 60},
    ]
    ferms = [{"start_ql": 4.0, "end_ql": 5.0, "hasNote": True, "hasRest": False, "hasBarline": False, "partCount": 1}]
    interior, terminal = _classify_fermatas(grid, att, ferms, total_ql=8.0)
    assert terminal is None
    assert len(interior) == 1
    assert interior[0][0] == pytest.approx(4.0)
    assert interior[0][1] == pytest.approx(5.0)
