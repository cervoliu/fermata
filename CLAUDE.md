# fermata

Local-first framework for interactive classical music score synchronization, real-time Verovio WASM note tracking, motif analysis, guided listening, and local background video export.

## Commands

### Web Workbench (`web/`, Node 22 in CI, 18+ supported)

| Command | Description |
| --- | --- |
| `cd web && npm ci` | Install dependencies (`playwright-core` is optional, used for video export) |
| `cd web && npm run dev` | Start Vite dev server on strict port `5173` (matches `.claude/launch.json`) |
| `cd web && npm run typecheck` | Typecheck both browser (`tsconfig.json`) and server (`tsconfig.server.json`) |
| `cd web && npm test` | Run Vitest unit/integration suite (`jsdom`, `web/src/__tests__/`; set `FERMATA_RUN_E2E=1` to run real-browser export E2E) |
| `cd web && npm run build` | Production build (`tsc -b && vite build`) |

### Offline Pipeline (`pipeline/`, Python 3.12 via `uv`)

Always invoke Python tools via `uv run` from `pipeline/`:

| Command | Description |
| --- | --- |
| `cd pipeline && uv sync --frozen` | Sync locked Python environment |
| `cd pipeline && uv run ruff check` | Lint Python files (`E, F, W, B`, `E501` ignored) |
| `cd pipeline && uv run pyright` | Static typecheck (`standard` mode) |
| `cd pipeline && uv run pytest` | Run pipeline invariant and schema tests |
| `cd pipeline && uv run python reduce_study_score.py --help` | Condense full orchestral MusicXML into 4–6 staff Study Score + reduction map |
| `cd pipeline && uv run python split_movements.py --help` | Inspect pauses and losslessly split multi-movement classical audio into verified movement tracks |
| `cd pipeline && uv run python align_audio.py --help` | SyncToolbox 50 Hz `MrMsDTW` audio-to-score alignment + `--cross-check` |
| `cd pipeline && uv run python inspect_score_facts.py --help` | Extract deterministic score facts for guide authoring |
| `cd pipeline && uv run python generate_beatmap.py --help` | Generate score-grounded `guide/beatmap.json` from full MusicXML/MXL scores |
| `cd pipeline && uv run python xcheck_cards.py --help` | Validate guide bundles and i18n overlays against `schemas/` |

## Architecture

```text
web/
  src/
    core/         # 480 TPQ tickMapper, 60 fps PlaybackController (+ window.__renderAt), MusicXML parser/normalizer, shared full-score cache (scoreResources), workLoader, runtime invariants
    plugins/      # Composable movement plugins: score-verovio (ES Web Worker + continuous/paged views), orchestra-beatmap, multi-level-commentary, form-timeline, vocal-lyrics, locales/zh-CN.ts
    layout/       # FermataShell, SettingsPanel, CalibratorDrawer, ExportPanel, ExportIndicator
    i18n/         # Locale registry (registry.ts) & canonical English UI strings (en.ts)
    export/       # Export V2 contracts, exact 48 kHz framePlan, allowlisted snapshot builder, API client & useExportJobs hook
    render/       # Deterministic capture runtime (/?renderSession=<id> -> RenderSessionApp + CaptureCoordinator + window.__fermataCapture)
  server/
    worksPlugin.ts    # Vite middleware mounting FERMATA_WORKS_DIR
    alignPlugin.ts    # Local cached SyncToolbox alignment endpoint (alignCache.ts)
    exportPlugin.ts   # /api/export/* local video export endpoints + localRequest.ts security checks
    export/           # Playwright browserDriver, ffmpeg pipe, capabilities probe, parallel chunked jobManager with resume, durable checkpointStore & atomic jobStore/sessionStore/outputStore
pipeline/               # Offline uv Python toolchain + invariants.py & tests/
schemas/                # Cross-language JSON Schemas (common, guide, alignment)
assets/instruments/     # Orchestral SVG silhouettes (aliased as @assets)
.claude/skills/         # Project skills: produce-symphony-video, author-movement-guide, find-classical-score, find-classical-audio, split-symphony-audio, align-symphony-audio
```

