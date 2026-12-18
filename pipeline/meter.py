"""Canonical 480 TPQ Measure Grid IR mirroring `web/src/core/tickMapper.ts`.

Decouples actual bar duration (`irregularBars`, in exact 480-TPQ ticks) from meter display /
beat subdivision (`numerator`, `denominator`, `changes`). All functions operate on canonical
Urtext measure numbers (`0` when an uncounted pickup exists in `irregularBars`, `1..totalMeasures`
for counted measures) with zero knowledge of repeats or voltas.
"""

from __future__ import annotations

import bisect
import math
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from fractions import Fraction
from typing import Any, Mapping, Sequence, TypeGuard

TICKS_PER_QUARTER = 480
VALID_DENOMINATORS = frozenset({1, 2, 4, 8, 16, 32})
MAX_TOTAL_MEASURES = 100_000
MAX_IRREGULAR_BAR_TICKS = 1_000_000


@dataclass(frozen=True)
class CompiledMeasureGrid:
    """Flat O(1) prefix-sum table compiled from a sparse MeterSpec."""

    min_m: int
    max_m: int
    start_ticks: tuple[int, ...]  # length count + 1; start_ticks[-1] == total_ticks
    dur_ticks: tuple[int, ...]
    numerators: tuple[int, ...]
    denominators: tuple[int, ...]
    ticks_per_beat: tuple[int, ...]
    total_ticks: int


MeterLike = CompiledMeasureGrid | Mapping[str, Any]


def _is_int(v: Any) -> TypeGuard[int]:
    return isinstance(v, int) and not isinstance(v, bool)


def _round_half_up(x: float) -> int:
    """Match JS Math.round() half-up rounding identically across Python & TypeScript."""
    return int(math.floor(x + 0.5))


def _round_half_up_fraction(val: Fraction) -> int:
    """Exact rational half-up rounding matching JS BigInt half-up rounding with zero float error."""
    if val <= 0:
        return 0
    return (2 * val.numerator + val.denominator) // (2 * val.denominator)


