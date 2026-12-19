"""Tests for segmented MeterSpec math, schema validation, and xcheck_cards integration."""

from __future__ import annotations

import json
import xml.etree.ElementTree as ET
from pathlib import Path

from invariants import validate_against_schema
from meter import (
    bar_beat_to_tick,
    extract_meter_spec_from_musicxml,
    measure_end_tick,
    measure_range_ticks,
    measure_start_tick,
    measure_ticks,
    meter_at_measure,
    tick_to_bar_beat,
    total_movement_ticks,
    validate_meter_spec,
)
from score_roster import extract_score_roster
from xcheck_cards import check_movement, classify_part

BRAHMS3_M1_METER = {
    "numerator": 6,
    "denominator": 4,
    "totalMeasures": 226,
    "changes": [
        {"m": 36, "numerator": 9, "denominator": 4},
        {"m": 49, "numerator": 6, "denominator": 4},
        {"m": 151, "numerator": 9, "denominator": 4},
        {"m": 160, "numerator": 6, "denominator": 4},
    ],
}


def test_extract_multi_attributes_and_implicit_pickup() -> None:
    score_xml = """<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <part-list><score-part id="P1"><part-name>Violin 1</part-name></score-part></part-list>
  <part id="P1">
    <measure number="X1" implicit="yes">
      <attributes><divisions>2</divisions></attributes>
      <attributes><time><beats>3</beats><beat-type>8</beat-type></time></attributes>
      <note><pitch><step>G</step><octave>4</octave></pitch><duration>1</duration></note>
    </measure>
    <measure number="1">
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>3</duration></note>
    </measure>
    <measure number="2">
      <attributes><clef><sign>G</sign><line>2</line></clef></attributes>
      <attributes><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <note><pitch><step>D</step><octave>5</octave></pitch><duration>8</duration></note>
    </measure>
  </part>
</score-partwise>"""
    extracted = extract_meter_spec_from_musicxml(ET.fromstring(score_xml))
    assert extracted == {
        "numerator": 3,
        "denominator": 8,
        "totalMeasures": 2,
        "changes": [{"m": 2, "numerator": 4, "denominator": 4}],
        "irregularBars": [{"m": 0, "ticks": 240}],
    }

    # Unmarked short opening measure numbered "1" (1 quarter in 4/4) + fractional-beat pickup (1 sixteenth = 120)
    unmarked_pickup = """<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <part-list><score-part id="P1"><part-name>Violin 1</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>4</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <note><pitch><step>G</step><octave>4</octave></pitch><duration>1</duration></note>
    </measure>
    <measure number="2">
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>16</duration></note>
    </measure>
  </part>
</score-partwise>"""
    frac_spec = extract_meter_spec_from_musicxml(ET.fromstring(unmarked_pickup))
    assert frac_spec == {
        "numerator": 4,
        "denominator": 4,
        "totalMeasures": 1,
        "irregularBars": [{"m": 0, "ticks": 120}],
    }
    assert total_movement_ticks(frac_spec) == 120 + 1920

    # Polyphonic opening bar (1-beat voice 1 + 4-beat voice 2 via <backup>) is full bar, NOT a pickup
    polyphonic_full = """<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <note><pitch><step>G</step><octave>4</octave></pitch><duration>1</duration><voice>1</voice></note>
      <backup><duration>1</duration></backup>
      <note><pitch><step>C</step><octave>3</octave></pitch><duration>4</duration><voice>2</voice></note>
    </measure>
  </part>
</score-partwise>"""
    assert extract_meter_spec_from_musicxml(ET.fromstring(polyphonic_full)) == {
        "numerator": 4,
        "denominator": 4,
        "totalMeasures": 1,
    }

    # Additive numerators (`3+2` -> 5) are summed for opening and mid-movement meter changes
    additive_xml = """<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <part-list><score-part id="P1"><part-name>Violin 1</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>2</divisions><time><beats>3+2</beats><beat-type>8</beat-type></time></attributes>
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>5</duration></note>
    </measure>
    <measure number="2">
      <attributes><time><beats>2+3+2</beats><beat-type>8</beat-type></time></attributes>
      <note><pitch><step>D</step><octave>5</octave></pitch><duration>7</duration></note>
    </measure>
  </part>
</score-partwise>"""
    assert extract_meter_spec_from_musicxml(ET.fromstring(additive_xml)) == {
        "numerator": 5,
        "denominator": 8,
        "totalMeasures": 2,
        "changes": [{"m": 2, "numerator": 7, "denominator": 8}],
    }

    # Meter change between pickup (m.0) and m.1 is natively supported via changes: [{m: 1, ...}]
    pickup_m1_change = """<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <part-list><score-part id="P1"><part-name>Violin 1</part-name></score-part></part-list>
  <part id="P1">
    <measure number="0" implicit="yes">
      <attributes><divisions>2</divisions><time><beats>3</beats><beat-type>8</beat-type></time></attributes>
      <note><pitch><step>G</step><octave>4</octave></pitch><duration>1</duration></note>
    </measure>
    <measure number="1">
      <attributes><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>8</duration></note>
    </measure>
  </part>
</score-partwise>"""
    m0_to_m1 = extract_meter_spec_from_musicxml(ET.fromstring(pickup_m1_change))
    assert m0_to_m1 == {
        "numerator": 3,
        "denominator": 8,
        "totalMeasures": 1,
        "changes": [{"m": 1, "numerator": 4, "denominator": 4}],
        "irregularBars": [{"m": 0, "ticks": 240}],
    }
    assert validate_meter_spec(m0_to_m1) == []
    assert meter_at_measure(0, m0_to_m1) == (3, 8)
    assert meter_at_measure(1, m0_to_m1) == (4, 4)
    assert measure_ticks(0, m0_to_m1) == 240
    assert measure_ticks(1, m0_to_m1) == 1920
    assert total_movement_ticks(m0_to_m1) == 2160


