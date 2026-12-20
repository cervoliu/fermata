#!/usr/bin/env python3
"""Deterministic, score-grounded BeatMap generator for fermata movement bundles.

Extracts fine-grained orchestral family activity, articulation texture (`pizz`,
`spiccato`, `accent`, `legato`), and dynamic intensity envelopes directly from
full MusicXML / MXL scores, producing schema-valid `guide/beatmap.json` files.

Usage:
  uv run python generate_beatmap.py --score path/to/full.mxl --output path/to/beatmap.json
  uv run python generate_beatmap.py --work ~/Music/fermata-works/brahms-sym3
  uv run python generate_beatmap.py --works-dir ~/Music/fermata-works --json
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass
import json
import math
from pathlib import Path
import re
import sys
from typing import Any
import xml.etree.ElementTree as ET

from meter import has_pickup_measure
from score_roster import extract_score_roster
from xcheck_cards import classify_part, parse_musicxml_root

# Canonical Urtext orchestral family metadata (matches web/src/core/musicXmlParser.ts FAMILY_DEFAULTS)
FAMILY_ORDER: tuple[str, ...] = (
    "vocal",
    "woodwinds",
    "brass",
    "percussion",
    "harp_keys",
    "strings_high",
    "strings_low",
    "ensemble",
)

FAMILY_META: dict[str, tuple[str, str]] = {
    "vocal": ("Vocal / Choir", "#7c5278"),
    "woodwinds": ("Woodwinds", "#5d7b61"),
    "brass": ("Brass", "#a87b2d"),
    "percussion": ("Timpani / Perc.", "#8b8d94"),
    "harp_keys": ("Harp / Keys", "#7c5278"),
    "strings_high": ("Strings (High)", "#2b7a9b"),
    "strings_low": ("Strings (Low)", "#b6543d"),
    "ensemble": ("Ensemble", "#6b7280"),
}

# Supplementary percussion / keyboard patterns for rare orchestral part names that
# fall through generic classification as 'ensemble' (e.g., Tam-tam, Tubular Bells).
EXTRA_PERCUSSION_RE = re.compile(
    r"\b(tam[- ]?tam|gong|tubular\s+bells?|chimes?|campan[ae]|glockenspiel|xylophone|"
    r"vibraphone|marimba|cymbals?|becken|triangle|triangel|snare|tambourine|castanets?|"
    r"wood\s*block|rute|ruthe|hammer|anvil|cowbell|herdenglocken)\b",
    re.I,
)
EXTRA_HARP_KEYS_RE = re.compile(r"\b(celest[ae]|harmonium|harpsichord|cembalo|mandolin)\b", re.I)

# Dynamic marking -> normalized loudness score in [0.18, 0.98]
DYNAMICS_LEVELS: dict[str, float] = {
    "pppp": 0.18,
    "ppp": 0.24,
    "pp": 0.32,
    "p": 0.43,
    "mp": 0.54,
    "mf": 0.64,
    "f": 0.78,
    "ff": 0.89,
    "fff": 0.96,
    "ffff": 0.98,
    "fp": 0.62,
    "pf": 0.58,
    "sf": 0.86,
    "sfp": 0.74,
    "sfpp": 0.70,
    "sfz": 0.90,
    "sffz": 0.95,
    "fz": 0.86,
    "rf": 0.84,
    "rfz": 0.88,
}

ACCENT_DYNAMICS = frozenset({"sf", "sfz", "sffz", "fz", "rf", "rfz"})
DEFAULT_DYNAMIC = 0.58

# Split contiguous same-articulation runs when bar intensity shifts noticeably
INTENSITY_SPLIT_DELTA = 0.18


@dataclass
class _BarAccum:
    active_parts: int = 0
    total_notes: int = 0
    stacc_notes: int = 0
    pizz_notes: int = 0
    accent_notes: int = 0
    dyn_sum: float = 0.0
    dyn_count: int = 0


def _local_tag(tag: str) -> str:
    if "}" in tag:
        return tag.rsplit("}", 1)[1]
    return tag


def _resolve_beatmap_family(label: str, raw_family: str) -> str:
    if raw_family != "ensemble":
        return raw_family
    if EXTRA_PERCUSSION_RE.search(label):
        return "percussion"
    if EXTRA_HARP_KEYS_RE.search(label):
        return "harp_keys"
    return raw_family


def _extract_measure_dynamics(m_el: ET.Element) -> tuple[float | None, bool]:
    """Return (last_dynamic_level_in_measure, has_sforzando_accent)."""
    last_level: float | None = None
    has_sfz = False
    for dyn_el in m_el.findall(".//direction/direction-type/dynamics"):
        for child in dyn_el:
            name = _local_tag(child.tag).lower()
            if name in DYNAMICS_LEVELS:
                last_level = DYNAMICS_LEVELS[name]
            if name in ACCENT_DYNAMICS:
                has_sfz = True
    return last_level, has_sfz


def _measure_pizz_transition(m_el: ET.Element, current_pizz: bool) -> bool:
    """Track pizzicato / arco state across a part's measures."""
    in_pizz = current_pizz
    for sound_el in m_el.findall(".//sound"):
        pizz_attr = (sound_el.attrib.get("pizzicato") or "").strip().lower()
        if pizz_attr == "yes":
            in_pizz = True
        elif pizz_attr == "no":
            in_pizz = False

    words = " ".join((w.text or "").lower() for w in m_el.findall(".//direction//words"))
    if words:
        pizz_idx = words.rfind("pizz")
        arco_idx = words.rfind("arco")
        if pizz_idx >= 0 and pizz_idx > arco_idx:
            in_pizz = True
        elif arco_idx >= 0 and arco_idx > pizz_idx:
            in_pizz = False
    return in_pizz


