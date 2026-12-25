"""Tests for pipeline/generate_beatmap.py."""

from __future__ import annotations

import json
from pathlib import Path
import xml.etree.ElementTree as ET

from generate_beatmap import generate_beatmap, main
from xcheck_cards import validate_against_schema


SAMPLE_XML = """<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <part-list>
    <score-part id="P1"><part-name>Flute 1</part-name></score-part>
    <score-part id="P2"><part-name>Tam-tam</part-name></score-part>
    <score-part id="P3"><part-name>Violoncello</part-name></score-part>
  </part-list>
  <part id="P1">
    <measure number="0" implicit="yes">
      <direction><direction-type><dynamics><p/></dynamics></direction-type></direction>
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>1</duration></note>
    </measure>
    <measure number="1">
      <note><pitch><step>D</step><octave>5</octave></pitch><duration>1</duration>
        <notations><articulations><staccato/></articulations></notations>
      </note>
      <note><pitch><step>E</step><octave>5</octave></pitch><duration>1</duration>
        <notations><articulations><staccato/></articulations></notations>
      </note>
    </measure>
    <measure number="2">
      <note><rest/><duration>4</duration></note>
    </measure>
    <measure number="3">
      <direction><direction-type><dynamics><ff/></dynamics></direction-type></direction>
      <note><pitch><step>F</step><octave>5</octave></pitch><duration>4</duration>
        <notations><articulations><accent/></articulations></notations>
      </note>
    </measure>
  </part>
  <part id="P2">
    <measure number="0" implicit="yes"><note><rest/><duration>1</duration></note></measure>
    <measure number="1"><note><rest/><duration>4</duration></note></measure>
    <measure number="2"><note><rest/><duration>4</duration></note></measure>
    <measure number="3">
      <direction><direction-type><dynamics><ff/></dynamics></direction-type></direction>
      <note><unpitched><display-step>C</display-step><display-octave>4</display-octave></unpitched><duration>4</duration></note>
    </measure>
  </part>
  <part id="P3">
    <measure number="0" implicit="yes"><note><rest/><duration>1</duration></note></measure>
    <measure number="1">
      <direction><direction-type><words>pizz.</words></direction-type></direction>
      <direction><direction-type><dynamics><pp/></dynamics></direction-type></direction>
      <note><pitch><step>C</step><octave>3</octave></pitch><duration>2</duration></note>
    </measure>
    <measure number="2">
      <note><pitch><step>G</step><octave>2</octave></pitch><duration>2</duration></note>
    </measure>
    <measure number="3">
      <direction><direction-type><words>arco</words></direction-type></direction>
      <direction><direction-type><dynamics><ff/></dynamics></direction-type></direction>
      <note><pitch><step>C</step><octave>3</octave></pitch><duration>4</duration></note>
    </measure>
  </part>
</score-partwise>
"""


def test_generate_beatmap_pickup_articulations_and_schema(tmp_path: Path) -> None:
    score_path = tmp_path / "sample.musicxml"
    score_path.write_text(SAMPLE_XML, encoding="utf-8")

    bm = generate_beatmap(score_path, total_measures=3, has_pickup=True)

    # Validates cleanly against canonical guide.schema.json BeatMapFile
    errs = validate_against_schema(bm, "guide.schema.json", "BeatMapFile")
    assert errs == [], f"BeatMap schema errors: {errs}"

    # Tam-tam maps to percussion (not ensemble), ordered canonically
    assert [f["id"] for f in bm["families"]] == ["woodwinds", "percussion", "strings_low"]

    ww = [e for e in bm["events"] if e["familyId"] == "woodwinds"]
    assert [(e["mStart"], e["mEnd"], e["articulation"]) for e in ww] == [
        (0, 0, "legato"),
        (1, 1, "spiccato"),
        (3, 3, "accent"),
    ]
    # ff bar is noticeably more intense than p pickup bar
    assert ww[2]["intensity"] > ww[0]["intensity"] + 0.15

    low = [e for e in bm["events"] if e["familyId"] == "strings_low"]
    assert [(e["mStart"], e["mEnd"], e["articulation"]) for e in low] == [
        (1, 2, "pizz"),
        (3, 3, "legato"),
    ]
    assert low[1]["intensity"] > low[0]["intensity"] + 0.20


