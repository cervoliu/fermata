"""General MusicXML repeat & volta state machine and performance segment utilities.

Three-stage bounded architecture:
  1. Syntax extraction: per-measure `left_forward`, `right_forward`, `right_backward_times`, `volta_passes`.
  2. Stack-based pairing: resolves `backward_m -> target_forward_m` for plain, `:||:`, nested, and multi-pass voltas.
  3. Bounded executor (`simulate_playback`): executes playback with `take_repeats=True|False` under a
     strict step cap and RLE-compresses visited measures into minimal `MeasureSegment` tuples.
"""

from __future__ import annotations

import xml.etree.ElementTree as ET
import zipfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping, Sequence

from meter import CompiledMeasureGrid, ensure_measure_grid, measure_range_ticks

MeasureSegment = tuple[int, int]
DEFAULT_MIN_MAX_STEPS = 2048
DEFAULT_STEPS_PER_MEASURE = 16


@dataclass(frozen=True)
class BarRepeatToken:
    m: int
    left_forward: bool = False
    right_forward: bool = False
    right_backward_times: int | None = None
    volta_passes: frozenset[int] | None = None
    volta_starts: bool = False


@dataclass(frozen=True)
class RepeatGraph:
    min_m: int
    max_m: int
    tokens: Mapping[int, BarRepeatToken]
    backward_targets: Mapping[int, int]
    volta_group_of: Mapping[int, int]
    volta_group_bounds: Mapping[int, tuple[int, int]]

    @property
    def has_repeats(self) -> bool:
        return bool(self.backward_targets)

    def simulate_playback(
        self,
        *,
        take_repeats: bool,
        max_steps: int | None = None,
    ) -> tuple[MeasureSegment, ...]:
        """Execute bounded playback state machine and RLE-compress visited measures."""
        if not self.has_repeats:
            return ((self.min_m, self.max_m),)

        if not take_repeats:
            group_exit_pass: dict[int, int] = {}
            for gid, (g_start, g_end) in self.volta_group_bounds.items():
                max_volta = 1
                max_back_times = 0
                max_loopback_pass = 0
                for m in range(g_start, g_end + 1):
                    if self.volta_group_of.get(m) != gid:
                        continue
                    tok = self.tokens[m]
                    if tok.volta_passes:
                        max_volta = max(max_volta, max(tok.volta_passes))
                    if tok.right_backward_times is not None:
                        max_back_times = max(max_back_times, tok.right_backward_times)
                        if tok.volta_passes:
                            max_loopback_pass = max(max_loopback_pass, max(tok.volta_passes))
                group_exit_pass[gid] = max(max_volta, max_loopback_pass + 1, max_back_times)

            visited: list[int] = []
            for m in range(self.min_m, self.max_m + 1):
                tok = self.tokens[m]
                if tok.volta_passes is None:
                    visited.append(m)
                else:
                    gid = self.volta_group_of[m]
                    if group_exit_pass[gid] in tok.volta_passes:
                        visited.append(m)
            return _rle_measures(visited)

        bar_count = self.max_m - self.min_m + 1
        step_limit = (
            max_steps
            if max_steps is not None
            else max(DEFAULT_MIN_MAX_STEPS, bar_count * DEFAULT_STEPS_PER_MEASURE)
        )
        pass_counts: dict[int, int] = {}
        volta_group_pass: dict[int, int] = {}
        visited = []
        pc = self.min_m
        steps = 0

        while pc <= self.max_m:
            steps += 1
            if steps > step_limit:
                raise ValueError(
                    f"Repeat playback simulation exceeded safe limit of {step_limit} steps "
                    f"(at m.{pc}); specify --segments explicitly"
                )
            tok = self.tokens[pc]
            if tok.volta_passes is not None:
                gid = self.volta_group_of[pc]
                cur_pass = volta_group_pass.get(gid, 1)
                if cur_pass not in tok.volta_passes:
                    pc += 1
                    continue

            visited.append(pc)

            if tok.right_backward_times is not None:
                played = pass_counts.get(pc, 0) + 1
                if played < tok.right_backward_times:
                    pass_counts[pc] = played
                    target = self.backward_targets[pc]
                    cur_gid = self.volta_group_of.get(pc)
                    if cur_gid is not None:
                        volta_group_pass[cur_gid] = volta_group_pass.get(cur_gid, 1) + 1
                    # Outer jump resets inner repeat counters & inner volta group passes
                    for k in list(pass_counts):
                        if k < pc and self.backward_targets[k] >= target:
                            del pass_counts[k]
                    for igid, (g_start, g_end) in self.volta_group_bounds.items():
                        if igid != cur_gid and target <= g_start and g_end < pc:
                            volta_group_pass.pop(igid, None)
                    pc = target
                    continue
                pass_counts[pc] = played

            pc += 1

        return _rle_measures(visited)


