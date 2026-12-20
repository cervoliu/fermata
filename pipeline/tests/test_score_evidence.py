"""End-to-end checks of short, half-open score queries on a synthetic full score."""

import json
from pathlib import Path
from unittest.mock import patch

import pytest

import inspect_score_facts as cli


@pytest.fixture
def movement(tmp_path: Path) -> Path:
    # Only F# continues from the pickup chord. Its two neighbours end
    # earlier, even though each shares an onset with part of that tie.
    xml = """<score-partwise version="3.1">
      <part-list>
        <score-part id="P1"><part-name>Clarinet 1–2</part-name></score-part>
        <score-part id="P2"><part-name>Oboe</part-name></score-part>
      </part-list>
      <part id="P1">
        <measure number="0" implicit="yes">
          <attributes><divisions>4</divisions><time><beats>3</beats><beat-type>8</beat-type></time>
            <staves>2</staves><transpose><chromatic>-2</chromatic></transpose></attributes>
          <note><pitch><step>D</step><alter>1</alter><octave>4</octave></pitch><duration>2</duration></note>
          <note><chord/><pitch><step>F</step><alter>1</alter><octave>4</octave></pitch>
            <duration>2</duration><tie type="start"/></note>
        </measure>
        <measure number="1">
          <note><pitch><step>F</step><alter>1</alter><octave>4</octave></pitch>
            <duration>6</duration><tie type="stop"/><tie type="start"/></note>
          <note><chord/><pitch><step>C</step><alter>-1</alter><octave>5</octave></pitch><duration>6</duration></note>
          <backup><duration>6</duration></backup>
          <note><rest/><duration>1</duration><voice>2</voice></note>
          <note><pitch><step>A</step><octave>3</octave></pitch><duration>5</duration><voice>2</voice></note>
          <backup><duration>6</duration></backup>
          <note><rest/><duration>6</duration><voice>3</voice><staff>2</staff></note>
        </measure>
        <measure number="2">
          <attributes><time><beats>2</beats><beat-type>4</beat-type></time></attributes>
          <note><pitch><step>F</step><alter>1</alter><octave>4</octave></pitch>
            <duration>4</duration><tie type="stop"/></note>
          <note><rest/><duration>4</duration></note>
          <backup><duration>8</duration></backup>
          <note><grace/><pitch><step>C</step><octave>5</octave></pitch><voice>3</voice><staff>2</staff></note>
          <note><cue/><pitch><step>D</step><octave>5</octave></pitch>
            <duration>8</duration><voice>3</voice><staff>2</staff></note>
        </measure>
      </part>
      <part id="P2">
        <measure number="0"><attributes><divisions>4</divisions></attributes><forward><duration>2</duration></forward></measure>
        <measure number="1"><forward><duration>6</duration></forward></measure>
        <measure number="2"><forward><duration>8</duration></forward></measure>
      </part>
    </score-partwise>"""
    path = tmp_path / "movements" / "m1"
    (path / "score").mkdir(parents=True)
    (path / "score/full.musicxml").write_text(xml, encoding="utf-8")
    meter = {
        "numerator": 3,
        "denominator": 8,
        "totalMeasures": 2,
        "irregularBars": [{"m": 0, "ticks": 240}],
        "changes": [{"m": 2, "numerator": 2, "denominator": 4}],
    }
    entry = {"id": path.name, "meter": meter, "paths": {"featureScore": "score/full.musicxml"}}
    (tmp_path / "work.json").write_text(json.dumps({"movements": [entry]}), encoding="utf-8")
    return path


def query(path: Path, *args: str, status: int = 0) -> None:
    with patch("sys.argv", ["inspect_score_facts.py", "evidence", "--movement", str(path), *args]):
        with pytest.raises(SystemExit) as exc:
            cli.main()
    assert exc.value.code == status


def test_chord_ties_and_half_open_boundaries(movement: Path, capsys: pytest.CaptureFixture[str]) -> None:
    with patch.object(cli, "parse_musicxml_root", wraps=cli.parse_musicxml_root) as parse:
        windows = [
            ("0", "1", "P1#1"),
            ("1", "1:1.5", "clarinet"),
            ("2", "2:2", "P1#1"),
            ("2:2", "3", "P1#1"),
            ("0", "1", "P1#1"),
        ]
        query(movement, "--json", *(arg for window in windows for arg in ("--window", *window)))
        parse.assert_called_once()
    pickup, first, second, tail, again = json.loads(capsys.readouterr().out)["windows"]
    assert again == pickup
    assert [(w["startTick"], w["endTick"]) for w in (pickup, first, second, tail)] == [
        (0, 240),
        (240, 360),
        (960, 1440),
        (1440, 1920),
    ]
    chord = pickup["lines"][0]["attacks"]
    assert [(a["written"], a["releaseTick"]) for a in chord] == [("D#4", 240), ("F#4", 1440)]
    tied = chord[1]
    assert (tied["pos"], tied["release"], tied["durTicks"]) == ("0:1", "2:2", 1440)
    assert (tied["concert"], tied["midi"], len(tied["keys"])) == ("E4", 64, 3)
    line = first["lines"][0]
    assert line["previous"] == [chord[0]]
    assert line["carry"] == [tied]
    assert [(n["written"], n["midi"]) for n in line["attacks"]] == [("Cb5", 69)]
    assert not first["lines"][1]["attacks"]  # Voice 2 starts exactly at the exclusive end.
    assert second["lines"][0]["carry"] == [tied]
    assert not second["lines"][0]["attacks"]
    assert tail["lines"][0]["previous"] == [tied]
    assert not tail["lines"][0]["carry"]


