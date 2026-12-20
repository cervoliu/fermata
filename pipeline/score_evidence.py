"""Read-only written-score evidence for guide review, on the canonical tick grid."""

from __future__ import annotations

from typing import Any

from meter import CompiledMeasureGrid
from score_events import (
    NoteChain,
    ScoreNoteEvent,
    build_note_chains,
    format_tick_anchor,
    midi_to_name,
    parse_anchor_str,
    resolve_score_anchor,
)
from score_roster import ScoreRoster


def _resolve_window(spec: list[str], grid: CompiledMeasureGrid, roster: ScoreRoster) -> tuple[int, int, list[str]]:
    if len(spec) < 2:
        raise ValueError("expected START END [StaffRef or instrument or family ...]")
    issues: list[str] = []
    start = resolve_score_anchor(parse_anchor_str(spec[0]), is_end=False, grid=grid, context="start", issues=issues)
    end = resolve_score_anchor(parse_anchor_str(spec[1]), is_end=True, grid=grid, context="end", issues=issues)
    if start is None or end is None or issues:
        raise ValueError("; ".join(issues))
    if end <= start:
        raise ValueError("end must be strictly after start")

    selected: set[str] = set()
    for arg in spec[2:] or ["all"]:
        for selector in arg.split(","):
            name = selector.strip()
            if name in roster.staff_by_ref:
                selected.add(name)
                continue
            matches = [s.ref for s in roster.staves if name == "all" or name in (s.instrument, s.family)]
            if not matches:
                raise ValueError(f"unknown or absent selector {name!r}; check roster")
            selected.update(matches)
    return start, end, [s.ref for s in roster.staves if s.ref in selected]


def _note(chain: NoteChain, grid: CompiledMeasureGrid) -> dict[str, Any]:
    head, end = chain[0], chain[-1].release_tick
    return {
        "pos": format_tick_anchor(head.onset_tick, grid),
        "release": format_tick_anchor(end, grid),
        "onsetTick": head.onset_tick,
        "releaseTick": end,
        "durTicks": end - head.onset_tick,
        "written": head.written_pitch,
        "concert": midi_to_name(head.concert_midi) if head.concert_midi is not None else None,
        "midi": head.concert_midi,
        "keys": [ev.source_note_key for ev in chain],
        "openStart": head.tie_stop,
        "openEnd": chain[-1].tie_start,
    }


def evidence_windows(
    specs: list[list[str]], grid: CompiledMeasureGrid, roster: ScoreRoster, events: list[ScoreNoteEvent]
) -> list[dict[str, Any]]:
    """Resolve every window against the same roster and note chains, including silent rows."""
    requests = [_resolve_window(spec, grid, roster) for spec in specs]
    voices: dict[str, set[str]] = {}
    for ev in events:
        voices.setdefault(ev.staff_ref, set()).add(ev.voice)
    chains = build_note_chains(events)
    windows = []
    for start, end, refs in requests:
        lines = []
        for ref in refs:
            staff = roster.staff_by_ref[ref]
            for voice in sorted(voices.get(ref, ())) or [None]:
                previous: list[NoteChain] = []
                carry, attacks, unresolved = [], [], []
                line_chains = chains.get((ref, voice), []) if voice is not None else []
                for chain in line_chains:
                    on, off = chain[0].onset_tick, chain[-1].release_tick
                    if on >= end:
                        break
                    if off <= start:
                        if not previous or off > previous[0][-1].release_tick:
                            previous = [chain]
                        elif off == previous[0][-1].release_tick:
                            previous.append(chain)
                    elif chain[0].tie_stop:
                        unresolved.append(_note(chain, grid))
                    elif on < start:
                        carry.append(_note(chain, grid))
                    else:
                        attacks.append(_note(chain, grid))
                lines.append({
                    "staff": ref, "label": staff.label, "voice": voice,
                    "instrument": staff.instrument, "family": staff.family,
                    "previous": [_note(c, grid) for c in previous],
                    "carry": carry, "attacks": attacks, "unresolved": unresolved,
                })
        windows.append({
            "start": format_tick_anchor(start, grid), "end": format_tick_anchor(end, grid),
            "startTick": start, "endTick": end, "lines": lines,
        })
    return windows


def render_evidence(windows: list[dict[str, Any]]) -> str:
    def note(n: dict[str, Any]) -> str:
        pitch = n["concert"] or "unpitched"
        if n["written"] and n["written"] != n["concert"]:
            pitch = f"{n['written']}→{pitch}"
        start = "?" if n["openStart"] else ""
        end = "?" if n["openEnd"] else ""
        return f"{start}{n['pos']}={pitch}({n['durTicks']})→{n['release']}{end}"

    out = ["# [start, end) · written→concert · (ticks)→release · 480 TPQ"]
    for w in windows:
        out.append(f"# {w['start']} .. {w['end']}")
        for line in w["lines"]:
            voice = f" v{line['voice']}" if line["voice"] is not None else ""
            fields = [f"{line['staff']} {line['label']}{voice}"]
            for tag in ("previous", "carry", "attacks", "unresolved"):
                if line[tag]:
                    fields.append(tag + " " + " ".join(note(n) for n in line[tag]))
            if not line["carry"] and not line["attacks"] and not line["unresolved"]:
                fields.append("silent")
            out.append(" | ".join(fields))
    return "\n".join(out)