def test_brahms3_m1_exact_ticks_and_schema() -> None:
    assert validate_against_schema(BRAHMS3_M1_METER, "common.schema.json", def_name="MeterSpec") == []
    assert validate_meter_spec(BRAHMS3_M1_METER) == []

    assert measure_start_tick(1, BRAHMS3_M1_METER) == 0
    assert measure_start_tick(36, BRAHMS3_M1_METER) == 100_800
    assert bar_beat_to_tick(36, 9, BRAHMS3_M1_METER) == 104_640
    assert measure_end_tick(36, BRAHMS3_M1_METER) == 105_120
    assert measure_start_tick(49, BRAHMS3_M1_METER) == 156_960
    assert measure_start_tick(151, BRAHMS3_M1_METER) == 450_720
    assert measure_start_tick(160, BRAHMS3_M1_METER) == 489_600
    assert total_movement_ticks(BRAHMS3_M1_METER) == 682_560

    assert measure_ticks(35, BRAHMS3_M1_METER) == 2880
    assert measure_ticks(36, BRAHMS3_M1_METER) == 4320
    assert meter_at_measure(35, BRAHMS3_M1_METER) == (6, 4)
    assert meter_at_measure(36, BRAHMS3_M1_METER) == (9, 4)

    repeat_taken = (
        measure_range_ticks(1, 72, BRAHMS3_M1_METER)
        + measure_range_ticks(1, 70, BRAHMS3_M1_METER)
        + measure_range_ticks(73, 226, BRAHMS3_M1_METER)
    )
    repeat_skipped = measure_range_ticks(1, 70, BRAHMS3_M1_METER) + measure_range_ticks(73, 226, BRAHMS3_M1_METER)
    assert repeat_taken == 902_880
    assert repeat_skipped == 676_800


def test_validate_meter_spec_rejects_malformed() -> None:
    # m=1 change is invalid without a pickup m=0
    assert validate_meter_spec({**BRAHMS3_M1_METER, "changes": [{"m": 1, "numerator": 9, "denominator": 4}]})
    assert validate_meter_spec({**BRAHMS3_M1_METER, "changes": [{"m": 227, "numerator": 9, "denominator": 4}]})
    assert validate_meter_spec({**BRAHMS3_M1_METER, "changes": [{"m": 36, "numerator": 6, "denominator": 4}]})
    assert validate_meter_spec(
        {
            **BRAHMS3_M1_METER,
            "changes": [
                {"m": 49, "numerator": 9, "denominator": 4},
                {"m": 36, "numerator": 6, "denominator": 4},
            ],
        }
    )
    assert validate_meter_spec({"numerator": 3, "denominator": 3, "totalMeasures": 10})
    # Malformed irregularBars: zero ticks, unsorted, out of bounds, or repeating nominal bar duration
    assert validate_meter_spec({"numerator": 4, "denominator": 4, "totalMeasures": 2, "irregularBars": [{"m": 0, "ticks": 0}]})
    assert validate_meter_spec({"numerator": 4, "denominator": 4, "totalMeasures": 2, "irregularBars": [{"m": 3, "ticks": 960}]})
    assert validate_meter_spec(
        {"numerator": 4, "denominator": 4, "totalMeasures": 2, "irregularBars": [{"m": 2, "ticks": 1440}, {"m": 1, "ticks": 960}]}
    )
    assert validate_meter_spec({"numerator": 4, "denominator": 4, "totalMeasures": 2, "irregularBars": [{"m": 2, "ticks": 1920}]})


