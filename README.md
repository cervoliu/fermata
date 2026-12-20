<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="web/public/logo-dark.svg" />
    <img src="web/public/logo.svg" alt="fermata" width="32" height="20" valign="middle" />
  </picture>
  fermata
</h1>

An open, local-first framework for interactive classical music score synchronization, real-time note tracking, motif analysis, guided listening, and local background video export.

![fermata workbench preview](docs/preview.webp)

*Continuous scrolling full orchestral score with v3 directed framing and adaptive staff condensation, active-note and motif highlighting, orchestral BeatMap ribbon, two-level form timeline, and collapsible commentary sidebar (shown here in 16:9 Broadcast stage with a user-supplied recording).*

---

## Features

- **Real-time engraved score, directed framing & note tracking** — Powered by Verovio WASM running off-thread in a Web Worker. Switch between **Study Score** (condensed orchestral staves) and **Full Score** (with automatic full-score normalization), and between **Continuous Scroll** and **Paged** view. Continuous Scroll features a four-layer directed-score engine (**Directed** framing with adaptive staff condensation, `⋮ +N` fold badges, and optional curated `guide/direction.json` shot plans, plus **Overview** framing with adjustable focal zoom), unfolded repeat/volta `perfTick` timelines, segmented meter changes, authentic clef-aware engraved key signatures and instrument silhouettes in the pinned left gutter, and 60 fps attack-constrained active-note highlighting in Prussian blue or active motif pigment tones.
- **Pure appreciation stage & 16:9 Broadcast mode** — All presentation toggles and view preferences live in a single unified **Settings** panel in the bottom Studio Bar, leaving the main listening canvas uncluttered and the 16:9 Broadcast capture frame (`B`) completely free of UI controls.
- **Local background video export & standalone CLI** — Render deterministic 16:9 MP4 presentation videos (`1080p`, `1080p` 2× supersampled, or native `4K` at `30`/`60` fps) locally via headless Chromium (`playwright-core`) and `ffmpeg` (`libx264` or Apple `VideoToolbox`). Defaults multi-movement works to a **single chaptered full-work MP4** (embedded `FFMETADATA1` chapters, `.chapters.txt` for YouTube/Bilibili, continuous zero-gap *attacca* 48 kHz audio, and one work-level Title + Outro colophon), with opt-in per-movement (`--split-movements`), measure-range, and 15s preview scopes, parallel chunked workers, durable checkpoints with resume, pre-export render ETA estimates, and zero-upload CoW audio attachment — across both the in-app **Export** panel and the standalone `fermata-export` CLI.
- **Multi-recording audio synchronization** — Auto-discovers per-movement local recordings (`movements/<id>/audio/<stem>.<ext>`) over loopback with HTTP Range streaming, bound to immutable `alignments/<stem>.json` plus optional `alignments/<stem>.override.json` calibration (single source of truth across workbench and CLI), or drop/load `.flac`, `.wav`, `.mp3`, `.m4a`, `.ogg` files on the fly. Includes built-in **Align** (SyncToolbox 50 Hz `MrMsDTW` with tuning estimation, HPF+AGC `ppp` resilience, sub-bar curvature alignment, stage-aware progress with cancellation, stale-base re-alignment, and content-addressed local caching) and manual **Tap-to-Sync** calibration.
- **Composable guided-listening plugins** — Declared per movement in `work.json` and configured from Settings:
  - **Form Timeline** — Two-level structural navigation bar for jumping across sections and subsections.
  - **Orchestral BeatMap** — 60 fps Canvas instrumentation ribbon colored by orchestral family or motif.
  - **Multi-level Commentary** — Editorial sidebar supporting Beginner and Advanced depth, adjustable typography, and active motif notes.
  - **Vocal Lyrics** — Synchronized audio, score, and lyrics strip for vocal and choral movements.
- **Bring your own works & scores** — Drop any `.musicxml` / `.mxl` score directly onto the landing screen or workbench, or mount an external directory of work bundles via `FERMATA_WORKS_DIR` so copyrighted audio and private editions stay outside this repository.
- **Extensible localization** — English is the canonical default, backed by a registry-driven language selector in Settings (`web/src/i18n/registry.ts`) with lazy-loaded UI and text-only work overlays (shipping with `English` and `简体中文`, designed to add more languages without changing UI logic).

## Quick Start

### Prerequisites

