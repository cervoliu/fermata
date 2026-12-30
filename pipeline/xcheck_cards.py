#!/usr/bin/env python3
"""Cross-check canonical English movement guides and optional locale overlays against MusicXML.

Validates:
  - Non-empty numeric measures, contiguous non-overlapping form sections & sub-sections
  - Unique IDs across form sections, sub-sections, motifs, motif occurrences, commentary entries
  - Valid sectionId, motifIds, and semantic targets (families + instruments)
  - Ground-truth score note-presence invariants against the canonical score (work.json paths.score)
  - Optional harmony skeleton (work.json paths.harmony): ordered key areas that agree with form keys, one marker per bar
  - Strict per-entity text-field ALLOWLIST validation for all `i18n/<locale>.json` sidecar overlays
    (hard-failing on any structural key, unknown/orphan ID, or invalid value type).
"""

from __future__ import annotations

import argparse
import json
import re
from pathlib import Path
from typing import Any

from invariants import InvariantError, assert_alignment_invariants, validate_against_schema
from meter import (
    CompiledMeasureGrid,
    compile_measure_grid,
    extract_meter_spec_from_musicxml,
    measure_ticks,
    min_measure,
    normalize_meter_for_compare,
    ticks_per_beat,
    total_movement_ticks,
    validate_meter_spec,
)
from motif_matcher import is_exact_interval_rhythm_match
from repeat_structure import load_musicxml_root as parse_musicxml_root
from repeat_structure import total_segments_ticks, validate_segments
from score_events import (
    LogicalAttack,
    build_logical_attacks,
    extract_score_events,
    resolve_score_anchor,
    slice_attacks_in_span,
    sounding_coverage_in_span,
)
from score_roster import (
    derive_semantic_target,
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
    (re.compile(r"\bpicc(olo|oli)?\b", re.I), "piccolo", "woodwinds"),
    (re.compile(r"\bfl(utes?|aut[oi]|öten?|ote)?\b", re.I), "flute", "woodwinds"),
    (re.compile(r"\b(english\s*horn|cor\s*anglais|englisch(es)?\s*horn)\b", re.I), "english_horn", "woodwinds"),
    (re.compile(r"\bh?ob(oes?|oen|oi|oa)?\b", re.I), "oboe", "woodwinds"),
    (re.compile(r"\bbass\s*(clar(inet)?|klarinetten?)\b", re.I), "bass_clarinet", "woodwinds"),
    (re.compile(r"\b(clar(inets?|inette)?|klarinetten?)\b", re.I), "clarinet", "woodwinds"),
    (re.compile(r"\b(contrabassoon|(kontra|contra)-?\s*fagott|double\s*bassoon)\b", re.I), "contrabassoon", "woodwinds"),
    (re.compile(r"\b(bassoons?|fagott[eio]?)\b", re.I), "bassoon", "woodwinds"),
    (re.compile(r"\b(horn|corno|cor\b|hörner|hrn)\b", re.I), "horn", "brass"),
    (re.compile(r"\b(trumpets?|tromb[ae]|trompeten?|tpt)\b", re.I), "trumpet", "brass"),
    (re.compile(r"\b(trombones?|tromboni|posaunen?|tbn)\b", re.I), "trombone", "brass"),
    (re.compile(r"\b(bass)?tuba\b", re.I), "tuba", "brass"),
    (re.compile(r"\b(timp(ani)?|pauken?)\b", re.I), "timpani", "percussion"),
    (
        re.compile(
            r"\b(perc(ussion)?|drum|cymbals?|triangle|triangel|becken|schlagwerk|glockenspiel|"
            r"tam[- ]?tam|gong|tubular\s+bells?|chimes?|campan[ae]|xylophone|vibraphone|marimba|"
            r"snare|tambourine|castanets?|wood\s*block|rute|ruthe|hammer|anvil|cowbell|herdenglocken|trommel|holzklapper)\b",
            re.I,
        ),
        "percussion",
        "percussion",
    ),
    (re.compile(r"\b(harp|harfe|arpa|hp\.?)\b", re.I), "harp", "harp_keys"),
    (re.compile(r"\b(piano|klavier|pianoforte)\b", re.I), "piano", "harp_keys"),
    (re.compile(r"\bcelest[ae]\b", re.I), "celesta", "harp_keys"),
    (re.compile(r"\b(organ|orgel)\b", re.I), "organ", "harp_keys"),
    (re.compile(r"\b(violin\s*2|violin\s*ii|vln\.?\s*2|vln\.?\s*ii|2\.?\s*violin|zweite\s*violinen?)\b", re.I), "violin_2", "strings_high"),
    (re.compile(r"\b(violin\s*1|violin\s*i\b|vln\.?\s*1|vln\.?\s*i\b|1\.?\s*violin|erste\s*violinen?|solo\s*violine)\b", re.I), "violin_1", "strings_high"),
    (re.compile(r"\b(viola|violen|bratschen?|vla\.?)\b", re.I), "viola", "strings_low"),
    (re.compile(r"\b(violoncell[eio]|cell[oi]|vc\.?|vlc\.?)\b", re.I), "cello", "strings_low"),
    (re.compile(r"\b(contrabass|double\s*bass|kontrabass|(kontra)?bässe|cb\.?|kb\.?)\b", re.I), "contrabass", "strings_low"),
    (re.compile(r"\bsoprano\b", re.I), "soprano", "vocal"),
    (re.compile(r"\b(alto|alt|contralto|mezzo)\b", re.I), "alto", "vocal"),
    (re.compile(r"\btenor\b", re.I), "tenor", "vocal"),
    (re.compile(r"\b(bass\s*voice|basso|baritone|bass)\b", re.I), "bass_voice", "vocal"),
    (re.compile(r"\b(choir|chorus|chor)\b", re.I), "choir", "vocal"),
]