def test_generate_beatmap_cli_json_and_write(tmp_path: Path, capsys) -> None:
    score_path = tmp_path / "sample.musicxml"
    out_path = tmp_path / "guide" / "beatmap.json"
    score_path.write_text(SAMPLE_XML, encoding="utf-8")

    rc = main(["--score", str(score_path), "--output", str(out_path), "--json"])
    assert rc == 0
    assert out_path.exists()

    stdout_doc = json.loads(capsys.readouterr().out)
    assert len(stdout_doc["results"]) == 1
    assert stdout_doc["results"][0]["written"] is True
    assert stdout_doc["results"][0]["events"] == 6

    written = json.loads(out_path.read_text(encoding="utf-8"))
    assert validate_against_schema(written, "guide.schema.json", "BeatMapFile") == []


def test_generate_beatmap_splits_large_dynamic_swells() -> None:
    xml = """<?xml version="1.0" encoding="UTF-8"?>
    <score-partwise version="4.0">
      <part-list>
        <score-part id="P1"><part-name>Violin I</part-name></score-part>
      </part-list>
      <part id="P1">
        <measure number="1">
          <direction><direction-type><dynamics><pp/></dynamics></direction-type></direction>
          <note><pitch><step>G</step><octave>4</octave></pitch><duration>4</duration></note>
        </measure>
        <measure number="2">
          <note><pitch><step>A</step><octave>4</octave></pitch><duration>4</duration></note>
        </measure>
        <measure number="3">
          <direction><direction-type><dynamics><fff/></dynamics></direction-type></direction>
          <note><pitch><step>B</step><octave>4</octave></pitch><duration>1</duration></note>
          <note><pitch><step>C</step><octave>5</octave></pitch><duration>1</duration></note>
          <note><pitch><step>D</step><octave>5</octave></pitch><duration>1</duration></note>
          <note><pitch><step>E</step><octave>5</octave></pitch><duration>1</duration></note>
        </measure>
      </part>
    </score-partwise>
    """
    root = ET.fromstring(xml)
    bm = generate_beatmap(Path("inline.musicxml"), total_measures=3, has_pickup=False, root=root)
    assert len(bm["events"]) == 2
    assert bm["events"][0]["mStart"] == 1 and bm["events"][0]["mEnd"] == 2
    assert bm["events"][1]["mStart"] == 3 and bm["events"][1]["mEnd"] == 3
    assert bm["events"][1]["intensity"] > bm["events"][0]["intensity"] + 0.25


def test_process_work_honors_trimmed_lead_in_bars_and_skips_cue_notes(tmp_path: Path) -> None:
    mvt_dir = tmp_path / "movements" / "m1"
    (mvt_dir / "score").mkdir(parents=True)
    xml = """<?xml version="1.0" encoding="UTF-8"?>
    <score-partwise version="4.0">
      <part-list>
        <score-part id="P1"><part-name>Flute 1</part-name></score-part>
        <score-part id="P2"><part-name>Trumpet 1</part-name></score-part>
      </part-list>
      <part id="P1">
        <measure number="1"><note><rest/><duration>4</duration></note></measure>
        <measure number="2"><note><rest/><duration>4</duration></note></measure>
        <measure number="3"><note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration></note></measure>
      </part>
      <part id="P2">
        <measure number="1"><note><rest/><duration>4</duration></note></measure>
        <measure number="2"><note><cue/><pitch><step>G</step><octave>4</octave></pitch><duration>4</duration></note></measure>
        <measure number="3"><note><rest/><duration>4</duration></note></measure>
      </part>
    </score-partwise>"""
    (mvt_dir / "score" / "full.musicxml").write_text(xml, encoding="utf-8")
    (mvt_dir / "score" / "study.reduction-map.json").write_text(
        json.dumps({"trimmedLeadInBars": 1, "hasPickup": False}), encoding="utf-8"
    )
    (tmp_path / "work.json").write_text(
        json.dumps({
            "movements": [{
                "id": "m1",
                "meter": {"numerator": 4, "denominator": 4, "totalMeasures": 2},
                "paths": {"featureScore": "score/full.musicxml", "reductionMap": "score/study.reduction-map.json"},
            }]
        }),
        encoding="utf-8",
    )
    assert main(["--work", str(tmp_path)]) == 0
    bm = json.loads((mvt_dir / "guide" / "beatmap.json").read_text(encoding="utf-8"))
    assert [f["id"] for f in bm["families"]] == ["woodwinds"]
    assert [(e["familyId"], e["mStart"], e["mEnd"]) for e in bm["events"]] == [("woodwinds", 2, 2)]
    assert validate_against_schema(bm, "guide.schema.json", def_name="BeatMapFile") == []

