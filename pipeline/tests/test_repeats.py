"""Tests for MusicXML repeat/volta state machine, Measure Grid segment assembly, and alignment invariants."""

from __future__ import annotations

import xml.etree.ElementTree as ET

import pytest

from align_audio import _alignments_have_equivalent_segments, assemble_performance_timeline
from invariants import InvariantError, assert_alignment_invariants
from meter import compile_measure_grid, measure_start_tick, total_movement_ticks
from repeat_structure import (
    extract_repeat_structure_from_root,
    parse_repeat_graph_from_root,
    parse_segments_arg,
    total_segments_ticks,
    validate_segments,
)


def _make_score_xml(measures_xml: str) -> ET.Element:
    xml = f"""<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <part-list><score-part id="P1"><part-name>Violin 1</part-name></score-part></part-list>
  <part id="P1">{measures_xml}</part>
</score-partwise>"""
    return ET.fromstring(xml)


def test_extract_no_repeats() -> None:
    ms = "".join(
        f'<measure number="{i}"><note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration></note></measure>'
        for i in range(1, 5)
    )
    rs = extract_repeat_structure_from_root(_make_score_xml(ms))
    assert not rs.has_repeats
    assert rs.default_taken_segments == ((1, 4),)
    assert rs.default_skipped_segments == ((1, 4),)


def test_extract_binary_two_repeats() -> None:
    parts = []
    for i in range(1, 9):
        bl = ""
        if i == 1 or i == 5:
            bl += '<barline location="left"><repeat direction="forward"/></barline>'
        if i == 4 or i == 8:
            bl += '<barline location="right"><repeat direction="backward"/></barline>'
        parts.append(f'<measure number="{i}">{bl}</measure>')
    rs = extract_repeat_structure_from_root(_make_score_xml("".join(parts)))
    assert rs.has_repeats
    assert rs.default_taken_segments == ((1, 4), (1, 8), (5, 8))
    assert rs.default_skipped_segments == ((1, 8),)


def test_extract_back_to_back_right_barline_repeat() -> None:
    """`:||:` encoded as backward+forward repeat on right barline of m.4 starts next repeat at m.5."""
    parts = []
    for i in range(1, 9):
        bl = ""
        if i == 4:
            bl = '<barline location="right"><repeat direction="backward"/><repeat direction="forward"/></barline>'
        elif i == 8:
            bl = '<barline location="right"><repeat direction="backward"/></barline>'
        parts.append(f'<measure number="{i}">{bl}</measure>')
    rs = extract_repeat_structure_from_root(_make_score_xml("".join(parts)))
    assert rs.has_repeats
    assert rs.default_taken_segments == ((1, 4), (1, 8), (5, 8))
    assert rs.default_skipped_segments == ((1, 8),)


def test_extract_sonata_exposition_with_volta_1_2() -> None:
    parts = []
    for i in range(1, 11):
        bl = ""
        if i == 4:
            bl = '<barline location="left"><ending number="1" type="start">1.</ending></barline>'
        elif i == 5:
            bl = '<barline location="right"><ending number="1" type="stop"/><repeat direction="backward"/></barline>'
        elif i == 6:
            bl = '<barline location="left"><ending number="2" type="start">2.</ending></barline>'
        parts.append(f'<measure number="{i}">{bl}</measure>')
    rs = extract_repeat_structure_from_root(_make_score_xml("".join(parts)))
    assert rs.has_repeats
    assert rs.default_taken_segments == ((1, 5), (1, 3), (6, 10))
    assert rs.default_skipped_segments == ((1, 3), (6, 10))


