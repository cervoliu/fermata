#!/usr/bin/env python3
"""Cross-check canonical English movement guides and optional locale overlays against MusicXML.

Validates:
  - Non-empty numeric measures, contiguous non-overlapping form sections & sub-sections
  - Unique IDs across form sections, sub-sections, motifs, motif occurrences, commentary entries, beatmap families
  - Valid sectionId, motifIds, beatmap familyId, and semantic targets (families + instruments)
  - Ground-truth score note-presence invariants against featureScore (full.mxl) or study.musicxml
  - Strict per-entity text-field ALLOWLIST validation for all `i18n/<locale>.json` sidecar overlays
    (hard-failing on any structural key, unknown/orphan ID, or invalid value type).
"""

from __future__ import annotations

import json
import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path
import math
from typing import Any

from invariants import validate_against_schema
from meter import (
    CompiledMeasureGrid,
    compile_measure_grid,
    extract_meter_spec_from_musicxml,
    has_pickup_measure,
    measure_ticks,
    min_measure,
    normalize_meter_for_compare,
    ticks_per_beat,
    total_movement_ticks,
    validate_meter_spec,
)
from repeat_structure import load_musicxml_root as parse_musicxml_root
from repeat_structure import total_segments_ticks, validate_segments
from score_roster import (
    extract_score_roster,
    extract_staff_sounding_intervals,
    validate_direction_file,
)

CANONICAL_FAMILIES = {
    "vocal",
    "woodwinds",
    "brass",
    "strings_high",
    "strings_low",
    "harp_keys",
    "percussion",
    "ensemble",
}

CANONICAL_INSTRUMENTS = {
    "piccolo",
    "flute",
    "oboe",
    "english_horn",
    "clarinet",
    "bass_clarinet",
    "bassoon",
    "contrabassoon",
    "horn",
    "trumpet",
    "trombone",
    "tuba",
    "timpani",
    "percussion",
    "harp",
    "piano",
    "celesta",
    "organ",
    "violin_1",
    "violin_2",
    "viola",
    "cello",
    "contrabass",
    "soprano",
    "alto",
    "tenor",
    "bass_voice",
    "choir",
}

INSTRUMENT_PATTERNS: list[tuple[re.Pattern[str], str, str]] = [
    (re.compile(r"\bpicc(olo)?\b", re.I), "piccolo", "woodwinds"),
    (re.compile(r"\bfl(ute|auto|öte|ote)?\b", re.I), "flute", "woodwinds"),
    (re.compile(r"\b(english\s*horn|cor\s*anglais|englischhorn)\b", re.I), "english_horn", "woodwinds"),
    (re.compile(r"\bob(oe|oa)?\b", re.I), "oboe", "woodwinds"),
    (re.compile(r"\bbass\s*clar(inet)?\b", re.I), "bass_clarinet", "woodwinds"),
    (re.compile(r"\b(clar(inet|inette)?|klarinette)\b", re.I), "clarinet", "woodwinds"),
    (re.compile(r"\b(contrabassoon|kontrafagott|double\s*bassoon)\b", re.I), "contrabassoon", "woodwinds"),
    (re.compile(r"\b(bassoon|fagott|fagotto)\b", re.I), "bassoon", "woodwinds"),
    (re.compile(r"\b(horn|corno|cor\b|hörner|hrn)\b", re.I), "horn", "brass"),
    (re.compile(r"\b(trumpet|tromba|trompete|tpt)\b", re.I), "trumpet", "brass"),
    (re.compile(r"\b(trombone|posaune|tbn)\b", re.I), "trombone", "brass"),
    (re.compile(r"\btuba\b", re.I), "tuba", "brass"),
    (re.compile(r"\b(timp(ani)?|pauken?)\b", re.I), "timpani", "percussion"),
    (re.compile(r"\b(perc(ussion)?|drum|cymbal|triangle|becken|schlagwerk|glockenspiel)\b", re.I), "percussion", "percussion"),
    (re.compile(r"\b(harp|harfe|arpa|hp\.?)\b", re.I), "harp", "harp_keys"),
    (re.compile(r"\b(piano|klavier|pianoforte)\b", re.I), "piano", "harp_keys"),
    (re.compile(r"\bcelest[ae]\b", re.I), "celesta", "harp_keys"),
    (re.compile(r"\b(organ|orgel)\b", re.I), "organ", "harp_keys"),
    (re.compile(r"\b(violin\s*2|violin\s*ii|vln\.?\s*2|vln\.?\s*ii|2\.?\s*violin)\b", re.I), "violin_2", "strings_high"),
    (re.compile(r"\b(violin\s*1|violin\s*i\b|vln\.?\s*1|vln\.?\s*i\b|1\.?\s*violin)\b", re.I), "violin_1", "strings_high"),
    (re.compile(r"\b(viola|bratsche|vla\.?)\b", re.I), "viola", "strings_low"),
    (re.compile(r"\b(violoncello|cello|vc\.?|vlc\.?)\b", re.I), "cello", "strings_low"),
    (re.compile(r"\b(contrabass|double\s*bass|kontrabass|cb\.?|kb\.?)\b", re.I), "contrabass", "strings_low"),
    (re.compile(r"\bsoprano\b", re.I), "soprano", "vocal"),
    (re.compile(r"\b(alto|alt|contralto|mezzo)\b", re.I), "alto", "vocal"),
    (re.compile(r"\btenor\b", re.I), "tenor", "vocal"),
    (re.compile(r"\b(bass\s*voice|baritone)\b", re.I), "bass_voice", "vocal"),
    (re.compile(r"\b(choir|chorus|chor)\b", re.I), "choir", "vocal"),
]

