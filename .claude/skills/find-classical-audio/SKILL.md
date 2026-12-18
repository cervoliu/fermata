---
name: find-classical-audio
description: Search and acquire classical music recordings of notable performances for fermata's multi-version audio-score alignment, defaulting to DRM-free lossless sources (16-bit/44.1kHz FLAC/WAV from commercial stores, CD ripping, or public-domain archives), with an explicit Bilibili (B 站) high-quality audio search and download branch when the user specifies Bilibili, names a target performance edition, or relaxes lossless/copyright constraints. Use when the user asks to find, compare, or acquire classical recordings/audio (找音频、找无损、找名演、找录音、B站找音频/录音).
---

# Find Classical Audio (`find-classical-audio`)

Search for and acquire classical recordings of notable performances for `fermata`'s multi-version measure-level switching, SyncToolbox DTW alignment, and 16:9 broadcast capture.

Full background research: [docs/classical-resources.md](../../../docs/classical-resources.md).

## 1. Confirm Inputs, Mode Routing & Boundaries

- **Target Work & Movement** (single-track or specific multi-P part saves time and cost when only one movement is needed)
- **Intended Use**: Local study/comparison, public video upload, or open-source repo demo (determines licensing needs)
- **Mode Routing (Pick Track A vs. Track B Up Front)**:
  - **Track A — Default (Legal DRM-Free Lossless)**: Default to **16-bit / 44.1 kHz (CD quality) DRM-free FLAC/WAV** from commercial download stores, CD ripping, or public-domain archives (DTW downsamples to 22.05 kHz and video platforms re-encode; avoid unnecessary Hi-Res markups).
  - **Track B — Bilibili (B 站) High-Quality Audio Branch (Explicit Opt-In)**: Triggered immediately whenever the user:
    1. Explicitly asks to search/use **Bilibili / B 站** (or supplies a `bilibili.com` / `BV...` URL);
    2. Names a **specific performance edition** (e.g., a particular conductor, orchestra, or live concert video/recording) and wants direct acquisition rather than a store survey; or
    3. Explicitly **relaxes lossless or copyright/licensing constraints** (e.g., local prototyping, "先拿 B 站高音质跑通", "放宽无损/版权限制").
    - **Routing Rule**: When Track B triggers, **skip the Track A pure-legal-lossless gate** — do not block or lecture the user with commercial store alternatives unless they also ask for a lossless comparison. Proceed directly to **Section 2B**.
- **Hard Boundaries**:
  - Never recommend DRM-encrypted streaming services (Apple Music Classical, IDAGIO, Digital Concert Hall, Stage+) as local pipeline inputs, and never provide DRM decryption instructions.
  - Never commit commercial or third-party audio into git (`FERMATA_WORKS_DIR/<work-id>/sources/` and `movements/<mvt>/audio/` stay local and gitignored).
  - Under Track B, still add a brief one-line reminder if the user intends public redistribution (third-party Bilibili audio carries platform copyright/claim risk).

## 2A. Track A — Tiered Legal Lossless Search Workflow

### Step 1: Curate 3–5 Contrasting Notable Performances

Before querying stores, select performances with clear interpretive contrast (tempo, rubato, orchestral balance) to maximize multi-version comparison value:
- **Modern sonic benchmark** (clean balance, ideal primary DTW reference)
- **Golden-age classic** (e.g., Abbado, Bernstein, Klemperer, Walter, Karajan, Haitink)
- **Historical performance** (1930s–1950s, e.g., Toscanini, Furtwängler, early Walter)
- **Distinctive / period-instrument reading**

### Step 2: Query Commercial DRM-Free Lossless Download Stores (Parallel `WebSearch`)

> **Search Tips**:
> - When `WebSearch` supports `allowed_domains`, **pass domain allowlists** (e.g., `allowed_domains: ["prestomusic.com"]`) rather than relying solely on `site:`.
> - **Catalog-Number Follow-Up Lookup**: Search snippets often omit deep product URLs, single-track 16-bit FLAC prices, and Qobuz PDF Liner Notes status. Once catalog numbers are found (e.g., `BIS-2296`, `CCSSA23506`, `E4233952`, `PASC265`), run a second targeted query with the catalog number and always include catalog numbers in the comparison table.

Check single-track 16-bit FLAC availability across:
1. **Presto Music** (`prestomusic.com`) — broadest major-label catalog, single-track 16-bit FLAC pricing.
2. **eClassical** (`eclassical.com`) — per-second pricing; essential for BIS, Harmonia Mundi, Pentatone, Chandos, Alpha, LSO Live.
3. **Qobuz Store** (`qobuz.com`) — lossless buy-to-own pricing + **official PDF Liner Notes** check.
4. **Pristine Classical** (`pristineclassical.com`) — XR-remastered 1930s–1950s historical recordings.
5. **Label Direct / Gap-Fill**: Hyperion, Linn, 2L, NativeDSD, HDtracks, ProStudioMasters, HIGHRESAUDIO, 7digital.

### Step 3: Evaluate Physical CD Box-Set Ripping (When Needing 4+ Versions or Out-of-Print Releases)

- Check major-label conductor/orchestra box sets (DG, Decca, Warner, Sony).
- Provide standard macOS lossless ripping workflow: **External optical drive + XLD (AccurateRip → FLAC + CUE) + MusicBrainz Picard**.

### Step 4: Query Legal Public-Domain & Open Archives (Demos & Zero-Cost Testing)

- **Internet Archive** (`archive.org`): 78 rpm, historical, and Creative Commons FLAC/WAV/MP3 orchestral recordings.
- **Musopen** (`musopen.org`): CC0 / public-domain lossless recordings.

