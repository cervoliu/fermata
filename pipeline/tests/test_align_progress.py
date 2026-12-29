"""Unit tests for structured monotonic alignment progress emission in align_audio.py."""

from __future__ import annotations

import io
import json
import sys
from pathlib import Path

import numpy as np
import pytest
import soundfile as sf

from align_audio import (
    PROGRESS_PREFIX,
    ProgressReporter,
    _DotProgressStream,
    align_recording,
    compute_audio_sync_features,
    main,
)


def _parse_progress_lines(raw: str) -> list[dict]:
    events: list[dict] = []
    for line in raw.splitlines():
        if line.startswith(PROGRESS_PREFIX):
            events.append(json.loads(line[len(PROGRESS_PREFIX) :]))
    return events


def test_progress_reporter_enforces_monotonic_clamping_and_duration() -> None:
    buf = io.StringIO()
    reporter = ProgressReporter(stream=buf, min_delta=0.0, min_interval_sec=0.0)

    assert reporter.emit("parse_score", -0.5, "start", force=True) == 0.0
    assert reporter.emit("parse_score", 0.12, force=True) == 0.12
    # Out-of-order regression must clamp to previous max
    assert reporter.emit("parse_score", 0.05, force=True) == 0.12
    reporter.set_audio_duration(123.4567)
    assert reporter.emit("audio_features", 0.5, "chroma 44/88", force=True) == 0.5
    # Values above 1.0 clamp to 1.0
    assert reporter.emit("finalize", 1.8, force=True) == 1.0
    # NaN / inf clamp safely without breaking monotonicity
    assert reporter.emit("finalize", float("nan"), force=True) == 1.0

    events = _parse_progress_lines(buf.getvalue())
    assert [e["progress"] for e in events] == [0.0, 0.12, 0.12, 0.5, 1.0, 1.0]
    assert "audioDurationSec" not in events[0]
    assert events[3]["audioDurationSec"] == 123.457
    assert events[3]["detail"] == "chroma 44/88"


def test_dot_progress_stream_counts_dots_and_clamps_to_total() -> None:
    seen: list[tuple[int, int]] = []
    stream = _DotProgressStream(total=5, on_step=lambda done, total: seen.append((done, total)))
    stream.write(".")
    stream.write("..")
    stream.write("ignored text")
    stream.write("....")
    assert seen == [(1, 5), (3, 5), (5, 5)]


def test_compute_audio_sync_features_emits_monotonic_subprogress_and_clean_stdout(capsys) -> None:
    sr = 22050
    t = np.linspace(0.0, 2.5, int(sr * 2.5), endpoint=False, dtype=np.float32)
    y = 0.25 * np.sin(2.0 * np.pi * 440.0 * t) + 0.15 * np.sin(2.0 * np.pi * 659.25 * t)

    steps: list[tuple[float, str]] = []
    chroma, dlnco, _ = compute_audio_sync_features(
        y,
        fs=sr,
        on_progress=lambda frac, detail: steps.append((frac, detail)),
    )
    captured = capsys.readouterr()
    assert captured.out == "", "SyncToolbox stdout dots must not leak to stdout"
    assert chroma.shape[0] == 12
    assert dlnco.shape[1] == chroma.shape[1]
    assert len(steps) > 100
    fracs = [f for f, _ in steps]
    assert fracs[0] == 0.0
    assert fracs[-1] == 1.0
    assert all(b >= a for a, b in zip(fracs, fracs[1:], strict=False))
    assert any(d.startswith("chroma ") for _, d in steps)
    assert any(d.startswith("onsets ") for _, d in steps)


def _write_mini_score_and_audio(tmp_path: Path) -> tuple[Path, Path]:
    score_xml = """<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 3.1 Partwise//EN"
  "http://www.musicxml.org/dtds/partwise.dtd">
<score-partwise version="3.1">
  <part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes>
        <divisions>1</divisions>
        <time><beats>4</beats><beat-type>4</beat-type></time>
      </attributes>
      <note><pitch><step>C</step><octave>4</octave></pitch><duration>2</duration><type>half</type></note>
      <note><pitch><step>E</step><octave>4</octave></pitch><duration>2</duration><type>half</type></note>
    </measure>
    <measure number="2">
      <note><pitch><step>G</step><octave>4</octave></pitch><duration>2</duration><type>half</type></note>
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>2</duration><type>half</type></note>
    </measure>
  </part>
</score-partwise>
"""
    score_path = tmp_path / "mini.musicxml"
    score_path.write_text(score_xml, encoding="utf-8")

    sr = 22050
    notes_hz = [261.63, 329.63, 392.0, 523.25]
    segs = []
    for hz in notes_hz:
        t = np.linspace(0.0, 1.0, sr, endpoint=False, dtype=np.float32)
        env = np.minimum(1.0, t * 20.0) * np.minimum(1.0, (1.0 - t) * 20.0)
        segs.append((0.3 * env * np.sin(2.0 * np.pi * hz * t)).astype(np.float32))
    audio_path = tmp_path / "mini.wav"
    sf.write(str(audio_path), np.concatenate(segs), sr)
    return score_path, audio_path


