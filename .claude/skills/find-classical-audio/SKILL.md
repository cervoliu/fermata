---
name: find-classical-audio
description: Search and recommend DRM-free lossless classical music recordings (16-bit/44.1kHz FLAC/WAV) of notable performances for a given work and movement, covering commercial lossless download stores, CD box-set ripping, and public-domain archives for fermata's multi-version audio-score alignment. Use when the user asks to find, compare, or acquire lossless audio / famous performances (找音频、找无损、找名演、找录音) for a classical piece.
---

# Find Classical Audio (`find-classical-audio`)

Search for **legal, DRM-free lossless recordings (FLAC / WAV)** of notable performances for `fermata`'s multi-version measure-level switching, SyncToolbox DTW alignment, and 16:9 broadcast capture.

Full background research: [docs/classical-resources.md](../../../docs/classical-resources.md).

## 1. Confirm Inputs & Boundaries

- **Target Work & Movement** (single-track purchase saves significantly when only one movement is needed)
- **Intended Use**: Local study/comparison, public video upload, or open-source repo demo (determines licensing needs)
- **Target Spec**: Default to **16-bit / 44.1 kHz (CD quality) DRM-free FLAC/WAV** (DTW downsamples to 22.05 kHz and video platforms re-encode; avoid unnecessary Hi-Res markups).
- **Hard Boundaries**:
  - Never recommend DRM-locked streaming services (Apple Music Classical, IDAGIO, Digital Concert Hall, Stage+) as local pipeline inputs;
  - Never provide piracy or DRM decryption/stream-ripping instructions.

## 2. Tiered Search Workflow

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

## 3. Output Format

Deliver an actionable structured shortlist:
1. **Recommended Acquisition Set** (e.g., 1 modern reference + 1 contrasting classic + 1 public-domain/historical reference)
2. **Lossless Performance Comparison Table** (`Conductor / Orchestra / Year (Catalog #) | Interpretive Profile | Store | Spec & Single-Track Availability | Est. Price / License | Direct Link`)
3. **Public-Domain / Free Test Sources** (Internet Archive / Musopen hits)
4. **Alignment & Publishing Notes** (repeats consistency, leading silence/live coughs, and public-upload copyright boundaries)