- **Node.js** (18+; 22 in CI) for the web workbench and export CLI
- **[`uv`](https://docs.astral.sh/uv/)** (Python 3.12 managed automatically) for the optional offline alignment, movement splitting, and score-reduction pipeline
- **`ffmpeg` & `ffprobe`** on `PATH` for local video export, audio alignment, and lossless movement splitting
- **Chrome / Chromium** (optional, auto-discovered or set via `FERMATA_BROWSER_PATH`) for headless video export via optional `playwright-core`

### 1. Run the Web Workbench

```bash
cd web
npm ci
npm run dev
```

Open `http://localhost:5173` in Chrome:

- **Import scores** — Drop any `.musicxml` or `.mxl` file (on the empty landing screen or via **Import .mxl**) for deterministic meter, pickup, repeat, and BeatMap parsing on the fly.
- **Load local audio** — Place recordings in `movements/<id>/audio/` for automatic discovery, or drop `.flac`, `.wav`, `.mp3`, `.m4a`, or `.ogg` files onto the window (or click **Load Audio**) to play and compare performances at the exact same canonical measure. Commercial audio recordings are never committed to this repository.
- **Configure views, align & export** — Open **Settings** in the bottom Studio Bar for language, work switching, score mode/edition, Directed/Overview framing, commentary, and BeatMap options; open **Align** to synchronize recordings locally or fine-tune with Tap-to-Sync; open **Export** to render 16:9 MP4 videos in the background.

### 2. Mount External Works (`FERMATA_WORKS_DIR`)

Fermata is designed as a framework: keep your own scores, guides, recordings, and alignments in a separate directory and point `FERMATA_WORKS_DIR` at it — either via environment variable or in `web/.env.local` (optional: `FERMATA_EXPORTS_DIR`, `FERMATA_BROWSER_PATH`, `FERMATA_EXPORT_WORKERS`):

```bash
FERMATA_WORKS_DIR=~/fermata-works npm run dev
```

Each work directory under `FERMATA_WORKS_DIR` (or `web/public/works/`) follows a JSON-schema-validated bundle layout:

```text
<work-id>/
├── work.json                         # Work metadata, movement list & enabled plugins
├── i18n/zh-CN.json                   # Optional sparse text-only locale overlay
└── movements/<movement-id>/
    ├── score/
    │   ├── full.mxl                  # Full orchestral MusicXML / MXL (optional)
    │   ├── study.musicxml            # Condensed Study Score
    │   └── study.reduction-map.json  # Source-to-study staff provenance map
    ├── guide/
    │   ├── form.json                 # Two-level form sections
    │   ├── motifs.json               # Semantic motif definitions & spans (v2)
    │   ├── commentary.json           # Beginner / Advanced passage commentary
    │   ├── direction.json            # Optional curated score direction / framing plan (v2)
    │   └── beatmap.json              # Orchestral activity timeline
    ├── audio/
    │   └── <stem>.<ext>              # Optional auto-discovered local recordings (FLAC/WAV/MP3/M4A)
    └── alignments/
        ├── <stem>.json               # Immutable auto-alignment warp curve bound to <stem>
        └── <stem>.override.json      # Optional Tap-to-Sync manual calibration overlay
```

### 3. Local Video Export CLI (`fermata-export`, optional)

Build the web bundle and standalone CLI from `web/`:

```bash
cd web
npm run build
```

Then inspect available works/recordings, export a complete symphony as a single chaptered MP4 with work-level title/outro cards and a YouTube/Bilibili `.chapters.txt` sidecar (default), or render individual movements:

```bash
node dist-cli/fermata-export.mjs inspect
node dist-cli/fermata-export.mjs batch --work <workId> --movements all --recording auto
node dist-cli/fermata-export.mjs batch --work <workId> --movements all --recording auto --split-movements
node dist-cli/fermata-export.mjs render --work <workId> --movement <mvtId> --recording auto --framing directed
```

Exports default to `recordings/exports/` (overridable via `FERMATA_EXPORTS_DIR` or `--out-dir`) and support `--output <file.mp4>`, `--no-cards` / `--no-title-card` / `--no-outro-card`, `--scope preview[:sec]|m1-m16|full`, `--resolution 1080p|4k`, `--supersample`, `--fps 30|60`, `--workers <n>`, and `resume --run <runId>`.

### 4. Offline Pipeline (`pipeline/`, optional)

Python dependencies are isolated per project via `uv` (`pipeline/pyproject.toml`, `pipeline/uv.lock`, and `pipeline/.python-version` pinned to Python 3.12):

```bash
cd pipeline
uv sync --frozen
uv run ruff check
uv run pyright
uv run pytest
```

Always invoke pipeline scripts through `uv run` (for example `uv run python align_audio.py --help`):

- `reduce_study_score.py` — `music21`-based orchestral condensation (full orchestral score → 4–6 staff concert-pitch Study Score + `*.reduction-map.json`).
- `split_movements.py` — Adaptive RMS silence-gap detection, CUE parsing, and zero-reencode lossless splitting of continuous multi-movement recordings into verified movement tracks.
- `align_audio.py` — SyncToolbox symbolic 50 Hz `MrMsDTW` alignment with `estimate_tuning`, HPF+AGC `ppp` resilience, sub-bar curvature refinement, `--anchors`, dual-recording `--cross-check`, and `inputBinding` provenance.
- `inspect_score_facts.py` — Inspect score facts for guides and direction. Batch short passages with [`evidence --window ...`](docs/score-evidence-pilot.md) or group motif matches with `match --by-onset`.
- `xcheck_cards.py` — Validates guide bundles (`form`, `motifs`, `commentary`, `direction`) and strict text-allowlist i18n overlays against `schemas/`.

If you also use media download utilities alongside `ffmpeg` on macOS:

```bash
brew install ffmpeg yt-dlp
```

## Keyboard Shortcuts

| Key | Action |
| --- | --- |
| `Space` | Play / Pause |
| `B` | Toggle 16:9 Broadcast mode (`Esc` exits) |
| `[` / `]` | Jump to previous / next form section |
| `T` | Tap-to-Sync pin (when the Alignment Calibrator drawer is open) |

## Architecture

- `web/src/core/` — Playback and data engine: 60 fps `PlaybackController` (plus `window.__renderAt(t)` for deterministic frame capture), integer-tick 480 TPQ `tickMapper`, unfolded repeat/volta `performanceTimeline`, `musicXmlParser`, `fullScoreNormalizer`, single-flight `scoreResources` cache, `workLoader`, and runtime `invariants`.
- `web/src/layout/` — Persistent pure-stage shell (`FermataShell.tsx`), unified Urtext settings popover (`SettingsPanel.tsx`), Tap-to-Sync alignment drawer (`CalibratorDrawer.tsx`, `AlignProgress.tsx`), and background video export drawer/indicator (`ExportPanel.tsx`, `ExportIndicator.tsx`).
- `web/src/i18n/` — Extensible locale registry (`registry.ts`), context provider, and canonical English UI messages; optional locale plugins live under `web/src/plugins/locales/`.
- `web/src/plugins/` — Composable feature plugins (`score-verovio` with ES Web Worker, four-layer directed-score planner/placement solver, and continuous/paged views; `orchestra-beatmap`; `multi-level-commentary`; `form-timeline`; `vocal-lyrics`).
- `web/src/export/` & `web/src/render/` — Export contracts, exact 48 kHz `framePlan`, allowlisted snapshot builder, `useExportJobs` hook, Urtext editorial title/outro overlays, and deterministic capture surface (`/?renderSession=<id>` via `RenderSessionApp` + `CaptureCoordinator`).
- `web/server/` — Local-only Vite dev middleware and standalone server for mounting `FERMATA_WORKS_DIR` (`worksPlugin.ts`, `workAlignment.ts`), stage-aware cached local audio alignment (`alignPlugin.ts`, `alignJobManager.ts`, `alignCache.ts`), parallel chunked video export (`exportPlugin.ts`, `export/`), and the `fermata-export` CLI (`cli/fermata-export.ts`).
- `pipeline/` — Offline Python (`uv`) score reduction, lossless movement splitting, audio alignment, score fact extraction, and guide verification toolchain.
- `schemas/` — Cross-language JSON Schemas (`common`, `guide`, `alignment`) governing every work bundle contract.
- `assets/` — Orchestral instrument SVG icon library used by the score staff gutter.
- `.claude/skills/` — Agent workflow skills for end-to-end symphony production, score/audio acquisition, movement splitting, alignment triage, and score-grounded guide authoring.

## Acknowledgements

Fermata draws design inspiration from and builds on the work of several open-source projects:

- **[tofucurd/score-sync-video](https://github.com/tofucurd/score-sync-video)** — Inspiration for the two-level razor-thin form timeline and score-synchronized listening presentation.
- **[Verovio](https://github.com/rism-digital/verovio)** — WebAssembly music engraving engine powering real-time SVG score rendering, MEI staff optimization, and timemap note tracking.
- **[SyncToolbox](https://github.com/meinardmueller/synctoolbox)** — Symbolic-to-audio `MrMsDTW` synchronization and tuning estimation in the offline alignment pipeline.
- **[music21](https://github.com/cuthbertLab/music21)** & **[librosa](https://github.com/librosa/librosa)** — Symbolic MusicXML analysis, orchestral score reduction, and audio feature extraction.
- **[game-icons.net](https://game-icons.net)** (CC BY 3.0) & **[Qlementine Icons](https://github.com/oclero/qlementine-icons)** (MIT) — Orchestral instrument silhouettes in `assets/instruments/` (full attribution in [`assets/README.md`](assets/README.md)).

## License

Licensed under the **[Apache License, Version 2.0](LICENSE)** (see also [`NOTICE`](NOTICE)).

Third-party instrument silhouettes in `assets/instruments/` remain under their respective upstream licenses (CC BY 3.0 / MIT; details in [`assets/README.md`](assets/README.md)), and the upstream [Verovio](https://github.com/rism-digital/verovio) WebAssembly runtime is licensed under LGPL-3.0-or-later.