def test_extract_meter_spec_and_xcheck_9_4_beats(tmp_path: Path) -> None:
    score_xml = """<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <part-list><score-part id="P1"><part-name>Violin 1</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>1</divisions><key><fifths>-1</fifths></key><time><beats>6</beats><beat-type>4</beat-type></time></attributes>
      <note><pitch><step>F</step><octave>4</octave></pitch><duration>6</duration></note>
    </measure>
    <measure number="2">
      <attributes><time><beats>9</beats><beat-type>4</beat-type></time></attributes>
      <note><pitch><step>A</step><octave>4</octave></pitch><duration>4</duration></note>
      <note><pitch><step>B</step><octave>4</octave></pitch><duration>5</duration></note>
    </measure>
    <measure number="3">
      <attributes><time><beats>6</beats><beat-type>4</beat-type></time></attributes>
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>6</duration></note>
    </measure>
  </part>
</score-partwise>"""
    extracted = extract_meter_spec_from_musicxml(ET.fromstring(score_xml))
    assert extracted == {
        "numerator": 6,
        "denominator": 4,
        "totalMeasures": 3,
        "changes": [
            {"m": 2, "numerator": 9, "denominator": 4},
            {"m": 3, "numerator": 6, "denominator": 4},
        ],
    }

    work_dir = tmp_path / "work"
    mvt_dir = work_dir / "movements" / "m1"
    for sub in ("score", "guide", "alignments"):
        (mvt_dir / sub).mkdir(parents=True)
    (mvt_dir / "score/study.musicxml").write_text(score_xml, encoding="utf-8")
    (work_dir / "work.json").write_text(
        json.dumps(
            {
                "workId": "test",
                "title": "Test",
                "composer": "Test",
                "movements": [
                    {
                        "id": "m1",
                        "index": 1,
                        "title": "I",
                        "tempoMarking": "Allegro",
                        "keySignature": "F major",
                        "timeSignature": "6/4 · 9/4",
                        "meter": extracted,
                        "enabledPlugins": ["score-verovio"],
                        "paths": {
                            "score": "score/study.musicxml",
                            "form": "guide/form.json",
                            "motifs": "guide/motifs.json",
                            "commentary": "guide/commentary.json",
                            "alignment": "alignments/demo.alignment.json",
                        },
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    (mvt_dir / "guide/form.json").write_text(
        json.dumps(
            {
                "sections": [
                    {
                        "id": "A",
                        "label": "A",
                        "shortLabel": "A",
                        "key": "F major",
                        "mStart": 1,
                        "mEnd": 3,
                        "color": "#2b7a9b",
                        "subs": [{"id": "A-1", "label": "A1", "mStart": 1, "mEnd": 3}],
                    }
                ]
            }
        ),
        encoding="utf-8",
    )
    rhash_94 = extract_score_roster(ET.fromstring(score_xml), classify_part).roster_hash
    (mvt_dir / "guide/motifs.json").write_text(
        json.dumps(
            {
                "schemaVersion": 3,
                "staffRosterHash": rhash_94,
                "motifs": [
                    {
                        "id": "M1",
                        "code": "M1",
                        "name": "Nine-beat theme",
                        "color": "#5d7b61",
                        "description": "Tests beat 9 in 9/4",
                        "prototypeId": "M1-1",
                        "occurrences": [
                            {
                                "id": "M1-1",
                                "start": {"m": 2, "beat": 1},
                                "end": {"m": 2, "beat": 9},
                                "staves": ["P1"],
                                "target": {"families": ["strings_high"], "instruments": ["violin_1"]},
                                "role": "exposition",
                            }
                        ],
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    (mvt_dir / "guide/commentary.json").write_text(
        json.dumps(
            {
                "entries": [
                    {
                        "id": "c1",
                        "mStart": 1,
                        "mEnd": 3,
                        "sectionId": "A",
                        "focus": {"families": ["strings_high"], "instruments": ["violin_1"]},
                        "motifIds": ["M1"],
                        "beginner": {"title": "T", "body": "B"},
                        "advanced": {"title": "AT", "body": "AB"},
                    }
                ]
            }
        ),
        encoding="utf-8",
    )
    (mvt_dir / "alignments/demo.alignment.json").write_text(
        json.dumps(
            {
                "schemaVersion": 2,
                "recordingId": "demo",
                "label": "Demo",
                "durationSec": 10.0,
                "points": [
                    {"tick": 0, "m": 1, "beat": 1, "timeSec": 0.0, "isPin": True},
                    {"tick": total_movement_ticks(extracted), "m": 3, "beat": 6, "timeSec": 10.0, "isPin": True},
                ],
            }
        ),
        encoding="utf-8",
    )

    assert check_movement(mvt_dir) == 0

    # Beat 7 in 6/4 measure m.1 must fail
    bad_motifs = json.loads((mvt_dir / "guide/motifs.json").read_text(encoding="utf-8"))
    bad_motifs["motifs"][0]["occurrences"][0]["start"] = {"m": 1, "beat": 7}
    (mvt_dir / "guide/motifs.json").write_text(json.dumps(bad_motifs), encoding="utf-8")
    assert check_movement(mvt_dir) == 1


def test_short_closing_bar_deficit_and_xcheck(tmp_path: Path) -> None:
    short_xml = """<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <part-list><score-part id="P1"><part-name>Violin 1</part-name></score-part></part-list>
  <part id="P1">
    <measure number="0" implicit="yes">
      <attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <note><pitch><step>C</step><octave>4</octave></pitch><duration>1</duration><type>quarter</type></note>
    </measure>
    <measure number="1">
      <note><pitch><step>D</step><octave>4</octave></pitch><duration>4</duration><type>whole</type></note>
    </measure>
    <measure number="2">
      <note><pitch><step>E</step><octave>4</octave></pitch><duration>3</duration><type>half</type><dot/></note>
    </measure>
  </part>
</score-partwise>
"""
    root = ET.fromstring(short_xml)
    extracted = extract_meter_spec_from_musicxml(root)
    assert extracted == {
        "numerator": 4,
        "denominator": 4,
        "totalMeasures": 2,
        "irregularBars": [
            {"m": 0, "ticks": 480},
            {"m": 2, "ticks": 1440},
        ],
    }
    assert total_movement_ticks(extracted) == 3840
    assert tick_to_bar_beat(3840, extracted) == (2, 3, 1.0)

    work_dir = tmp_path / "short-close-work"
    mvt_dir = work_dir / "movements/m1"
    for sub in ("score", "guide", "alignments"):
        (mvt_dir / sub).mkdir(parents=True)
    (mvt_dir / "score/study.musicxml").write_text(short_xml, encoding="utf-8")
    (work_dir / "work.json").write_text(
        json.dumps(
            {
                "id": "short-close-work",
                "title": "Short Close",
                "composer": "Test",
                "movements": [{"id": "m1", "title": "M1", "meter": extracted}],
            }
        ),
        encoding="utf-8",
    )
    (mvt_dir / "guide/form.json").write_text(
        json.dumps(
            {
                "sections": [
                    {
                        "id": "A",
                        "label": "A",
                        "shortLabel": "A",
                        "key": "C major",
                        "mStart": 0,
                        "mEnd": 2,
                        "color": "#2b7a9b",
                        "subs": [{"id": "A1", "label": "A1", "mStart": 0, "mEnd": 2}],
                    }
                ]
            }
        ),
        encoding="utf-8",
    )
    rhash_short = extract_score_roster(root, classify_part).roster_hash
    (mvt_dir / "guide/motifs.json").write_text(
        json.dumps(
            {
                "schemaVersion": 3,
                "staffRosterHash": rhash_short,
                "motifs": [
                    {
                        "id": "M1",
                        "code": "M1",
                        "name": "Theme",
                        "description": "Opening theme",
                        "color": "#2b7a9b",
                        "prototypeId": "M1-1",
                        "occurrences": [
                            {
                                "id": "M1-1",
                                "start": {"m": 0, "beat": 1},
                                "end": {"m": 3, "beat": 1},
                                "staves": ["P1"],
                                "target": {"families": ["strings_high"], "instruments": ["violin_1"]},
                                "role": "exposition",
                            }
                        ],
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    (mvt_dir / "guide/commentary.json").write_text(
        json.dumps(
            {
                "entries": [
                    {
                        "id": "c1",
                        "mStart": 0,
                        "mEnd": 2,
                        "sectionId": "A",
                        "focus": {"families": ["strings_high"], "instruments": ["violin_1"]},
                        "motifIds": ["M1"],
                        "beginner": {"title": "T", "body": "B"},
                        "advanced": {"title": "AT", "body": "AB"},
                    }
                ]
            }
        ),
        encoding="utf-8",
    )
    align_path = mvt_dir / "alignments/demo.alignment.json"
    align_path.write_text(
        json.dumps(
            {
                "schemaVersion": 2,
                "recordingId": "demo",
                "label": "Demo",
                "durationSec": 4.0,
                "points": [
                    {"tick": 0, "m": 0, "beat": 1, "timeSec": 0.0, "isPin": True},
                    {"tick": 480, "m": 1, "beat": 1, "timeSec": 0.5, "isPin": True},
                    {"tick": 2400, "m": 2, "beat": 1, "timeSec": 2.5, "isPin": True},
                    {"tick": 3840, "m": 3, "beat": 1, "timeSec": 4.0, "isPin": True},
                ],
            }
        ),
        encoding="utf-8",
    )
    assert check_movement(mvt_dir) == 0

    # Nominal 4320 endpoint must be rejected for a 3-beat closing bar
    bad_align = json.loads(align_path.read_text(encoding="utf-8"))
    bad_align["points"][-1]["tick"] = 4320
    align_path.write_text(json.dumps(bad_align), encoding="utf-8")
    assert check_movement(mvt_dir) == 1

    # Restore valid alignment and verify fractional beat anchor inside pickup & last beat (Finding #7)
    bad_align["points"][-1]["tick"] = 3840
    align_path.write_text(json.dumps(bad_align), encoding="utf-8")
    frac_motifs = json.loads((mvt_dir / "guide/motifs.json").read_text(encoding="utf-8"))
    frac_motifs["motifs"][0]["occurrences"][0]["start"] = {"m": 0, "beat": 1.25}
    frac_motifs["motifs"][0]["occurrences"][0]["end"] = {"m": 2, "beat": 3.5}
    (mvt_dir / "guide/motifs.json").write_text(json.dumps(frac_motifs), encoding="utf-8")
    assert check_movement(mvt_dir) == 0


def test_mid_bar_divisions_exact_half_tick_and_bounds() -> None:
    # Mid-measure <divisions> change (div=2 dur=4 -> 2q, div=4 dur=8 -> 2q = exact 4q = 1920 full bar!)
    mid_div_xml = """<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <part-list><score-part id="P1"><part-name>Violin 1</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>2</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration></note>
      <attributes><divisions>4</divisions></attributes>
      <note><pitch><step>D</step><octave>4</octave></pitch><duration>8</duration></note>
    </measure>
    <measure number="2">
      <note><pitch><step>E</step><octave>4</octave></pitch><duration>16</duration></note>
    </measure>
  </part>
</score-partwise>"""
    assert extract_meter_spec_from_musicxml(ET.fromstring(mid_div_xml)) == {
        "numerator": 4,
        "denominator": 4,
        "totalMeasures": 2,
    }

    # Exact rational half-up parity: 715 / 704 * 480 = 487.5 -> 488 (not float-truncated 487!)
    half_tick_xml = """<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <part-list><score-part id="P1"><part-name>Violin 1</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>704</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <note><pitch><step>C</step><octave>4</octave></pitch><duration>715</duration></note>
    </measure>
    <measure number="2">
      <note><pitch><step>D</step><octave>4</octave></pitch><duration>2816</duration></note>
    </measure>
  </part>
</score-partwise>"""
    assert extract_meter_spec_from_musicxml(ET.fromstring(half_tick_xml)) == {
        "numerator": 4,
        "denominator": 4,
        "totalMeasures": 1,
        "irregularBars": [{"m": 0, "ticks": 488}],
    }

    # Overflow / DoS bounds enforced identically to TS
    assert validate_meter_spec({"numerator": 4, "denominator": 4, "totalMeasures": 100_001})
    assert validate_meter_spec(
        {"numerator": 4, "denominator": 4, "totalMeasures": 4, "irregularBars": [{"m": 0, "ticks": 2_147_483_648}]}
    )


def test_reducer_single_short_bar_and_32nd_closing_bar(tmp_path: Path) -> None:
    from reduce_study_score import reduce_score

    # Finding #5: single short 4/4 measure (1 quarter) -> counted m.1 (480 ticks), never phantom m.0 + m.1
    single_xml = """<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <part-list><score-part id="P1"><part-name>Violin 1</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <note><pitch><step>C</step><octave>4</octave></pitch><duration>1</duration><type>quarter</type></note>
    </measure>
  </part>
</score-partwise>"""
    src1 = tmp_path / "single.musicxml"
    out1 = tmp_path / "single.study.musicxml"
    src1.write_text(single_xml, encoding="utf-8")
    reduce_score(src1, out1, trim_leadin=False)
    rmap1 = json.loads(out1.with_suffix(".reduction-map.json").read_text(encoding="utf-8"))
    assert rmap1["hasPickup"] is False
    assert rmap1["meter"] == {
        "numerator": 4,
        "denominator": 4,
        "totalMeasures": 1,
        "irregularBars": [{"m": 1, "ticks": 480}],
    }

    # Finding #6: 32nd-note (60-tick) closing bar conserved exactly on 480-TPQ reducer grid
    thirty_second_xml = """<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <part-list><score-part id="P1"><part-name>Violin 1</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>8</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <note><pitch><step>C</step><octave>4</octave></pitch><duration>32</duration><type>whole</type></note>
    </measure>
    <measure number="2">
      <note><pitch><step>D</step><octave>4</octave></pitch><duration>1</duration><type>32nd</type></note>
    </measure>
  </part>
</score-partwise>"""
    src2 = tmp_path / "short32.musicxml"
    out2 = tmp_path / "short32.study.musicxml"
    src2.write_text(thirty_second_xml, encoding="utf-8")
    reduce_score(src2, out2, trim_leadin=False)
    rmap2 = json.loads(out2.with_suffix(".reduction-map.json").read_text(encoding="utf-8"))
    assert rmap2["meter"] == {
        "numerator": 4,
        "denominator": 4,
        "totalMeasures": 2,
        "irregularBars": [{"m": 2, "ticks": 60}],
    }


def test_reducer_no_rest_pickup_and_cross_tuplet_quantization(tmp_path: Path) -> None:
    from reduce_study_score import reduce_score

    # Counted 4/4 measure 1 beginning with a quarter rest + simultaneous 14/8 vs 7/4 cross-tuplets in m.2
    tuplet_14 = "".join(
        '<note><pitch><step>C</step><octave>5</octave></pitch><duration>34</duration>'
        '<type>32nd</type><time-modification><actual-notes>14</actual-notes><normal-notes>8</normal-notes></time-modification></note>'
        for _ in range(14)
    )
    tuplet_7 = "".join(
        '<note><pitch><step>E</step><octave>4</octave></pitch><duration>69</duration>'
        '<type>16th</type><time-modification><actual-notes>7</actual-notes><normal-notes>4</normal-notes></time-modification></note>'
        for _ in range(7)
    )
    xml = f"""<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <part-list>
    <score-part id="P1"><part-name>Flute</part-name></score-part>
    <score-part id="P2"><part-name>Oboe</part-name></score-part>
  </part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>480</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <note><rest/><duration>480</duration><type>quarter</type></note>
      <note><pitch><step>G</step><octave>4</octave></pitch><duration>1440</duration><type>half</type><dot/></note>
    </measure>
    <measure number="2">
      <note><rest/><duration>1440</duration><type>half</type><dot/></note>
      {tuplet_14}
    </measure>
  </part>
  <part id="P2">
    <measure number="1">
      <attributes><divisions>480</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <note><rest measure="yes"/><duration>1920</duration></note>
    </measure>
    <measure number="2">
      <note><rest/><duration>1440</duration><type>half</type><dot/></note>
      {tuplet_7}
    </measure>
  </part>
</score-partwise>"""
    src = tmp_path / "cross_tuplet.musicxml"
    out = tmp_path / "cross_tuplet.study.musicxml"
    src.write_text(xml, encoding="utf-8")
    # Default behavior: full-length m.1 starting with a rest (no trimmed MIDI lead-in) stays counted m.1
    reduce_score(src, out, trim_leadin=True)
    rmap = json.loads(out.with_suffix(".reduction-map.json").read_text(encoding="utf-8"))
    assert rmap["hasPickup"] is False
    assert rmap["meter"] == {"numerator": 4, "denominator": 4, "totalMeasures": 2}
    assert out.exists() and out.stat().st_size > 0




