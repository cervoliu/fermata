"""Schema contract & xcheck_cards allowlist regression tests."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from invariants import SCHEMAS_DIR, validate_against_schema
from condense_score import FAMILY_SPECS
from meter import compile_measure_grid, extract_meter_spec_from_musicxml
from score_roster import extract_score_roster
from xcheck_cards import (
    CANONICAL_FAMILIES,
    check_harmony,
    check_movement,
    classify_part,
    parse_musicxml_root,
    validate_mvt_overlay,
)


def _build_synthetic_movement(tmp_path: Path) -> Path:
    """Create a minimal, schema-valid 4-bar synthetic movement bundle."""
    work_dir = tmp_path / "synthetic-work"
    mvt_dir = work_dir / "movements" / "m1"
    (mvt_dir / "score").mkdir(parents=True)
    (mvt_dir / "guide").mkdir(parents=True)
    (mvt_dir / "alignments").mkdir(parents=True)
    (mvt_dir / "i18n").mkdir(parents=True)

    # 3/8 time, pickup (m.0) + 4 full bars (m.1..m.4), 2 parts (Woodwinds, Strings High)
    study_xml = """<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">
  <part-list>
    <score-part id="P1"><part-name>Woodwinds</part-name></score-part>
    <score-part id="P2"><part-name>Violin I</part-name></score-part>
  </part-list>
  <part id="P1">
    <measure number="0" implicit="yes">
      <attributes>
        <divisions>2</divisions>
        <key><fifths>-4</fifths></key>
        <time><beats>3</beats><beat-type>8</beat-type></time>
        <clef><sign>G</sign><line>2</line></clef>
      </attributes>
      <note><pitch><step>E</step><alter>-1</alter><octave>5</octave></pitch><duration>1</duration><type>eighth</type></note>
    </measure>
    <measure number="1">
      <note><pitch><step>A</step><alter>-1</alter><octave>5</octave></pitch><duration>3</duration><type>quarter</type><dot/></note>
    </measure>
    <measure number="2">
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>3</duration><type>quarter</type><dot/></note>
    </measure>
    <measure number="3">
      <note><pitch><step>B</step><alter>-1</alter><octave>4</octave></pitch><duration>3</duration><type>quarter</type><dot/></note>
    </measure>
    <measure number="4">
      <note><pitch><step>A</step><alter>-1</alter><octave>4</octave></pitch><duration>3</duration><type>quarter</type><dot/></note>
    </measure>
  </part>
  <part id="P2">
    <measure number="0" implicit="yes">
      <attributes>
        <divisions>2</divisions>
        <key><fifths>-4</fifths></key>
        <time><beats>3</beats><beat-type>8</beat-type></time>
        <clef><sign>G</sign><line>2</line></clef>
      </attributes>
      <note><pitch><step>E</step><alter>-1</alter><octave>4</octave></pitch><duration>1</duration><type>eighth</type></note>
    </measure>
    <measure number="1">
      <note><pitch><step>A</step><alter>-1</alter><octave>4</octave></pitch><duration>3</duration><type>quarter</type><dot/></note>
    </measure>
    <measure number="2">
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>3</duration><type>quarter</type><dot/></note>
    </measure>
    <measure number="3">
      <note><pitch><step>B</step><alter>-1</alter><octave>4</octave></pitch><duration>3</duration><type>quarter</type><dot/></note>
    </measure>
    <measure number="4">
      <note><pitch><step>A</step><alter>-1</alter><octave>4</octave></pitch><duration>3</duration><type>quarter</type><dot/></note>
    </measure>
  </part>