INSTRUMENT_TO_FAMILY: dict[str, str] = {inst: fam for _, inst, fam in INSTRUMENT_PATTERNS}

FAMILY_FALLBACK_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"\bwoodwinds?\b|\bww\.?", re.I), "woodwinds"),
    (re.compile(r"\bbrass\b|\bbr\.?", re.I), "brass"),
    (re.compile(r"strings?\s*\(high\)|\bhigh\s*str|\bvln\.?", re.I), "strings_high"),
    (re.compile(r"strings?\s*\(low\)|\blow\s*str", re.I), "strings_low"),
    (re.compile(r"\bharp|\bkeys?\b", re.I), "harp_keys"),
    (re.compile(r"\bperc|\btimp", re.I), "percussion"),
    (re.compile(r"\bvocal|\bvoice|\bchoir", re.I), "vocal"),
]


def classify_part(part_name: str) -> tuple[str | None, str]:
    for pat, inst, fam in INSTRUMENT_PATTERNS:
        if pat.search(part_name):
            return inst, fam
    for pat, fam in FAMILY_FALLBACK_PATTERNS:
        if pat.search(part_name):
            return None, fam
    return None, "ensemble"


def extract_score_activity(
    score_path: Path,
    lead_in_bars: int = 0,
    has_pickup: bool = False,
) -> tuple[dict[str, set[int]], dict[str, set[int]], set[str]]:
    """Return (active_bars_by_instrument, active_bars_by_family, present_instruments) in canonical measure numbers.

    Mirrors reduce_study_score.py: uses 0-based measure index, skips discarded lead-in bars,
    and numbers from 0 when has_pickup else 1.
    """
    root = parse_musicxml_root(score_path)
    part_meta: dict[str, tuple[str | None, str]] = {}
    present_instruments: set[str] = set()
    for sp in root.findall("./part-list/score-part"):
        pid = sp.attrib.get("id", "")
        pname = sp.findtext("part-name", "").strip()
        inst, fam = classify_part(pname)
        part_meta[pid] = (inst, fam)
        if inst:
            present_instruments.add(inst)

    by_inst: dict[str, set[int]] = {}
    by_fam: dict[str, set[int]] = {}
    for part_el in root.findall("./part"):
        pid = part_el.attrib.get("id", "")
        inst, fam = part_meta.get(pid, (None, "ensemble"))
        for idx, m_el in enumerate(part_el.findall("./measure")):
            if idx < lead_in_bars:
                continue
            rel = idx - lead_in_bars
            canonical_m = rel if has_pickup else (rel + 1)
            has_note = any(n.find("rest") is None for n in m_el.findall("./note"))
            if has_note:
                if inst:
                    by_inst.setdefault(inst, set()).add(canonical_m)
                by_fam.setdefault(fam, set()).add(canonical_m)
    return by_inst, by_fam, present_instruments


WORK_OVERLAY_KEYS = {"title", "subtitle", "composer", "edition"}
MVT_OVERLAY_TOP_KEYS = {"movement", "parts", "beatmapFamilies", "form", "motifs", "commentary", "lyrics"}
MVT_INFO_KEYS = {"title", "keySignature", "historicalNote", "demoRecordingLabel"}
FORM_SEC_KEYS = {"label", "shortLabel", "key"}
FORM_SUB_KEYS = {"label", "basis"}
MOTIF_KEYS = {"name", "description", "occurrences"}
MOTIF_OCC_KEYS = {"note"}
COMMENTARY_LEVEL_KEYS = {"title", "body"}
COMMENTARY_ADV_KEYS = {"title", "body", "refs"}
LYRIC_KEYS = {"voice", "translation"}