def test_state_machine_nested_repeats_and_multi_pass_voltas() -> None:
    # Nested repeats: outer ||: m.1 .. [inner ||: m.2..3 :||] .. m.4 :||
    # Inner pass counter resets when outer loops back to m.1
    nested = [
        '<measure number="1"><barline location="left"><repeat direction="forward"/></barline></measure>',
        '<measure number="2"><barline location="left"><repeat direction="forward"/></barline></measure>',
        '<measure number="3"><barline location="right"><repeat direction="backward"/></barline></measure>',
        '<measure number="4"><barline location="right"><repeat direction="backward"/></barline></measure>',
    ]
    rs_nested = extract_repeat_structure_from_root(_make_score_xml("".join(nested)))
    assert rs_nested.has_repeats
    assert rs_nested.default_taken_segments == ((1, 3), (2, 4), (1, 3), (2, 4))
    assert rs_nested.default_skipped_segments == ((1, 4),)

    # Multi-pass volta ("1, 2" + "3") — works even when MusicXML omits `times="3"`
    multi_volta = [
        '<measure number="1"></measure>',
        '<measure number="2"><barline location="left"><ending number="1, 2" type="start">1., 2.</ending></barline>'
        '<barline location="right"><ending number="1, 2" type="stop"/><repeat direction="backward"/></barline></measure>',
        '<measure number="3"><barline location="left"><ending number="3" type="start">3.</ending></barline></measure>',
    ]
    rs_multi = extract_repeat_structure_from_root(_make_score_xml("".join(multi_volta)))
    assert rs_multi.default_taken_segments == ((1, 2), (1, 2), (1, 1), (3, 3))
    assert rs_multi.default_skipped_segments == ((1, 1), (3, 3))

    # Multi-measure, multi-pass volta (m.2 starts "1, 2", m.3 stops "1, 2" + :||, m.4 is "3")
    # must stay ONE volta group (never re-playing m.2 on pass 3!)
    multi_bar_volta = [
        '<measure number="1"></measure>',
        '<measure number="2"><barline location="left"><ending number="1, 2" type="start">1., 2.</ending></barline></measure>',
        '<measure number="3"><barline location="right"><ending number="1, 2" type="stop"/><repeat direction="backward"/></barline></measure>',
        '<measure number="4"><barline location="left"><ending number="3" type="start">3.</ending></barline></measure>',
    ]
    rs_mb = extract_repeat_structure_from_root(_make_score_xml("".join(multi_bar_volta)))
    assert rs_mb.default_taken_segments == ((1, 3), (1, 3), (1, 1), (4, 4))
    assert rs_mb.default_skipped_segments == ((1, 1), (4, 4))

    # Separate 1st and 2nd backward voltas + unbracketed continuation m.4: [1. m.2 :||] [2. m.3 :||] m.4
    # Exit pass is 3 so skipped playback visits ONLY (1, 1), (4, 4) — not m.3!
    sep_unbracketed = [
        '<measure number="1"></measure>',
        '<measure number="2"><barline location="left"><ending number="1" type="start">1.</ending></barline>'
        '<barline location="right"><ending number="1" type="stop"/><repeat direction="backward"/></barline></measure>',
        '<measure number="3"><barline location="left"><ending number="2" type="start">2.</ending></barline>'
        '<barline location="right"><ending number="2" type="stop"/><repeat direction="backward"/></barline></measure>',
        '<measure number="4"></measure>',
    ]
    rs_su = extract_repeat_structure_from_root(_make_score_xml("".join(sep_unbracketed)))
    assert rs_su.default_taken_segments == ((1, 2), (1, 1), (3, 3), (1, 1), (4, 4))
    assert rs_su.default_skipped_segments == ((1, 1), (4, 4))

    # Separate 1st and 2nd backward voltas + 3rd exit ending: [1. m.2 :||] [2. m.3 :||] [3. m.4]
    sep_voltas = [
        '<measure number="1"></measure>',
        '<measure number="2"><barline location="left"><ending number="1" type="start">1.</ending></barline>'
        '<barline location="right"><ending number="1" type="stop"/><repeat direction="backward"/></barline></measure>',
        '<measure number="3"><barline location="left"><ending number="2" type="start">2.</ending></barline>'
        '<barline location="right"><ending number="2" type="stop"/><repeat direction="backward"/></barline></measure>',
        '<measure number="4"><barline location="left"><ending number="3" type="start">3.</ending></barline></measure>',
    ]
    rs_sep = extract_repeat_structure_from_root(_make_score_xml("".join(sep_voltas)))
    assert rs_sep.default_taken_segments == ((1, 2), (1, 1), (3, 3), (1, 1), (4, 4))
    assert rs_sep.default_skipped_segments == ((1, 1), (4, 4))


def test_extract_explicit_repeat_times_and_step_cap() -> None:
    parts = [
        '<measure number="1"></measure>',
        '<measure number="2"><barline location="right"><repeat direction="backward" times="3"/></barline></measure>',
    ]
    rs = extract_repeat_structure_from_root(_make_score_xml("".join(parts)))
    assert rs.has_repeats
    assert rs.default_taken_segments == ((1, 2), (1, 2), (1, 2))
    assert rs.default_skipped_segments == ((1, 2),)

    # Unbounded repeat times hits simulator step limit cleanly with --segments guidance
    huge = [
        '<measure number="1"></measure>',
        '<measure number="2"><barline location="right"><repeat direction="backward" times="999999"/></barline></measure>',
    ]
    graph = parse_repeat_graph_from_root(_make_score_xml("".join(huge)))
    with pytest.raises(ValueError, match="exceeded safe limit"):
        graph.simulate_playback(take_repeats=True)

    # Skip simulation never executes jumps and succeeds in O(N) steps
    assert graph.simulate_playback(take_repeats=False) == ((1, 2),)


