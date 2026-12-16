# Classical Lossless Audio & Symbolic Score Resource Guide

A practical, legal sourcing guide for `fermata` (local audio-to-score alignment, Verovio WASM rendering, multi-recording comparison, and 16:9 broadcast capture).

## Core Technical Takeaways

1. **16-bit / 44.1 kHz (CD quality) DRM-free FLAC/WAV is the sweet spot**
   - Offline DTW alignment (SyncToolbox) downsamples internally (22.05 kHz), and video platforms re-encode audio; 24-bit/192 kHz Hi-Res offers no practical benefit for alignment or video production.
2. **DRM streaming services cannot feed the local pipeline**
   - Apple Music Classical, IDAGIO, Digital Concert Hall, and Stage+ use DRM and cannot be decoded by local browsers or Python MIR tools. Always acquire **DRM-free local files** (download stores, CD ripping, or public-domain archives).
3. **Prefer existing symbolic scores; avoid full-orchestra OMR**
   - `fermata` uses **Verovio WASM**, which natively renders `.musicxml / .mxl`, **MEI (`.mei`)**, and **Humdrum (`**kern`, `.krn`)**.
   - Clean 2–4 staff prints (piano, solo, string quartet) work well with OMR; 15–30 staff scanned symphonic full scores suffer high error rates and are better sourced from symbolic repositories or reduced from IMSLP references.

---

## 1. DRM-Free Lossless Recordings (FLAC / WAV)

### Commercial Lossless Download Stores (Single-Movement Friendly)

| Store | URL | Highlights | Best For |
| --- | --- | --- | --- |
| **Presto Music** | https://www.prestomusic.com/ | Comprehensive major-label catalog (DG, Decca, Warner/EMI, Sony, Chandos); **supports single-movement 16-bit FLAC purchase** | Cost-effective single-movement guides |
| **eClassical** | https://www.eclassical.com/ | Classical-only store **priced per second**; strong in BIS, Harmonia Mundi, Pentatone, Chandos, Alpha, LSO Live | Short movements and boutique labels |
| **Qobuz Store** | https://www.qobuz.com/ | DRM-free 16/24-bit FLAC purchases without streaming subscription; often bundles **official PDF Liner Notes** | Lossless audio + authoritative program notes |
| **Pristine Classical** | https://www.pristineclassical.com/ | XR remasters of 1930s–1950s historical performances (Toscanini, Bruno Walter, Klemperer) in 16/24-bit FLAC | Historical vs. modern performance comparison |
| **Label Direct / Audiophile** | Hyperion / Linn / 2L / [NativeDSD](https://www.nativedsd.com/) | Label exclusives and audiophile masters | Specific label catalogs |
| **General Hi-Res Stores** | [HDtracks](https://www.hdtracks.com/) / [ProStudioMasters](https://www.prostudiomasters.com/) / [HIGHRESAUDIO](https://www.highresaudio.com/) / [7digital](https://www.7digital.com/) | Price comparison and gap-filling | Filling missing editions |

### Physical CD Box Sets + Lossless Ripping (Best Value for 4+ Versions)

- Major-label conductor/orchestra box sets (DG, Decca, Warner, Sony) average a fraction of digital album prices and cover out-of-print performances.
- **macOS Ripping Workflow**:
  1. External USB optical drive + **XLD (X Lossless Decoder)** with AccurateRip enabled → `FLAC + CUE`.
  2. **MusicBrainz Picard** to populate canonical classical metadata (`Work`, `Movement`, `Conductor`, `Orchestra`, `Recording Year`).

### Public-Domain & Open Archives (Demos, Testing & Safe Sharing)

- **Internet Archive** (https://archive.org/): Extensive FLAC/WAV/MP3 archive of 78 rpm, historical, and Creative Commons orchestral recordings.
- **Musopen** (https://musopen.org/): CC0 / public-domain lossless recordings safe for open-source demos.

### Copyright Note for Public Videos

- Purchasing DRM-free FLAC grants personal offline ownership and clean technical input, not public redistribution rights. For public video uploads, respect platform copyright policies and prefer public-domain recordings for open-source repository demos.

---

## 2. Symbolic Classical Scores (MusicXML / MEI / `**kern` / PDF)

### Tier 1: Open-Source Academic & CC0 Symbolic Corpora (Preferred)

1. **OpenScore Series (CC0)** — https://fourscoreandmore.org/ & GitHub `OpenScore`: Lieder, String Quartets, and **OpenScore Orchestra Corpus** (~100 orchestral movements with **Hauptstimme** principal-melody annotations and `.mm.json` measure maps).
2. **PDMX — Public Domain MusicXML (Zenodo, CC-BY)** — https://pnlong.github.io/PDMX.demo/: 250k+ public-domain `.mxl` files; always filter to `no_license_conflict` + `valid_mxl_pdf` sorted by rating.
3. **KernScores & Humdrum (Stanford CCARH)** — https://kern.ccarh.org/ & https://verovio.humdrum.org/: 108k+ proofread `**kern` scores (natively supported by Verovio).
4. **DCML / MEI Academic Corpora & CPDL** — EPFL DCML / RISM MEI repositories (natively supported by Verovio) and https://www.cpdl.org/ for choral/vocal works (`vocal-lyrics` plugin).

### Tier 2: Community Symbolic Repositories (Best Late-Romantic Coverage)

- **MuseScore.com** (https://musescore.com/): Strongest coverage for large symphonies (Mahler, R. Strauss, Shostakovich). Convert `.mscz` locally via MuseScore Studio CLI:
  ```bash
  mscore -o output.mxl input.mscz
  ```
- **Musicalion** (https://www.musicalion.com/): Subscription catalog with 56k+ MusicXML files.

### Tier 3: IMSLP (Petrucci Music Library — Authoritative Reference)

- https://imslp.org/ — Always inspect the **Typesets / MusicXML** tab first for volunteer `.mxl / .mscz` uploads, and record authoritative first/critical-edition Full Score + Piano Reduction PDFs to verify bar numbering, pickups, rehearsal marks, and key signatures.

### Tier 4: PDF → MusicXML (OMR Decision Gate)

- **Clean 2–4 staff prints**: Vector PDF → **PDFtoMusic Pro**; Scanned PDF → **Audiveris** (open-source) or **SmartScore 64 Pro** (commercial), refined in MuseScore Studio.
- **15–30 staff scanned orchestral full scores**: Do **not** run full-score OMR directly; instead run OMR on a 2-staff piano reduction or condense from IMSLP PDF references.

---

## 3. Recommended Lookup Order

- **Scores**: `OpenScore / PDMX / KernScores` → `MuseScore.com / IMSLP Typesets` → `IMSLP PDF (reference or 2–4 staff reduction OMR)`
- **Audio**: `Presto Music / eClassical (single-track 16-bit FLAC)` + `Qobuz (with Liner Notes)` → `CD Box Sets + XLD` → `Pristine Classical / Internet Archive / Musopen`
