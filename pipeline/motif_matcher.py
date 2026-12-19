#!/usr/bin/env python3
"""Deterministic symbolic motif matcher over canonical LogicalAttack streams.

Supports:
  - exact            : identical concert pitch sequence, attack spacing, and durations (mod octave when requested)
  - interval-rhythm  : identical signed pitch-interval sequence, attack spacing, and durations
  - contour-rhythm   : identical contour sign (-1/0/+1) and attack spacing/durations
  - rhythm           : identical attack spacing and durations (works for percussion / rhythmic motifs too)
  - approximate      : bounded edit-distance alignment over pitch-interval + rhythm tokens

Handles divisi/octave-doubled chords cleanly by extracting both top-voice and member-consistent
pitch paths so Violin I octave-doubled reprises match single-voice Cello prototypes with 0 edits.
"""

from __future__ import annotations

from dataclasses import dataclass
from fractions import Fraction
from typing import Literal

from score_events import LogicalAttack, midi_to_name

MatchMode = Literal["exact", "interval-rhythm", "contour-rhythm", "rhythm", "approximate"]
TranspositionMode = Literal["exact", "octave", "any"]


@dataclass(frozen=True)
class MotifMatchHit:
    staff_ref: str
    voice: str
    start_tick: int
    end_tick: int
    start_measure: int
    end_measure: int
    transposition: int | None
    rhythm_scale: str
    edits: int
    attack_count: int
    matched_keys: tuple[str, ...]
    opening_pitches: tuple[str, ...]


def parse_rhythm_scales(spec: str) -> list[Fraction]:
    out: list[Fraction] = []
    for tok in spec.split(","):
        s = tok.strip()
        if not s:
            continue
        f = Fraction(s)
        if f <= 0:
            raise ValueError(f"rhythm scale must be positive, got '{s}'")
        if f not in out:
            out.append(f)
    if not out:
        raise ValueError("at least one rhythm scale is required")
    return out


def _sign(x: int) -> int:
    return 1 if x > 0 else (-1 if x < 0 else 0)


def _extract_seed_signature(
    seed: list[LogicalAttack],
) -> tuple[list[int], list[int], list[int], list[int], list[int]]:
    """Return `(pitches, intervals, contours, iois, durs)` using the top concert pitch at each attack."""
    pitches = [a.concert_midis[-1] for a in seed if a.concert_midis]
    iois = [seed[i + 1].onset_tick - seed[i].onset_tick for i in range(len(seed) - 1)]
    durs = [a.release_tick - a.onset_tick for a in seed]
    if len(pitches) == len(seed):
        intervals = [pitches[i + 1] - pitches[i] for i in range(len(pitches) - 1)]
        contours = [_sign(d) for d in intervals]
    else:
        intervals = []
        contours = []
    return pitches, intervals, contours, iois, durs


def _scale_ticks(vals: list[int], scale: Fraction) -> list[int] | None:
    out: list[int] = []
    for v in vals:
        scaled = v * scale
        if scaled.denominator != 1:
            # Allow nearest integer only if within 1 tick (for tuplet rounding)
            rounded = int(round(float(scaled)))
            if abs(float(scaled) - rounded) > 1.0:
                return None
            out.append(rounded)
        else:
            out.append(int(scaled))
    return out


def _rhythm_matches(
    cand_iois: list[int],
    cand_durs: list[int],
    target_iois: list[int],
    target_durs: list[int],
    *,
    tick_tol: int = 2,
    check_last_dur: bool = False,
) -> bool:
    if len(cand_iois) != len(target_iois):
        return False
    for a, b in zip(cand_iois, target_iois, strict=True):
        if abs(a - b) > tick_tol:
            return False
    # Check interior durations strictly; final note release may vary at cadence/barline unless requested
    dur_n = len(target_durs) if check_last_dur else max(0, len(target_durs) - 1)
    for i in range(dur_n):
        if abs(cand_durs[i] - target_durs[i]) > max(tick_tol, 12):
            return False
    return True


