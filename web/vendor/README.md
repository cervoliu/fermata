# Vendored Verovio

`verovio-5.7.0-keyfix.1.tgz` is Verovio 5.7.0 (tag `version-5.7.0`) with one MusicXML importer fix, `verovio-5.7.0-keyfix.patch`. Without the fix, a key change after the first bar is read from the first part only and drawn on every staff. Transposing instruments, timpani and percussion then show the concert key. With the fix, each part's `<key>` applies to its own staves. The same fix is proposed upstream as https://github.com/rism-digital/verovio/pull/4707.

The tarball holds only what fermata imports:
- `verovio/wasm`: `dist/verovio-module.mjs`, built with `emscripten/buildToolkit -w -M -H -m` on emsdk 4.0.20.
- `verovio/esm`: `dist/verovio.mjs` and `dist/verovio.cjs`, byte-identical to npm 5.7.0.

Replace it with the upstream release once that release contains the fix, and delete this folder.