def test_cue_and_grace_do_not_count_as_attacks(movement: Path, capsys: pytest.CaptureFixture[str]) -> None:
    query(movement, "--json", "--window", "2", "3", "P1#2")
    (line,) = json.loads(capsys.readouterr().out)["windows"][0]["lines"]
    assert line["staff"] == "P1#2" and not line["carry"] and not line["attacks"]


def test_all_seats_and_silent_voices(movement: Path, capsys: pytest.CaptureFixture[str]) -> None:
    query(movement, "--window", "1:1.5", "2", "P1#2,clarinet", "woodwinds", "--window", "1:1.5", "2", "--json")
    requested, all_staves = json.loads(capsys.readouterr().out)["windows"]
    lines = requested["lines"]
    assert lines == all_staves["lines"]
    assert [(r["staff"], r["voice"]) for r in lines] == [
        ("P1#1", "1"),
        ("P1#1", "2"),
        ("P1#2", "3"),
        ("P2", None),
    ]
    assert lines[1]["attacks"][0]["pos"] == "1:1.5"
    assert all(not r["carry"] and not r["attacks"] for r in lines[2:])


def test_plain_report_distinguishes_carry_from_silence(movement: Path, capsys: pytest.CaptureFixture[str]) -> None:
    query(movement, "--window", "1", "1:1.5", "clarinet")
    report = capsys.readouterr().out
    assert "full.musicxml" in report
    assert all(word in report for word in ("previous", "carry", "attacks", "F#4", "E4"))
    assert any("P1#2" in line and "silent" in line for line in report.splitlines())


def test_unmatched_tie_stop_after_a_rest_does_not_bridge_the_gap(
    movement: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    path = movement / "score/full.musicxml"
    xml = path.read_text(encoding="utf-8").replace(
        "</time></attributes>", "</time></attributes><note><rest/><duration>2</duration></note>"
    ).replace('<duration>4</duration><tie type="stop"/>', '<duration>2</duration><tie type="stop"/>')
    path.write_text(xml, encoding="utf-8")
    query(movement, "--window", "2", "2:2", "P1#1", "--json")
    line = json.loads(capsys.readouterr().out)["windows"][0]["lines"][0]
    assert not line["carry"]
    assert {n["written"] for n in line["previous"]} == {"F#4", "Cb5"}
    assert not line["attacks"]
    assert [n["pos"] for n in line["unresolved"]] == ["2:1.5"]
    assert line["unresolved"][0]["openStart"]
    assert line["previous"][0]["openEnd"]
    query(movement, "--window", "2", "2:2", "P1#1")
    report = capsys.readouterr().out
    row = next(line for line in report.splitlines() if "unresolved" in line)
    assert "?2:1.5" in row and "silent" not in row and "attacks" not in row

    for ties, expected in (("merge", []), ("split", ["2:1.5"])):
        args = [
            "inspect_score_facts.py", "transcribe", "--movement", str(movement), "--staves", "P1#1",
            "--start", "2", "--end", "3", "--ties", ties, "--json",
        ]
        with patch("sys.argv", args), pytest.raises(SystemExit) as exc:
            cli.main()
        assert exc.value.code == 0
        voice = json.loads(capsys.readouterr().out)["lines"][0]
        assert [n["pos"] for n in voice["attacks"]] == expected


@pytest.mark.parametrize("bad", [("1", "1"), ("2", "1"), ("0:2", "1"), ("oops", "1"), ("1", "2", "P9")])
def test_invalid_batch_has_no_partial_output(
    movement: Path, capsys: pytest.CaptureFixture[str], bad: tuple[str, ...]
) -> None:
    query(movement, "--json", "--window", "0", "1", "--window", *bad, status=2)
    result = capsys.readouterr()
    assert not result.out and result.err and "Traceback" not in result.err


@pytest.mark.parametrize("other_id", ["hat", "bell"])
def test_percussion_ties_require_matching_instruments(
    movement: Path, capsys: pytest.CaptureFixture[str], other_id: str
) -> None:
    path = movement / "score/full.musicxml"
    xml = path.read_text(encoding="utf-8")
    for duration, tie, instrument in [(2, "start", "hat"), (6, "stop", other_id)]:
        xml = xml.replace(
            f'<forward><duration>{duration}</duration></forward>',
            f'<note><unpitched/><duration>{duration}</duration><tie type="{tie}"/>'
            f'<instrument id="{instrument}"/></note>',
        )
    path.write_text(xml, encoding="utf-8")
    query(movement, "--json", "--window", "1", "2", "P2")
    (line,) = json.loads(capsys.readouterr().out)["windows"][0]["lines"]
    assert not line["attacks"]
    assert bool(line["carry"]) == (other_id == "hat")
    assert bool(line["unresolved"]) == (other_id != "hat")