def _bar_articulation(acc: _BarAccum) -> str:
    if acc.total_notes <= 0:
        return "legato"
    if acc.pizz_notes > 0 and acc.pizz_notes * 2 >= acc.total_notes:
        return "pizz"
    # Require either >= 20% staccato notes in the family bar or >= 2 staccato notes
    # so genuine staccato passages render as dotted texture without single-note noise.
    if acc.stacc_notes >= 2 or (acc.stacc_notes > 0 and acc.stacc_notes / acc.total_notes >= 0.2):
        return "spiccato"
    if acc.accent_notes > 0:
        return "accent"
    return "legato"


def _bar_intensity(acc: _BarAccum, fam_part_count: int, score_has_dynamics: bool) -> float:
    part_ratio = min(1.0, acc.active_parts / max(1, fam_part_count))
    notes_per_active_part = acc.total_notes / max(1, acc.active_parts)
    # Soft saturation: 1 note/part -> ~0.35, 4 notes/part -> ~0.68, 12+ notes/part -> ~0.92
    density_score = min(1.0, 0.22 + 0.30 * math.log1p(notes_per_active_part))
    activity_score = 0.45 * part_ratio + 0.55 * density_score

    if score_has_dynamics and acc.dyn_count > 0:
        avg_dyn = acc.dyn_sum / acc.dyn_count
        raw = 0.65 * avg_dyn + 0.35 * activity_score
    else:
        raw = 0.20 + 0.78 * activity_score

    return round(max(0.22, min(0.98, raw)), 2)