</score-partwise>
"""
    (mvt_dir / "score" / "full.musicxml").write_text(study_xml, encoding="utf-8")
    (work_dir / "work.json").write_text(
        json.dumps({"locales": ["en", "zh-CN"], "movements": [{"id": "m1", "paths": {"score": "score/full.musicxml"}}]}),
        encoding="utf-8",
    )
    (work_dir / "i18n").mkdir()
    (work_dir / "i18n" / "zh-CN.json").write_text(json.dumps({"title": "测试作品"}), encoding="utf-8")
    study_roster = extract_score_roster(parse_musicxml_root(mvt_dir / "score" / "full.musicxml"), classify_part)

    form_doc = {
        "sections": [
            {
                "id": "A1",
                "label": "Opening Statement",
                "shortLabel": "A1",
                "key": "Ab major",
                "tempo": "Andante",
                "mStart": 0,
                "mEnd": 2,
                "color": "#2b7a9b",
                "subs": [{"id": "A1-a", "label": "Theme A", "mStart": 0, "mEnd": 2}],
            },
            {
                "id": "A2",
                "label": "Closing Cadence",
                "shortLabel": "A2",
                "key": "Ab major",
                "tempo": "Andante",
                "mStart": 3,
                "mEnd": 4,
                "color": "#7b5e3b",
                "subs": [{"id": "A2-a", "label": "Cadence", "mStart": 3, "mEnd": 4}],
            },
        ]
    }
    motifs_doc = {
        "schemaVersion": 3,
        "staffRosterHash": study_roster.roster_hash,
        "motifs": [
            {
                "id": "M1",
                "code": "M1",
                "name": "Opening Theme",
                "color": "#2b7a9b",
                "description": "Primary melodic motif introduced on the pickup.",
                "prototypeId": "M1-1",
                "occurrences": [
                    {
                        "id": "M1-1",
                        "start": {"m": 0, "beat": 1},
                        "end": {"m": 3, "beat": 1},
                        "staves": ["P2"],
                        "target": {"families": ["strings_high"], "instruments": ["violin_1"]},
                        "role": "exposition",
                        "note": "Initial theme statement in Violin I.",
                    }
                ],
            }
        ],
    }
    commentary_doc = {
        "entries": [
            {
                "id": "c-a1-open",
                "mStart": 0,
                "mEnd": 2,
                "sectionId": "A1",
                "focus": {"families": ["strings_high"], "instruments": ["violin_1"]},
                "motifIds": ["M1"],
                "beginner": {
                    "title": "Opening Phrase",
                    "body": "Violin I introduces the primary motif over a gentle 3/8 pulse.",
                },
                "advanced": {
                    "title": "Pickup & Tonic Prolongation",
                    "body": "An anacrusis on scale-degree 5 resolves directly to tonic Ab.",
                },
            },
            {
                "id": "c-a2-close",
                "mStart": 3,
                "mEnd": 4,
                "sectionId": "A2",
                "focus": {"families": ["woodwinds"]},
                "motifIds": [],
                "beginner": {
                    "title": "Closing Resolution",
                    "body": "Woodwinds and strings settle onto the final tonic chord.",
                },
                "advanced": {
                    "title": "Authentic Cadence",
                    "body": "Supertonic motion in m.3 resolves to tonic in m.4.",
                },
            },
        ]
    }
    alignment_doc = {
        "schemaVersion": 2,
        "recordingId": "synthetic-demo",
        "label": "Synthetic Demo",
        "durationSec": 12.0,
        "points": [
            {"tick": 0, "m": 0, "beat": 1, "timeSec": 0.0, "isPin": True},
            {"tick": 240, "m": 1, "beat": 1, "timeSec": 1.0, "isPin": True},
            {"tick": 960, "m": 2, "beat": 1, "timeSec": 4.0},
            {"tick": 1680, "m": 3, "beat": 1, "timeSec": 7.0},
            {"tick": 2400, "m": 4, "beat": 1, "timeSec": 10.0},
            {"tick": 3120, "m": 4, "beat": 3, "timeSec": 12.0, "isPin": True},
        ],
    }
    zh_overlay = {
        "form": {
            "sections": {"A1": {"label": "引子与陈述", "shortLabel": "A1"}},
            "subs": {"A1-a": {"label": "主题 A"}},
        },
        "motifs": {
            "M1": {"name": "开篇主题", "description": "弱起引入的主旋律动机。"},
        },
        "commentary": {
            "c-a1-open": {
                "beginner": {"title": "开篇乐句", "body": "第一小提琴在 3/8 拍中引出主旋律。"},
            }
        },
    }

    (mvt_dir / "guide" / "form.json").write_text(json.dumps(form_doc), encoding="utf-8")
    (mvt_dir / "guide" / "motifs.json").write_text(json.dumps(motifs_doc), encoding="utf-8")
    (mvt_dir / "guide" / "commentary.json").write_text(json.dumps(commentary_doc), encoding="utf-8")
    (mvt_dir / "alignments" / "demo.alignment.json").write_text(json.dumps(alignment_doc), encoding="utf-8")
    (mvt_dir / "i18n" / "zh-CN.json").write_text(json.dumps(zh_overlay), encoding="utf-8")
    return mvt_dir


def test_family_vocabulary_matches_json_schema() -> None:
    common = json.loads((SCHEMAS_DIR / "common.schema.json").read_text(encoding="utf-8"))
    schema_families = set(common["$defs"]["OrchestralFamilyId"]["enum"])
    assert set(FAMILY_SPECS.keys()).issubset(schema_families)
    assert CANONICAL_FAMILIES == schema_families


def test_synthetic_movement_json_files_match_schemas(tmp_path: Path) -> None:
    mvt_dir = _build_synthetic_movement(tmp_path)
    checks = [
        (mvt_dir / "guide/form.json", "guide.schema.json", "FormFile"),
        (mvt_dir / "guide/motifs.json", "guide.schema.json", "MotifsFile"),
        (mvt_dir / "guide/commentary.json", "guide.schema.json", "CommentaryFile"),
        (mvt_dir / "alignments/demo.alignment.json", "alignment.schema.json", None),
    ]
    for path, sfile, sdef in checks:
        doc = json.loads(path.read_text(encoding="utf-8"))
        errs = validate_against_schema(doc, sfile, def_name=sdef)
        assert errs == [], f"{path.name} schema violations: {errs}"


def test_motif_tier_is_primary_or_secondary(tmp_path: Path) -> None:
    mvt_dir = _build_synthetic_movement(tmp_path)
    doc = json.loads((mvt_dir / "guide/motifs.json").read_text(encoding="utf-8"))
    doc["motifs"][0]["tier"] = "secondary"
    assert validate_against_schema(doc, "guide.schema.json", def_name="MotifsFile") == []
    doc["motifs"][0]["tier"] = "sub"
    assert validate_against_schema(doc, "guide.schema.json", def_name="MotifsFile") != []


def test_xcheck_passes_on_synthetic_movement(tmp_path: Path) -> None:
    mvt_dir = _build_synthetic_movement(tmp_path)
    assert check_movement(mvt_dir) == 0


def test_concise_advanced_notes_have_no_warnings(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    mvt_dir = _build_synthetic_movement(tmp_path)
    path = mvt_dir / "guide/commentary.json"
    doc = json.loads(path.read_text())
    doc["entries"][0]["advanced"]["body"] = "• Pickup\n  \n• Tonic arrival\n• Strings sustain"
    path.write_text(json.dumps(doc))

    assert check_movement(mvt_dir, json_output=True) == 0
    report = json.loads(capsys.readouterr().out)
    assert report["ok"] is True
    assert report["warnings"] == []


def test_advanced_warnings_are_nonblocking(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    mvt_dir = _build_synthetic_movement(tmp_path)
    path = mvt_dir / "guide/commentary.json"
    doc = json.loads(path.read_text())
    doc["entries"][0]["advanced"] = {
        "title": "M. 0–2 " + "theme " * 9,
        "body": "phrase " * 38 + "\nsecond\nthird\nfourth",
    }
    path.write_text(json.dumps(doc))
    overlay = mvt_dir / "i18n/zh-CN.json"
    zh = json.loads(overlay.read_text())
    zh["commentary"]["c-a1-open"]["advanced"] = {
        "title": "m.0—2 " + "主题" * 8,
        "body": "弦" * 63 + "\n风\n铜\n鼓",
    }
    overlay.write_text(json.dumps(zh))

    assert check_movement(mvt_dir, json_output=True) == 0
    report = json.loads(capsys.readouterr().out)
    assert report["ok"] is True
    assert report["issues"] == []
    warnings = report["warnings"]
    assert len(warnings) == 8
    for ctx in ("commentary c-a1-open.advanced", "overlay zh-CN.json.commentary.c-a1-open.advanced"):
        for reason in ("title duplicates bar range", "title too long", "body has 4 non-empty lines", "body too long"):
            assert any(msg.startswith(f"{ctx}: {reason}") for msg in warnings)

    assert check_movement(mvt_dir) == 0
    assert "[xcheck] 8 warning(s):" in capsys.readouterr().out


def test_overlay_allowlist_rejects_structural_keys_orphans_and_bad_types(tmp_path: Path) -> None:
    bad_overlay = tmp_path / "bad.json"
    bad_overlay.write_text(
        json.dumps(
            {
                "form": {
                    "sections": ["not-a-dict"],
                    "subs": {"A1-a": {"label": "ok", "mStart": 0}},
                },
                "motifs": {
                    "M1": {"name": "ok", "color": "#000000"},
                },
                "lyrics": {
                    "ghost": {"mStart": 1, "translation": "bad"},
                },
            }
        ),
        encoding="utf-8",
    )
    issues: list[str] = []
    validate_mvt_overlay(
        ov_path=bad_overlay,
        part_ids={"P1", "P2", "P3", "P4"},
        form_ids={"A1"},
        sub_ids={"A1-a"},
        motif_spans_by_motif={"M1": {"M1-s1"}},
        commentary_ids={"c-a1-open"},
        lyric_ids=set(),
        issues=issues,
        warnings=[],
    )
    joined = "\n".join(issues)
    assert "expected object" in joined
    assert "forbidden/unexpected key 'mStart'" in joined
    assert "forbidden key 'color'" in joined
    assert "orphan lyricId 'ghost'" in joined


def test_direction_v2_schema_and_xcheck(tmp_path: Path) -> None:
    mvt_dir = _build_synthetic_movement(tmp_path)
    root = parse_musicxml_root(mvt_dir / "score/full.musicxml")
    roster = extract_score_roster(root, classify_part)

    # 1. Valid sparse v2 direction file (focus + overview + touching boundary + terminal sentinel)
    valid_doc = {
        "schemaVersion": 2,
        "staffRosterHash": roster.roster_hash,
        "shots": [
            {
                "id": "open-focus",
                "start": {"m": 0, "beat": 1},
                "end": {"m": 3},
                "primary": ["P2"],
                "context": ["P1"],
                "fill": "auto",
            },
            {
                "id": "cadence-overview",
                "start": {"m": 3},
                "end": {"m": 5},
                "intent": "overview",
                "transition": "cut",
            },
        ],
    }
    assert validate_against_schema(valid_doc, "guide.schema.json", def_name="DirectionFile") == []
    (mvt_dir / "guide/direction.json").write_text(json.dumps(valid_doc), encoding="utf-8")
    assert check_movement(mvt_dir) == 0

    # 2. Schema rejects overview carrying focus-only `primary`
    bad_overview = {
        "schemaVersion": 2,
        "staffRosterHash": roster.roster_hash,
        "shots": [
            {
                "id": "bad-ovw",
                "start": {"m": 1},
                "end": {"m": 3},
                "intent": "overview",
                "primary": ["P1"],
            }
        ],
    }
    assert validate_against_schema(bad_overview, "guide.schema.json", def_name="DirectionFile") != []

    # 3. xcheck rejects roster hash mismatch & overlapping compatible passes
    bad_hash_and_overlap = {
        "schemaVersion": 2,
        "staffRosterHash": "0" * 16,
        "shots": [
            {"id": "a", "start": {"m": 1}, "end": {"m": 4}, "primary": ["P1"]},
            {"id": "b", "start": {"m": 3}, "end": {"m": 5}, "pass": 1, "primary": ["P2"]},
        ],
    }
    (mvt_dir / "guide/direction.json").write_text(json.dumps(bad_hash_and_overlap), encoding="utf-8")
    assert check_movement(mvt_dir) == 1


def test_xcheck_catches_non_demo_alignment_missing_mvt_i18n_and_mxl_container(tmp_path: Path) -> None:
    import zipfile

    mvt_dir = _build_synthetic_movement(tmp_path)
    work_dir = mvt_dir.parent.parent
    (work_dir / "work.json").write_text(
        json.dumps(
            {"locales": ["en", "zh-CN"], "movements": [{"id": mvt_dir.name, "paths": {"score": "score/full.musicxml"}}]}
        ),
        encoding="utf-8",
    )
    assert check_movement(mvt_dir) == 0

    # Removing movement i18n must fail even when work-level i18n/zh-CN.json exists
    mvt_zh = mvt_dir / "i18n" / "zh-CN.json"
    saved_zh = mvt_zh.read_text(encoding="utf-8")
    mvt_zh.unlink()
    assert check_movement(mvt_dir) == 1
    mvt_zh.write_text(saved_zh, encoding="utf-8")

    # Non-monotonic real recording alignment in alignments/rec.json must fail
    bad_rec = json.loads((mvt_dir / "alignments" / "demo.alignment.json").read_text(encoding="utf-8"))
    bad_rec["points"][2]["timeSec"] = 0.5
    (mvt_dir / "alignments" / "rec.json").write_text(json.dumps(bad_rec), encoding="utf-8")
    assert check_movement(mvt_dir) == 1
    (mvt_dir / "alignments" / "rec.json").unlink()

    # Schema-invalid form.json returns 1 cleanly instead of raising KeyError
    form_path = mvt_dir / "guide" / "form.json"
    saved_form = form_path.read_text(encoding="utf-8")
    form_path.write_text(json.dumps({}), encoding="utf-8")
    assert check_movement(mvt_dir) == 1
    form_path.write_text(saved_form, encoding="utf-8")

    # MXL container.xml rootfile takes precedence over earlier XML entries in the archive
    mxl_path = tmp_path / "ordered.mxl"
    with zipfile.ZipFile(mxl_path, "w") as zf:
        zf.writestr("00_style.xml", "<style/>")
        zf.writestr("META-INF/container.xml", '<container><rootfiles><rootfile full-path="real.xml"/></rootfiles></container>')
        zf.writestr("real.xml", (mvt_dir / "score" / "full.musicxml").read_text(encoding="utf-8"))
    assert parse_musicxml_root(mxl_path).tag == "score-partwise"




def _harmony_fixture(tmp_path: Path) -> tuple[Path, dict[str, Any]]:
    """Synthetic movement whose form names A♭ then E♭, plus a valid harmony skeleton declared in work.json."""
    mvt_dir = _build_synthetic_movement(tmp_path)
    form_path = mvt_dir / "guide/form.json"
    form_doc = json.loads(form_path.read_text(encoding="utf-8"))
    form_doc["sections"][0]["key"] = "A♭ major"
    form_doc["sections"][1]["key"] = "A♭ major → E♭ major"
    form_path.write_text(json.dumps(form_doc), encoding="utf-8")
    work_path = mvt_dir.parent.parent / "work.json"
    work = json.loads(work_path.read_text(encoding="utf-8"))
    work["movements"][0]["paths"]["harmony"] = "guide/harmony.json"
    work_path.write_text(json.dumps(work), encoding="utf-8")
    harmony = {
        "keyAreas": [{"at": {"m": 0}, "key": "A♭ major"}, {"at": {"m": 4}, "key": "E♭ major"}],
        "markers": [
            {"at": {"m": 2}, "kind": "HC"},
            {"at": {"m": 3}, "kind": "V-pedal", "end": {"m": 4, "beat": 2}},
            {"at": {"m": 4, "beat": 2}, "kind": "PAC"},
        ],
    }
    (mvt_dir / "guide/harmony.json").write_text(json.dumps(harmony), encoding="utf-8")
    return mvt_dir, harmony


def test_harmony_skeleton_passes_xcheck(tmp_path: Path) -> None:
    mvt_dir, harmony = _harmony_fixture(tmp_path)
    assert validate_against_schema(harmony, "guide.schema.json", def_name="HarmonyFile") == []
    assert check_movement(mvt_dir) == 0


def test_harmony_schema_rejects_bad_keys_and_span_shapes() -> None:
    def errs(doc: dict[str, Any]) -> list[str]:
        return validate_against_schema(doc, "guide.schema.json", def_name="HarmonyFile")

    area = [{"at": {"m": 0}, "key": "E♭ major"}]
    assert errs({"keyAreas": [{"at": {"m": 0}, "key": "Eb major"}], "markers": []}) != []
    assert errs({"keyAreas": area, "markers": [{"at": {"m": 1}, "kind": "PAC", "end": {"m": 2}}]}) != []
    assert errs({"keyAreas": area, "markers": [{"at": {"m": 1}, "kind": "V-pedal"}]}) != []
    assert errs({"keyAreas": area, "markers": [{"at": {"m": 1}, "kind": "ii-V"}]}) != []
    assert errs({"keyAreas": area, "markers": [{"at": {"m": 1}, "kind": "sequence", "end": {"m": 3}}]}) == []


def test_harmony_xcheck_rejects_order_density_and_form_conflicts(tmp_path: Path) -> None:
    mvt_dir, _ = _harmony_fixture(tmp_path)
    root = parse_musicxml_root(mvt_dir / "score/full.musicxml")
    grid = compile_measure_grid(extract_meter_spec_from_musicxml(root))
    form = json.loads((mvt_dir / "guide/form.json").read_text(encoding="utf-8"))["sections"]
    bad = {
        "keyAreas": [
            {"at": {"m": 1}, "key": "A♭ major"},
            {"at": {"m": 2}, "key": "A♭ major"},
            {"at": {"m": 3}, "key": "F minor"},
        ],
        "markers": [
            {"at": {"m": 3}, "kind": "PAC"},
            {"at": {"m": 2}, "kind": "HC"},
            {"at": {"m": 2, "beat": 2}, "kind": "DC"},
            {"at": {"m": 4, "beat": 2}, "kind": "V-pedal", "end": {"m": 4, "beat": 2}},
            {"at": {"m": 9}, "kind": "IAC"},
        ],
    }
    issues: list[str] = []
    check_harmony(bad, grid, form, issues)
    joined = "\n".join(issues)
    assert "first key area must start at the movement's first beat" in joined
    assert "repeats the previous key area" in joined
    assert "form section A2 key 'A♭ major → E♭ major' disagrees" in joined
    assert "markers must be in score order" in joined
    assert "another marker already starts in m.2" in joined
    assert "end must be after at" in joined
    assert "measure 9 out of canonical range" in joined
    assert len(issues) == 7

    # A declared harmony file that violates the schema fails the movement.
    (mvt_dir / "guide/harmony.json").write_text(json.dumps({"keyAreas": [], "markers": []}), encoding="utf-8")
    assert check_movement(mvt_dir) == 1


@pytest.mark.parametrize(
    ("label", "instrument"),
    [
        ("Zwei Piccoli", "piccolo"),
        ("Vier Flöten.", "flute"),
        ("Drei Hoboen.", "oboe"),
        ("Englisches Horn", "english_horn"),
        ("Bassklarinette in A", "bass_clarinet"),
        ("Drei Klarinetten in C.", "clarinet"),
        ("Contra-Fagott", "contrabassoon"),
        ("Zwei Fagotte.", "bassoon"),
        ("Vier Trompeten in B.", "trumpet"),
        ("Drei Posaunen.", "trombone"),
        ("Basstuba.", "tuba"),
        ("Grosse Trommel.", "percussion"),
        ("Erste Violinen.", "violin_1"),
        ("Zweite Violinen.", "violin_2"),
        ("Violen.", "viola"),
        ("Violoncelle.", "cello"),
        ("Bässe.", "contrabass"),
    ],
)
def test_classifies_german_plural_part_names(label: str, instrument: str) -> None:
    assert classify_part(label)[0] == instrument