def validate_meter_spec(meter: Mapping[str, Any], context: str = "meter") -> list[str]:
    """Validate runtime invariants on a MeterSpec mapping (identical to TS validateMeterSpec)."""
    issues: list[str] = []
    num = meter.get("numerator")
    den = meter.get("denominator")
    total_m = meter.get("totalMeasures")

    if not _is_int(num) or not (1 <= num <= 64):
        issues.append(f"{context}.numerator must be integer in [1, 64], got {num!r}")
    if not _is_int(den) or den not in VALID_DENOMINATORS:
        issues.append(f"{context}.denominator must be in {sorted(VALID_DENOMINATORS)}, got {den!r}")
    if not _is_int(total_m) or not (1 <= total_m <= MAX_TOTAL_MEASURES):
        issues.append(
            f"{context}.totalMeasures must be integer in [1, {MAX_TOTAL_MEASURES}], got {total_m!r}"
        )

    has_pickup = False
    valid_irregulars: list[tuple[int, int]] = []
    raw_irreg = meter.get("irregularBars")
    if raw_irreg is not None:
        if not isinstance(raw_irreg, list):
            issues.append(f"{context}.irregularBars must be a list")
        else:
            prev_im = -1
            for idx, entry in enumerate(raw_irreg):
                if not isinstance(entry, Mapping):
                    issues.append(f"{context}.irregularBars[{idx}] must be an object")
                    continue
                im = entry.get("m")
                iticks = entry.get("ticks")
                if not _is_int(im) or im < 0:
                    issues.append(f"{context}.irregularBars[{idx}].m must be integer >= 0, got {im!r}")
                elif _is_int(total_m) and im > total_m:
                    issues.append(
                        f"{context}.irregularBars[{idx}].m={im} exceeds totalMeasures={total_m}"
                    )
                elif im <= prev_im:
                    issues.append(
                        f"{context}.irregularBars[{idx}].m={im} must be strictly greater than previous m={prev_im}"
                    )
                if not _is_int(iticks) or not (1 <= iticks <= MAX_IRREGULAR_BAR_TICKS):
                    issues.append(
                        f"{context}.irregularBars[{idx}].ticks must be integer in [1, {MAX_IRREGULAR_BAR_TICKS}], got {iticks!r}"
                    )
                if _is_int(im):
                    if im == 0:
                        has_pickup = True
                    prev_im = im
                    if _is_int(iticks) and 1 <= iticks <= MAX_IRREGULAR_BAR_TICKS:
                        valid_irregulars.append((im, iticks))

    valid_changes: list[tuple[int, int, int]] = []
    changes = meter.get("changes")
    if changes is not None:
        if not isinstance(changes, list):
            issues.append(f"{context}.changes must be a list")
        else:
            min_change_m = 1 if has_pickup else 2
            prev_m = min_change_m - 1
            prev_sig = (num, den)
            for idx, ch in enumerate(changes):
                if not isinstance(ch, Mapping):
                    issues.append(f"{context}.changes[{idx}] must be an object")
                    continue
                cm = ch.get("m")
                cn = ch.get("numerator")
                cd = ch.get("denominator")
                if not _is_int(cm) or cm < min_change_m:
                    issues.append(
                        f"{context}.changes[{idx}].m must be integer >= {min_change_m}, got {cm!r}"
                    )
                elif _is_int(total_m) and cm > total_m:
                    issues.append(
                        f"{context}.changes[{idx}].m={cm} exceeds totalMeasures={total_m}"
                    )
                elif cm <= prev_m:
                    issues.append(
                        f"{context}.changes[{idx}].m={cm} must be strictly greater than previous m={prev_m}"
                    )
                if not _is_int(cn) or not (1 <= cn <= 64):
                    issues.append(f"{context}.changes[{idx}].numerator must be integer in [1, 64], got {cn!r}")
                if not _is_int(cd) or cd not in VALID_DENOMINATORS:
                    issues.append(
                        f"{context}.changes[{idx}].denominator must be in {sorted(VALID_DENOMINATORS)}, got {cd!r}"
                    )
                if (cn, cd) == prev_sig:
                    issues.append(
                        f"{context}.changes[{idx}] at m.{cm} repeats active signature {cn}/{cd}"
                    )
                if _is_int(cm):
                    prev_m = cm
                    if _is_int(cn) and _is_int(cd) and cd in VALID_DENOMINATORS:
                        valid_changes.append((cm, cn, cd))
                prev_sig = (cn, cd)

    # Reject redundant irregularBars entries whose ticks equal the active nominal measure duration
    if not issues and valid_irregulars and _is_int(num) and _is_int(den):
        ch_idx = 0
        cur_num, cur_den = num, den
        for im, iticks in valid_irregulars:
            if im == 0:
                continue
            while ch_idx < len(valid_changes) and valid_changes[ch_idx][0] <= im:
                _, cur_num, cur_den = valid_changes[ch_idx]
                ch_idx += 1
            nominal = cur_num * ((TICKS_PER_QUARTER * 4) // cur_den)
            if iticks == nominal:
                issues.append(
                    f"{context}.irregularBars at m.{im} repeats nominal bar duration {nominal} ticks"
                )

    return issues


def compile_measure_grid(meter: Mapping[str, Any]) -> CompiledMeasureGrid:
    issues = validate_meter_spec(meter)
    if issues:
        raise ValueError("; ".join(issues))

    open_num = int(meter["numerator"])
    open_den = int(meter["denominator"])
    total_measures = int(meter["totalMeasures"])

    raw_irreg: Sequence[Mapping[str, Any]] = meter.get("irregularBars") or ()
    irreg_map: dict[int, int] = {int(entry["m"]): int(entry["ticks"]) for entry in raw_irreg}
    min_m = 0 if 0 in irreg_map else 1

    raw_changes: Sequence[Mapping[str, Any]] = meter.get("changes") or ()
    change_map: dict[int, tuple[int, int]] = {
        int(ch["m"]): (int(ch["numerator"]), int(ch["denominator"])) for ch in raw_changes
    }

    start_ticks: list[int] = [0]
    dur_ticks: list[int] = []
    numerators: list[int] = []
    denominators: list[int] = []
    tpbs: list[int] = []

    cur_num = open_num
    cur_den = open_den
    cursor = 0

    for m in range(min_m, total_measures + 1):
        if m in change_map:
            cur_num, cur_den = change_map[m]
        tpb = (TICKS_PER_QUARTER * 4) // cur_den
        dur = irreg_map.get(m, cur_num * tpb)
        dur_ticks.append(dur)
        numerators.append(cur_num)
        denominators.append(cur_den)
        tpbs.append(tpb)
        cursor += dur
        start_ticks.append(cursor)

    return CompiledMeasureGrid(
        min_m=min_m,
        max_m=total_measures,
        start_ticks=tuple(start_ticks),
        dur_ticks=tuple(dur_ticks),
        numerators=tuple(numerators),
        denominators=tuple(denominators),
        ticks_per_beat=tuple(tpbs),
        total_ticks=cursor,
    )


def ensure_measure_grid(meter: MeterLike) -> CompiledMeasureGrid:
    return meter if isinstance(meter, CompiledMeasureGrid) else compile_measure_grid(meter)


def normalize_meter_for_compare(meter: Mapping[str, Any]) -> dict[str, Any]:
    """Return canonical dict representation (omitting empty `changes` and `irregularBars`)."""
    out: dict[str, Any] = {
        "numerator": int(meter["numerator"]),
        "denominator": int(meter["denominator"]),
        "totalMeasures": int(meter["totalMeasures"]),
    }
    changes = meter.get("changes") or []
    if changes:
        out["changes"] = [
            {"m": int(c["m"]), "numerator": int(c["numerator"]), "denominator": int(c["denominator"])}
            for c in changes
        ]
    irregs = meter.get("irregularBars") or []
    if irregs:
        out["irregularBars"] = [{"m": int(b["m"]), "ticks": int(b["ticks"])} for b in irregs]
    return out


def has_pickup_measure(meter: MeterLike) -> bool:
    return ensure_measure_grid(meter).min_m == 0


def min_measure(meter: MeterLike) -> int:
    return ensure_measure_grid(meter).min_m


def pickup_ticks(meter: MeterLike) -> int:
    grid = ensure_measure_grid(meter)
    return grid.dur_ticks[0] if grid.min_m == 0 else 0


def _grid_index(grid: CompiledMeasureGrid, m: int) -> int:
    if m <= grid.min_m:
        return 0
    if m >= grid.max_m:
        return grid.max_m - grid.min_m
    return m - grid.min_m


def meter_at_measure(m: int, meter: MeterLike) -> tuple[int, int]:
    grid = ensure_measure_grid(meter)
    idx = _grid_index(grid, m)
    return grid.numerators[idx], grid.denominators[idx]


def ticks_per_beat(meter: MeterLike, m: int = 1) -> int:
    grid = ensure_measure_grid(meter)
    idx = _grid_index(grid, m)
    return grid.ticks_per_beat[idx]


def measure_ticks(m: int, meter: MeterLike) -> int:
    grid = ensure_measure_grid(meter)
    if m < grid.min_m:
        return 0
    if m <= grid.max_m:
        return grid.dur_ticks[m - grid.min_m]
    return grid.numerators[-1] * grid.ticks_per_beat[-1]


def measure_start_tick(m: int, meter: MeterLike) -> int:
    grid = ensure_measure_grid(meter)
    if m < grid.min_m:
        return 0
    if m <= grid.max_m:
        return grid.start_ticks[m - grid.min_m]
    last_nominal = grid.numerators[-1] * grid.ticks_per_beat[-1]
    return grid.total_ticks + (m - grid.max_m - 1) * last_nominal


def measure_end_tick(m: int, meter: MeterLike) -> int:
    grid = ensure_measure_grid(meter)
    if m < grid.min_m:
        return 0
    if m <= grid.max_m:
        return grid.start_ticks[m - grid.min_m + 1]
    last_nominal = grid.numerators[-1] * grid.ticks_per_beat[-1]
    return grid.total_ticks + (m - grid.max_m) * last_nominal


def bar_beat_to_tick(m: int, beat: float, meter: MeterLike) -> int:
    grid = ensure_measure_grid(meter)
    if m < grid.min_m:
        return max(0, _round_half_up((beat - 1.0) * grid.ticks_per_beat[0]))
    if m <= grid.max_m:
        idx = m - grid.min_m
        return grid.start_ticks[idx] + _round_half_up((beat - 1.0) * grid.ticks_per_beat[idx])
    last_tpb = grid.ticks_per_beat[-1]
    last_nominal = grid.numerators[-1] * last_tpb
    return grid.total_ticks + (m - grid.max_m - 1) * last_nominal + _round_half_up((beat - 1.0) * last_tpb)


def measure_range_ticks(m_start: int, m_end: int, meter: MeterLike) -> int:
    if m_end < m_start:
        return 0
    grid = ensure_measure_grid(meter)
    return measure_end_tick(m_end, grid) - measure_start_tick(m_start, grid)


def total_movement_ticks(meter: MeterLike) -> int:
    return ensure_measure_grid(meter).total_ticks


def tick_to_bar_beat(tick: float, meter: MeterLike) -> tuple[int, int, float]:
    """Convert canonical tick to `(m, beat, beat_progress)` via binary search over `start_ticks`."""
    grid = ensure_measure_grid(meter)
    clamped = max(0.0, min(float(grid.total_ticks), float(tick)))
    if clamped >= grid.total_ticks and grid.total_ticks > 0:
        last_max_beat = max(1, math.ceil(grid.dur_ticks[-1] / grid.ticks_per_beat[-1]))
        return grid.max_m, last_max_beat, 1.0

    idx = bisect.bisect_right(grid.start_ticks, clamped) - 1
    idx = max(0, min(len(grid.dur_ticks) - 1, idx))
    m = grid.min_m + idx
    in_bar = max(0.0, clamped - grid.start_ticks[idx])
    tpb = grid.ticks_per_beat[idx]
    beat_float = in_bar / tpb
    max_beat = max(1, math.ceil(grid.dur_ticks[idx] / tpb))
    beat = min(max_beat, math.floor(beat_float) + 1)
    beat_progress = max(0.0, min(1.0, beat_float - math.floor(beat_float)))
    return m, beat, beat_progress


def _measure_span_quarters(
    ms: ET.Element, divisions: int
) -> tuple[Fraction, int, tuple[int, int] | None]:
    """Compute exact rational duration span (in quarter notes) across all voices, honoring mid-bar `<divisions>`."""
    cursor = Fraction(0)
    max_pos = Fraction(0)
    last_note_start = Fraction(0)
    cur_div = max(1, divisions)
    time_sig: tuple[int, int] | None = None

    for child in ms:
        tag = child.tag
        if tag == "attributes":
            div_el = child.find("./divisions")
            if div_el is not None and div_el.text and div_el.text.strip().isdigit():
                cur_div = max(1, int(div_el.text.strip()))
            time_el = child.find("./time")
            if time_el is not None:
                sn = _parse_beats_numerator(time_el.findtext("./beats"))
                btype_txt = (time_el.findtext("./beat-type") or "").strip()
                if sn is not None and btype_txt.isdigit():
                    sd = int(btype_txt)
                    if sd in VALID_DENOMINATORS:
                        time_sig = (sn, sd)
        elif tag == "note":
            if child.find("./grace") is not None:
                continue
            d_txt = child.findtext("./duration")
            dur = int(d_txt.strip()) if (d_txt and d_txt.strip().isdigit()) else 0
            dur_q = Fraction(dur, cur_div)
            if child.find("./chord") is not None:
                max_pos = max(max_pos, last_note_start + dur_q)
            else:
                last_note_start = cursor
                cursor += dur_q
                max_pos = max(max_pos, cursor)
        elif tag == "backup":
            d_txt = child.findtext("./duration")
            dur = int(d_txt.strip()) if (d_txt and d_txt.strip().isdigit()) else 0
            cursor = max(Fraction(0), cursor - Fraction(dur, cur_div))
        elif tag == "forward":
            d_txt = child.findtext("./duration")
            dur = int(d_txt.strip()) if (d_txt and d_txt.strip().isdigit()) else 0
            cursor += Fraction(dur, cur_div)
            max_pos = max(max_pos, cursor)
    return max_pos, cur_div, time_sig


def _parse_beats_numerator(raw: str | None) -> int | None:
    """Parse MusicXML `<beats>` supporting ordinary (`4`) and additive (`3+2`) numerators."""
    txt = (raw or "").strip()
    if not txt:
        return None
    parts = [p.strip() for p in txt.split("+")]
    if not parts or not all(p.isdigit() for p in parts):
        return None
    total = sum(int(p) for p in parts)
    return total if 1 <= total <= 64 else None


def extract_meter_spec_from_musicxml(root: ET.Element) -> dict[str, Any]:
    """Extract canonical sparse MeterSpec (`changes` + `irregularBars`) in a single exact rational pass."""
    first_part = root.find("./part")
    if first_part is None:
        raise ValueError("MusicXML has no <part> element")
    measures = first_part.findall("./measure")
    if not measures:
        raise ValueError("MusicXML first <part> has no <measure> elements")

    m0 = measures[0]
    m0_span_q, divisions, m0_sig = _measure_span_quarters(m0, 1)
    opening_num, opening_den = m0_sig if m0_sig is not None else (4, 4)

    open_tpb = (TICKS_PER_QUARTER * 4) // opening_den
    open_nominal_ticks = opening_num * open_tpb
    m0_ticks = _round_half_up_fraction(m0_span_q * TICKS_PER_QUARTER) if m0_span_q > 0 else 0

    is_explicit_pickup = m0.attrib.get("number") == "0" or m0.attrib.get("implicit") == "yes"
    is_short_pickup = 0 < m0_ticks < open_nominal_ticks
    has_pickup = len(measures) > 1 and (is_explicit_pickup or is_short_pickup)

    changes: list[dict[str, int]] = []
    irregular_bars: list[dict[str, int]] = []
    active_sig: tuple[int, int] = (opening_num, opening_den)

    if has_pickup:
        irregular_bars.append({"m": 0, "ticks": m0_ticks if m0_ticks > 0 else open_tpb})
    elif m0_ticks > 0 and m0_ticks != open_nominal_ticks:
        irregular_bars.append({"m": 1, "ticks": m0_ticks})

    for idx, ms in enumerate(measures):
        if idx == 0:
            continue
        m_num = idx if has_pickup else (idx + 1)
        m_span_q, divisions, sig = _measure_span_quarters(ms, divisions)
        if sig is not None and sig != active_sig:
            changes.append({"m": m_num, "numerator": sig[0], "denominator": sig[1]})
            active_sig = sig

        if m_span_q > 0:
            actual_ticks = _round_half_up_fraction(m_span_q * TICKS_PER_QUARTER)
            nominal_ticks = active_sig[0] * ((TICKS_PER_QUARTER * 4) // active_sig[1])
            if actual_ticks > 0 and actual_ticks != nominal_ticks:
                irregular_bars.append({"m": m_num, "ticks": actual_ticks})

    total_measures = max(1, len(measures) - (1 if has_pickup else 0))
    spec: dict[str, Any] = {
        "numerator": opening_num,
        "denominator": opening_den,
        "totalMeasures": total_measures,
    }
    if changes:
        spec["changes"] = changes
    if irregular_bars:
        spec["irregularBars"] = irregular_bars
    return spec
