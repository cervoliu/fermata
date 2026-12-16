<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="web/public/logo-dark.svg" />
    <img src="web/public/logo.svg" alt="fermata" width="32" height="20" valign="middle" />
  </picture>
  fermata
</h1>

An open, local-first framework for interactive classical music score synchronization, real-time note tracking, motif analysis, and guided listening.

![fermata workbench preview](docs/preview.webp)

*Continuous scrolling engraved score with active-note tracking, orchestral BeatMap ribbon, two-level form timeline, and collapsible commentary sidebar (shown here with a user-supplied recording).*

---

## Features

- **Real-time engraved score & note tracking** — Powered by Verovio WASM running off-thread in a Web Worker. Switch between **Study Score** (condensed orchestral staves) and **Full Score**, and between **Continuous Scroll** (fixed playhead with a live top measure-number badge, adaptive staff condensation, and authentic clef-aware engraved key signatures in the pinned left gutter) and **Paged** view. Active notes highlight at 60 fps in Prussian blue or their active motif's pigment tone.
- **Pure appreciation stage & 16:9 Broadcast mode** — All presentation toggles and view preferences live in a single unified **Settings** panel in the bottom Studio Bar, leaving the main listening canvas uncluttered and the 16:9 Broadcast capture frame (`B`) completely free of UI controls.
- **Multi-recording audio synchronization** — Load local recordings (`.flac`, `.wav`, `.mp3`, `.m4a`, `.ogg`) and switch between performances at the exact same canonical measure. Includes built-in **Align** (SyncToolbox 50 Hz `MrMsDTW` with tuning estimation and content-addressed local caching) and manual **Tap-to-Sync** calibration.
- **Composable guided-listening plugins** — Declared per movement in `work.json` and configured from Settings:
  - **Form Timeline** — Two-level structural navigation bar for jumping across sections and subsections.
  - **Orchestral BeatMap** — 60 fps Canvas instrumentation ribbon colored by orchestral family or motif.
  - **Multi-level Commentary** — Editorial sidebar supporting Beginner and Advanced depth, adjustable typography, and active motif notes.
  - **Vocal Lyrics** — Synchronized audio, score, and lyrics strip for vocal and choral movements.
- **Bring your own works & scores** — Drop any `.musicxml` / `.mxl` score directly onto the landing screen or workbench, or mount an external directory of work bundles via `FERMATA_WORKS_DIR` so copyrighted audio and private editions stay outside this repository.
- **Extensible localization** — English is the canonical default, backed by a registry-driven language selector in Settings (`web/src/i18n/registry.ts`) with lazy-loaded UI and text-only work overlays (shipping with `English` and `简体中文`, designed to add more languages without changing UI logic).

## Quick Start

### Prerequisites

- **Node.js** (18+) for the web workbench
- **[`uv`](https://docs.astral.sh/uv/)** (Python 3.12 managed automatically) and **`ffmpeg`** for the optional offline alignment and score-reduction pipeline

### 1. Run the Web Workbench

```bash
cd web
npm ci
npm run dev
```

Open `http://localhost:5173` in Chrome:

- **Import scores** — Drop any `.musicxml` or `.mxl` file (on the empty landing screen or via **Import .mxl**) for deterministic meter, pickup, and BeatMap parsing on the fly.
- **Load local audio** — Drop `.flac`, `.wav`, `.mp3`, `.m4a`, or `.ogg` files onto the window (or click **Load Audio**) to play and compare recordings against a score. Commercial audio recordings are never committed to this repository.
- **Configure views & align** — Open **Settings** in the bottom Studio Bar for language, work switching, score mode/edition, commentary, and BeatMap options; open **Align** to synchronize a loaded recording locally via the pipeline or fine-tune with Tap-to-Sync.

### 2. Mount External Works (`FERMATA_WORKS_DIR`)

Fermata is designed as a framework: keep your own scores, guides, and local alignments in a separate directory and point `FERMATA_WORKS_DIR` at it — either via environment variable or in `web/.env.local`:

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
    │   ├── motifs.json               # Semantic motif definitions & spans
    │   ├── commentary.json           # Beginner / Advanced passage commentary
    │   └── beatmap.json              # Orchestral activity timeline
    └── alignments/
        └── *.alignment.json          # Audio-to-score warp curves
```

### 3. Offline Pipeline (`pipeline/`, optional)

Python dependencies are isolated per project via `uv` (`pipeline/pyproject.toml`, `pipeline/uv.lock`, and `pipeline/.python-version` pinned to Python 3.12):

```bash
cd pipeline
uv sync --frozen
uv run pytest
```

Always invoke pipeline scripts through `uv run` (for example `uv run python align_audio.py --help`):

- `reduce_study_score.py` — `music21`-based orchestral condensation (full orchestral score → 4–6 staff concert-pitch Study Score + `*.reduction-map.json`).
- `align_audio.py` — SyncToolbox symbolic 50 Hz `MrMsDTW` alignment with `estimate_tuning`, sustained RMS + chroma opening detection, dual-recording `--cross-check`, and `inputBinding` provenance.
- `inspect_score_facts.py` — Deterministic score fact extractor for score-grounded guide authoring.
- `xcheck_cards.py` — Validates guide bundles and strict text-allowlist i18n overlays against `schemas/`.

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

- `web/src/core/` — Minimal playback and data engine: 60 fps `PlaybackController` (plus `window.__renderAt(t)` for deterministic frame capture), integer-tick 480 TPQ `tickMapper`, `musicXmlParser`, `fullScoreNormalizer`, and `workLoader` with pure locale overlays.
- `web/src/layout/` — Persistent pure-stage shell (`FermataShell.tsx`), unified Urtext settings popover (`SettingsPanel.tsx`), and Tap-to-Sync alignment drawer (`CalibratorDrawer.tsx`).
- `web/src/i18n/` — Extensible locale registry (`registry.ts`), context provider, and canonical English UI messages; optional locale plugins live under `web/src/plugins/locales/`.
- `web/src/plugins/` — Composable feature plugins (`score-verovio`, `orchestra-beatmap`, `multi-level-commentary`, `form-timeline`, `vocal-lyrics`).
- `web/server/` — Local-only Vite dev middleware for mounting `FERMATA_WORKS_DIR` (`worksPlugin.ts`) and triggering cached local audio alignment (`alignPlugin.ts`, `alignCache.ts`).
- `pipeline/` — Offline Python (`uv`) score reduction, audio alignment, score fact extraction, and guide verification toolchain.
- `schemas/` — JSON Schemas (`common`, `guide`, `alignment`) governing every work bundle contract.
- `assets/` — Orchestral instrument SVG icon library used by the score staff gutter.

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


