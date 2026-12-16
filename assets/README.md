# fermata Assets

Shared visual assets for **fermata** (Urtext engraving aesthetic: warm paper `#f7f5f0`, slate ink `#1e2024` / `#545861`, restrained orchestral family accents).

## Directory Layout

- `instruments/` — Realistic woodcut/engraving-style orchestral family and instrument silhouettes used in the score staff gutter and UI.

## Attribution & License

- `instruments/*.svg`: Curated from **[game-icons.net](https://game-icons.net)** (Delapouite, Lorc, Skoll, Caro Asercion; **[CC BY 3.0](https://creativecommons.org/licenses/by/3.0/)**) and **[Qlementine Icons](https://github.com/oclero/qlementine-icons)** (Olivier Cléro; **[MIT](https://github.com/oclero/qlementine-icons/blob/master/LICENSE)**, `strings_low.svg`). Each file carries an inline source comment naming its upstream identifier.

## SVG Authoring Conventions (`instruments/*.svg`)

- **Canvas:** Square `viewBox` (`0 0 512 512` or `0 0 24 24`), `width="24"`, `height="24"`, `xmlns="http://www.w3.org/2000/svg"`.
- **Styling:** Monochrome filled engraving silhouette using `fill="currentColor"` so icons automatically adapt to light/dark themes and orchestral family accents.
- **Registration:** After adding a new `.svg` file here, register it in `web/src/core/instrumentAssets.ts` (`@assets/instruments/<id>.svg?raw`).