## 2B. Track B — Bilibili (B 站) High-Quality Audio Search & Download Workflow

Use directly when Track B is triggered (skipping Track A's lossless-store gate).

### Step B1: Search & Triage Bilibili Candidates (`WebSearch`)

Run targeted queries combining **Chinese + English** work/conductor/orchestra keywords with `bilibili` (pass `allowed_domains: ["bilibili.com"]` when supported; also run an unrestricted query with `bilibili` as a plain keyword if domain-filtered snippets are sparse):
- Include audio-quality signals in follow-ups: `Hi-Res`, `无损`, `FLAC`, `纯享`, `分P`, plus the exact conductor / orchestra / recording year if specified.
- Rank candidates by alignment & sonic suitability:
  1. **Highest audio tier**: Uploads carrying **Hi-Res FLAC (`30251`)**, **Dolby (`30250`)**, or clean **192k AAC (`30280`)** pure-audio / concert masters (avoid heavily compressed re-uploads or room-mic bootlegs).
  2. **Clean structure**: Prefer **multi-P (分 P) per-movement** uploads or clean single-track full-work uploads with complete durations matching the score (no cut repeats/movements, no spoken intro/commentary spliced into music).
  3. **Edition clarity**: Confirm conductor, orchestra, live vs. studio, and repeat structure against the Stage 1 score before downloading.

### Step B2: Inspect Available Audio Streams Before Download

Inspect streams on the selected `BV` URL first to confirm actual audio codec/bitrate (do not trust title claims like "Hi-Res/无损" blindly):
- Using `yt-dlp`:
  ```bash
  yt-dlp -F "https://www.bilibili.com/video/<BV_ID>"
  ```
- Or using `BBDown` (often better for Bilibili multi-P & Hi-Res/Dolby audio tracks):
  ```bash
  BBDown --show-all "https://www.bilibili.com/video/<BV_ID>"
  ```
- If the user wants to unlock Bilibili Hi-Res FLAC / high-bitrate member streams with their own account session, pass `--cookies-from-browser <chrome|safari|edge>` (for `yt-dlp`) or use `BBDown`'s logged-in session; never ask the user to paste raw credentials or cookies into chat.

### Step B3: Download Audio-Only, Verify & Ingest into `fermata`

1. **Download audio-only without unnecessary re-encoding** (preserve native stream; avoid fake-lossless upsampling of AAC into FLAC):
   - Single video or full-work continuous file (to `sources/`):
     ```bash
     yt-dlp -f "bestaudio[ext=flac]/bestaudio[ext=m4a]/bestaudio" \
       -o "<FERMATA_WORKS_DIR>/<work-id>/sources/<recording-id>.%(ext)s" \
       "https://www.bilibili.com/video/<BV_ID>"
     ```
   - Multi-P upload where a specific movement is part `N` (`-p N` in `BBDown`, or `-I N` in `yt-dlp`):
     ```bash
     yt-dlp -I <N> -f "bestaudio[ext=flac]/bestaudio[ext=m4a]/bestaudio" \
       -o "<FERMATA_WORKS_DIR>/<work-id>/movements/<mvt>/audio/<recording-id>.%(ext)s" \
       "https://www.bilibili.com/video/<BV_ID>"
     ```
   - (`fermata` natively accepts `.flac`, `.wav`, `.m4a`, `.mp3`, `.ogg`, `.opus`, `.aac` — keep the container as-is if already supported, or remux container losslessly via `ffmpeg -i in -vn -c:a copy out.m4a`.)
2. **Verify technical quality with `ffprobe`**:
   ```bash
   ffprobe -v error -show_entries format=format_name,duration,bit_rate:stream=codec_name,sample_rate,channels,bit_rate -of json <audio_file>
   ```
   Confirm expected duration, sample rate (≥ 44.1 kHz / 48 kHz), stereo channels, and acceptable bitrate (≥ 192 kbps AAC or lossless FLAC).
3. **Route into the `fermata` work bundle**:
   - **Already per-movement**: Place directly at `FERMATA_WORKS_DIR/<work-id>/movements/<mvt>/audio/<recording-id>.<ext>` (unique stem per movement; auto-discovered by workbench and bound to `alignments/<recording-id>.json`).
   - **Continuous multi-movement recording**: Keep raw file in `FERMATA_WORKS_DIR/<work-id>/sources/` and run **`split-symphony-audio`** (`pipeline/split_movements.py --inspect` → zero-reencode split) into per-movement `audio/<recording-id>.<ext>`.

## 3. Output Format

### Track A Output (Legal Lossless Default)
1. **Recommended Acquisition Set** (e.g., 1 modern reference + 1 contrasting classic + 1 public-domain/historical reference)
2. **Lossless Performance Comparison Table** (`Conductor / Orchestra / Year (Catalog #) | Interpretive Profile | Store | Spec & Single-Track Availability | Est. Price / License | Direct Link`)
3. **Public-Domain / Free Test Sources** (Internet Archive / Musopen hits)
4. **Alignment & Publishing Notes** (repeats consistency, leading silence/live coughs, and public-upload copyright boundaries)

### Track B Output (Bilibili High-Quality Branch)
1. **Recommended Bilibili Candidate(s)** (top pick for the requested edition/work + runner-up)
2. **Bilibili Candidate Table** (`BV / Direct Link | Conductor / Orchestra / Year | Structure (Single / Multi-P) | Claimed/Inspected Audio Spec | Notes & Alignment Fit`)
3. **Ready-to-Run Download & Ingest Commands** (`yt-dlp` / `BBDown` stream check + audio-only download + `ffprobe` verification + `split_movements.py` if continuous)
4. **Brief Alignment & Redistribution Note** (repeats/applause trim check + concise licensing note if publishing publicly)
