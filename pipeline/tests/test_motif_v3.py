"""Tests for Motif Schema v3, score_events, motif_matcher, and strict xcheck_cards gates."""

from __future__ import annotations

from fractions import Fraction
import json
from pathlib import Path
from unittest.mock import patch

import pytest

import inspect_score_facts as cli

from meter import compile_measure_grid, extract_meter_spec_from_musicxml
from motif_matcher import match_motif_across_score
from score_events import (
    build_logical_attacks,
    extract_score_events,
    resolve_score_anchor,
    slice_attacks_in_span,
)
from score_roster import derive_semantic_target, extract_score_roster
from xcheck_cards import check_movement, classify_part, parse_musicxml_root


def _build_polyphonic_movement(tmp_path: Path) -> tuple[Path, str]:
    """Create a 6-bar 3/8 movement with pickup m.0, octave doubling, multi-voice staff, and an accompaniment staff."""
    work_dir = tmp_path / "poly-work"
    mvt_dir = work_dir / "movements" / "m1"
    (mvt_dir / "score").mkdir(parents=True)
    (mvt_dir / "guide").mkdir(parents=True)
    (mvt_dir / "alignments").mkdir(parents=True)

    # P1: Violin 1 (octave-doubled chord reprise in m.3 beat 3 .. m.6 beat 1)
    # P2: Violoncello (prototype in m.0:1 .. m.3:1, reprise in m.3:3 .. m.6:1, plus voice 2 drone)
    # P3: Flute 1 (rests in m.0..2, accompaniment figure in m.4..5 only — silent at m.3:3!)
    xml = """<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">
  <part-list>
    <score-part id="P1"><part-name>Violin 1</part-name></score-part>
    <score-part id="P2"><part-name>Violoncello</part-name></score-part>
    <score-part id="P3"><part-name>Flute 1</part-name></score-part>
  </part-list>
  <part id="P1">
    <measure number="0" implicit="yes">
      <attributes><divisions>4</divisions><time><beats>3</beats><beat-type>8</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>
      <note><rest/><duration>2</duration><voice>1</voice><type>eighth</type></note>
    </measure>
    <measure number="1"><note><rest/><duration>6</duration><voice>1</voice></note></measure>
    <measure number="2"><note><rest/><duration>6</duration><voice>1</voice></note></measure>
    <measure number="3">
      <note><rest/><duration>4</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>1</duration><voice>1</voice><type>16th</type></note>
      <note><chord/><pitch><step>C</step><octave>6</octave></pitch><duration>1</duration><voice>1</voice><type>16th</type></note>
      <note><pitch><step>D</step><octave>5</octave></pitch><duration>1</duration><voice>1</voice><type>16th</type></note>
      <note><chord/><pitch><step>D</step><octave>6</octave></pitch><duration>1</duration><voice>1</voice><type>16th</type></note>
    </measure>
    <measure number="4">
      <note><pitch><step>E</step><alter>-1</alter><octave>5</octave></pitch><duration>6</duration><voice>1</voice><type>quarter</type><dot/></note>
      <note><chord/><pitch><step>E</step><alter>-1</alter><octave>6</octave></pitch><duration>6</duration><voice>1</voice><type>quarter</type><dot/></note>
    </measure>
    <measure number="5">
      <note><pitch><step>G</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>eighth</type></note>
      <note><chord/><pitch><step>G</step><octave>6</octave></pitch><duration>2</duration><voice>1</voice><type>eighth</type></note>
      <note><pitch><step>F</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>eighth</type></note>
      <note><chord/><pitch><step>F</step><octave>6</octave></pitch><duration>2</duration><voice>1</voice><type>eighth</type></note>
      <note><pitch><step>D</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>eighth</type></note>
      <note><chord/><pitch><step>D</step><octave>6</octave></pitch><duration>2</duration><voice>1</voice><type>eighth</type></note>
    </measure>
    <measure number="6">
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>6</duration><voice>1</voice><type>quarter</type><dot/></note>
    </measure>
  </part>
  <part id="P2">
    <measure number="0" implicit="yes">
      <attributes><divisions>4</divisions><time><beats>3</beats><beat-type>8</beat-type></time><clef><sign>F</sign><line>4</line></clef></attributes>
      <note><pitch><step>C</step><octave>4</octave></pitch><duration>1</duration><voice>1</voice><type>16th</type></note>
      <note><pitch><step>D</step><octave>4</octave></pitch><duration>1</duration><voice>1</voice><type>16th</type></note>
    </measure>
    <measure number="1">
      <note><pitch><step>E</step><alter>-1</alter><octave>4</octave></pitch><duration>6</duration><voice>1</voice><type>quarter</type><dot/></note>
      <backup><duration>6</duration></backup>
      <note><pitch><step>C</step><octave>3</octave></pitch><duration>6</duration><voice>2</voice><type>quarter</type><dot/></note>
    </measure>
    <measure number="2">
      <note><pitch><step>G</step><octave>4</octave></pitch><duration>2</duration><voice>1</voice><type>eighth</type></note>
      <note><pitch><step>F</step><octave>4</octave></pitch><duration>2</duration><voice>1</voice><type>eighth</type></note>
      <note><pitch><step>D</step><octave>4</octave></pitch><duration>2</duration><voice>1</voice><type>eighth</type></note>
      <backup><duration>6</duration></backup>
      <note><pitch><step>G</step><octave>2</octave></pitch><duration>6</duration><voice>2</voice><type>quarter</type><dot/></note>
    </measure>
    <measure number="3">
      <note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice><type>quarter</type></note>
      <note><pitch><step>C</step><octave>4</octave></pitch><duration>1</duration><voice>1</voice><type>16th</type></note>
      <note><pitch><step>D</step><octave>4</octave></pitch><duration>1</duration><voice>1</voice><type>16th</type></note>
    </measure>
    <measure number="4">
      <note><pitch><step>E</step><alter>-1</alter><octave>4</octave></pitch><duration>6</duration><voice>1</voice><type>quarter</type><dot/></note>
    </measure>
    <measure number="5">
      <note><pitch><step>G</step><octave>4</octave></pitch><duration>2</duration><voice>1</voice><type>eighth</type></note>
      <note><pitch><step>F</step><octave>4</octave></pitch><duration>2</duration><voice>1</voice><type>eighth</type></note>
      <note><pitch><step>D</step><octave>4</octave></pitch><duration>2</duration><voice>1</voice><type>eighth</type></note>
    </measure>
    <measure number="6">
      <note><pitch><step>C</step><octave>4</octave></pitch><duration>6</duration><voice>1</voice><type>quarter</type><dot/></note>
    </measure>
  </part>
  <part id="P3">
    <measure number="0" implicit="yes">
      <attributes><divisions>4</divisions><time><beats>3</beats><beat-type>8</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>
      <note><rest/><duration>2</duration><voice>1</voice><type>eighth</type></note>
    </measure>
    <measure number="1"><note><rest/><duration>6</duration><voice>1</voice></note></measure>
    <measure number="2"><note><rest/><duration>6</duration><voice>1</voice></note></measure>
    <measure number="3"><note><rest/><duration>6</duration><voice>1</voice></note></measure>
    <measure number="4"><note><pitch><step>G</step><octave>5</octave></pitch><duration>6</duration><voice>1</voice><type>quarter</type><dot/></note></measure>
    <measure number="5"><note><pitch><step>G</step><octave>5</octave></pitch><duration>6</duration><voice>1</voice><type>quarter</type><dot/></note></measure>
    <measure number="6"><note><pitch><step>G</step><octave>5</octave></pitch><duration>6</duration><voice>1</voice><type>quarter</type><dot/></note></measure>
  </part>
</score-partwise>
"""
    score_path = mvt_dir / "score/full.musicxml"
    score_path.write_text(xml, encoding="utf-8")
    (work_dir / "work.json").write_text(
        json.dumps(
            {
                "movements": [
                    {
                        "id": "m1",
                        "meter": extract_meter_spec_from_musicxml(parse_musicxml_root(score_path)),
                        "paths": {"score": "score/full.musicxml"},
                    }
                ]
            }
        ),
        encoding="utf-8",
    )
    roster = extract_score_roster(parse_musicxml_root(score_path), classify_part)

    form_doc = {
        "sections": [
            {
                "id": "A",
                "label": "Main",
                "shortLabel": "A",
                "key": "C minor",
                "mStart": 0,
                "mEnd": 6,
                "color": "#2b7a9b",
                "subs": [{"id": "A-1", "label": "Part 1", "mStart": 0, "mEnd": 6}],
            }
        ]
    }
    commentary_doc = {
        "entries": [
            {
                "id": "c-1",
                "mStart": 0,
                "mEnd": 6,
                "sectionId": "A",
                "focus": {"families": ["strings_low"], "instruments": ["cello"]},
                "motifIds": ["M1"],
                "beginner": {"title": "Theme", "body": "Opening and reprise."},
                "advanced": {"title": "Theme", "body": "Exact octave-doubled return."},
            }
        ]
    }
    (mvt_dir / "guide/form.json").write_text(json.dumps(form_doc), encoding="utf-8")
    (mvt_dir / "guide/commentary.json").write_text(json.dumps(commentary_doc), encoding="utf-8")
    return mvt_dir, roster.roster_hash