## Environment & Data Boundaries

- `FERMATA_WORKS_DIR` (shell env or `web/.env.local`): external directory of work bundles (`work.json`, optional `i18n/zh-CN.json`, optional private `sources/`, `movements/<id>/{score,guide,alignments,audio}/`). Audio files in `movements/<id>/audio/<stem>.<ext>` are auto-discovered over loopback with HTTP Range streaming, bound to immutable `alignments/<stem>.json` + optional calibration `alignments/<stem>.override.json` (single source of truth for workbench & CLI), aligned on disk on demand, and attached via CoW copy on export.
- `FERMATA_EXPORTS_DIR` (optional, shell or `web/.env.local`): override video export output directory (defaults to `recordings/exports/`). Must not overlap `web/public`, `web/src`, `web/dist`, or `FERMATA_WORKS_DIR`.
- `FERMATA_BROWSER_PATH` (optional): explicit Chromium binary for video export (otherwise auto-discovers Chrome/Edge/Chromium/Playwright cache). Video export also requires `ffmpeg` and `ffprobe` on `PATH`; `FERMATA_EXPORT_WORKERS` optionally overrides parallel chunk worker concurrency.
- Never commit commercial audio, renders, or local runtime state (`recordings/local/`, `recordings/exports/`, `.fermata-export-state/`, `pipeline/cache/`, `pipeline/workspace/`, `web/.env.local` are gitignored).

## Gotchas & Non-Obvious Patterns

- **Split TS configs**: `web/tsconfig.json` covers `src` (excluding `src/__tests__`); `web/tsconfig.server.json` covers `server/**/*.ts` and `vite.config.ts` with Node types. Always run `npm run typecheck` (checks both).
- **Canonical 480 TPQ integer ticks & pickup `m = 0`**: All alignment warp curves, Verovio timemaps, and export frame plans use exact integer ticks (`TICKS_PER_QUARTER = 480`); uncounted anacrusis is measure `0`. Strict tick/time monotonicity and bounds are enforced at runtime in `web/src/core/invariants.ts` and `pipeline/invariants.py`.
- **Verovio WASM & full-score cache**: Verovio runs off-thread in `verovio.worker.ts` and is excluded from Vite `optimizeDeps`. Fetch/normalize full scores through `web/src/core/scoreResources.ts` so interactive playback and export snapshots share one single-flight cache without re-normalizing or aborting on locale changes.
- **Deterministic capture surface**: `surface === 'capture'` (`/?renderSession=<id>`) disables animations/smooth-scroll via `.fm-capture-surface`, swaps to a virtual clock, and steps frames via `window.__fermataCapture`. Visual/plugin changes must preserve deterministic layout-commit acks and `window.__renderAt(t)`.
- **Export server security & locking**: `/api/export/*` enforces loopback IP, exact `Host` + port, same-origin `Origin`, `HttpOnly; SameSite=Strict` CSRF (`x-fermata-csrf`), per-job worker tokens, and runtime Vite `server.fs.deny` blocking of export/state dirs. `.fermata-export-state/export.lock` uses an atomic hard-link PID lock whose `export.lock.reclaim` fails closed—do not casually unlink lockfiles.
- **Strict port 5173**: `web/vite.config.ts` sets `strictPort: true` on port `5173`.
- **Pipeline `pyright` scope**: `pipeline/pyproject.toml` lists checked files explicitly under `[tool.pyright] include` (`inspect_score_facts.py` is currently omitted); add new pipeline modules there if they should be CI typechecked.
- **i18n & Urtext tokens**: English (`web/src/i18n/en.ts`) is canonical; work locale overlays (`i18n/zh-CN.json`) are strict text-only allowlists verified by `xcheck_cards.py`. Design tokens (`--fm-paper`, `--fm-ink`, `--fm-accent`, `--fm-motif-1..5`) live in `web/src/index.css`.