def check_str_dict(obj: Any, allowed_keys: set[str], ctx: str, issues: list[str]) -> None:
    if not isinstance(obj, dict):
        issues.append(f"{ctx}: expected object")
        return
    for k, v in obj.items():
        if k not in allowed_keys:
            issues.append(f"{ctx}: forbidden/unexpected key '{k}' (allowlist: {sorted(allowed_keys)})")
        elif k == "refs":
            if not isinstance(v, list) or not all(isinstance(x, str) for x in v):
                issues.append(f"{ctx}.refs: expected array of strings")
        elif not isinstance(v, str):
            issues.append(f"{ctx}.{k}: expected string")


def check_contiguous(
    spans: list[tuple[str, int, int]],
    expected_start: int,
    expected_end: int,
    label: str,
    issues: list[str],
) -> None:
    if not spans:
        issues.append(f"{label}: empty span list")
        return
    ordered = sorted(spans, key=lambda x: (x[1], x[2]))
    if ordered[0][1] != expected_start:
        issues.append(f"{label}: starts at m.{ordered[0][1]}, expected m.{expected_start}")
    if ordered[-1][2] != expected_end:
        issues.append(f"{label}: ends at m.{ordered[-1][2]}, expected m.{expected_end}")
    for i in range(len(ordered) - 1):
        id_a, _, end_a = ordered[i]
        id_b, start_b, _ = ordered[i + 1]
        if start_b <= end_a:
            issues.append(f"{label}: overlap between {id_a} (..{end_a}) and {id_b} ({start_b}..)")
        elif start_b > end_a + 1:
            issues.append(f"{label}: gap between {id_a} (..{end_a}) and {id_b} ({start_b}..)")


def check_unique(id_val: str, seen: set[str], ctx: str, issues: list[str]) -> None:
    if not id_val:
        issues.append(f"{ctx}: missing/empty id")
    elif id_val in seen:
        issues.append(f"{ctx}: duplicate id '{id_val}'")
    else:
        seen.add(id_val)