def test_fractional_beat_anchor_resolution() -> None:
    meter = {"numerator": 3, "denominator": 8, "totalMeasures": 4, "irregularBars": [{"m": 0, "ticks": 240}]}
    grid = compile_measure_grid(meter)
    issues: list[str] = []
    # Beat 3.5 in 3/8 (tpb=240, bar=720) -> offset=600 < 720 must be valid!
    t = resolve_score_anchor({"m": 1, "beat": 3.5}, is_end=False, grid=grid, context="test", issues=issues)
    assert issues == []
    assert t == 240 + 600
    # Beat 4.0 in 3/8 -> offset=720 == bar duration -> must be rejected (use m.2:1)
    t_bad = resolve_score_anchor({"m": 1, "beat": 4.0}, is_end=True, grid=grid, context="test", issues=issues)
    assert t_bad is None
    assert len(issues) == 1
    # Terminal sentinel m.5:1 is valid as end only
    issues2: list[str] = []
    t_end = resolve_score_anchor({"m": 5, "beat": 1}, is_end=True, grid=grid, context="end", issues=issues2)
    assert issues2 == []
    assert t_end == grid.total_ticks


def test_matcher_finds_octave_doubled_chord_reprise(tmp_path: Path) -> None:
    mvt_dir, _ = _build_polyphonic_movement(tmp_path)
    root = parse_musicxml_root(mvt_dir / "score/full.musicxml")
    roster = extract_score_roster(root, classify_part)
    grid = compile_measure_grid(
        {"numerator": 3, "denominator": 8, "totalMeasures": 6, "irregularBars": [{"m": 0, "ticks": 240}]}
    )
    events = extract_score_events(root, roster, grid)
    attacks = build_logical_attacks(events, merge_ties=True)
    seed = slice_attacks_in_span(attacks[("P2", "1")], 0, grid.start_ticks[3])  # m.0..m.3:1
    assert len(seed) == 6
    hits = match_motif_across_score(
        seed,
        attacks,
        roster_order={s.ref: s.flat_index for s in roster.staves},
        mode="interval-rhythm",
        transposition="any",
        rhythm_scales=[Fraction(1, 1)],
    )
    hit_keys = [(h.staff_ref, h.voice, h.start_measure) for h in hits]
    assert ("P2", "1", 0) in hit_keys
    assert ("P1", "1", 3) in hit_keys
    assert ("P2", "1", 3) in hit_keys