def _find_pitch_path_transposition(
    cand_attacks: list[LogicalAttack],
    seed_pitches: list[int],
    transposition: TranspositionMode,
) -> int | None:
    """Check if each candidate attack contains a chord member matching `seed_pitches[i] + delta`."""
    if not seed_pitches or len(cand_attacks) != len(seed_pitches):
        return None
    first_midis = cand_attacks[0].concert_midis
    if not first_midis:
        return None
    for m0 in reversed(first_midis):  # prefer top voice first
        delta = m0 - seed_pitches[0]
        if transposition == "exact" and delta != 0:
            continue
        if transposition == "octave" and (delta % 12) != 0:
            continue
        ok = True
        for i in range(1, len(seed_pitches)):
            expected = seed_pitches[i] + delta
            if expected not in cand_attacks[i].concert_midis:
                ok = False
                break
        if ok:
            return delta
    return None


def _contour_matches(cand_attacks: list[LogicalAttack], seed_contours: list[int]) -> bool:
    if not seed_contours or len(cand_attacks) != len(seed_contours) + 1:
        return False
    if any(not a.concert_midis for a in cand_attacks):
        return False
    top = [a.concert_midis[-1] for a in cand_attacks]
    cand_c = [_sign(top[i + 1] - top[i]) for i in range(len(top) - 1)]
    return cand_c == seed_contours


def _bounded_token_edit_distance(a: list[tuple[int, int]], b: list[tuple[int, int]], max_edits: int) -> int | None:
    """Bounded Levenshtein distance between `(interval, quantized_ioi)` sequences."""
    n, m = len(a), len(b)
    if abs(n - m) > max_edits:
        return None
    prev = list(range(m + 1))
    for i in range(1, n + 1):
        curr = [i] + [max_edits + 1] * m
        row_min = curr[0]
        lo = max(1, i - max_edits)
        hi = min(m, i + max_edits)
        ai = a[i - 1]
        for j in range(lo, hi + 1):
            cost = 0 if ai == b[j - 1] else 1
            val = min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
            curr[j] = val
            if val < row_min:
                row_min = val
        if row_min > max_edits:
            return None
        prev = curr
    return prev[m] if prev[m] <= max_edits else None