@dataclass(frozen=True)
class RepeatStructure:
    has_repeats: bool
    min_m: int
    max_m: int
    default_taken_segments: tuple[MeasureSegment, ...]
    default_skipped_segments: tuple[MeasureSegment, ...]

    def to_metadata_dict(self) -> dict[str, Any]:
        return {
            "hasRepeats": self.has_repeats,
            "defaultTakenSegments": [[a, b] for a, b in self.default_taken_segments],
            "defaultSkippedSegments": [[a, b] for a, b in self.default_skipped_segments],
        }


def load_musicxml_root(score_path: Path) -> ET.Element:
    if score_path.suffix.lower() == ".mxl":
        with zipfile.ZipFile(score_path, "r") as zf:
            names = set(zf.namelist())
            if "META-INF/container.xml" in names:
                container = ET.fromstring(zf.read("META-INF/container.xml"))
                for rf in container.iter():
                    if rf.tag.rsplit("}", 1)[-1] == "rootfile":
                        full_path = (rf.attrib.get("full-path") or "").strip()
                        if full_path and full_path in names:
                            return ET.fromstring(zf.read(full_path))
            xml_names = [
                n
                for n in zf.namelist()
                if n.lower().endswith((".xml", ".musicxml")) and not n.startswith("META-INF/")
            ]
            if not xml_names:
                raise ValueError(f"No MusicXML found inside {score_path}")
            return ET.fromstring(zf.read(xml_names[0]))
    return ET.fromstring(score_path.read_bytes())


def _rle_measures(measures: Sequence[int]) -> tuple[MeasureSegment, ...]:
    """Run-length encode a sequence of visited canonical measures into minimal inclusive segments."""
    if not measures:
        return ()
    segs: list[MeasureSegment] = []
    run_start = measures[0]
    run_end = measures[0]
    for m in measures[1:]:
        if m == run_end + 1:
            run_end = m
        else:
            segs.append((run_start, run_end))
            run_start = m
            run_end = m
    segs.append((run_start, run_end))
    return tuple(segs)


def coalesce_segments(segments: Sequence[MeasureSegment]) -> list[MeasureSegment]:
    """Merge adjacent contiguous segments `[a, b], [b+1, c] -> [a, c]`."""
    out: list[MeasureSegment] = []
    for start_m, end_m in segments:
        if end_m < start_m:
            continue
        if out and out[-1][1] + 1 == start_m:
            out[-1] = (out[-1][0], end_m)
        else:
            out.append((start_m, end_m))
    return out


def _parse_ending_numbers(raw: str) -> frozenset[int]:
    """Parse MusicXML `<ending number="...">` values such as `'1'`, `'1, 2'`, `'1-3'`."""
    out: set[int] = set()
    for part in raw.replace(" ", "").split(","):
        if not part:
            continue
        if "-" in part:
            a_str, b_str = part.split("-", 1)
            if a_str.isdigit() and b_str.isdigit():
                a, b = int(a_str), int(b_str)
                if 1 <= a <= b <= 64:
                    out.update(range(a, b + 1))
        elif part.isdigit():
            n = int(part)
            if 1 <= n <= 64:
                out.add(n)
    return frozenset(out)