def test_match_by_onset_preserves_every_hit(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    movement, _ = _build_polyphonic_movement(tmp_path)
    args = ["inspect_score_facts.py", "match", "--movement", str(movement),
            "--seed-staff", "P2", "--start", "0", "--end", "3", "--json"]

    def run(*extra: str) -> dict:
        with patch("sys.argv", [*args, *extra]), pytest.raises(SystemExit) as exc:
            cli.main()
        assert exc.value.code == 0
        return json.loads(capsys.readouterr().out)

    flat, grouped = run(), run("--by-onset")
    groups = grouped["onsets"]
    ticks = [g["startTick"] for g in groups]
    assert ticks == sorted(set(ticks))
    assert grouped["hitCount"] == flat["hitCount"]
    assert [h for g in groups for h in g["hits"]] == sorted(flat["hits"], key=lambda h: h["startTick"])
    assert any({h["staff"] for h in g["hits"]} == {"P1", "P2"} for g in groups)


def test_xcheck_v3_gates_accept_valid_and_reject_errors(tmp_path: Path) -> None:
    mvt_dir, rhash = _build_polyphonic_movement(tmp_path)
    root = parse_musicxml_root(mvt_dir / "score/full.musicxml")
    roster = extract_score_roster(root, classify_part)

    # 1. Valid v3 motifs (prototype on P2 voice 1, reprise on P1+P2)
    valid = {
        "schemaVersion": 3,
        "staffRosterHash": rhash,
        "motifs": [
            {
                "id": "M1",
                "code": "M1",
                "name": "C-Minor Theme",
                "color": "#2b7a9b",
                "description": "Opening melody",
                "prototypeId": "M1-1",
                "occurrences": [
                    {
                        "id": "M1-1",
                        "start": {"m": 0, "beat": 1},
                        "end": {"m": 3, "beat": 1},
                        "staves": ["P2"],
                        "voices": {"P2": ["1"]},
                        "target": derive_semantic_target(["P2"], roster),
                        "role": "exposition",
                    },
                    {
                        "id": "M1-2",
                        "start": {"m": 3, "beat": 3},
                        "end": {"m": 6, "beat": 1},
                        "staves": ["P1", "P2"],
                        "target": derive_semantic_target(["P1", "P2"], roster),
                        "role": "reminiscence",
                    },
                ],
            }
        ],
    }
    (mvt_dir / "guide/motifs.json").write_text(json.dumps(valid), encoding="utf-8")
    assert check_movement(mvt_dir) == 0

    # 2. Reject adding accompaniment staff P3 (leading silence at m.3:3!)
    bad_accomp = json.loads(json.dumps(valid))
    bad_accomp["motifs"][0]["occurrences"][1]["staves"] = ["P1", "P2", "P3"]
    bad_accomp["motifs"][0]["occurrences"][1]["target"] = derive_semantic_target(["P1", "P2", "P3"], roster)
    (mvt_dir / "guide/motifs.json").write_text(json.dumps(bad_accomp), encoding="utf-8")
    assert check_movement(mvt_dir) == 1

    # 3. Reject cross-prototype duplicate (mislabeled M1 reprise as brand-new M2!)
    bad_dup = {
        "schemaVersion": 3,
        "staffRosterHash": rhash,
        "motifs": [
            {
                "id": "M1",
                "code": "M1",
                "name": "C-Minor Theme",
                "color": "#2b7a9b",
                "description": "Opening melody",
                "prototypeId": "M1-1",
                "occurrences": [valid["motifs"][0]["occurrences"][0]],
            },
            {
                "id": "M2",
                "code": "M2",
                "name": "Fake New Motif",
                "color": "#754c78",
                "description": "Actually identical to M1",
                "prototypeId": "M2-1",
                "occurrences": [
                    {
                        "id": "M2-1",
                        "start": {"m": 3, "beat": 3},
                        "end": {"m": 6, "beat": 1},
                        "staves": ["P1", "P2"],
                        "target": derive_semantic_target(["P1", "P2"], roster),
                        "role": "coda",
                    }
                ],
            },
        ],
    }
    (mvt_dir / "guide/motifs.json").write_text(json.dumps(bad_dup), encoding="utf-8")
    assert check_movement(mvt_dir) == 1

    # 4. Reject source-note overlap conflict
    bad_overlap = json.loads(json.dumps(valid))
    bad_overlap["motifs"][0]["occurrences"].append(
        {
            "id": "M1-3",
            "start": {"m": 3, "beat": 3},
            "end": {"m": 6, "beat": 1},
            "staves": ["P1"],
            "target": derive_semantic_target(["P1"], roster),
            "role": "climax",
        }
    )
    (mvt_dir / "guide/motifs.json").write_text(json.dumps(bad_overlap), encoding="utf-8")
    assert check_movement(mvt_dir) == 1