def validate_mvt_overlay(
    ov_path: Path,
    part_ids: set[str],
    family_ids: set[str],
    form_ids: set[str],
    sub_ids: set[str],
    motif_spans_by_motif: dict[str, set[str]],
    commentary_ids: set[str],
    lyric_ids: set[str],
    issues: list[str],
) -> None:
    ctx = str(ov_path.name)
    data = json.loads(ov_path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        issues.append(f"overlay {ctx}: root must be object")
        return

    for top_k in data:
        if top_k not in MVT_OVERLAY_TOP_KEYS:
            issues.append(f"overlay {ctx}: forbidden top-level key '{top_k}'")

    if "movement" in data:
        check_str_dict(data["movement"], MVT_INFO_KEYS, f"overlay {ctx}.movement", issues)

    if "parts" in data:
        if not isinstance(data["parts"], dict):
            issues.append(f"overlay {ctx}.parts: expected object")
        else:
            for pid, val in data["parts"].items():
                if pid not in part_ids:
                    issues.append(f"overlay {ctx}.parts: orphan partId '{pid}'")
                if not isinstance(val, str):
                    issues.append(f"overlay {ctx}.parts.{pid}: expected string")

    if "beatmapFamilies" in data:
        if not isinstance(data["beatmapFamilies"], dict):
            issues.append(f"overlay {ctx}.beatmapFamilies: expected object")
        else:
            for fid, val in data["beatmapFamilies"].items():
                if fid not in family_ids:
                    issues.append(f"overlay {ctx}.beatmapFamilies: orphan familyId '{fid}'")
                if not isinstance(val, str):
                    issues.append(f"overlay {ctx}.beatmapFamilies.{fid}: expected string")

    if "form" in data:
        f_ov = data["form"]
        if not isinstance(f_ov, dict):
            issues.append(f"overlay {ctx}.form: expected object")
        else:
            for fk in f_ov:
                if fk not in {"sections", "subs"}:
                    issues.append(f"overlay {ctx}.form: unexpected key '{fk}'")
            if "sections" in f_ov:
                if not isinstance(f_ov["sections"], dict):
                    issues.append(f"overlay {ctx}.form.sections: expected object")
                else:
                    for sid, sobj in f_ov["sections"].items():
                        if sid not in form_ids:
                            issues.append(f"overlay {ctx}.form.sections: orphan sectionId '{sid}'")
                        check_str_dict(sobj, FORM_SEC_KEYS, f"overlay {ctx}.form.sections.{sid}", issues)
            if "subs" in f_ov:
                if not isinstance(f_ov["subs"], dict):
                    issues.append(f"overlay {ctx}.form.subs: expected object")
                else:
                    for sub_id, sub_obj in f_ov["subs"].items():
                        if sub_id not in sub_ids:
                            issues.append(f"overlay {ctx}.form.subs: orphan subId '{sub_id}'")
                        check_str_dict(sub_obj, FORM_SUB_KEYS, f"overlay {ctx}.form.subs.{sub_id}", issues)

    if "motifs" in data:
        if not isinstance(data["motifs"], dict):
            issues.append(f"overlay {ctx}.motifs: expected object")
        else:
            for mid, mobj in data["motifs"].items():
                if mid not in motif_spans_by_motif:
                    issues.append(f"overlay {ctx}.motifs: orphan motifId '{mid}'")
                    continue
                if not isinstance(mobj, dict):
                    issues.append(f"overlay {ctx}.motifs.{mid}: expected object")
                    continue
                for mk, mv in mobj.items():
                    if mk not in MOTIF_KEYS:
                        issues.append(f"overlay {ctx}.motifs.{mid}: forbidden key '{mk}'")
                    elif mk == "occurrences":
                        if not isinstance(mv, dict):
                            issues.append(f"overlay {ctx}.motifs.{mid}.occurrences: expected object")
                        else:
                            for occ_id, occ_obj in mv.items():
                                if occ_id not in motif_spans_by_motif[mid]:
                                    issues.append(f"overlay {ctx}.motifs.{mid}.occurrences: orphan occurrenceId '{occ_id}'")
                                check_str_dict(occ_obj, MOTIF_OCC_KEYS, f"overlay {ctx}.motifs.{mid}.occurrences.{occ_id}", issues)
                    elif not isinstance(mv, str):
                        issues.append(f"overlay {ctx}.motifs.{mid}.{mk}: expected string")

    if "commentary" in data:
        if not isinstance(data["commentary"], dict):
            issues.append(f"overlay {ctx}.commentary: expected object")
        else:
            for cid, cobj in data["commentary"].items():
                if cid not in commentary_ids:
                    issues.append(f"overlay {ctx}.commentary: orphan commentaryId '{cid}'")
                    continue
                if not isinstance(cobj, dict):
                    issues.append(f"overlay {ctx}.commentary.{cid}: expected object")
                    continue
                for ck, cv in cobj.items():
                    if ck == "beginner":
                        check_str_dict(cv, COMMENTARY_LEVEL_KEYS, f"overlay {ctx}.commentary.{cid}.beginner", issues)
                    elif ck == "advanced":
                        check_str_dict(cv, COMMENTARY_ADV_KEYS, f"overlay {ctx}.commentary.{cid}.advanced", issues)
                    else:
                        issues.append(f"overlay {ctx}.commentary.{cid}: forbidden key '{ck}'")

    if "lyrics" in data:
        if not isinstance(data["lyrics"], dict):
            issues.append(f"overlay {ctx}.lyrics: expected object")
        else:
            for lid, lobj in data["lyrics"].items():
                if lid not in lyric_ids:
                    issues.append(f"overlay {ctx}.lyrics: orphan lyricId '{lid}'")
                check_str_dict(lobj, LYRIC_KEYS, f"overlay {ctx}.lyrics.{lid}", issues)


def check_movement(mvt_dir: Path) -> int:
    score_path = mvt_dir / "score/study.musicxml"
    form_path = mvt_dir / "guide/form.json"
    commentary_path = mvt_dir / "guide/commentary.json"
    motifs_path = mvt_dir / "guide/motifs.json"
    beatmap_path = mvt_dir / "guide/beatmap.json"
    work_dir = mvt_dir.parent.parent
    work_manifest_path = work_dir / "work.json"

    tree = ET.parse(score_path)
    root = tree.getroot()

    part_ids = {sp.attrib.get("id", "") for sp in root.findall("./part-list/score-part")}
    first_part = root.find("./part")
    raw_measures = first_part.findall("./measure") if first_part is not None else []
    if not raw_measures:
        print(f"[xcheck] ERROR: no measures found in {score_path}")
        return 1

    score_meter = extract_meter_spec_from_musicxml(root)
    min_m = min_measure(score_meter)
    max_m = int(score_meter["totalMeasures"])
    issues: list[str] = []

    # Validate canonical JSON files against shared cross-language JSON Schemas in schemas/
    form_doc = json.loads(form_path.read_text(encoding="utf-8"))
    motifs_doc = json.loads(motifs_path.read_text(encoding="utf-8"))
    commentary_doc = json.loads(commentary_path.read_text(encoding="utf-8"))
    for label, doc, sfile, sdef in (
        ("form.json", form_doc, "guide.schema.json", "FormFile"),
        ("motifs.json", motifs_doc, "guide.schema.json", "MotifsFile"),
        ("commentary.json", commentary_doc, "guide.schema.json", "CommentaryFile"),
    ):
        for err in validate_against_schema(doc, sfile, def_name=sdef):
            issues.append(f"schema {label}: {err}")

    demo_align_path = mvt_dir / "alignments/demo.alignment.json"
    align_doc: dict[str, Any] | None = None
    if demo_align_path.exists():
        align_doc = json.loads(demo_align_path.read_text(encoding="utf-8"))
        for err in validate_against_schema(align_doc, "alignment.schema.json"):
            issues.append(f"schema demo.alignment.json: {err}")

    form = form_doc["sections"]
    form_ids: set[str] = set()
    sub_ids: set[str] = set()
    sec_spans: list[tuple[str, int, int]] = []
    for sec in form:
        check_unique(sec.get("id", ""), form_ids, "form section", issues)
        if sec["mStart"] > sec["mEnd"]:
            issues.append(f"form section {sec['id']}: inverted range m.{sec['mStart']}-{sec['mEnd']}")
        if sec["mStart"] < min_m or sec["mEnd"] > max_m:
            issues.append(f"form section {sec['id']}: m.{sec['mStart']}-{sec['mEnd']} outside [{min_m}, {max_m}]")
        sec_spans.append((sec["id"], sec["mStart"], sec["mEnd"]))
        sub_spans: list[tuple[str, int, int]] = []
        for sub in sec.get("subs", []):
            check_unique(sub.get("id", ""), sub_ids, f"form {sec['id']} sub", issues)
            if sub["mStart"] > sub["mEnd"]:
                issues.append(f"form sub {sub['id']}: inverted range m.{sub['mStart']}-{sub['mEnd']}")
            if sub["mStart"] < sec["mStart"] or sub["mEnd"] > sec["mEnd"]:
                issues.append(f"form sub {sub['id']} exceeds parent {sec['id']}")
            sub_spans.append((sub["id"], sub["mStart"], sub["mEnd"]))
        if sub_spans:
            check_contiguous(sub_spans, sec["mStart"], sec["mEnd"], f"form {sec['id']} subs", issues)
    check_contiguous(sec_spans, min_m, max_m, "form sections", issues)

    # Resolve authoritative score for ground-truth note-presence verification (prefer full featureScore)
    truth_score_path = score_path
    lead_in_bars = 0
    has_pickup = min_m == 0
    active_meter: dict[str, Any] = score_meter
    meter_num = int(score_meter["numerator"])
    if work_manifest_path.exists():
        manifest_obj = json.loads(work_manifest_path.read_text(encoding="utf-8"))
        for m_entry in manifest_obj.get("movements", []):
            if m_entry.get("id") == mvt_dir.name:
                m_meter = m_entry.get("meter")
                if isinstance(m_meter, dict):
                    for err in validate_against_schema(m_meter, "common.schema.json", def_name="MeterSpec"):
                        issues.append(f"schema work.json meter: {err}")
                    m_issues = validate_meter_spec(m_meter, context=f"work.json {mvt_dir.name}.meter")
                    issues.extend(m_issues)
                    if not m_issues:
                        active_meter = m_meter
                        meter_num = int(m_meter["numerator"])
                        has_pickup = has_pickup_measure(m_meter)
                        if normalize_meter_for_compare(m_meter) != normalize_meter_for_compare(score_meter):
                            issues.append(
                                f"work.json {mvt_dir.name}.meter disagrees with {score_path.name} time signatures "
                                f"(work={m_meter}, score={score_meter})"
                            )
                m_paths = m_entry.get("paths", {})
                feat_rel = m_paths.get("featureScore")
                has_separate_feature_score = bool(feat_rel and (mvt_dir / feat_rel).exists())
                if has_separate_feature_score and feat_rel:
                    truth_score_path = mvt_dir / feat_rel
                rmap_rel = m_paths.get("reductionMap")
                if rmap_rel and (mvt_dir / rmap_rel).exists():
                    rmap = json.loads((mvt_dir / rmap_rel).read_text(encoding="utf-8"))
                    # Only apply trimmedLeadInBars when reading the untrimmed full featureScore
                    if has_separate_feature_score:
                        lead_in_bars = int(rmap.get("trimmedLeadInBars", 0))
                    has_pickup = bool(rmap.get("hasPickup", has_pickup))
                    rmap_meter = rmap.get("meter")
                    if isinstance(rmap_meter, dict):
                        rmap_meter_issues = validate_meter_spec(
                            rmap_meter, context=f"{rmap_rel} meter"
                        )
                        if rmap_meter_issues:
                            issues.extend(rmap_meter_issues)
                        elif normalize_meter_for_compare(rmap_meter) != normalize_meter_for_compare(active_meter):
                            issues.append(
                                f"work.json {mvt_dir.name}.meter disagrees with {rmap_rel} meter "
                                f"(work={active_meter}, reductionMap={rmap_meter})"
                            )
                break

    active_grid: CompiledMeasureGrid | None = (
        compile_measure_grid(active_meter) if not validate_meter_spec(active_meter) else None
    )
    if align_doc is not None and active_grid is not None:
        align_segs = align_doc.get("segments")
        if align_segs is not None:
            seg_issues = validate_segments(align_segs, min_m, max_m, context="demo.alignment.json segments")
            issues.extend(seg_issues)
            expected_end_tick = (
                total_segments_ticks(align_segs, active_grid) if not seg_issues else None
            )
        else:
            expected_end_tick = total_movement_ticks(active_grid)
        align_pts = align_doc.get("points", [])
        if align_pts and expected_end_tick is not None:
            last_tick = align_pts[-1].get("tick")
            if last_tick != expected_end_tick:
                issues.append(
                    f"demo.alignment.json: terminal tick={last_tick} != expected total ticks={expected_end_tick}"
                )

    active_by_inst, active_by_fam, present_instruments = extract_score_activity(
        truth_score_path, lead_in_bars=lead_in_bars, has_pickup=has_pickup
    )

    motifs = motifs_doc["motifs"]
    motif_ids: set[str] = set()
    motif_occs_by_motif: dict[str, set[str]] = {}
    for motif in motifs:
        mid = motif.get("id", "")
        check_unique(mid, motif_ids, "motif", issues)
        occ_ids: set[str] = set()
        for occ in motif.get("occurrences", []):
            oid = occ.get("id", "")
            check_unique(oid, occ_ids, f"motif {mid} occurrence", issues)
            m_start = occ["start"]["m"]
            m_end = occ["end"]["m"]
            s_beat = float(occ["start"].get("beat", 1))
            raw_e_beat = occ["end"].get("beat")
            if active_grid is not None:
                start_bar_ticks = measure_ticks(m_start, active_grid)
                start_tpb = ticks_per_beat(active_grid, m_start)
                s_offset = int(math.floor((s_beat - 1.0) * start_tpb + 0.5))
                if s_beat < 1 or s_offset < 0 or s_offset >= start_bar_ticks:
                    issues.append(
                        f"motif {mid}/{oid}: start.beat {s_beat} out of range for m.{m_start} ({start_bar_ticks} ticks)"
                    )
                if raw_e_beat is not None:
                    e_beat = float(raw_e_beat)
                    end_bar_ticks = measure_ticks(m_end, active_grid)
                    end_tpb = ticks_per_beat(active_grid, m_end)
                    e_offset = int(math.floor((e_beat - 1.0) * end_tpb + 0.5))
                    if e_beat < 1 or e_offset < 0 or e_offset >= end_bar_ticks:
                        issues.append(
                            f"motif {mid}/{oid}: end.beat {e_beat} out of range for m.{m_end} ({end_bar_ticks} ticks)"
                        )
                    if m_start > m_end or (m_start == m_end and s_offset > e_offset):
                        issues.append(
                            f"motif {mid}/{oid}: inverted range m.{m_start}:{s_beat}-m.{m_end}:{e_beat}"
                        )
                elif m_start > m_end:
                    issues.append(f"motif {mid}/{oid}: inverted range m.{m_start}-m.{m_end}")
            else:
                e_beat = float(raw_e_beat) if raw_e_beat is not None else float(meter_num)
                if s_beat < 1 or s_beat > float(meter_num):
                    issues.append(f"motif {mid}/{oid}: start.beat {s_beat} outside [1, {meter_num}] for m.{m_start}")
                if e_beat < 1 or e_beat > float(meter_num):
                    issues.append(f"motif {mid}/{oid}: end.beat {e_beat} outside [1, {meter_num}] for m.{m_end}")
                if m_start > m_end or (m_start == m_end and s_beat > e_beat):
                    issues.append(f"motif {mid}/{oid}: inverted range m.{m_start}:{s_beat}-m.{m_end}:{e_beat}")
            if m_start < min_m or m_end > max_m:
                issues.append(f"motif {mid}/{oid}: m.{m_start}-{m_end} out of range [{min_m}, {max_m}]")
            target = occ["target"]
            for fam in target.get("families", []):
                if fam not in CANONICAL_FAMILIES:
                    issues.append(f"motif {mid}/{oid}: unknown family '{fam}'")
            for inst in target.get("instruments", []):
                if inst not in CANONICAL_INSTRUMENTS:
                    issues.append(f"motif {mid}/{oid}: unknown instrument '{inst}'")

            # Ground-truth score note-presence invariant (per-family resolution mirroring timemapIndex.ts)
            if not occ.get("allowSparse", False) and m_start <= m_end:
                active_bars: set[int] = set()
                insts = target.get("instruments") or []
                for fam in target.get("families", []):
                    fam_insts = [i for i in insts if INSTRUMENT_TO_FAMILY.get(i) == fam]
                    matched_present = [i for i in fam_insts if i in present_instruments]
                    if matched_present:
                        for i in matched_present:
                            active_bars |= active_by_inst.get(i, set())
                    else:
                        active_bars |= active_by_fam.get(fam, set())
                span_bars = list(range(m_start, m_end + 1))
                hits = [b for b in span_bars if b in active_bars]
                coverage = len(hits) / float(len(span_bars))
                if coverage < 0.5:
                    issues.append(
                        f"motif {mid}/{oid} (m.{m_start}-{m_end}): target {target} has only "
                        f"{len(hits)}/{len(span_bars)} ({coverage:.0%}) non-rest bars in {truth_score_path.name}"
                    )
                elif len(span_bars) >= 3 and all(b not in active_bars for b in span_bars[:3]):
                    issues.append(
                        f"motif {mid}/{oid} (m.{m_start}-{m_end}): target {target} is silent for "
                        f"the first 3+ bars in {truth_score_path.name}"
                    )
        motif_occs_by_motif[mid] = occ_ids

    family_ids: set[str] = set()
    if beatmap_path.exists():
        bm = json.loads(beatmap_path.read_text(encoding="utf-8"))
        for err in validate_against_schema(bm, "guide.schema.json", def_name="BeatMapFile"):
            issues.append(f"schema beatmap.json: {err}")
        for fam in bm.get("families", []):
            check_unique(fam.get("id", ""), family_ids, "beatmap family", issues)
        for ev in bm.get("events", []):
            if ev.get("familyId") not in family_ids:
                issues.append(f"beatmap event: unknown familyId '{ev.get('familyId')}'")
            if ev.get("motifId") and ev["motifId"] not in motif_ids:
                issues.append(f"beatmap event: unknown motifId '{ev.get('motifId')}'")
            if ev["mStart"] > ev["mEnd"] or ev["mStart"] < min_m or ev["mEnd"] > max_m:
                issues.append(f"beatmap event: invalid range m.{ev['mStart']}-{ev['mEnd']}")

    entries = commentary_doc["entries"]
    commentary_ids: set[str] = set()
    for entry in entries:
        check_unique(entry.get("id", ""), commentary_ids, "commentary", issues)
        if entry["mStart"] > entry["mEnd"]:
            issues.append(f"commentary {entry['id']}: inverted range m.{entry['mStart']}-{entry['mEnd']}")
        if entry["mStart"] < min_m or entry["mEnd"] > max_m:
            issues.append(f"commentary {entry['id']}: m.{entry['mStart']}-{entry['mEnd']} out of range")
        if entry.get("sectionId") not in form_ids:
            issues.append(f"commentary {entry['id']}: unknown sectionId '{entry.get('sectionId')}'")
        for mid in entry.get("motifIds", []):
            if mid not in motif_ids:
                issues.append(f"commentary {entry['id']}: unknown motifId '{mid}'")
        focus = entry.get("focus", {})
        for fam in focus.get("families", []):
            if fam not in CANONICAL_FAMILIES:
                issues.append(f"commentary {entry['id']}: unknown focus family '{fam}'")
        for inst in focus.get("instruments", []):
            if inst not in CANONICAL_INSTRUMENTS:
                issues.append(f"commentary {entry['id']}: unknown focus instrument '{inst}'")

    # Validate work & movement i18n sidecar overlays using strict text-only allowlists
    overlays_checked = 0
    declared_locales: set[str] = set()
    if work_manifest_path.exists():
        manifest = json.loads(work_manifest_path.read_text(encoding="utf-8"))
        declared_locales = {loc for loc in manifest.get("locales", []) if loc != "en"}

    work_i18n_dir = work_dir / "i18n"
    mvt_i18n_dir = mvt_dir / "i18n"
    discovered_locales: set[str] = set()
    if work_i18n_dir.exists():
        for ov_file in sorted(work_i18n_dir.glob("*.json")):
            discovered_locales.add(ov_file.stem)
            data = json.loads(ov_file.read_text(encoding="utf-8"))
            check_str_dict(data, WORK_OVERLAY_KEYS, f"work overlay {ov_file.name}", issues)
            overlays_checked += 1
    lyric_ids: set[str] = set()
    lyrics_path = mvt_dir / "guide/lyrics.json"
    if lyrics_path.exists():
        for line in json.loads(lyrics_path.read_text(encoding="utf-8")).get("lines", []):
            check_unique(line.get("id", ""), lyric_ids, "lyric", issues)

    if mvt_i18n_dir.exists():
        for ov_file in sorted(mvt_i18n_dir.glob("*.json")):
            discovered_locales.add(ov_file.stem)
            validate_mvt_overlay(
                ov_file,
                part_ids,
                family_ids,
                form_ids,
                sub_ids,
                motif_occs_by_motif,
                commentary_ids,
                lyric_ids,
                issues,
            )
            overlays_checked += 1

    if declared_locales and discovered_locales != declared_locales:
        issues.append(
            f"work.json locales {sorted(declared_locales)} do not match discovered i18n overlays {sorted(discovered_locales)}"
        )

    # Optional curated / agent-authored score direction (`guide/direction.json`, schemaVersion 2)
    direction_warnings: list[str] = []
    direction_path = mvt_dir / "guide/direction.json"
    if direction_path.exists():
        try:
            direction_doc = json.loads(direction_path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as exc:
            issues.append(f"direction.json: invalid JSON ({exc})")
            direction_doc = None
        if isinstance(direction_doc, dict):
            dir_schema_errs = validate_against_schema(
                direction_doc, "guide.schema.json", def_name="DirectionFile"
            )
            for err in dir_schema_errs:
                issues.append(f"schema direction.json: {err}")
            if not dir_schema_errs and active_grid is not None:
                truth_root = parse_musicxml_root(truth_score_path)
                roster = extract_score_roster(truth_root, classify_part)
                sounding_ivs, _ = extract_staff_sounding_intervals(
                    truth_root,
                    roster,
                    active_grid,
                    lead_in_bars=lead_in_bars,
                    has_pickup=has_pickup,
                )
                align_segs = align_doc.get("segments") if isinstance(align_doc, dict) else None
                dir_issues, dir_warns = validate_direction_file(
                    direction_doc,
                    roster,
                    sounding_ivs,
                    active_grid,
                    align_segments=align_segs if isinstance(align_segs, list) else None,
                )
                issues.extend(dir_issues)
                direction_warnings.extend(dir_warns)

    if direction_warnings:
        print(f"[xcheck] {len(direction_warnings)} direction warning(s):")
        for msg in direction_warnings:
            print(f"  ! {msg}")

    if issues:
        print(f"[xcheck] Found {len(issues)} issue(s):")
        for msg in issues:
            print(f"  - {msg}")
        return 1

    print(
        f"[xcheck] OK: {len(raw_measures)} measures ({min_m}..{max_m}), "
        f"{len(form)} contiguous form sections, {len(motifs)} motifs, "
        f"{len(entries)} commentary entries, {overlays_checked} locale overlay(s) verified."
    )
    return 0


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print("Usage: uv run python xcheck_cards.py <path/to/movements/<mvt>>", file=sys.stderr)
        raise SystemExit(2)
    raise SystemExit(check_movement(Path(sys.argv[1])))
