# fermata

Turns classical works (mostly symphonies) into score-following commentary videos. Today it is the owner's personal production tool. If the videos find an audience, it may later grow into a public brand and a user-facing framework. So: build only what today's videos need and keep it minimal, but keep the core contracts (work bundle, `render(t)`, export CLI) clean enough to open up later.

## Skeleton

```text
work bundle (FERMATA_WORKS_DIR/<work>/)   →   render(t)                         →   fermata-export (CLI)
  score: full.mxl (+ condensed/full.musicxml)   score + camera + highlights           headless Chrome frame capture
  audio/<stem> + alignments/<stem>.json         form timeline · commentary            → ffmpeg → MP4 + chapters
  guide/{form,motifs,commentary}.json
```

- `pipeline/` (Python, run by agents through the CLI) builds the bundle: find/split audio, prepare the score, align, author and verify the guide.
- `web/` holds the one renderer. The workbench (`npm run dev`) is only for previewing and hand-tuning alignment; export runs only through `fermata-export`.

## Commands

- Web (`cd web`): `npm ci` · `npm run dev` (strict port 5173) · `npm run typecheck` (all three TS configs: browser, server/CLI, tests; a bare `tsc` checks only browser code) · `npm test` · `npm run build` (also builds `dist-cli/`)
- Export: `node web/dist-cli/fermata-export.mjs --help` (`inspect`, `render`, `batch`, `resume`; use `--json` for agents)
- Pipeline (`cd pipeline`, always via `uv run`): `uv sync --frozen` · `uv run ruff check` · `uv run pyright` · `uv run pytest` · each tool's `uv run python <tool>.py --help`

## Rules that must not break

- **`score/full.mxl` is the canonical score.** `pipeline/prepare_score.py` builds it from `score/source.mxl` so its bars match `work.json` exactly (recipe in `full.prepare.json`); every tool and the renderer read it as-is, and alignments pin its `scoreSha256`. `condensed.musicxml` and `full.musicxml` (from `condense_score.py --by family|instrument`) are display-only. Never regenerate `full.mxl` casually: it invalidates every alignment.
- **Score editions use publishing names:** `condensed` (one staff per family), `full` (one staff per instrument, Flute 1+2 sharing a staff, from `full.musicxml`) and `expanded` (one staff per player: the canonical `full.mxl`). `full` is the default in the workbench and the `concert-score` preset. Keep code, CLI flags and UI labels on these names.
- **Time is 480-TPQ integer ticks; an uncounted pickup is measure `m = 0`.** Ticks and times must be monotonic, enforced by `web/src/core/invariants.ts` and `pipeline/invariants.py`.
- **Alignment files are immutable.** `alignments/<stem>.json` comes from `pipeline/align_audio.py`; manual calibration lives only in `<stem>.override.json`.
- **Preview equals export.** The workbench must show exactly what `fermata-export` renders: one `render(t)`, with preview driving `t` from the audio clock. Existing capture-only or preview-only branches in score-verovio are defects to converge; never add new ones.
- **Rendering is deterministic.** The capture surface (`/?renderSession=<id>`) uses a virtual clock and no animations, and steps frames via `window.__fermataCapture` / `window.__renderAt(t)`. Visual changes must keep the layout-commit acks working.
- **Fix bad scores at offline ingestion, never with renderer patches.** Prefer a better source score.
- **Never commit audio, renders or runtime state** (`recordings/`, `.fermata-export-state/`, `pipeline/cache|workspace/`, `web/.env.local`). Never unlink `.fermata-export-state/export.lock` by hand.

## How to work here

- Show the user the gist of a change (what changed, why it is safe) and commit only after they approve. No PRs; merge to `main` locally.
- Prefer deleting over adding. No options, abstractions or speculative generality without a concrete need today.
- English UI strings in `web/src/i18n/en.ts` are canonical; `zh-CN` is an overlay.