def generate_beatmap(
    score_path: Path,
    *,
    total_measures: int | None = None,
    has_pickup: bool | None = None,
    root: ET.Element | None = None,
) -> dict[str, Any]:
    """Generate a schema-valid `BeatMapFile` dict from a MusicXML / MXL score."""
    if root is None:
        root = parse_musicxml_root(score_path)

    roster = extract_score_roster(root, classify_part)
    part_els_by_id: dict[str, ET.Element] = {
        (p.attrib.get("id") or "").strip(): p for p in root.findall("./part")
    }

    if not roster.parts:
        raise ValueError(f"Score contains no parts: {score_path}")

    first_part_el = part_els_by_id.get(roster.parts[0].part_id)
    if first_part_el is None:
        raise ValueError(f"Missing <part> element for {roster.parts[0].part_id} in {score_path}")
    first_measures = first_part_el.findall("./measure")
    if not first_measures:
        raise ValueError(f"Score contains no measures: {score_path}")

    # Determine pickup and canonical measure bounds
    if has_pickup is None:
        m0 = first_measures[0]
        m0_num = (m0.attrib.get("number") or "").strip()
        has_pickup = m0.attrib.get("implicit") == "yes" or m0_num == "0"
    if total_measures is None:
        total_measures = max(1, len(first_measures) - (1 if has_pickup else 0))

    # Map each part to its resolved BeatMap family and count parts per family
    part_family: dict[str, str] = {}
    fam_part_counts: dict[str, int] = {}
    for pinfo in roster.parts:
        fam = _resolve_beatmap_family(pinfo.label, pinfo.family)
        part_family[pinfo.part_id] = fam
        fam_part_counts[fam] = fam_part_counts.get(fam, 0) + 1

    # Detect whether the score carries explicit dynamic markings
    score_has_dynamics = root.find(".//direction/direction-type/dynamics") is not None

    # Accumulate per-family per-canonical-measure activity
    fam_bars: dict[str, dict[int, _BarAccum]] = {}
    for pinfo in roster.parts:
        p_el = part_els_by_id.get(pinfo.part_id)
        if p_el is None:
            continue
        fam = part_family[pinfo.part_id]
        bar_map = fam_bars.setdefault(fam, {})

        in_pizz = False
        current_dyn = DEFAULT_DYNAMIC
        for seq_idx, m_el in enumerate(p_el.findall("./measure")):
            canonical_m = seq_idx if has_pickup else seq_idx + 1
            if canonical_m < 0 or canonical_m > total_measures:
                continue

            in_pizz = _measure_pizz_transition(m_el, in_pizz)
            m_dyn, m_sfz = _extract_measure_dynamics(m_el)
            if m_dyn is not None:
                current_dyn = m_dyn

            active_notes = 0
            stacc_notes = 0
            accent_notes = 0
            for n_el in m_el.findall("./note"):
                if n_el.find("rest") is not None or n_el.find("grace") is not None:
                    continue
                active_notes += 1
                art_el = n_el.find("./notations/articulations")
                if art_el is not None:
                    if (
                        art_el.find("staccato") is not None
                        or art_el.find("staccatissimo") is not None
                        or art_el.find("spiccato") is not None
                    ):
                        stacc_notes += 1
                    if (
                        art_el.find("accent") is not None
                        or art_el.find("strong-accent") is not None
                    ):
                        accent_notes += 1

            if active_notes > 0:
                acc = bar_map.get(canonical_m)
                if acc is None:
                    acc = _BarAccum()
                    bar_map[canonical_m] = acc
                acc.active_parts += 1
                acc.total_notes += active_notes
                acc.stacc_notes += stacc_notes
                if in_pizz:
                    acc.pizz_notes += active_notes
                acc.accent_notes += accent_notes + (1 if m_sfz else 0)
                if score_has_dynamics:
                    acc.dyn_sum += current_dyn
                    acc.dyn_count += 1

    # Emit families in canonical orchestral score order (active families only)
    active_families = [fam for fam in FAMILY_ORDER if fam in fam_bars and fam_bars[fam]]
    families: list[dict[str, str]] = []
    for fam in active_families:
        label, color = FAMILY_META[fam]
        families.append({"id": fam, "label": label, "color": color})

    # Merge contiguous active bars per family, splitting on gaps, articulation changes,
    # or significant intensity shifts so dynamic swells stay expressive.
    events: list[dict[str, Any]] = []

    def append_event(
        fam_id: str,
        m_start: int,
        m_end: int,
        art_name: str,
        int_sum: float,
        count: int,
    ) -> None:
        avg_int = round(max(0.20, min(0.98, int_sum / max(1, count))), 2)
        events.append(
            {
                "mStart": m_start,
                "mEnd": m_end,
                "familyId": fam_id,
                "intensity": avg_int,
                "articulation": art_name,
            }
        )

    for fam in active_families:
        bar_map = fam_bars[fam]
        bars = sorted(bar_map.keys())
        if not bars:
            continue
        fam_parts = fam_part_counts.get(fam, 1)

        run_start = bars[0]
        run_end = bars[0]
        run_art = _bar_articulation(bar_map[bars[0]])
        run_int_sum = _bar_intensity(bar_map[bars[0]], fam_parts, score_has_dynamics)
        run_len = 1

        for m in bars[1:]:
            acc = bar_map[m]
            art = _bar_articulation(acc)
            bar_int = _bar_intensity(acc, fam_parts, score_has_dynamics)
            run_avg_int = run_int_sum / max(1, run_len)
            same_run = (
                m == run_end + 1
                and art == run_art
                and abs(bar_int - run_avg_int) <= INTENSITY_SPLIT_DELTA
            )
            if same_run:
                run_end = m
                run_int_sum += bar_int
                run_len += 1
            else:
                append_event(fam, run_start, run_end, run_art, run_int_sum, run_len)
                run_start = m
                run_end = m
                run_art = art
                run_int_sum = bar_int
                run_len = 1
        append_event(fam, run_start, run_end, run_art, run_int_sum, run_len)

    return {"families": families, "events": events}