def parse_repeat_graph_from_root(
    root: ET.Element,
    *,
    trimmed_leadin_bars: int = 0,
    has_pickup: bool | None = None,
) -> RepeatGraph:
    """Stage 1 & 2: Extract barline repeat/volta syntax and pair jumps via a stack."""
    first_part = root.find("./part")
    if first_part is None:
        raise ValueError("MusicXML has no <part> element")
    all_measures = first_part.findall("./measure")
    kept = all_measures[max(0, trimmed_leadin_bars) :]
    if not kept:
        raise ValueError("MusicXML first <part> has no measures after lead-in trim")

    if has_pickup is None:
        m0 = kept[0]
        has_pickup = len(kept) > 1 and (
            m0.attrib.get("number") == "0" or m0.attrib.get("implicit") == "yes"
        )

    min_m = 0 if has_pickup else 1
    max_m = (len(kept) - 1) if has_pickup else len(kept)

    # Stage 1: syntax extraction
    tokens: dict[int, BarRepeatToken] = {}
    active_volta: frozenset[int] | None = None

    for idx, ms in enumerate(kept):
        m_num = idx if has_pickup else (idx + 1)
        left_forward = False
        right_forward = False
        right_backward = False
        raw_backward_times = 2
        close_volta_after = False
        volta_starts_here = False

        barlines = ms.findall("./barline")
        # Process left barlines before right barlines so same-bar start+stop endings order cleanly
        ordered_barlines = sorted(
            barlines,
            key=lambda b: 0 if b.attrib.get("location", "right") == "left" else 1,
        )
        for bl in ordered_barlines:
            loc = bl.attrib.get("location", "right")
            for rep in bl.findall("./repeat"):
                direction = rep.attrib.get("direction", "")
                if direction == "forward":
                    if loc == "left":
                        left_forward = True
                    else:
                        right_forward = True
                elif direction == "backward":
                    right_backward = True
                    times_txt = (rep.attrib.get("times") or "").strip()
                    if times_txt.isdigit():
                        raw_backward_times = max(2, int(times_txt))

            for ending in bl.findall("./ending"):
                etype = ending.attrib.get("type", "")
                nums = _parse_ending_numbers(ending.attrib.get("number") or "")
                if etype == "start" and nums:
                    active_volta = nums
                    volta_starts_here = True
                    close_volta_after = False
                elif etype in ("stop", "discontinue"):
                    close_volta_after = True

        bar_volta = active_volta
        eff_times: int | None = None
        if right_backward:
            eff_times = raw_backward_times
            if bar_volta is not None:
                # Multi-pass voltas like "1, 2" often omit `times="3"` in MusicXML exports
                eff_times = max(eff_times, len(bar_volta) + 1)
            close_volta_after = True

        tokens[m_num] = BarRepeatToken(
            m=m_num,
            left_forward=left_forward,
            right_forward=right_forward,
            right_backward_times=eff_times,
            volta_passes=bar_volta,
            volta_starts=volta_starts_here,
        )
        if close_volta_after:
            active_volta = None

    # Group contiguous volta measures into logical ending groups
    volta_group_of: dict[int, int] = {}
    volta_group_bounds: dict[int, tuple[int, int]] = {}
    cur_gid: int | None = None
    cur_group_max_pass = 0

    for m_num in range(min_m, max_m + 1):
        tok = tokens[m_num]
        if tok.volta_passes is None:
            cur_gid = None
            cur_group_max_pass = 0
            continue
        starts_fresh_group = (
            cur_gid is None
            or tok.left_forward
            or (tok.volta_starts and 1 in tok.volta_passes and cur_group_max_pass >= 1)
        )
        if starts_fresh_group:
            cur_gid = len(volta_group_bounds)
            volta_group_bounds[cur_gid] = (m_num, m_num)
            cur_group_max_pass = max(tok.volta_passes)
        else:
            assert cur_gid is not None
            g_start, _ = volta_group_bounds[cur_gid]
            volta_group_bounds[cur_gid] = (g_start, m_num)
            cur_group_max_pass = max(cur_group_max_pass, max(tok.volta_passes))
        volta_group_of[m_num] = cur_gid

    # Stage 2: stack-based pairing (`backward_m -> target_forward_m`)
    forward_stack: list[int] = []
    backward_targets: dict[int, int] = {}
    volta_group_target: dict[int, int] = {}
    fallback_start = min_m

    for m_num in range(min_m, max_m + 1):
        tok = tokens[m_num]
        if tok.left_forward:
            forward_stack.append(m_num)
        if tok.right_backward_times is not None:
            gid = volta_group_of.get(m_num)
            if gid is not None and gid in volta_group_target:
                target = volta_group_target[gid]
            elif forward_stack:
                target = forward_stack.pop()
            else:
                target = fallback_start
            backward_targets[m_num] = target
            if gid is not None and gid not in volta_group_target:
                volta_group_target[gid] = target
            fallback_start = m_num + 1
        if tok.right_forward and m_num + 1 <= max_m:
            forward_stack.append(m_num + 1)

    return RepeatGraph(
        min_m=min_m,
        max_m=max_m,
        tokens=tokens,
        backward_targets=backward_targets,
        volta_group_of=volta_group_of,
        volta_group_bounds=volta_group_bounds,
    )


