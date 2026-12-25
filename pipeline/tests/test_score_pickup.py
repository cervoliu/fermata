"""The reduction map can trim a fraction of a bar after the all-rest lead-in."""

import json
from pathlib import Path
from unittest.mock import patch

import pytest

import inspect_score_facts as cli
from meter import compile_measure_grid
from score_roster import extract_score_roster, extract_staff_sounding_intervals
from xcheck_cards import classify_part, parse_musicxml_root


@pytest.mark.parametrize("padded", [True, False], ids=["rest-padded", "already-short"])
def test_full_score_pickup_origin(tmp_path: Path, capsys: pytest.CaptureFixture[str], padded: bool) -> None:
    movement = tmp_path / "movements" / "m1"
    score = movement / "score"
    score.mkdir(parents=True)
    pad = "<note><rest/><duration>4</duration></note>" if padded else ""
    xml = f"""<score-partwise version="3.1">
      <part-list><score-part id="P1"><part-name>Flute</part-name></score-part></part-list>
      <part id="P1">
        <measure number="1">
          <attributes><divisions>4</divisions><time><beats>3</beats><beat-type>8</beat-type></time></attributes>
          <note><rest/><duration>6</duration></note>
        </measure>
        <measure number="2">
          {pad}
          <note><pitch><step>D</step><octave>5</octave></pitch><duration>2</duration></note>
        </measure>
        <measure number="3">
          <note><pitch><step>C</step><octave>5</octave></pitch><duration>2</duration></note>
          <note><rest/><duration>4</duration></note>
        </measure>
      </part>
    </score-partwise>"""
    (score / "full.musicxml").write_text(xml, encoding="utf-8")
    reduction = {"trimmedLeadInBars": 1, "hasPickup": True, "pickupTrimQl": 1.0}
    (score / "map.json").write_text(json.dumps(reduction), encoding="utf-8")
    meter = {"numerator": 3, "denominator": 8, "totalMeasures": 1, "irregularBars": [{"m": 0, "ticks": 240}]}
    paths = {"featureScore": "score/full.musicxml", "reductionMap": "score/map.json"}
    entry = {"id": "m1", "meter": meter, "paths": paths}
    (tmp_path / "work.json").write_text(json.dumps({"movements": [entry]}), encoding="utf-8")

    args = ["inspect_score_facts.py", "evidence", "--movement", str(movement), "--window", "0", "2", "P1", "--json"]
    with patch("sys.argv", args), pytest.raises(SystemExit) as exc:
        cli.main()
    assert exc.value.code == 0
    line = json.loads(capsys.readouterr().out)["windows"][0]["lines"][0]
    assert [(n["pos"], n["written"], n["onsetTick"], n["releaseTick"]) for n in line["attacks"]] == [
        ("0:1", "D5", 0, 240),
        ("1:1", "C5", 240, 480),
    ]

    root = parse_musicxml_root(score / "full.musicxml")
    roster = extract_score_roster(root, classify_part)
    intervals, active = extract_staff_sounding_intervals(
        root, roster, compile_measure_grid(meter), lead_in_bars=1, has_pickup=True, pickup_trim_ql=1.0
    )
    assert intervals == [[(0, 480)]]
    assert active == [{0, 1}]


def test_mid_measure_divisions_and_transpose_and_overfull_cadenza_reduction(tmp_path: Path) -> None:
    from reduce_study_score import reduce_score
    from score_events import extract_score_events

    xml = """<score-partwise version="3.1">
      <part-list><score-part id="P1"><part-name>Clarinet in Bb</part-name></score-part></part-list>
      <part id="P1">
        <measure number="1">
          <attributes>
            <divisions>2</divisions>
            <transpose><chromatic>-2</chromatic></transpose>
            <time><beats>4</beats><beat-type>4</beat-type></time>
          </attributes>
          <note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration></note>
          <attributes>
            <divisions>4</divisions>
            <transpose><chromatic>-3</chromatic></transpose>
          </attributes>
          <note><pitch><step>C</step><octave>4</octave></pitch><duration>8</duration></note>
        </measure>
        <measure number="2">
          <note><pitch><step>D</step><octave>4</octave></pitch><duration>24</duration></note>
        </measure>
      </part>
    </score-partwise>"""
    src = tmp_path / "cadenza.musicxml"
    src.write_text(xml, encoding="utf-8")
    root = parse_musicxml_root(src)
    roster = extract_score_roster(root, classify_part)
    grid = compile_measure_grid({
        "numerator": 4, "denominator": 4, "totalMeasures": 2,
        "irregularBars": [{"m": 2, "ticks": 2880}],
    })
    evs = [e for e in extract_score_events(root, roster, grid) if not e.is_rest]
    assert [(e.measure, e.onset_tick, e.release_tick, e.concert_midi) for e in evs] == [
        (1, 0, 960, 58),
        (1, 960, 1920, 57),
        (2, 1920, 4800, 59),
    ]

    dst = tmp_path / "study.musicxml"
    rmap = reduce_score(src, dst)
    assert rmap["meter"]["irregularBars"] == [{"m": 2, "ticks": 2880}]

