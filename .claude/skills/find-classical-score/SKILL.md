---
name: find-classical-score
description: Search and acquire machine-readable classical music scores (MusicXML, .mxl, .mscz, MEI, **kern) and authoritative IMSLP PDF references for a given classical work and movement, prioritized for fermata's Verovio WASM rendering and audio-score alignment workflow. Use when the user asks to find, download, or source sheet music / scores (找谱、找总谱、找 MusicXML、找乐谱) for a classical piece.
---

# Find Classical Score (`find-classical-score`)

Search for machine-readable symbolic classical scores compatible with `fermata` (Verovio WASM + BeatMap + SyncToolbox DTW alignment) in strict priority order, alongside authoritative IMSLP PDF reference editions.

Full background research: [docs/classical-resources.md](../../../docs/classical-resources.md).

## 1. Confirm Inputs

Infer from conversation context or briefly confirm:
- **Composer + Work + Catalog Number** (e.g., `Mahler Symphony No. 2`, `Beethoven Op. 67`, `BWV 232`)
- **Target Movement** (complete work or specific movement)
- **Scoring Preference**: Full orchestral score, chamber parts, or Piano/Study Score reduction

## 2. Tiered Search Workflow (Follow in Order; Stop Early on High-Quality Symbolic Hit)

> **Search Tips**:
> - When `WebSearch` supports `allowed_domains`, **pass domain allowlists** (e.g., `allowed_domains: ["imslp.org"]`) rather than relying solely on `site:` operators (some search backends strip `site:`).
> - If initial snippets omit deep score URLs, extract exact catalog/plate identifiers (e.g., `GMW 30`, `Plate U.E. 2933`) for a targeted follow-up search and preserve those identifiers in the final report.

### Tier 1: Open-Source Symbolic Corpora (Preferred — CC0 / CC-BY / Academic)

Run parallel `WebSearch` calls across:
1. **OpenScore Series (CC0)** — `fourscoreandmore.org` and GitHub `OpenScore` (Lieder, String Quartets, **OpenScore Orchestra Corpus** with Hauptstimme & `.mm.json` measure maps).
2. **PDMX (Public Domain MusicXML, Zenodo, CC-BY)** — `pnlong.github.io/PDMX.demo` or local metadata index; filter to `no_license_conflict` + `valid_mxl_pdf` with high ratings.
3. **KernScores / Humdrum (`**kern`)** — `kern.ccarh.org` (Verovio renders `**kern` natively, or convert via `music21`).
4. **MEI / DCML Academic Corpora & CPDL** — EPFL DCML / RISM MEI repos (natively supported by Verovio) and `cpdl.org` for choral/vocal works (`vocal-lyrics` plugin).

### Tier 2: Community Symbolic Repositories (Best Late-Romantic & Symphonic Coverage)

If Tier 1 has no match (e.g., Mahler, R. Strauss, Shostakovich):
1. **MuseScore.com**: Distinguish Full Score vs. Piano/Condensed arrangements; verify part completeness, bar count, and free vs. PRO access.
2. **Musicalion**: Optional paid MusicXML fallback.

### Tier 3: IMSLP (Always Check as Authoritative Reference)

Search `imslp.org` regardless of Tier 1–2 hits:
1. **Check Typesets / MusicXML first** for volunteer `.mxl / .mscz / .sib` source files.
2. **Lock Authoritative PDF References**: Record primary first/critical-edition Full Score PDF and Piano Reduction PDF links to verify bar numbers, key signatures, pickups, rehearsal marks, and orchestration.

### Tier 4: OMR Decision Gate (Only When No Usable Symbolic Score Exists)

- **Clean 2–4 staff prints** (solo, piano reduction, string quartet): Vector PDF → **PDFtoMusic Pro**; Scanned PDF → **Audiveris** or **SmartScore 64 Pro**, refined in MuseScore Studio.
- **15–30 staff scanned orchestral full scores**: **Explicitly advise against full-score OMR** (high error rate on transposing instruments and divisi). Recommend either OMR on an IMSLP 2-staff piano reduction or authoring/condensing via `pipeline/`.

## 3. Ingestion & Verification Checklist (`fermata`)

- Convert `.mscz` or `.mid` via local MuseScore Studio CLI:
  ```bash
  mscore -o <work>_<mvt>.mxl <input>.mscz
  ```
- **Normalize `.mxl` `<part-list>` metadata in place (required)**: Inspect `<part-name>`, `<part-abbreviation>`, and `<score-instrument>/<instrument-name>` in the exported `.mxl`. MIDI imports frequently mislabel parts by MIDI program number (e.g., `Violoncello, VIOLA` or `Harp, CONTRABASS`) or duplicate uppercase suffixes. Fix them directly inside the `.mxl` so downstream Verovio rendering, BeatMap, and `reduce_study_score.py` need zero special-casing.
- Verify meter changes, opening pickup (`m = 0`), repeat signs (must match target recording), authoritative concert key signature, and total measure count against the IMSLP reference PDF.

## 4. Output Format

Present a concise structured report:
1. **Recommended Primary Path** (1–2 sentences)
2. **Candidate Score Comparison Table** (`Platform | Format | Scoring / Completeness | License / Cost | Direct Link | Notes`)
3. **Authoritative Reference PDFs (IMSLP)** (Full Score + Piano Reduction)
4. **Next Ingestion Steps** (conversion, metadata cleanup, or reduction commands)
