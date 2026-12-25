---
name: find-classical-score
description: Search, evaluate, and verify the most trustworthy machine-readable classical music scores (MusicXML, .mxl, .mscz, MEI, **kern) and authoritative IMSLP PDF references for a given classical work and movement, prioritized for fermata's Verovio WASM rendering and audio-score alignment workflow. Use when the user asks to find, download, audit, or source sheet music / scores (找谱、找总谱、找 MusicXML、找乐谱、检查乐谱) for a classical piece.
---

# Find Classical Score (`find-classical-score`)

Search for the **most trustworthy** machine-readable symbolic classical score compatible with `fermata` (Verovio WASM + BeatMap + SyncToolbox DTW alignment), lock authoritative IMSLP PDF references, and **mandatory-audit every acquired candidate before ingestion or study-score reduction**.

Full background research: [docs/classical-resources.md](../../../docs/classical-resources.md).

## 1. Confirm Inputs

Infer from conversation context or briefly confirm:
- **Composer + Work + Catalog Number** (e.g., `Brahms Symphony No. 3, Op. 90`, `Mahler Symphony No. 2`, `BWV 232`)
- **Target Movement** (complete work or specific movement)
- **Scoring Preference**: Full orchestral score, chamber parts, or Piano/Study Score reduction

## 2. Trust-First Tiered Search Workflow

> **Core Principle — Prioritize Editorial Trustworthiness, Not Just Convenience**:
> Never stop blindly at the first downloadable symbolic file. Compare available candidates by **editorial pedigree** (scholarly proofread critical edition > volunteer transcription from critical edition > volunteer transcription from first print > unverified community upload), completeness, and source edition before selecting one.
>
> **Search Tips**:
> - When `WebSearch` supports `allowed_domains`, **pass domain allowlists** (e.g., `allowed_domains: ["imslp.org"]`) rather than relying solely on `site:` operators (some search backends strip `site:`).
> - If initial snippets omit deep score URLs, extract exact catalog/plate identifiers (e.g., `GMW 30`, `Plate J.B. 3`, `IMSLP #317593`) for targeted follow-ups and preserve them in the report.

### Tier 1A: Scholarly / Proofread Symbolic Corpora (Highest Editorial Trust)

Search these first when the repertoire is covered:
1. **KernScores / Humdrum (`**kern`)** — `kern.ccarh.org` (Stanford CCARH proofread editions; Verovio renders `**kern` natively, or convert via `music21`).
2. **MEI / DCML Academic Corpora & CPDL** — EPFL DCML, RISM, and scholarly MEI editions (natively supported by Verovio); `cpdl.org` for proofread choral/vocal works (`vocal-lyrics` plugin).

### Tier 1B: Open-Source Volunteer/Team Symbolic Corpora (High Structural Trust — Audit Required)