def test_assemble_performance_timeline_and_invariants() -> None:
    urtext_grid = [{"m": i, "offsetQl": float((i - 1) * 4), "durQl": 4.0, "tick": (i - 1) * 1920} for i in range(1, 11)]
    occ = [{"start_ql": 0.0, "dur_ql": 4.0, "pitch": 60, "velocity": 80, "instrument": "Vln"}]
    att = [dict(occ[0])]
    segs = parse_segments_arg("1-5,1-3,6-10")
    perf_grid, perf_occ, perf_att, total_ql, total_ticks = assemble_performance_timeline(
        urtext_grid, occ, att, segs
    )
    assert len(perf_grid) == 13
    assert perf_grid[5]["m"] == 1 and perf_grid[5]["pass"] == 2
    assert total_ql == 52.0
    assert total_ticks == 13 * 1920

    # Measure Grid IR handles pickup + short closing bar + D.C. repeat after short bar with zero special cases
    short_close_grid = [
        {"m": 0, "offsetQl": 0.0, "durQl": 1.0, "tick": 0},
        {"m": 1, "offsetQl": 1.0, "durQl": 4.0, "tick": 480},
        {"m": 2, "offsetQl": 5.0, "durQl": 3.0, "tick": 2400},
    ]
    short_grid = compile_measure_grid(
        {
            "numerator": 4,
            "denominator": 4,
            "totalMeasures": 2,
            "irregularBars": [{"m": 0, "ticks": 480}, {"m": 2, "ticks": 1440}],
        }
    )
    for row in short_close_grid:
        assert row["tick"] == measure_start_tick(int(row["m"]), short_grid)
    assert total_movement_ticks(short_grid) == 3840

    sc_grid, _, _, sc_ql, sc_ticks = assemble_performance_timeline(short_close_grid, occ, att, [(0, 2)])
    assert sc_ql == 8.0
    assert sc_ticks == 3840 == total_segments_ticks([(0, 2)], short_grid)
    # Exact 480-TPQ linear interpolation inside the 3-beat short closing bar at 120 BPM (0.5s/quarter)
    sec_per_ql = 0.5
    sc_pts = [(row["offsetQl"] * sec_per_ql, row["tick"]) for row in sc_grid] + [(sc_ql * sec_per_ql, sc_ticks)]
    t0, tk0 = sc_pts[-2]
    t1, tk1 = sc_pts[-1]
    assert (t0, tk0) == (2.5, 2400)
    assert (t1, tk1) == (4.0, 3840)
    for t_probe, exp_tick in ((2.5, 2400), (3.0, 2880), (3.5, 3360), (3.75, 3600), (4.0, 3840)):
        got_tick = tk0 + ((t_probe - t0) / (t1 - t0)) * (tk1 - tk0)
        assert got_tick == pytest.approx(exp_tick)

    # D.C. al Fine jumping AFTER a short closing bar works seamlessly too!
    dc_grid, _, _, dc_ql, dc_ticks = assemble_performance_timeline(short_close_grid, occ, att, [(0, 2), (1, 1)])
    assert dc_ql == 12.0
    assert dc_ticks == 5760 == total_segments_ticks([(0, 2), (1, 1)], short_grid)
    assert dc_grid[-1]["tick"] == 3840  # m.1 pass 2 starts immediately after actual 3840 end of m.2

    assert len(perf_occ) == 2
    assert len(perf_att) == 2

    meter = {"numerator": 4, "denominator": 4, "totalMeasures": 10}
    assert total_segments_ticks(segs, meter) == total_ticks
    assert validate_segments(segs, 1, 10) == []

    payload = {
        "schemaVersion": 2,
        "recordingId": "test",
        "label": "Test",
        "durationSec": 26.0,
        "segments": [[a, b] for a, b in segs],
        "points": [
            {"tick": 0, "m": 1, "beat": 1, "pass": 1, "timeSec": 0.0},
            {"tick": total_ticks, "m": 11, "beat": 1, "timeSec": 26.0},
        ],
    }
    assert_alignment_invariants(payload, expected_total_ticks=total_ticks, min_m=1, max_m=10)

    bad = {**payload, "segments": [[1, 12]]}
    with pytest.raises(InvariantError):
        assert_alignment_invariants(bad, expected_total_ticks=total_ticks, min_m=1, max_m=10)

    # Equivalent linear segment representations (dense, sparse, final 1/4 bar) compare equal
    linear_omitted = {"points": [{"m": 1, "tick": 0}, {"m": 8, "tick": 13440}, {"m": 9, "tick": 15360}]}
    linear_sparse = {"points": [{"m": 1, "beat": 1, "tick": 0}, {"m": 9, "beat": 1, "tick": 15360}]}
    linear_explicit = {**linear_omitted, "segments": [[1, 8]]}
    linear_split = {**linear_omitted, "segments": [[1, 4], [5, 8]]}
    assert _alignments_have_equivalent_segments(linear_omitted, linear_explicit)
    assert _alignments_have_equivalent_segments(linear_sparse, linear_explicit)
    assert _alignments_have_equivalent_segments(linear_omitted, linear_split)

    # Final 1/4 measure (m.1=4/4, m.2=1/4 -> 2400 ticks) with terminal beat 1 matches explicit [[1,2]]
    one_beat_omitted = {"points": [{"m": 1, "beat": 1, "tick": 0}, {"m": 2, "beat": 1, "tick": 2400}]}
    one_beat_explicit = {**one_beat_omitted, "segments": [[1, 2]]}
    assert _alignments_have_equivalent_segments(one_beat_omitted, one_beat_explicit)
    assert not _alignments_have_equivalent_segments(
        {"points": [{"m": 1, "tick": 0}, {"m": 227, "tick": 902880}], "segments": [[1, 72], [1, 70], [73, 226]]},
        {"points": [{"m": 1, "tick": 0}, {"m": 227, "tick": 676800}], "segments": [[1, 70], [73, 226]]},
    )