def parse_repeat_graph(
    score_path: Path,
    *,
    trimmed_leadin_bars: int = 0,
    has_pickup: bool | None = None,
) -> RepeatGraph:
    return parse_repeat_graph_from_root(
        load_musicxml_root(score_path),
        trimmed_leadin_bars=trimmed_leadin_bars,
        has_pickup=has_pickup,
    )


def extract_repeat_structure_from_root(
    root: ET.Element,
    *,
    trimmed_leadin_bars: int = 0,
    has_pickup: bool | None = None,
    max_steps: int | None = None,
) -> RepeatStructure:
    """Parse repeat graph and simulate both taken and skipped playback paths."""
    graph = parse_repeat_graph_from_root(
        root,
        trimmed_leadin_bars=trimmed_leadin_bars,
        has_pickup=has_pickup,
    )
    skipped = graph.simulate_playback(take_repeats=False)
    taken = graph.simulate_playback(take_repeats=True, max_steps=max_steps) if graph.has_repeats else skipped
    return RepeatStructure(
        has_repeats=graph.has_repeats,
        min_m=graph.min_m,
        max_m=graph.max_m,
        default_taken_segments=taken,
        default_skipped_segments=skipped,
    )


def extract_repeat_structure(
    score_path: Path,
    *,
    trimmed_leadin_bars: int = 0,
    has_pickup: bool | None = None,
    max_steps: int | None = None,
) -> RepeatStructure:
    return extract_repeat_structure_from_root(
        load_musicxml_root(score_path),
        trimmed_leadin_bars=trimmed_leadin_bars,
        has_pickup=has_pickup,
        max_steps=max_steps,
    )


def parse_segments_arg(raw: str) -> list[MeasureSegment]:
    """Parse CLI `--segments "1-72,1-70,73-226"` into validated inclusive measure tuples."""
    out: list[MeasureSegment] = []
    for part in raw.split(","):
        tok = part.strip()
        if not tok:
            continue
        if "-" not in tok:
            raise ValueError(f"Invalid segment '{tok}': expected 'startM-endM'")
        a_str, b_str = tok.split("-", 1)
        a, b = int(a_str.strip()), int(b_str.strip())
        if a > b or a < 0:
            raise ValueError(f"Invalid segment bounds '{tok}': require 0 <= startM <= endM")
        out.append((a, b))
    if not out:
        raise ValueError("Empty --segments specification")
    return out


def validate_segments(
    segments: Any,
    min_m: int | None = 0,
    max_m: int | None = None,
    context: str = "segments",
) -> list[str]:
    issues: list[str] = []
    if not isinstance(segments, (list, tuple)) or not segments:
        issues.append(f"{context}: must contain at least one segment")
        return issues
    for idx, seg in enumerate(segments):
        if not isinstance(seg, (list, tuple)) or len(seg) != 2:
            issues.append(f"{context}[{idx}]: expected [startM, endM]")
            continue
        a, b = seg[0], seg[1]
        if isinstance(a, bool) or isinstance(b, bool) or not isinstance(a, int) or not isinstance(b, int):
            issues.append(f"{context}[{idx}]: startM and endM must be integers")
            continue
        if a > b or a < 0:
            issues.append(f"{context}[{idx}]: invalid bounds [{a}, {b}]")
        if min_m is not None and a < min_m:
            issues.append(f"{context}[{idx}]: startM={a} < min_m={min_m}")
        if max_m is not None and b > max_m:
            issues.append(f"{context}[{idx}]: endM={b} > max_m={max_m}")
    return issues


def total_segments_ticks(
    segments: Sequence[Sequence[int]],
    meter: CompiledMeasureGrid | Mapping[str, Any],
) -> int:
    grid = ensure_measure_grid(meter)
    return sum(measure_range_ticks(int(seg[0]), int(seg[1]), grid) for seg in segments)