Best CC0/CC-BY coverage for full orchestral scores, string quartets, and Lieder:
1. **OpenScore Series (CC0)** — `fourscoreandmore.org`, GitHub `OpenScore`, and `MarkGotham/Hauptstimme` (**OpenScore Orchestra Corpus** with Hauptstimme annotations & `.mm.json` measure maps).
   > **CRITICAL WARNING (OpenScore & Community Transcriptions)**:
   > OpenScore Orchestra scores are **manually transcribed from IMSLP PDFs by team/community contributors with NO formal note-by-note QA guarantee** (the corpus README explicitly states they *"cannot make any guarantees"*). Real defects found during `fermata` audits include:
   > - **Transcriber pitch/octave typos** (e.g., Brahms Op. 90 II m.1 Beat 1 Clarinet 1 encoded as written `E4`/sounding `D4` instead of `D5`/sounding `C5`, causing a tonic-triad clash and voice-crossing).
   > - **Mid-movement split bars numbered as separate full bars** (e.g., Brahms Op. 90 III `2/8 + 1/8` across key-change double bars at m.54+55 and m.100+101), which break `fermata`'s `MeterSpec` tick math or get padded with phantom rests during reduction.
   > - **Sequential volta bar numbering** causing bar-number offsets after repeats (e.g., Brahms Op. 90 I numbered 226 bars instead of Breitkopf's 224), **missing rehearsal letters**, non-canonical time-signature encodings (`4/4 cut` instead of `2/2`), and reliance on **unrevised first prints** (e.g., 1884 Simrock) rather than later critical collected editions.
   >
   > **Never treat OpenScore or any symbolic corpus as zero-error Urtext — always run the Section 3 Audit Gate.**
2. **PDMX (Public Domain MusicXML, Zenodo, CC-BY)** — `pnlong.github.io/PDMX.demo` or local metadata index; strictly filter to `no_license_conflict` + `valid_mxl_pdf` sorted by rating.

### Tier 2: Community Symbolic Repositories (Exceptional Admission Only — Full Adjudication Required)

Use **only** when Tier 1A and Tier 1B have zero coverage (e.g., Mahler, R. Strauss, Shostakovich, Rachmaninoff):
1. **MuseScore.com**: Compare all available Full Score candidates against the IMSLP critical-edition PDF before picking one. **Reject MIDI-imported or untraceable uploads outright.** Any accepted community transcription must keep its raw file under private `sources/` and pass full `pipeline/prepare_score.py` canonicalization + IMSLP adjudication before entering `score/full.mxl`.
2. **Musicalion**: Optional paid MusicXML fallback when editorial provenance is verifiable.

### Tier 3: IMSLP (Always Lock as Authoritative Ground Truth)

Search `imslp.org` **regardless** of Tier 1–2 hits:
1. **Check Typesets / MusicXML first** for volunteer `.mxl / .mscz / .sib` source files (note which printed edition each typeset was based on).
2. **Lock Authoritative PDF References**: Prefer **critical / Urtext / complete-works editions** (e.g., Breitkopf & Härtel *Sämtliche Werke*, Bärenreiter, Neue Ausgabe) over unrevised first editions when available in the public domain, plus a Piano Reduction PDF. Record exact IMSLP file IDs and plate numbers to cross-verify bar counts, pickups, repeats, key/meter changes, rehearsal marks, and disputed pitches.

### Tier 4: OMR Decision Gate (Only When No Usable Symbolic Score Exists)

- **Clean 2–4 staff prints** (solo, piano reduction, string quartet): Vector PDF → **PDFtoMusic Pro**; Scanned PDF → **Audiveris** or **SmartScore 64 Pro**, refined in MuseScore Studio.
- **15–30 staff scanned orchestral full scores**: **Explicitly advise against full-score OMR** (high error rate on transposing instruments and divisi). Recommend either OMR on an IMSLP 2-staff piano reduction or condensing from IMSLP PDF references.

## 3. Mandatory Candidate Audit & Ingestion Gate (`fermata`)

**Every acquired candidate score MUST pass all six checks below BEFORE running `prepare_score.py`, authoring guides, or aligning audio.** If defects are found, fix them in the canonical `full.mxl` first (or reject the candidate for a better source) so downstream Study Score, BeatMap, alignment, and rendering inherit clean data.

### Step 3.1: Convert & Inspect Provenance
- Convert `.mscz` or `.mid` via local MuseScore Studio CLI:
  ```bash
  mscore -o <work>_<mvt>.mxl <input>.mscz
  ```
- Inspect `<identification>` (`<source>`, `<creator>`, `<rights>`, `<encoding>`) inside the `.mxl`: record the exact printed source edition (e.g., `IMSLP #317593` = Simrock 1884 first edition) and flag any discrepancy versus the critical edition.

### Step 3.2: Instrumentation, Part Metadata & Transpositions
- Verify part count and exact scoring against the IMSLP reference (including movements that omit trumpets, trombones, horns 3–4, contrabassoon, or timpani).
- **Normalize `<part-list>` metadata in place**: Fix MIDI-import mislabels (e.g., `Violoncello, VIOLA`, `Harp, CONTRABASS`) or duplicate uppercase suffixes directly inside the `.mxl`.
- Audit `<transpose>` (`chromatic`, `octave-change`) on every transposing part (B♭/A clarinets, C basso vs. F/E♭/D horns, F/B♭/D trumpets, contrabass, contrabassoon).
- Check for **mid-movement instrument switches** (e.g., *Mutano in A*, horn crook changes): verify whether written pitches after the marking still match the active `<transpose>` tag so `toSoundingPitch()` yields the true concert pitch.

### Step 3.3: Measure-Duration Integrity, Mid-Movement Split Bars & Irregular Bars (CRITICAL)
- Programmatically verify **every measure of every part**: sum rational note/rest durations (excluding `<grace>` and `<chord>`) and compare across all parts and against `MeterSpec`.
- **Opening pickup (`m = 0`)**: Ensure an uncounted anacrusis is physically trimmed to its exact pickup length and encoded as `number="0" implicit="yes"`, matching IMSLP.
- **Mid-movement split bars** (e.g., `2/8 + 1/8` across a key-change double bar): **Never leave unmerged mid-movement split bars** — merge each split pair into one full-duration measure (moving the new `<key>` cleanly to the next bar's `<attributes>`) and renumber measures sequentially to match Urtext.
- **Genuine irregular bars** (e.g., a historically short closing measure complementing an opening pickup, or an authentic irregular bar in the critical edition): **Preserve the authentic bar duration** and declare it in `work.json` `meter.irregularBars` (`{ "m": <m>, "ticks": <ticks> }`) — never pad historically short closing bars with phantom rests.

### Step 3.4: Structure, Bar Numbering, Repeats, Meter & Key Changes
- Cross-check against the IMSLP critical-edition PDF:
  - Total measure count (flag any offset from sequential 1st/2nd-ending numbering, e.g., `226` vs. Breitkopf `224`).
  - Time signatures and all mid-movement meter changes (flag `4/4 symbol="cut"` vs. `2/2` if beat-counting matters).
  - Concert key signatures and all mid-movement key changes.
  - Repeat barlines and 1st/2nd endings (verify repeat structure matches target recording(s)).
  - Presence or absence of rehearsal letters/numbers (`<rehearsal>`).

### Step 3.5: Musical Sanity & Pitch Spot-Check
- Inspect sounding pitches of:
  - **Measure 1–4 opening chord & principal melody** across all active parts (check for tonic-triad clashes, accidental omissions, wrong octave, or unnatural voice-crossing).
  - **Every major thematic entrance & return** (exposition vs. reprise/recapitulation/coda): compare parallel statements of the same theme across the movement — a single divergent note on m.1 vs. m.5/m.24/recap immediately exposes a transcriber typo.
  - **Extreme MIDI range scan** across all parts (flag notes outside plausible instrument range, allowing legitimate extremes like contrabassoon B♭0 = MIDI 22).

### Step 3.6: Mandatory Canonicalization Gate (`pipeline/prepare_score.py`)
- Keep the untouched download under private `<work_dir>/sources/`. Put the chosen source (with any audited corrections applied, listed in `sources/corrections.json`) at `<mvt_dir>/score/source.mxl`, then produce the canonical `<mvt_dir>/score/full.mxl` via `prepare_score.py` (**never** rely on the runtime renderer to repair dirty scores). It also writes `full.prepare.json` so the result can be rebuilt:
  ```bash
  uv --directory pipeline run --frozen python prepare_score.py \
    --input <mvt_dir>/score/source.mxl \
    --output <mvt_dir>/score/full.mxl \
    --json
  ```
- Silent lead-in bars / leading rests: add `--drop-leading-bars N` / `--trim-opening-ticks T` (the trimmed first bar becomes pickup `m = 0`). Marks before the new start collapse onto it; of the tempos there, only the one in effect at the new start is kept.
- Inspect `candidates` in the `--json` report against the IMSLP PDF. Approve whole-orchestra agogic/tempo words text by text in a decisions file (`{"<measure>": ["<exact text>", ...]}`; never approve player techniques such as `pizz.` or `mit Dämpfer`) and rerun with `--decisions <decisions.json>`, so every systemic tempo lives once on Part 1 as a native `<tempo>` and all SMuFL metronome PUA characters upgrade to native `<metronome>`. `prepare_score.py --check --input <mvt_dir>/score/full.mxl --json` (add `--work <work_dir> --movement-id <mvt>` once `work.json` exists, to check every bar against its meter) must exit `0` (`1` = needs canonicalization, `2` = bad flags/input, `3` = duration/PUA defects, `4` = conflicting tempos).
- If a movement bundle already exists, run `uv --directory pipeline run --frozen python xcheck_cards.py <movement_dir>`.

## 4. Output Format

Present a concise structured report:
1. **Recommended Primary Path & Trust Verdict** (source chosen, why it is the most trustworthy available, and trust rating)
2. **Candidate Score Comparison Table** (`Platform | Source Edition | Format | Completeness | Editorial Trust | License | Direct Link | Notes`)
3. **Authoritative Reference PDFs (IMSLP)** (Critical Full Score + Piano Reduction with IMSLP IDs & plate numbers)
4. **Candidate Audit Report** (provenance, transpositions, measure-duration/split-bar check, bar-number/repeat/meter comparison, pitch spot-check results, defects fixed, and any remaining caveats)
5. **Next Ingestion Steps** (conversion, corrections, `prepare_score.py` and `condense_score.py` commands)