def match_motif_across_score(
    seed: list[LogicalAttack],
    attacks_by_line: dict[tuple[str, str], list[LogicalAttack]],
    *,
    roster_order: dict[str, int],
    mode: MatchMode = "interval-rhythm",
    transposition: TranspositionMode = "any",
    rhythm_scales: list[Fraction] | None = None,
    max_edits: int = 0,
    search_staves: set[str] | None = None,
) -> list[MotifMatchHit]:
    """Deterministically search all `(staffRef, voice)` lines for occurrences matching `seed`."""
    if len(seed) < 2:
        return []
    scales = rhythm_scales or [Fraction(1, 1)]
    seed_pitches, seed_intervals, seed_contours, seed_iois, seed_durs = _extract_seed_signature(seed)

    if mode in ("exact", "interval-rhythm", "contour-rhythm", "approximate") and len(seed_pitches) != len(seed):
        raise ValueError(f"Mode '{mode}' requires pitched seed attacks (found unpitched events in seed)")

    hits: list[MotifMatchHit] = []
    n_seed = len(seed)

    for (staff_ref, voice), line in attacks_by_line.items():
        if search_staves is not None and staff_ref not in search_staves:
            continue
        if len(line) < n_seed - (max_edits if mode == "approximate" else 0):
            continue

        for scale in scales:
            scaled_iois = _scale_ticks(seed_iois, scale)
            scaled_durs = _scale_ticks(seed_durs, scale)
            if scaled_iois is None or scaled_durs is None:
                continue
            scale_str = str(scale)

            if mode == "approximate":
                seed_tokens = [
                    (seed_intervals[k], round(scaled_iois[k] / 30)) for k in range(len(seed_intervals))
                ]
                seen_starts: set[int] = set()
                for i in range(0, len(line) - max(1, n_seed - max_edits) + 1):
                    best_hit: tuple[int, int] | None = None
                    for win_len in range(max(2, n_seed - max_edits), min(len(line) - i, n_seed + max_edits) + 1):
                        window = line[i : i + win_len]
                        if any(not a.concert_midis for a in window):
                            continue
                        w_top = [a.concert_midis[-1] for a in window]
                        w_tokens = [
                            (w_top[k + 1] - w_top[k], round((window[k + 1].onset_tick - window[k].onset_tick) / 30))
                            for k in range(len(window) - 1)
                        ]
                        dist = _bounded_token_edit_distance(seed_tokens, w_tokens, max_edits)
                        if dist is not None and (best_hit is None or dist < best_hit[0]):
                            best_hit = (dist, win_len)
                    if best_hit is not None and i not in seen_starts:
                        dist, win_len = best_hit
                        window = line[i : i + win_len]
                        seen_starts.add(i)
                        delta = window[0].concert_midis[-1] - seed_pitches[0]
                        hits.append(
                            MotifMatchHit(
                                staff_ref=staff_ref,
                                voice=voice,
                                start_tick=window[0].onset_tick,
                                end_tick=window[-1].release_tick,
                                start_measure=window[0].measure,
                                end_measure=window[-1].measure,
                                transposition=delta,
                                rhythm_scale=scale_str,
                                edits=dist,
                                attack_count=len(window),
                                matched_keys=tuple(k for a in window for k in a.source_note_keys),
                                opening_pitches=tuple(
                                    midi_to_name(a.concert_midis[-1]) for a in window[:6] if a.concert_midis
                                ),
                            )
                        )
                continue

            # Fixed-length exact / interval-rhythm / contour-rhythm / rhythm search
            for i in range(0, len(line) - n_seed + 1):
                window = line[i : i + n_seed]
                cand_iois = [window[k + 1].onset_tick - window[k].onset_tick for k in range(n_seed - 1)]
                cand_durs = [a.release_tick - a.onset_tick for a in window]
                if not _rhythm_matches(cand_iois, cand_durs, scaled_iois, scaled_durs):
                    continue

                delta: int | None = None
                if mode == "exact":
                    t_mode: TranspositionMode = "exact" if transposition == "exact" else "octave"
                    delta = _find_pitch_path_transposition(window, seed_pitches, t_mode)
                    if delta is None:
                        continue
                elif mode == "interval-rhythm":
                    delta = _find_pitch_path_transposition(window, seed_pitches, transposition)
                    if delta is None:
                        continue
                elif mode == "contour-rhythm":
                    if not _contour_matches(window, seed_contours):
                        continue
                    delta = window[0].concert_midis[-1] - seed_pitches[0]
                elif mode == "rhythm":
                    delta = None

                hits.append(
                    MotifMatchHit(
                        staff_ref=staff_ref,
                        voice=voice,
                        start_tick=window[0].onset_tick,
                        end_tick=window[-1].release_tick,
                        start_measure=window[0].measure,
                        end_measure=window[-1].measure,
                        transposition=delta,
                        rhythm_scale=scale_str,
                        edits=0,
                        attack_count=n_seed,
                        matched_keys=tuple(k for a in window for k in a.source_note_keys),
                        opening_pitches=tuple(
                            midi_to_name(a.concert_midis[-1]) for a in window[:6] if a.concert_midis
                        ),
                    )
                )

    hits.sort(
        key=lambda h: (
            h.edits,
            h.start_tick,
            roster_order.get(h.staff_ref, 9999),
            h.voice,
            h.rhythm_scale,
        )
    )
    return hits


def is_exact_interval_rhythm_match(
    proto: list[LogicalAttack],
    cand: list[LogicalAttack],
    *,
    min_attacks: int = 4,
) -> bool:
    """Return True if `cand` (or its opening prefix matching `proto` length) matches `proto` with 0 edits."""
    if len(proto) < min_attacks or len(cand) < min_attacks:
        return False
    n = min(len(proto), len(cand))
    if abs(len(proto) - len(cand)) > max(2, int(len(proto) * 0.25)):
        return False
    p_slice = proto[:n]
    c_slice = cand[:n]
    p_pitches, _, _, p_iois, p_durs = _extract_seed_signature(p_slice)
    if len(p_pitches) != n:
        return False
    c_iois = [c_slice[k + 1].onset_tick - c_slice[k].onset_tick for k in range(n - 1)]
    c_durs = [a.release_tick - a.onset_tick for a in c_slice]
    if not _rhythm_matches(c_iois, c_durs, p_iois, p_durs):
        return False
    return _find_pitch_path_transposition(c_slice, p_pitches, "any") is not None
