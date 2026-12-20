#!/usr/bin/env python3
"""Extract a compact, objective Score Fact Sheet from MusicXML/MXL for guide & motif authoring.

Outputs canonical measure bounds, key/meter changes, rehearsal marks, notable tempo/expression
directions, and per-instrument active bar runs — so agents author form.json, motifs.json (v3),
and commentary.json grounded in real score facts instead of memory.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
import xml.etree.ElementTree as ET
from typing import Any, Iterable, TypedDict

from meter import compile_measure_grid, extract_meter_spec_from_musicxml, has_pickup_measure
from motif_matcher import (
    MatchMode,
    TranspositionMode,
    match_motif_across_score,
    parse_rhythm_scales,
)
from score_evidence import evidence_windows, render_evidence
from score_events import (
    build_logical_attacks,
    extract_score_events,
    format_tick_anchor,
    midi_to_name,
    parse_anchor_str,
    resolve_score_anchor,
    slice_attacks_in_span,
)
from score_roster import derive_semantic_target, extract_score_roster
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
    *,
    root: ET.Element | None = None,
) -> dict:
    if root is None:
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


class _ScoreOrigin(TypedDict):
    lead_in_bars: int
    has_pickup: bool
    pickup_trim_ql: float


def _resolve_movement_context(mvt_dir: Path) -> tuple[Path, ET.Element, dict[str, Any], _ScoreOrigin]:
    """Resolve the authoritative score, meter and full-score offsets for canonical events."""
    study_path = mvt_dir / "score/study.musicxml"
    truth_path = study_path
    lead_in_bars = 0
    pickup_trim_ql = 0.0
    has_pickup = False
    active_meter: dict[str, Any] | None = None

    work_manifest = mvt_dir.parent.parent / "work.json"
    if work_manifest.exists():
        manifest = json.loads(work_manifest.read_text(encoding="utf-8"))
        for m_entry in manifest.get("movements", []):
            if m_entry.get("id") != mvt_dir.name:
                continue
            m_meter = m_entry.get("meter")
            if isinstance(m_meter, dict):
                active_meter = m_meter
                has_pickup = has_pickup_measure(m_meter)
            paths = m_entry.get("paths", {})
            feat_rel = paths.get("featureScore")
            has_feat = bool(feat_rel and (mvt_dir / feat_rel).exists())
            if has_feat and feat_rel:
                truth_path = mvt_dir / feat_rel
            rmap_rel = paths.get("reductionMap")
            if rmap_rel and (mvt_dir / rmap_rel).exists():
                rmap = json.loads((mvt_dir / rmap_rel).read_text(encoding="utf-8"))
                if has_feat:
                    lead_in_bars = int(rmap.get("trimmedLeadInBars", 0))
                    pickup_trim_ql = float(rmap.get("pickupTrimQl", 0))
                has_pickup = bool(rmap.get("hasPickup", has_pickup))
                if active_meter is None and isinstance(rmap.get("meter"), dict):
                    active_meter = rmap["meter"]
            break

    if not truth_path.exists():
        raise FileNotFoundError(f"Authoritative score not found in {mvt_dir}")
    root = parse_musicxml_root(truth_path)
    if active_meter is None:
        grid_root = parse_musicxml_root(study_path) if study_path != truth_path and study_path.exists() else root
        active_meter = extract_meter_spec_from_musicxml(grid_root)
        has_pickup = has_pickup_measure(active_meter)
    return truth_path, root, active_meter, _ScoreOrigin(
        lead_in_bars=lead_in_bars, has_pickup=has_pickup, pickup_trim_ql=pickup_trim_ql
    )


def _cmd_roster(args: argparse.Namespace) -> int:
    truth_path, root, meter, origin = _resolve_movement_context(args.movement)
    facts = inspect_score(
        truth_path, lead_in_bars=origin["lead_in_bars"], has_pickup=origin["has_pickup"], max_gap=args.max_gap, root=root
    )
    facts["movement"] = str(args.movement)
    facts["meter"] = meter
    if args.json:
        print(json.dumps(facts, ensure_ascii=False, indent=2))
    else:
        print(render_markdown(facts))
    return 0


def _cmd_evidence(args: argparse.Namespace) -> int:
    path, root, meter, origin = _resolve_movement_context(args.movement)
    roster = extract_score_roster(root, classify_part)
    grid = compile_measure_grid(meter)
    events = extract_score_events(root, roster, grid, **origin)
    windows = evidence_windows(args.window, grid, roster, events)
    if args.json:
        print(json.dumps({"score": path.name, "staffRosterHash": roster.roster_hash, "windows": windows}, ensure_ascii=False))
    else:
        print(f"# {path.name} (roster={roster.roster_hash})")
        print(render_evidence(windows))
    return 0


def _cmd_transcribe(args: argparse.Namespace) -> int:
    _, root, meter, origin = _resolve_movement_context(args.movement)
    roster = extract_score_roster(root, classify_part)
    grid = compile_measure_grid(meter)

    issues: list[str] = []
    start_anchor = parse_anchor_str(args.start)
    end_anchor = parse_anchor_str(args.end)
    start_tick = resolve_score_anchor(start_anchor, is_end=False, grid=grid, context="start", issues=issues)
    end_tick = resolve_score_anchor(end_anchor, is_end=True, grid=grid, context="end", issues=issues)
    if issues or start_tick is None or end_tick is None or end_tick <= start_tick:
        for msg in issues:
            print(f"[transcribe] ERROR: {msg}", file=sys.stderr)
        if start_tick is not None and end_tick is not None and end_tick <= start_tick:
            print("[transcribe] ERROR: end must be strictly after start", file=sys.stderr)
        return 2

    if args.staves.strip().lower() == "all":
        selected_staves = [s.ref for s in roster.staves]
    else:
        selected_staves = [s.strip() for s in args.staves.split(",") if s.strip()]
        bad = [s for s in selected_staves if s not in roster.staff_by_ref]
        if bad:
            print(f"[transcribe] ERROR: unknown StaffRef(s): {bad}", file=sys.stderr)
            return 2

    events = extract_score_events(root, roster, grid, **origin)
    attacks_by_line = build_logical_attacks(events, merge_ties=(args.ties == "merge"))

    lines_out: list[dict[str, Any]] = []
    for sref in selected_staves:
        entry = roster.staff_by_ref[sref]
        voices = sorted({v for (sr, v) in attacks_by_line if sr == sref})
        for v in voices:
            sliced = slice_attacks_in_span(attacks_by_line[(sref, v)], start_tick, end_tick)
            if not sliced and args.non_empty:
                continue
            atk_dicts = []
            for a in sliced:
                pitches = (
                    [midi_to_name(m) for m in a.concert_midis]
                    if args.pitch == "concert"
                    else list(a.written_pitches)
                )
                atk_dicts.append(
                    {
                        "pos": format_tick_anchor(a.onset_tick, grid),
                        "m": a.measure,
                        "onsetTick": a.onset_tick,
                        "durTicks": a.release_tick - a.onset_tick,
                        "pitches": pitches,
                        "midis": list(a.concert_midis),
                        "keys": list(a.source_note_keys),
                    }
                )
            lines_out.append(
                {
                    "staff": sref,
                    "label": entry.label,
                    "instrument": entry.instrument,
                    "voice": v,
                    "attackCount": len(atk_dicts),
                    "attacks": atk_dicts,
                }
            )

    payload = {
        "schemaVersion": 1,
        "staffRosterHash": roster.roster_hash,
        "start": start_anchor,
        "end": end_anchor,
        "startTick": start_tick,
        "endTick": end_tick,
        "pitchMode": args.pitch,
        "ties": args.ties,
        "lines": lines_out,
    }
    if args.json:
        print(json.dumps(payload, ensure_ascii=False, indent=2))
    else:
        print(f"# Transcription {args.start} .. {args.end} (roster={roster.roster_hash})")
        for line in lines_out:
            toks = [
                f"{a['pos']}:{'/'.join(a['pitches']) or 'unpitched'}({a['durTicks']})"
                for a in line["attacks"]
            ]
            print(f"- {line['staff']} ({line['label']}) v{line['voice']} [{line['attackCount']}]: " + " ".join(toks))
    return 0


def _cmd_match(args: argparse.Namespace) -> int:
    _, root, meter, origin = _resolve_movement_context(args.movement)
    roster = extract_score_roster(root, classify_part)
    grid = compile_measure_grid(meter)

    if args.seed_staff not in roster.staff_by_ref:
        print(f"[match] ERROR: unknown seed staff '{args.seed_staff}'", file=sys.stderr)
        return 2

    issues: list[str] = []
    start_anchor = parse_anchor_str(args.start)
    end_anchor = parse_anchor_str(args.end)
    start_tick = resolve_score_anchor(start_anchor, is_end=False, grid=grid, context="start", issues=issues)
    end_tick = resolve_score_anchor(end_anchor, is_end=True, grid=grid, context="end", issues=issues)
    if issues or start_tick is None or end_tick is None or end_tick <= start_tick:
        for msg in issues:
            print(f"[match] ERROR: {msg}", file=sys.stderr)
        return 2

    events = extract_score_events(root, roster, grid, **origin)
    attacks_by_line = build_logical_attacks(events, merge_ties=True)

    seed_line = attacks_by_line.get((args.seed_staff, args.seed_voice), [])
    seed = slice_attacks_in_span(seed_line, start_tick, end_tick)
    if len(seed) < 2:
        print(
            f"[match] ERROR: seed ({args.seed_staff} v{args.seed_voice} {args.start}..{args.end}) "
            f"has only {len(seed)} logical attack(s); need >= 2",
            file=sys.stderr,
        )
        return 2

    search_staves: set[str] | None = None
    if args.search.strip().lower() != "all":
        req = [s.strip() for s in args.search.split(",") if s.strip()]
        bad = [s for s in req if s not in roster.staff_by_ref]
        if bad:
            print(f"[match] ERROR: unknown search StaffRef(s): {bad}", file=sys.stderr)
            return 2
        search_staves = set(req)

    try:
        scales = parse_rhythm_scales(args.rhythm_scale)
    except ValueError as exc:
        print(f"[match] ERROR: {exc}", file=sys.stderr)
        return 2

    roster_order = {s.ref: s.flat_index for s in roster.staves}
    mode: MatchMode = args.mode
    transposition: TranspositionMode = args.transposition
    try:
        hits = match_motif_across_score(
            seed,
            attacks_by_line,
            roster_order=roster_order,
            mode=mode,
            transposition=transposition,
            rhythm_scales=scales,
            max_edits=args.max_edits,
            search_staves=search_staves,
        )
    except ValueError as exc:
        print(f"[match] ERROR: {exc}", file=sys.stderr)
        return 2

    hits_out = [
        {
            "staff": h.staff_ref,
            "label": roster.staff_by_ref[h.staff_ref].label,
            "target": derive_semantic_target([h.staff_ref], roster),
            "voice": h.voice,
            "start": format_tick_anchor(h.start_tick, grid),
            "end": format_tick_anchor(h.end_tick, grid),
            "startTick": h.start_tick,
            "endTick": h.end_tick,
            "transposition": h.transposition,
            "rhythmScale": h.rhythm_scale,
            "edits": h.edits,
            "attackCount": h.attack_count,
            "openingPitches": list(h.opening_pitches),
        }
        for h in hits
    ]
    payload = {
        "schemaVersion": 1,
        "staffRosterHash": roster.roster_hash,
        "seed": {
            "staff": args.seed_staff,
            "voice": args.seed_voice,
            "start": args.start,
            "end": args.end,
            "attackCount": len(seed),
            "openingPitches": [midi_to_name(a.concert_midis[-1]) for a in seed[:6] if a.concert_midis],
        },
        "mode": mode,
        "transposition": transposition,
        "rhythmScale": args.rhythm_scale,
        "maxEdits": args.max_edits,
        "hitCount": len(hits_out),
        "hits": hits_out,
    }
    if args.by_onset:
        groups: dict[int, list[dict[str, Any]]] = {}
        for hit in hits_out:
            groups.setdefault(hit["startTick"], []).append(hit)
        if args.json:
            del payload["hits"]
            payload["onsets"] = [{"startTick": t, "hits": groups[t]} for t in sorted(groups)]
            print(json.dumps(payload, ensure_ascii=False))
        else:
            print(f"# Match ({mode}, {len(hits_out)} hits at {len(groups)} onsets)")
            for tick in sorted(groups):
                print(format_tick_anchor(tick, grid), " ".join(
                    f"{h['staff']}/v{h['voice']}..{h['end']}" for h in groups[tick]
                ))
    elif args.json:
        print(json.dumps(payload, ensure_ascii=False, indent=2))
    else:
        print(f"# Match ({mode}, {len(hits_out)} hits) seed={args.seed_staff} v{args.seed_voice} {args.start}..{args.end}")
        for h in hits_out:
            tr = f"Δ={h['transposition']:+d}" if isinstance(h["transposition"], int) else "rhythm"
            print(
                f"- {h['start']}..{h['end']} | {h['staff']} ({h['label']}) v{h['voice']} "
                f"| {tr} scale={h['rhythmScale']} edits={h['edits']} | {' '.join(h['openingPitches'])}"
            )
    return 0


def main() -> None:
    subcommands = {"roster", "transcribe", "match", "evidence"}
    if len(sys.argv) >= 2 and sys.argv[1] in subcommands:
        parser = argparse.ArgumentParser(description="Inspect objective score facts, transcriptions, and motif matches.")
        sub = parser.add_subparsers(dest="cmd", required=True)

        p_roster = sub.add_parser("roster", help="Extract movement roster, staffRosterHash, and active bar runs.")
        p_roster.add_argument("--movement", type=Path, required=True)
        p_roster.add_argument("--max-gap", type=int, default=1)
        p_roster.add_argument("--json", action="store_true")

        evidence = sub.add_parser(
            "evidence", help="Review short score windows, including carried notes and silent chairs."
        )
        evidence.add_argument("--movement", type=Path, required=True)
        evidence.add_argument(
            "--window", nargs="+", action="append", required=True, metavar="ARG",
            help="START END [StaffRef, instrument or family ...]. Half-open m[:beat] range. Repeat to batch.",
        )
        evidence.add_argument("--json", action="store_true")

        p_tr = sub.add_parser("transcribe", help="Transcribe exact per-staff/per-voice logical note timelines.")
        p_tr.add_argument("--movement", type=Path, required=True)
        p_tr.add_argument("--staves", type=str, default="all", help="Comma-separated StaffRef list or 'all'")
        p_tr.add_argument("--start", type=str, required=True, help="Start anchor m or m:beat")
        p_tr.add_argument("--end", type=str, required=True, help="Exclusive end anchor m or m:beat")
        p_tr.add_argument("--pitch", choices=["concert", "written"], default="concert")
        p_tr.add_argument("--ties", choices=["merge", "split"], default="merge")
        p_tr.add_argument("--non-empty", action="store_true", help="Omit silent staff/voice lines")
        p_tr.add_argument("--json", action="store_true")

        p_match = sub.add_parser("match", help="Deterministically search the full score for a seed motif.")
        p_match.add_argument("--movement", type=Path, required=True)
        p_match.add_argument("--seed-staff", type=str, required=True)
        p_match.add_argument("--seed-voice", type=str, default="1")
        p_match.add_argument("--start", type=str, required=True)
        p_match.add_argument("--end", type=str, required=True)
        p_match.add_argument("--search", type=str, default="all", help="Comma-separated StaffRef list or 'all'")
        p_match.add_argument(
            "--mode",
            choices=["exact", "interval-rhythm", "contour-rhythm", "rhythm", "approximate"],
            default="interval-rhythm",
        )
        p_match.add_argument("--transposition", choices=["exact", "octave", "any"], default="any")
        p_match.add_argument("--rhythm-scale", type=str, default="1")
        p_match.add_argument("--max-edits", type=int, default=0)
        p_match.add_argument("--by-onset", action="store_true", help="Group hits by exact start tick")
        p_match.add_argument("--json", action="store_true")

        args = parser.parse_args()
        if args.cmd == "evidence":
            try:
                raise SystemExit(_cmd_evidence(args))
            except (ValueError, OSError, ET.ParseError) as exc:
                parser.error(str(exc))
        if args.cmd == "roster":
            raise SystemExit(_cmd_roster(args))
        if args.cmd == "transcribe":
            raise SystemExit(_cmd_transcribe(args))
        if args.cmd == "match":
            raise SystemExit(_cmd_match(args))
        raise SystemExit(2)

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