FAMILY_FALLBACK_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"\bwoodwinds?\b|\bww\.?", re.I), "woodwinds"),
    (re.compile(r"\bbrass\b|\bbr\.?", re.I), "brass"),
    (re.compile(r"strings?\s*\(high\)|\bhigh\s*str|\bvln\.?", re.I), "strings_high"),
    (re.compile(r"strings?\s*\(low\)|\blow\s*str", re.I), "strings_low"),
    (re.compile(r"\bharp|\bkeys?\b|\b(harmonium|harpsichord|cembalo|mandolin)\b", re.I), "harp_keys"),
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


WORK_OVERLAY_KEYS = {"title", "subtitle", "composer", "edition"}
MVT_OVERLAY_TOP_KEYS = {"movement", "parts", "form", "motifs", "commentary", "lyrics"}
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


def warn_advanced_commentary(ctx: str, adv: dict[str, Any], warnings: list[str]) -> None:
    def weighted_length(text: str, word_weight: float) -> float:
        cjk = len(re.findall(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]", text))
        words = len(re.findall(r"[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*", text))
        return cjk + word_weight * words

    title = adv.get("title")
    if isinstance(title, str):
        if re.search(r"\bm\.\s*\d+\s*[-–—]\s*\d+", title, re.IGNORECASE):
            warnings.append(f"{ctx}: title duplicates bar range")
        if weighted_length(title, 1.8) > 20:
            warnings.append(f"{ctx}: title too long (weighted length exceeds 20)")

    body = adv.get("body")
    if isinstance(body, str):
        lines = [line.strip() for line in body.split("\n") if line.strip()]
        if len(lines) > 3:
            warnings.append(f"{ctx}: body has {len(lines)} non-empty lines (maximum 3)")
        if weighted_length(body, 1.625) > 65:
            warnings.append(f"{ctx}: body too long (weighted length exceeds 65)")


def validate_mvt_overlay(
    ov_path: Path,
    part_ids: set[str],
    form_ids: set[str],
    sub_ids: set[str],
    motif_spans_by_motif: dict[str, set[str]],
    commentary_ids: set[str],
    lyric_ids: set[str],
    issues: list[str],
    warnings: list[str],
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
                        adv_ctx = f"overlay {ctx}.commentary.{cid}.advanced"
                        check_str_dict(cv, COMMENTARY_ADV_KEYS, adv_ctx, issues)
                        if isinstance(cv, dict):
                            warn_advanced_commentary(adv_ctx, cv, warnings)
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


MAX_MOTIF_SPAN_BARS = 16
MIN_MOTIF_STAFF_COVERAGE = 0.35
MAX_LEADING_SILENCE_TICKS = 120


KEY_NAME_RE = re.compile(r"[A-G][♭♯]? (?:major|minor)")


def check_harmony(doc: dict[str, Any], grid: CompiledMeasureGrid, form: list[Any], issues: list[str]) -> None:
    """Key areas start on the first beat, each a real change in score order, and agree with form.json keys.

    Markers are in score order with at most one per bar (each becomes a tag under its bar).
    """
    areas: list[tuple[int, str]] = []
    for i, area in enumerate(doc["keyAreas"]):
        ctx = f"harmony keyAreas[{i}] ({area['key']})"
        tick = resolve_score_anchor(area["at"], is_end=False, grid=grid, context=f"{ctx}.at", issues=issues)
        if tick is None:
            continue
        if areas and tick <= areas[-1][0]:
            issues.append(f"{ctx}: must start after the previous key area")
        elif areas and area["key"] == areas[-1][1]:
            issues.append(f"{ctx}: repeats the previous key area; delete it")
        areas.append((tick, area["key"]))
    if areas and areas[0][0] != 0:
        issues.append("harmony keyAreas: the first key area must start at the movement's first beat")

    # Keys a form section names (free text such as "E minor → E major") must appear, in order, among its key areas.
    for sec in form:
        named = KEY_NAME_RE.findall(sec.get("key", ""))
        m_s, m_e = sec.get("mStart"), sec.get("mEnd")
        if not named or not isinstance(m_s, int) or not isinstance(m_e, int) or not grid.min_m <= m_s <= m_e <= grid.max_m:
            continue
        sec_start = grid.start_ticks[m_s - grid.min_m]
        sec_end = grid.start_ticks[m_e - grid.min_m + 1]
        in_force = [
            key
            for j, (tick, key) in enumerate(areas)
            if tick < sec_end and (j + 1 == len(areas) or areas[j + 1][0] > sec_start)
        ]
        remaining = iter(in_force)
        if not all(key in remaining for key in named):
            issues.append(
                f"harmony: form section {sec.get('id')} key '{sec['key']}' disagrees with the key areas "
                f"in m.{m_s}-{m_e} ({' → '.join(in_force)})"
            )

    prev_tick = -1
    bars: set[int] = set()
    for i, marker in enumerate(doc["markers"]):
        ctx = f"harmony markers[{i}] ({marker['kind']} m.{marker['at']['m']})"
        tick = resolve_score_anchor(marker["at"], is_end=False, grid=grid, context=f"{ctx}.at", issues=issues)
        if tick is None:
            continue
        if tick < prev_tick:
            issues.append(f"{ctx}: markers must be in score order")
        prev_tick = tick
        bar = marker["at"]["m"]
        if bar in bars:
            issues.append(f"{ctx}: another marker already starts in m.{bar}; keep one tag per bar")
        bars.add(bar)
        if "end" in marker:
            end = resolve_score_anchor(marker["end"], is_end=True, grid=grid, context=f"{ctx}.end", issues=issues)
            if end is not None and end <= tick:
                issues.append(f"{ctx}: end must be after at")


def _intersected_measures(start_tick: int, end_tick: int, grid: CompiledMeasureGrid) -> list[int]:
    """Return canonical measure numbers strictly intersected by half-open `[start_tick, end_tick)`."""
    out: list[int] = []
    for idx in range(len(grid.dur_ticks)):
        m_start = grid.start_ticks[idx]
        m_end = grid.start_ticks[idx + 1]
        if m_end <= start_tick:
            continue
        if m_start >= end_tick:
            break
        out.append(grid.min_m + idx)
    return out


def check_movement(mvt_dir: Path, *, json_output: bool = False) -> int:
    work_dir = mvt_dir.parent.parent
    work_manifest_path = work_dir / "work.json"
    manifest_obj = json.loads(work_manifest_path.read_text(encoding="utf-8"))
    movement_entry = next(m for m in manifest_obj["movements"] if m.get("id") == mvt_dir.name)
    score_path = mvt_dir / movement_entry["paths"]["score"]
    form_path = mvt_dir / "guide/form.json"
    commentary_path = mvt_dir / "guide/commentary.json"
    motifs_path = mvt_dir / "guide/motifs.json"

    root = parse_musicxml_root(score_path)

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
    warnings: list[str] = []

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

    align_dir = mvt_dir / "alignments"
    align_paths: list[Path] = []
    if align_dir.exists():
        for ap in sorted(align_dir.glob("*.json")):
            if not ap.name.endswith(".override.json"):
                align_paths.append(ap)

    raw_form = form_doc.get("sections") if isinstance(form_doc, dict) else None
    form: list[Any] = raw_form if isinstance(raw_form, list) else []
    form_ids: set[str] = set()
    sub_ids: set[str] = set()
    sec_spans: list[tuple[str, int, int]] = []
    if isinstance(raw_form, list):
        for sec in form:
            if not isinstance(sec, dict):
                continue
            check_unique(sec.get("id", ""), form_ids, "form section", issues)
            m_s = sec.get("mStart")
            m_e = sec.get("mEnd")
            if not isinstance(m_s, int) or not isinstance(m_e, int):
                continue
            if m_s > m_e:
                issues.append(f"form section {sec.get('id')}: inverted range m.{m_s}-{m_e}")
            if m_s < min_m or m_e > max_m:
                issues.append(f"form section {sec.get('id')}: m.{m_s}-{m_e} outside [{min_m}, {max_m}]")
            sec_spans.append((str(sec.get("id", "")), m_s, m_e))
            sub_spans: list[tuple[str, int, int]] = []
            for sub in sec.get("subs", []):
                if not isinstance(sub, dict):
                    continue
                check_unique(sub.get("id", ""), sub_ids, f"form {sec.get('id')} sub", issues)
                sm_s = sub.get("mStart")
                sm_e = sub.get("mEnd")
                if not isinstance(sm_s, int) or not isinstance(sm_e, int):
                    continue
                if sm_s > sm_e:
                    issues.append(f"form sub {sub.get('id')}: inverted range m.{sm_s}-{sm_e}")
                if sm_s < m_s or sm_e > m_e:
                    issues.append(f"form sub {sub.get('id')} exceeds parent {sec.get('id')}")
                sub_spans.append((str(sub.get("id", "")), sm_s, sm_e))
            if sub_spans:
                check_contiguous(sub_spans, m_s, m_e, f"form {sec.get('id')} subs", issues)
        check_contiguous(sec_spans, min_m, max_m, "form sections", issues)

    active_meter: dict[str, Any] = score_meter
    m_meter = movement_entry.get("meter")
    if isinstance(m_meter, dict):
        for err in validate_against_schema(m_meter, "common.schema.json", def_name="MeterSpec"):
            issues.append(f"schema work.json meter: {err}")
        m_issues = validate_meter_spec(m_meter, context=f"work.json {mvt_dir.name}.meter")
        issues.extend(m_issues)
        if not m_issues:
            active_meter = m_meter
            if normalize_meter_for_compare(m_meter) != normalize_meter_for_compare(score_meter):
                issues.append(
                    f"work.json {mvt_dir.name}.meter disagrees with {score_path.name} time signatures "
                    f"(work={m_meter}, score={score_meter})"
                )

    active_grid: CompiledMeasureGrid | None = (
        compile_measure_grid(active_meter) if not validate_meter_spec(active_meter) else None
    )
    align_doc: dict[str, Any] | None = None
    for ap in align_paths:
        try:
            adoc = json.loads(ap.read_text(encoding="utf-8"))
        except json.JSONDecodeError as exc:
            issues.append(f"{ap.name}: invalid JSON ({exc})")
            continue
        if isinstance(adoc, dict) and (align_doc is None or ap.name == "demo.alignment.json"):
            align_doc = adoc
        schema_errs = validate_against_schema(adoc, "alignment.schema.json")
        if schema_errs:
            for err in schema_errs:
                issues.append(f"schema {ap.name}: {err}")
            continue
        expected_end_tick: int | None = None
        if active_grid is not None:
            align_segs = adoc.get("segments")
            if align_segs is not None:
                seg_issues = validate_segments(align_segs, min_m, max_m, context=f"{ap.name} segments")
                issues.extend(seg_issues)
                expected_end_tick = total_segments_ticks(align_segs, active_grid) if not seg_issues else None
            else:
                expected_end_tick = total_movement_ticks(active_grid)
        try:
            assert_alignment_invariants(adoc, expected_total_ticks=expected_end_tick, min_m=min_m, max_m=max_m)
        except InvariantError as exc:
            issues.append(f"{ap.name}: {exc}")

    truth_score_path = score_path
    truth_root = root
    truth_roster = extract_score_roster(truth_root, classify_part)
    truth_events = extract_score_events(truth_root, truth_roster, active_grid) if active_grid is not None else []
    attacks_by_line = build_logical_attacks(truth_events, merge_ties=True)

    motifs = motifs_doc.get("motifs", [])
    motif_ids: set[str] = set()
    motif_codes: set[str] = set()
    all_occ_ids: set[str] = set()
    motif_occs_by_motif: dict[str, set[str]] = {}

    # 1. Roster hash & structural validation for Motif Schema v3
    authored_roster_hash = motifs_doc.get("staffRosterHash")
    if authored_roster_hash != truth_roster.roster_hash:
        issues.append(
            f"motifs.json: staffRosterHash '{authored_roster_hash}' does not match "
            f"{truth_score_path.name} roster hash '{truth_roster.roster_hash}'"
        )

    # Track per-motif prototype attacks for cross-prototype duplicate identity detection,
    # and claimed `(staffRef, voice, onsetTick)` keys for note-level conflict rejection.
    motif_proto_attacks: dict[str, list[LogicalAttack]] = {}
    parsed_occs: list[tuple[str, str, int, int, list[str], dict[str, list[str]]]] = []
    claimed_notes: dict[tuple[str, str, int], tuple[str, str]] = {}

    for motif in motifs:
        mid = motif.get("id", "")
        check_unique(mid, motif_ids, "motif", issues)
        mcode = motif.get("code", "")
        check_unique(mcode, motif_codes, "motif code", issues)
        proto_id = motif.get("prototypeId", "")
        occ_ids: set[str] = set()
        prev_order_key: tuple[int, str] | None = None

        for occ in motif.get("occurrences", []):
            oid = occ.get("id", "")
            check_unique(oid, occ_ids, f"motif {mid} occurrence", issues)
            check_unique(oid, all_occ_ids, "movement motif occurrence", issues)

            if active_grid is None:
                continue

            start_tick = resolve_score_anchor(
                occ.get("start", {}),
                is_end=False,
                grid=active_grid,
                context=f"motif {mid}/{oid}.start",
                issues=issues,
            )
            end_tick = resolve_score_anchor(
                occ.get("end", {}),
                is_end=True,
                grid=active_grid,
                context=f"motif {mid}/{oid}.end",
                issues=issues,
            )
            if start_tick is None or end_tick is None:
                continue
            if end_tick <= start_tick:
                issues.append(
                    f"motif {mid}/{oid}: half-open end tick ({end_tick}) must be strictly after start tick ({start_tick})"
                )
                continue

            order_key = (start_tick, oid)
            if prev_order_key is not None and order_key < prev_order_key:
                issues.append(
                    f"motif {mid}/{oid}: occurrences must be ordered chronologically by (startTick, id)"
                )
            prev_order_key = order_key

            span_bars = _intersected_measures(start_tick, end_tick, active_grid)
            if len(span_bars) > MAX_MOTIF_SPAN_BARS:
                issues.append(
                    f"motif {mid}/{oid}: spans {len(span_bars)} measures (max {MAX_MOTIF_SPAN_BARS}; "
                    f"split section-level spans into individual motif statements)"
                )

            staves: list[str] = occ.get("staves", [])
            valid_staves: list[str] = []
            for sref in staves:
                if sref not in truth_roster.staff_by_ref:
                    issues.append(
                        f"motif {mid}/{oid}: unknown physical StaffRef '{sref}' in {truth_score_path.name}"
                    )
                else:
                    valid_staves.append(sref)

            raw_voices: dict[str, list[str]] = occ.get("voices") or {}
            for v_sref in raw_voices:
                if v_sref not in staves:
                    issues.append(
                        f"motif {mid}/{oid}: voices key '{v_sref}' is not listed in staves {staves}"
                    )

            # Verify target equals canonical derivation from staves + roster (zero drift)
            target = occ.get("target", {})
            for fam in target.get("families", []):
                if fam not in CANONICAL_FAMILIES:
                    issues.append(f"motif {mid}/{oid}: unknown family '{fam}'")
            for inst in target.get("instruments", []):
                if inst not in CANONICAL_INSTRUMENTS:
                    issues.append(f"motif {mid}/{oid}: unknown instrument '{inst}'")
            if len(valid_staves) == len(staves) and valid_staves:
                derived = derive_semantic_target(valid_staves, truth_roster)
                if set(target.get("families", [])) != set(derived["families"]) or set(
                    target.get("instruments") or []
                ) != set(derived.get("instruments") or []):
                    issues.append(
                        f"motif {mid}/{oid}: target {target} disagrees with staves {staves} "
                        f"(expected derived target {derived})"
                    )

            # Independent per-staff / per-voice musical gates
            local_end_m = span_bars[-1] if span_bars else active_grid.max_m
            max_trailing_silence = max(240, ticks_per_beat(active_grid, local_end_m))
            max_bar_dur = max(
                (measure_ticks(b, active_grid) for b in span_bars),
                default=measure_ticks(local_end_m, active_grid),
            )
            max_internal_gap = int(round(1.5 * max_bar_dur))

            occ_first_line_attacks: list[LogicalAttack] | None = None
            for sref in valid_staves:
                selected_voices = set(raw_voices[sref]) if sref in raw_voices else None
                present_voices = sorted({v for (sr, v) in attacks_by_line if sr == sref})
                if selected_voices is not None:
                    active_in_span_voices: set[str] = set()
                    for v in selected_voices:
                        sliced_v = slice_attacks_in_span(attacks_by_line.get((sref, v), []), start_tick, end_tick)
                        if sliced_v:
                            active_in_span_voices.add(v)
                    missing_voices = sorted(selected_voices - active_in_span_voices)
                    if missing_voices:
                        issues.append(
                            f"motif {mid}/{oid}: staff '{sref}' has no sounding attacks for voice(s) {missing_voices} "
                            f"in [{start_tick}, {end_tick}) (available voices on staff: {present_voices})"
                        )

                cov, gap, merged_ivs = sounding_coverage_in_span(
                    truth_events, sref, selected_voices, start_tick, end_tick
                )
                line_voices = sorted(selected_voices) if selected_voices is not None else present_voices
                staff_attacks: list[LogicalAttack] = []
                for v in line_voices:
                    v_attacks = slice_attacks_in_span(attacks_by_line.get((sref, v), []), start_tick, end_tick)
                    staff_attacks.extend(v_attacks)
                    for atk in v_attacks:
                        ckey = (sref, v, atk.onset_tick)
                        prev_owner = claimed_notes.get(ckey)
                        if prev_owner is not None and prev_owner != (mid, oid):
                            issues.append(
                                f"motif {mid}/{oid}: note overlap conflict at {sref} v{v} m.{atk.measure} "
                                f"(tick {atk.onset_tick}) already claimed by {prev_owner[0]}/{prev_owner[1]}"
                            )
                        else:
                            claimed_notes[ckey] = (mid, oid)

                if not merged_ivs or len(staff_attacks) < 2:
                    issues.append(
                        f"motif {mid}/{oid}: staff '{sref}' has insufficient musical evidence "
                        f"({len(staff_attacks)} attack(s) in [{start_tick}, {end_tick}); need >= 2)"
                    )
                    continue

                leading_silence = merged_ivs[0][0] - start_tick
                if leading_silence > MAX_LEADING_SILENCE_TICKS:
                    issues.append(
                        f"motif {mid}/{oid}: staff '{sref}' has {leading_silence} ticks of leading silence "
                        f"(max {MAX_LEADING_SILENCE_TICKS}); tighten start anchor or split staggered entry"
                    )

                trailing_silence = end_tick - merged_ivs[-1][1]
                if trailing_silence > max_trailing_silence:
                    issues.append(
                        f"motif {mid}/{oid}: staff '{sref}' has {trailing_silence} ticks of trailing silence "
                        f"(max {max_trailing_silence}); tighten end anchor"
                    )

                if cov < MIN_MOTIF_STAFF_COVERAGE:
                    issues.append(
                        f"motif {mid}/{oid}: staff '{sref}' sounding coverage is {cov:.0%} "
                        f"(min {MIN_MOTIF_STAFF_COVERAGE:.0%})"
                    )

                if gap > max_internal_gap:
                    issues.append(
                        f"motif {mid}/{oid}: staff '{sref}' has internal silent gap of {gap} ticks "
                        f"(max {max_internal_gap}); split across rest gap"
                    )

                if occ_first_line_attacks is None:
                    # Prefer first selected voice (or voice "1") for prototype signature
                    primary_v = (
                        raw_voices[sref][0]
                        if sref in raw_voices and raw_voices[sref]
                        else ("1" if "1" in line_voices else (line_voices[0] if line_voices else "1"))
                    )
                    occ_first_line_attacks = slice_attacks_in_span(
                        attacks_by_line.get((sref, primary_v), []), start_tick, end_tick
                    )

            if oid == proto_id and occ_first_line_attacks:
                motif_proto_attacks[mid] = occ_first_line_attacks
            parsed_occs.append((mid, oid, start_tick, end_tick, valid_staves, raw_voices))

        if proto_id not in occ_ids:
            issues.append(f"motif {mid}: prototypeId '{proto_id}' not found among occurrences {sorted(occ_ids)}")
        motif_occs_by_motif[mid] = occ_ids

    # Cross-prototype exact duplicate identity rejection (catches e.g. M1 reprise mislabeled as M5)
    for mid, oid, start_tick, end_tick, valid_staves, raw_voices in parsed_occs:
        own_proto = motif_proto_attacks.get(mid)
        for sref in valid_staves:
            sel_v = raw_voices.get(sref)
            candidate_voices = (
                sel_v
                if sel_v
                else sorted({v for (sr, v) in attacks_by_line if sr == sref})
            )
            for v in candidate_voices:
                cand_attacks = slice_attacks_in_span(attacks_by_line.get((sref, v), []), start_tick, end_tick)
                if len(cand_attacks) < 4:
                    continue
                matches_own = bool(own_proto and is_exact_interval_rhythm_match(own_proto, cand_attacks))
                for other_mid, other_proto in motif_proto_attacks.items():
                    if other_mid == mid:
                        continue
                    if is_exact_interval_rhythm_match(other_proto, cand_attacks):
                        if not matches_own or oid == next(
                            (m.get("prototypeId") for m in motifs if m.get("id") == mid), None
                        ):
                            issues.append(
                                f"motif {mid}/{oid} ({sref} v{v}): exact interval-rhythm duplicate of "
                                f"motif '{other_mid}' prototype; reclassify under '{other_mid}' instead of inventing '{mid}'"
                            )
                            break

    raw_entries = commentary_doc.get("entries") if isinstance(commentary_doc, dict) else None
    entries: list[Any] = raw_entries if isinstance(raw_entries, list) else []
    commentary_ids: set[str] = set()
    if isinstance(raw_entries, list):
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            entry_id = entry.get("id", "")
            check_unique(entry_id, commentary_ids, "commentary", issues)
            adv = entry.get("advanced")
            if isinstance(adv, dict):
                warn_advanced_commentary(f"commentary {entry_id}.advanced", adv, warnings)
            em_s = entry.get("mStart")
            em_e = entry.get("mEnd")
            if isinstance(em_s, int) and isinstance(em_e, int):
                if em_s > em_e:
                    issues.append(f"commentary {entry.get('id')}: inverted range m.{em_s}-{em_e}")
                if em_s < min_m or em_e > max_m:
                    issues.append(f"commentary {entry.get('id')}: m.{em_s}-{em_e} out of range")
            if entry.get("sectionId") not in form_ids:
                issues.append(f"commentary {entry.get('id')}: unknown sectionId '{entry.get('sectionId')}'")
            for mid in entry.get("motifIds", []):
                if mid not in motif_ids:
                    issues.append(f"commentary {entry.get('id')}: unknown motifId '{mid}'")
            focus = entry.get("focus", {})
            if isinstance(focus, dict):
                for fam in focus.get("families", []):
                    if fam not in CANONICAL_FAMILIES:
                        issues.append(f"commentary {entry.get('id')}: unknown focus family '{fam}'")
                for inst in focus.get("instruments", []):
                    if inst not in CANONICAL_INSTRUMENTS:
                        issues.append(f"commentary {entry.get('id')}: unknown focus instrument '{inst}'")

    # Validate work & movement i18n sidecar overlays using strict text-only allowlists
    overlays_checked = 0
    declared_locales: set[str] = set()
    if work_manifest_path.exists():
        manifest = json.loads(work_manifest_path.read_text(encoding="utf-8"))
        declared_locales = {loc for loc in manifest.get("locales", []) if loc != "en"}

    work_i18n_dir = work_dir / "i18n"
    mvt_i18n_dir = mvt_dir / "i18n"
    work_locales: set[str] = set()
    mvt_locales: set[str] = set()
    if work_i18n_dir.exists():
        for ov_file in sorted(work_i18n_dir.glob("*.json")):
            work_locales.add(ov_file.stem)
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
            mvt_locales.add(ov_file.stem)
            validate_mvt_overlay(
                ov_file,
                part_ids,
                form_ids,
                sub_ids,
                motif_occs_by_motif,
                commentary_ids,
                lyric_ids,
                issues,
                warnings,
            )
            overlays_checked += 1

    if work_manifest_path.exists():
        if declared_locales:
            if mvt_locales != declared_locales:
                issues.append(
                    f"work.json locales {sorted(declared_locales)} do not match movement i18n overlays {sorted(mvt_locales)}"
                )
            extra_work_locales = work_locales - declared_locales
            if extra_work_locales:
                issues.append(
                    f"work i18n overlays {sorted(extra_work_locales)} are not declared in work.json locales {sorted(declared_locales)}"
                )
        elif work_locales or mvt_locales:
            issues.append(
                f"discovered i18n overlays {sorted(work_locales | mvt_locales)} on disk, but work.json omits locales"
            )

    # Optional curated / agent-authored score direction (`guide/direction.json`, schemaVersion 2)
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
                sounding_ivs, _ = extract_staff_sounding_intervals(truth_root, truth_roster, active_grid)
                align_segs = align_doc.get("segments") if isinstance(align_doc, dict) else None
                dir_issues, dir_warns = validate_direction_file(
                    direction_doc,
                    truth_roster,
                    sounding_ivs,
                    active_grid,
                    align_segments=align_segs if isinstance(align_segs, list) else None,
                )
                issues.extend(dir_issues)
                warnings.extend(dir_warns)

    harmony_counts: dict[str, int] = {}
    harmony_rel = movement_entry["paths"].get("harmony")
    if harmony_rel:
        harmony_doc = json.loads((mvt_dir / harmony_rel).read_text(encoding="utf-8"))
        harmony_errs = validate_against_schema(harmony_doc, "guide.schema.json", def_name="HarmonyFile")
        for err in harmony_errs:
            issues.append(f"schema {harmony_rel}: {err}")
        if not harmony_errs and active_grid is not None:
            check_harmony(harmony_doc, active_grid, form, issues)
            harmony_counts = {"keyAreas": len(harmony_doc["keyAreas"]), "markers": len(harmony_doc["markers"])}

    if json_output:
        report = {
            "ok": len(issues) == 0,
            "movement": str(mvt_dir),
            "staffRosterHash": truth_roster.roster_hash,
            "measureRange": [min_m, max_m],
            "formSectionCount": len(form),
            "motifCount": len(motifs),
            "occurrenceCount": len(all_occ_ids),
            "commentaryCount": len(entries),
            "harmony": harmony_counts,
            "overlaysChecked": overlays_checked,
            "warnings": warnings,
            "issues": issues,
        }
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return 1 if issues else 0

    if warnings:
        print(f"[xcheck] {len(warnings)} warning(s):")
        for msg in warnings:
            print(f"  ! {msg}")

    if issues:
        print(f"[xcheck] Found {len(issues)} issue(s):")
        for msg in issues:
            print(f"  - {msg}")
        return 1

    print(
        f"[xcheck] OK: {len(raw_measures)} measures ({min_m}..{max_m}), "
        f"{len(form)} contiguous form sections, {len(motifs)} motifs ({len(all_occ_ids)} occurrences), "
        f"{len(entries)} commentary entries, "
        + (f"harmony {harmony_counts['keyAreas']} key areas / {harmony_counts['markers']} markers, " if harmony_counts else "")
        + f"{overlays_checked} locale overlay(s) verified."
    )
    return 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Validate Fermata movement guide bundles against MusicXML.")
    parser.add_argument("movement", type=Path, help="Path to movements/<mvt>")
    parser.add_argument("--json", action="store_true", help="Emit machine-readable JSON verification report")
    cli_args = parser.parse_args()
    raise SystemExit(check_movement(cli_args.movement, json_output=cli_args.json))