def _process_work(work_dir: Path, *, dry_run: bool = False) -> list[dict[str, Any]]:
    work_json_path = work_dir / "work.json"
    if not work_json_path.exists():
        raise FileNotFoundError(f"work.json not found in {work_dir}")
    work_doc = json.loads(work_json_path.read_text(encoding="utf-8"))
    results: list[dict[str, Any]] = []

    for mvt in work_doc.get("movements", []):
        mvt_id = mvt["id"]
        mvt_dir = work_dir / "movements" / mvt_id
        paths = mvt.get("paths", {})
        score_rel = paths.get("featureScore") or paths.get("score")
        beatmap_rel = paths.get("beatmap") or "guide/beatmap.json"
        if not score_rel:
            raise ValueError(f"{work_dir.name}/{mvt_id}: missing featureScore/score path in work.json")

        score_path = mvt_dir / score_rel
        beatmap_path = mvt_dir / beatmap_rel
        meter = mvt.get("meter", {})
        total_measures = int(meter["totalMeasures"]) if "totalMeasures" in meter else None
        pickup = has_pickup_measure(meter)

        bm = generate_beatmap(
            score_path,
            total_measures=total_measures,
            has_pickup=pickup,
        )
        if not dry_run:
            beatmap_path.parent.mkdir(parents=True, exist_ok=True)
            beatmap_path.write_text(
                json.dumps(bm, indent=2, ensure_ascii=False) + "\n",
                encoding="utf-8",
            )

        arts: dict[str, int] = {}
        for ev in bm["events"]:
            a = ev["articulation"]
            arts[a] = arts.get(a, 0) + 1
        results.append(
            {
                "work": work_dir.name,
                "movement": mvt_id,
                "score": str(score_path),
                "output": str(beatmap_path),
                "families": [f["id"] for f in bm["families"]],
                "events": len(bm["events"]),
                "articulations": arts,
                "written": not dry_run,
            }
        )
    return results


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Generate score-grounded guide/beatmap.json from MusicXML / MXL scores."
    )
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--score", type=Path, help="Single MusicXML / MXL score file")
    mode.add_argument("--work", type=Path, help="Work bundle directory containing work.json")
    mode.add_argument("--works-dir", type=Path, help="Root FERMATA_WORKS_DIR containing multiple work bundles")

    parser.add_argument("--output", type=Path, help="Output beatmap.json path (required with --score)")
    parser.add_argument("--total-measures", type=int, default=None, help="Canonical totalMeasures override (with --score)")
    parser.add_argument("--has-pickup", action="store_true", default=None, help="Force m=0 pickup measure (with --score)")
    parser.add_argument("--no-pickup", dest="has_pickup", action="store_false", help="Force no m=0 pickup (with --score)")
    parser.add_argument("--dry-run", action="store_true", help="Compute stats without writing files")
    parser.add_argument("--json", dest="as_json", action="store_true", help="Emit machine-readable JSON summary")

    args = parser.parse_args(argv)
    summaries: list[dict[str, Any]] = []

    if args.score is not None:
        if args.output is None and not args.dry_run:
            parser.error("--output is required with --score unless --dry-run is set")
        bm = generate_beatmap(
            args.score.expanduser(),
            total_measures=args.total_measures,
            has_pickup=args.has_pickup,
        )
        if not args.dry_run and args.output is not None:
            out_path = args.output.expanduser()
            out_path.parent.mkdir(parents=True, exist_ok=True)
            out_path.write_text(
                json.dumps(bm, indent=2, ensure_ascii=False) + "\n",
                encoding="utf-8",
            )
        arts: dict[str, int] = {}
        for ev in bm["events"]:
            a = ev["articulation"]
            arts[a] = arts.get(a, 0) + 1
        summaries.append(
            {
                "score": str(args.score.expanduser()),
                "output": str(args.output.expanduser()) if args.output else None,
                "families": [f["id"] for f in bm["families"]],
                "events": len(bm["events"]),
                "articulations": arts,
                "written": not args.dry_run,
            }
        )
    elif args.work is not None:
        summaries.extend(_process_work(args.work.expanduser(), dry_run=args.dry_run))
    elif args.works_dir is not None:
        root_dir = args.works_dir.expanduser()
        if not root_dir.is_dir():
            print(f"ERROR: works directory not found: {root_dir}", file=sys.stderr)
            return 2
        for entry in sorted(root_dir.iterdir()):
            if entry.is_dir() and (entry / "work.json").exists():
                summaries.extend(_process_work(entry, dry_run=args.dry_run))

    if args.as_json:
        print(json.dumps({"results": summaries}, indent=2, ensure_ascii=False))
    else:
        for item in summaries:
            prefix = f"{item['work']}/{item['movement']}" if "work" in item else item["score"]
            print(
                f"{prefix}: {len(item['families'])} families, {item['events']} events, "
                f"articulations={item['articulations']}"
            )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
