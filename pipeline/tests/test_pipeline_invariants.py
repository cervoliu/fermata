"""Musical & signal-physics invariant regression tests for the Python pipeline."""

from __future__ import annotations

import xml.etree.ElementTree as ET
from pathlib import Path

import numpy as np
import pytest
from music21 import note, stream, tie
from music21.meter.base import TimeSignature

from align_audio import (
    TICKS_PER_QUARTER,
    enforce_strict_monotonic_times,
    extract_symbolic_notes,
    parse_measure_grid,
)
from invariants import (
    InvariantError,
    assert_alignment_invariants,
    assert_bar_duration_conservation,
    assert_nonzero_audio_energy,
)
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
