"""`condense_score.py --by instrument`: one staff per instrument, in score order, at the written octave."""

import xml.etree.ElementTree as ET
from pathlib import Path

import pytest

from condense_score import reduce_score

OCTAVE_DOWN = "<transpose><diatonic>0</diatonic><chromatic>0</chromatic><octave-change>-1</octave-change></transpose>"
OCTAVE_UP = "<transpose><diatonic>0</diatonic><chromatic>0</chromatic><octave-change>1</octave-change></transpose>"


def _part(pid: str, notes: str, transpose: str = "") -> str:
    return f"""<part id="{pid}"><measure number="1">
      <attributes><divisions>1</divisions><key><fifths>0</fifths></key>
        <time><beats>4</beats><beat-type>4</beat-type></time>{transpose}</attributes>
      {notes}</measure></part>"""


def _whole(step: str, octave: int) -> str:
    return f"<note><pitch><step>{step}</step><octave>{octave}</octave></pitch><duration>4</duration><type>whole</type></note>"


def _score(parts: list[tuple[str, str, str]]) -> str:
    part_list = "".join(f'<score-part id="P{i}"><part-name>{name}</part-name></score-part>' for i, (name, _, _) in enumerate(parts))
    body = "".join(_part(f"P{i}", notes, tr) for i, (_, notes, tr) in enumerate(parts))
    return f'<score-partwise version="3.1"><part-list>{part_list}</part-list>{body}</score-partwise>'


def test_one_staff_per_instrument_in_score_order(tmp_path: Path) -> None:
    unpitched = "<note><unpitched><display-step>C</display-step><display-octave>5</display-octave></unpitched><duration>4</duration><type>whole</type></note>"
    src = tmp_path / "full.musicxml"
    src.write_text(
        _score([
            ("Viola", _whole("C", 4), ""),
            ("Flute 1", _whole("G", 5), ""),
            ("Flute 2", _whole("E", 5), ""),
            ("Piccolo", _whole("D", 5), OCTAVE_UP),
            ("Contrabass", _whole("E", 2), OCTAVE_DOWN),
            ("Holzklapper", unpitched, ""),
        ]),
        encoding="utf-8",
    )
    dst = tmp_path / "out.musicxml"
    report = reduce_score(src, dst, by="instrument")

    assert report["groups"] == ["piccolo", "flute", "viola", "contrabass"]
    root = ET.parse(dst).getroot()
    assert [sp.findtext("part-name") for sp in root.iter("score-part")] == ["Piccolo", "Flute", "Viola", "Contrabass"]
    assert root.find(".//words") is None

    def pitches(i: int) -> list[str]:
        part = root.findall("part")[i]
        return sorted(f"{n.findtext('pitch/step')}{n.findtext('pitch/octave')}" for n in part.iter("note") if n.find("pitch") is not None)

    # Flute 1 + 2 share one staff; piccolo and contrabass sit at their written octave.
    assert pitches(0) == ["D5"]
    assert pitches(1) == ["E5", "G5"]
    assert pitches(3) == ["E2"]
    viola_clef = root.findall("part")[2].find(".//clef")
    assert viola_clef is not None and (viola_clef.findtext("sign"), viola_clef.findtext("line")) == ("C", "3")


def test_unknown_pitched_part_fails_fast(tmp_path: Path) -> None:
    src = tmp_path / "full.musicxml"
    src.write_text(_score([("Theremin", _whole("C", 5), "")]), encoding="utf-8")
    with pytest.raises(ValueError, match="Theremin"):
        reduce_score(src, tmp_path / "out.musicxml", by="instrument")
