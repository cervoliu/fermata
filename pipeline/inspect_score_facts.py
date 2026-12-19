#!/usr/bin/env python3
"""Extract a compact, objective Score Fact Sheet from MusicXML/MXL for guide & motif authoring.

Outputs canonical measure bounds, key/meter changes, rehearsal marks, notable tempo/expression
directions, and per-instrument active bar runs — so agents author form.json, motifs.json (v2),
and commentary.json grounded in real score facts instead of memory.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Iterable

from score_roster import extract_score_roster
from xcheck_cards import classify_part, parse_musicxml_root

FIFTHS_MAJOR = {
    -7: "C♭ major", -6: "G♭ major", -5: "D♭ major", -4: "A♭ major",
    -3: "E♭ major", -2: "B♭ major", -1: "F major", 0: "C major",
    1: "G major", 2: "D major", 3: "A major", 4: "E major",
    5: "B major", 6: "F♯ major", 7: "C♯ major",
}

FIFTHS_MINOR = {
    -7: "a♭ minor", -6: "e♭ minor", -5: "b♭ minor", -4: "f minor",
    -3: "c minor", -2: "g minor", -1: "d minor", 0: "a minor",
    1: "e minor", 2: "b minor", 3: "f♯ minor", 4: "c♯ minor",
    5: "g♯ minor", 6: "d♯ minor", 7: "a♯ minor",
}


def compress_runs(bars: Iterable[int], max_gap: int = 1) -> list[str]:
    """Compress sorted bar numbers into readable ranges (bridging single-bar rests if max_gap=1)."""
    ordered = sorted(set(bars))
    if not ordered:
        return []
    runs: list[tuple[int, int]] = []
    start = prev = ordered[0]
    for b in ordered[1:]:
        if b <= prev + 1 + max_gap:
            prev = b
        else:
            runs.append((start, prev))
            start = prev = b
    runs.append((start, prev))
    return [f"{a}" if a == b else f"{a}–{b}" for a, b in runs]


def format_key(fifths: int, mode: str | None) -> str:
    if mode == "minor":
        return FIFTHS_MINOR.get(fifths, f"{fifths:+d} fifths (minor)")
    maj = FIFTHS_MAJOR.get(fifths, f"{fifths:+d} fifths")
    rel = FIFTHS_MINOR.get(fifths, "")
    return f"{maj} / {rel}" if rel and mode != "major" else maj


def inspect_score(
    score_path: Path,
    lead_in_bars: int = 0,
    has_pickup: bool = False,
    max_gap: int = 1,
) -> dict:
    root = parse_musicxml_root(score_path)
    roster = extract_score_roster(root, classify_part)
    parts_meta: list[tuple[str, str, str | None, str]] = [
        (p.part_id, p.label, p.instrument, p.family) for p in roster.parts
    ]

    meta_by_pid = {pid: (pname, inst, fam) for pid, pname, inst, fam in parts_meta}
    active_by_inst: dict[str, set[int]] = {}
    active_by_fam: dict[str, set[int]] = {}
    active_by_staff: list[set[int]] = [set() for _ in roster.staves]
    rehearsal_marks: dict[int, list[str]] = {}
    key_changes: dict[int, str] = {}
    time_changes: dict[int, str] = {}
    directions: dict[int, list[str]] = {}

    min_m: int | None = None
    max_m: int | None = None

    for part_idx, part_el in enumerate(root.findall("./part")):
        pid = part_el.attrib.get("id", "")
        _, inst, fam = meta_by_pid.get(pid, ("", None, "ensemble"))
        p_info = roster.part_by_id.get(pid)
        for idx, m_el in enumerate(part_el.findall("./measure")):
            if idx < lead_in_bars:
                continue
            rel = idx - lead_in_bars
            cm = rel if has_pickup else (rel + 1)
            if min_m is None or cm < min_m:
                min_m = cm
            if max_m is None or cm > max_m:
                max_m = cm

            has_note = False
            for n in m_el.findall("./note"):
                if n.find("rest") is not None or n.find("grace") is not None:
                    continue
                has_note = True
                if p_info is not None:
                    st_txt = n.findtext("staff")
                    st_num = 1
                    if st_txt:
                        try:
                            st_num = max(1, min(p_info.staff_count, int(st_txt.strip())))
                        except ValueError:
                            st_num = 1
                    active_by_staff[p_info.first_staff_index + (st_num - 1)].add(cm)
            if has_note:
                if inst:
                    active_by_inst.setdefault(inst, set()).add(cm)
                active_by_fam.setdefault(fam, set()).add(cm)

            # Extract structural markings from the first part (and rehearsal/tempo words from any part)
            if part_idx == 0:
                key_el = m_el.find("./attributes/key")
                if key_el is not None:
                    f_txt = key_el.findtext("fifths")
                    if f_txt is not None:
                        try:
                            key_changes[cm] = format_key(int(f_txt), key_el.findtext("mode"))
                        except ValueError:
                            pass
                time_el = m_el.find("./attributes/time")
                if time_el is not None:
                    beats = time_el.findtext("beats")
                    btype = time_el.findtext("beat-type")
                    if beats and btype:
                        time_changes[cm] = f"{beats}/{btype}"

            for dir_el in m_el.findall("./direction/direction-type"):
                reh = dir_el.findtext("rehearsal")
                if reh and reh.strip():
                    lst = rehearsal_marks.setdefault(cm, [])
                    if reh.strip() not in lst:
                        lst.append(reh.strip())
                words = dir_el.findtext("words")
                if words and words.strip():
                    w = " ".join(words.strip().split())
                    if 2 <= len(w) <= 60:
                        lst = directions.setdefault(cm, [])
                        if w not in lst and len(lst) < 3:
                            lst.append(w)

    return {
        "score": score_path.name,
        "canonicalRange": [min_m, max_m],
        "terminalEndAnchor": {"m": (max_m + 1) if max_m is not None else 1, "beat": 1},
        "leadInBarsTrimmed": lead_in_bars,
        "hasPickup": has_pickup,
        "staffRosterHash": roster.roster_hash,
        "staffRoster": [
            {
                "ref": entry.ref,
                "partId": entry.part_id,
                "staff": entry.staff,
                "label": entry.label,
                "instrument": entry.instrument,
                "family": entry.family,
                "topology": entry.topology,
                "rigidGroup": entry.rigid_group,
                "exactActiveRuns": compress_runs(active_by_staff[entry.flat_index], max_gap=0),
            }
            for entry in roster.staves
        ],
        "parts": [
            {"id": pid, "name": pname, "instrument": inst, "family": fam}
            for pid, pname, inst, fam in parts_meta
        ],
        "timeChanges": [{"m": m, "time": t} for m, t in sorted(time_changes.items())],
        "keyChanges": [{"m": m, "key": k} for m, k in sorted(key_changes.items())],
        "rehearsalMarks": [{"m": m, "marks": ms} for m, ms in sorted(rehearsal_marks.items())],
        "directions": [{"m": m, "words": ws} for m, ws in sorted(directions.items())],
        "instrumentRuns": {
            inst: compress_runs(bars, max_gap=max_gap)
            for inst, bars in sorted(active_by_inst.items())
        },
        "familyRuns": {
            fam: compress_runs(bars, max_gap=max_gap)
            for fam, bars in sorted(active_by_fam.items())
        },
    }


def render_markdown(facts: dict) -> str:
    lo, hi = facts["canonicalRange"]
    lines = [
        f"# Score Fact Sheet: `{facts['score']}`",
        f"- Canonical measures: `m.{lo}–{hi}` (pickup={facts['hasPickup']}, trimmedLeadInBars={facts['leadInBarsTrimmed']})",
        f"- `staffRosterHash`: `{facts['staffRosterHash']}` ({len(facts['staffRoster'])} staves)",
        f"- Parts ({len(facts['parts'])}): "
        + ", ".join(f"{p['id']}:{p['name']} [{p['instrument'] or p['family']}]" for p in facts["parts"]),
    ]
    if facts["timeChanges"]:
        lines.append(
            "- Meter changes: " + ", ".join(f"m.{x['m']}={x['time']}" for x in facts["timeChanges"])
        )
    if facts["keyChanges"]:
        lines.append(
            "- Key changes: " + ", ".join(f"m.{x['m']} ({x['key']})" for x in facts["keyChanges"])
        )
    if facts["rehearsalMarks"]:
        lines.append(
            "- Rehearsal marks: "
            + ", ".join(f"m.{x['m']}={' / '.join(x['marks'])}" for x in facts["rehearsalMarks"])
        )
    lines.append("\n## Instrument Active Measure Runs (bridge gap ≤ 1 bar)")
    for inst, runs in facts["instrumentRuns"].items():
        lines.append(f"- `{inst}`: {', '.join(runs)}")
    lines.append("\n## Family Active Measure Runs (bridge gap ≤ 1 bar)")
    for fam, runs in facts["familyRuns"].items():
        lines.append(f"- `{fam}`: {', '.join(runs)}")
    if facts["directions"]:
        lines.append("\n## Notable Score Directions (first 40)")
        for item in facts["directions"][:40]:
            lines.append(f"- `m.{item['m']}`: {' | '.join(item['words'])}")
    return "\n".join(lines)


def main() -> None:
    parser = argparse.ArgumentParser(description="Extract objective score facts for fermata guide authoring.")
    parser.add_argument("score", type=Path, help="Path to full.mxl or study.musicxml")
    parser.add_argument("--reduction-map", type=Path, default=None, help="Optional *.reduction-map.json")
    parser.add_argument("--has-pickup", action="store_true", help="Force pickup measure numbering (m.0)")
    parser.add_argument("--max-gap", type=int, default=1, help="Max silent-bar gap to bridge in runs (default: 1)")
    parser.add_argument("--json", action="store_true", help="Output raw JSON instead of Markdown")
    args = parser.parse_args()

    lead_in_bars = 0
    has_pickup = args.has_pickup
    if args.reduction_map and args.reduction_map.exists():
        rmap = json.loads(args.reduction_map.read_text(encoding="utf-8"))
        lead_in_bars = int(rmap.get("trimmedLeadInBars", 0))
        has_pickup = bool(rmap.get("hasPickup", has_pickup))

    facts = inspect_score(
        args.score,
        lead_in_bars=lead_in_bars,
        has_pickup=has_pickup,
        max_gap=args.max_gap,
    )
    if args.json:
        print(json.dumps(facts, ensure_ascii=False, indent=2))
    else:
        print(render_markdown(facts))


if __name__ == "__main__":
    main()
