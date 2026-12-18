"""First-class runtime musical, signal-physics, and JSON Schema invariant assertions.

Catches domain failures that static type checkers cannot see:
  - Silent or corrupted audio waveforms (peak/RMS energy floor)
  - Bar-duration conservation across condensed orchestral staves
  - Strict tick/timestamp monotonicity and boundary bounds in alignment outputs
  - Cross-language JSON Schema contract validation against `schemas/*.schema.json`
  - Optional strict closed-loop cross-check quality gates
"""

from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any, Mapping, Sequence

import numpy as np
from jsonschema import Draft202012Validator
from referencing import Registry, Resource

REPO_ROOT = Path(__file__).resolve().parent.parent
SCHEMAS_DIR = REPO_ROOT / "schemas"


class InvariantError(AssertionError):
    """Raised when a musical, signal-physics, or contract invariant is violated."""


def _build_schema_registry() -> Registry:
    resources = []
    for schema_file in sorted(SCHEMAS_DIR.glob("*.schema.json")):
        contents = json.loads(schema_file.read_text(encoding="utf-8"))
        res = Resource.from_contents(contents)
        if "$id" in contents:
            resources.append((contents["$id"], res))
        resources.append((schema_file.name, res))
    return Registry().with_resources(resources)


_SCHEMA_REGISTRY: Registry | None = None


def _get_registry() -> Registry:
    global _SCHEMA_REGISTRY
    if _SCHEMA_REGISTRY is None:
        _SCHEMA_REGISTRY = _build_schema_registry()
    return _SCHEMA_REGISTRY


def validate_against_schema(
    instance: Any,
    schema_filename: str,
    def_name: str | None = None,
) -> list[str]:
    """Validate a JSON-like payload against `schemas/<schema_filename>` (or a `$defs/<def_name>`)."""
    schema_path = SCHEMAS_DIR / schema_filename
    schema = json.loads(schema_path.read_text(encoding="utf-8"))
    if def_name is not None:
        schema = {"$ref": f"{schema['$id']}#/$defs/{def_name}"}
    validator = Draft202012Validator(schema, registry=_get_registry())
    errors = sorted(validator.iter_errors(instance), key=lambda e: list(e.absolute_path))
    return [f"{'/'.join(str(p) for p in e.absolute_path) or '<root>'}: {e.message}" for e in errors]


def assert_valid_schema(
    instance: Any,
    schema_filename: str,
    def_name: str | None = None,
    context: str = "payload",
) -> None:
    errs = validate_against_schema(instance, schema_filename, def_name=def_name)
    if errs:
        joined = "; ".join(errs[:5])
        raise InvariantError(f"Schema validation failed for {context} ({schema_filename}): {joined}")


def assert_nonzero_audio_energy(
    audio: np.ndarray,
    label: str = "audio",
    min_peak: float = 1e-4,
    min_rms: float = 1e-5,
) -> tuple[float, float]:
    """Fail fast on silent, NaN, or zeroed audio signals before running DTW."""
    if audio.size == 0:
        raise InvariantError(f"{label} is empty (0 samples)")
    if not np.all(np.isfinite(audio)):
        raise InvariantError(f"{label} contains NaN or Inf samples")
    peak = float(np.max(np.abs(audio)))
    rms = float(np.sqrt(np.mean(np.square(audio, dtype=np.float64))))
    if peak < min_peak or rms < min_rms:
        raise InvariantError(
            f"{label} has near-zero energy (peak={peak:.2e}, rms={rms:.2e}); refusing silent alignment"
        )
    return peak, rms


def assert_bar_duration_conservation(
    staves_bar_qls: Sequence[Sequence[float]],
    expected_bar_qls: Sequence[float],
    tolerance: float = 1e-3,
) -> None:
    """Assert every condensed staff has identical measure count and exact conserved bar durations."""
    if not staves_bar_qls:
        raise InvariantError("Reduced score has zero staves")
    n_expected = len(expected_bar_qls)
    for s_idx, bar_qls in enumerate(staves_bar_qls):
        if len(bar_qls) != n_expected:
            raise InvariantError(
                f"Staff {s_idx} measure count mismatch: got {len(bar_qls)}, expected {n_expected}"
            )
        for m_idx, (got, exp) in enumerate(zip(bar_qls, expected_bar_qls, strict=True)):
            if abs(got - exp) > tolerance:
                raise InvariantError(
                    f"Bar duration drift on staff {s_idx}, measure index {m_idx}: got {got:.4f} qL, expected {exp:.4f} qL"
                )


def assert_alignment_invariants(
    payload: Mapping[str, Any],
    expected_total_ticks: int | None = None,
    min_m: int | None = None,
    max_m: int | None = None,
) -> None:
    """Validate JSON Schema + strict tick/timestamp monotonicity & bounds on an alignment payload."""
    assert_valid_schema(payload, "alignment.schema.json", context=str(payload.get("recordingId", "alignment")))

    segments = payload.get("segments")
    if segments is not None:
        from repeat_structure import validate_segments

        seg_issues = validate_segments(segments, min_m=min_m, max_m=max_m, context="Alignment segments")
        if seg_issues:
            raise InvariantError("; ".join(seg_issues))

    dur = float(payload["durationSec"])
    points = payload["points"]
    if len(points) < 2:
        raise InvariantError(f"Alignment must have >= 2 points, got {len(points)}")

    prev_tick = -1
    prev_t = -1.0
    for idx, pt in enumerate(points):
        tick = int(pt["tick"])
        t = float(pt["timeSec"])
        beat = float(pt["beat"])
        if not (math.isfinite(t) and math.isfinite(beat)):
            raise InvariantError(f"Point {idx} has non-finite timeSec/beat")
        if t < 0.0 or t > dur + 1e-3:
            raise InvariantError(f"Point {idx} timeSec={t} outside [0, {dur}]")
        if idx > 0 and tick <= prev_tick:
            raise InvariantError(f"Point {idx} tick={tick} not strictly > previous {prev_tick}")
        if idx > 0 and t <= prev_t:
            raise InvariantError(f"Point {idx} timeSec={t} not strictly > previous {prev_t}")
        prev_tick = tick
        prev_t = t

    if expected_total_ticks is not None and points[-1]["tick"] != expected_total_ticks:
        raise InvariantError(
            f"Terminal tick {points[-1]['tick']} != expected movementEndTick {expected_total_ticks}"
        )


def assert_closed_loop_quality(
    report: Mapping[str, Any],
    max_median_ms: float = 250.0,
    min_coverage_pct: float = 98.0,
) -> None:
    """Fail-fast gate for dual-recording closed-loop cross-check quality."""
    cov = float(report.get("coveragePct") or 0.0)
    med = report.get("medianLoopErrMs")
    if cov < min_coverage_pct:
        raise InvariantError(f"Cross-check coverage {cov:.1f}% < required {min_coverage_pct:.1f}%")
    if med is None or float(med) > max_median_ms:
        raise InvariantError(f"Cross-check median loop error {med}ms > limit {max_median_ms}ms")