def test_align_recording_emits_full_stage_sequence_monotonically(tmp_path: Path) -> None:
    score_path, audio_path = _write_mini_score_and_audio(tmp_path)
    out_path = tmp_path / "mini.align.json"
    buf = io.StringIO()
    reporter = ProgressReporter(stream=buf, min_delta=0.02, min_interval_sec=0.0)

    align_recording(
        score_path=score_path,
        audio_path=audio_path,
        output_path=out_path,
        progress_reporter=reporter,
    )

    events = _parse_progress_lines(buf.getvalue())
    assert len(events) >= 8
    stages = [e["stage"] for e in events]
    for required in ("parse_score", "load_audio", "audio_features", "align_dtw", "finalize"):
        assert required in stages

    progress_vals = [e["progress"] for e in events]
    assert progress_vals[0] > 0.0
    assert progress_vals[-1] == 0.99
    assert all(b >= a for a, b in zip(progress_vals, progress_vals[1:], strict=False))
    assert any(abs(e.get("audioDurationSec", 0.0) - 4.0) < 0.05 for e in events)


def test_replay_reruns_the_recorded_request_and_refuses_what_it_cannot_reproduce(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    score_path, audio_path = _write_mini_score_and_audio(tmp_path)
    anchors_path = tmp_path / "anchors.json"
    anchors_path.write_text("[[960, 1.0]]", encoding="utf-8")

    def run(out: Path, *extra: str) -> None:
        argv = ["align_audio.py", "-s", str(score_path), "-a", str(audio_path), "-o", str(out), *extra]
        monkeypatch.setattr(sys, "argv", argv)
        main()

    first = tmp_path / "first.json"
    run(first, "--end-sec", "3.9", "--anchors", str(anchors_path), "--subbar-epsilon-ms", "50", "--label", "Mini")
    first_doc = json.loads(first.read_text(encoding="utf-8"))
    assert first_doc["inputBinding"]["request"] == {
        "startSec": None,
        "endSec": 3.9,
        "anchors": [[960, 1.0]],
        "repeats": "auto",
        "segments": None,
        "thresholdRec": 10000,
        "subbarEpsilonMs": 50.0,
    }

    replayed = tmp_path / "replayed.json"
    run(replayed, "--replay", str(first))
    replayed_doc = json.loads(replayed.read_text(encoding="utf-8"))
    assert replayed_doc["points"] == first_doc["points"]
    assert replayed_doc["inputBinding"]["request"] == first_doc["inputBinding"]["request"]
    assert replayed_doc["label"] == "Mini"

    with pytest.raises(SystemExit) as exc:
        run(tmp_path / "x.json", "--replay", str(first), "--end-sec", "3.5")
    assert exc.value.code == 2
    assert "drop --end-sec" in capsys.readouterr().err

    legacy = tmp_path / "legacy.json"
    del first_doc["inputBinding"]["request"]
    legacy.write_text(json.dumps(first_doc), encoding="utf-8")
    with pytest.raises(SystemExit) as exc:
        run(tmp_path / "x.json", "--replay", str(legacy))
    assert exc.value.code == 1
    assert "has no inputBinding.request" in capsys.readouterr().err

    y, sr = sf.read(str(audio_path))
    sf.write(str(audio_path), 0.5 * y, sr)
    with pytest.raises(SystemExit) as exc:
        run(tmp_path / "x.json", "--replay", str(first))
    assert exc.value.code == 1
    assert "is not the audio first.json was aligned to" in capsys.readouterr().err


def test_cross_check_pair_skips_leading_out_of_range_and_honors_global_delay(tmp_path: Path) -> None:
    from align_audio import cross_check_pair

    sr = 22050
    t = np.linspace(0.0, 3.0, 3 * sr, endpoint=False, dtype=np.float32)
    wave = (0.3 * np.sin(2.0 * np.pi * 440.0 * t)).astype(np.float32)
    wav_a = tmp_path / "a.wav"
    wav_b = tmp_path / "b.wav"
    sf.write(str(wav_a), wave, sr)
    sf.write(str(wav_b), wave, sr)

    align_a = {
        "schemaVersion": 2,
        "recordingId": "a",
        "label": "A",
        "durationSec": 3.0,
        "globalDelayMs": 200.0,
        "inputBinding": {"scoreSha256": "abc", "alignWindowSec": [0.5, 2.8]},
        "points": [
            {"tick": 0, "m": 1, "beat": 1, "timeSec": 0.2},
            {"tick": 1920, "m": 2, "beat": 1, "timeSec": 1.2},
            {"tick": 3840, "m": 3, "beat": 1, "timeSec": 2.2},
            {"tick": 5760, "m": 3, "beat": 4, "timeSec": 3.0},
        ],
    }
    align_b = {
        "schemaVersion": 2,
        "recordingId": "b",
        "label": "B",
        "durationSec": 3.0,
        "globalDelayMs": 0.0,
        "inputBinding": {"scoreSha256": "abc", "alignWindowSec": [0.5, 2.8]},
        "points": [
            {"tick": 0, "m": 1, "beat": 1, "timeSec": 0.0},
            {"tick": 1920, "m": 2, "beat": 1, "timeSec": 1.0},
            {"tick": 3840, "m": 3, "beat": 1, "timeSec": 2.0},
            {"tick": 5760, "m": 3, "beat": 4, "timeSec": 2.8},
        ],
    }
    pa = tmp_path / "a.json"
    pb = tmp_path / "b.json"
    pa.write_text(json.dumps(align_a), encoding="utf-8")
    pb.write_text(json.dumps(align_b), encoding="utf-8")

    res = cross_check_pair(wav_a, pa, wav_b, pb)
    assert res["outOfRangeCount"] == 1
    assert res["comparedMeasures"] == 2
    assert res["medianLoopErrMs"] is not None and res["medianLoopErrMs"] < 40.0

