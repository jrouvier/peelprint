# Third-party notices

PeelPrint itself is under the MIT licence (see `LICENSE`). It ships the
following third-party components unmodified, except where noted. Each
component's licence text is in the repository and in the installed package at
the path given.

The server has no third-party Python dependencies.

## JavaScript

| Component | Version | Licence | Licence text |
|---|---|---|---|
| [bwip-js](https://github.com/metafloor/bwip-js) (barcode rendering; includes BWIPP 2026-05-28) | 4.11.4 | MIT | `peelprint/static/vendor/bwip-js/LICENSE` |

Origin and checksum: `peelprint/static/vendor/bwip-js/VERSION.txt`.

## Fonts

All fonts are under the SIL Open Font License 1.1.

| Font | Version | Licence text |
|---|---|---|
| [Inter](https://github.com/rsms/inter) | 4.1 | `peelprint/static/fonts/inter/OFL.txt` |
| [Atkinson Hyperlegible](https://github.com/googlefonts/atkinson-hyperlegible) | 1.006 | `peelprint/static/fonts/atkinson-hyperlegible/OFL.txt` |
| [Roboto Condensed](https://github.com/googlefonts/roboto-3-classic) | 3.016 | `peelprint/static/fonts/roboto-condensed/OFL.txt` |
| [JetBrains Mono](https://github.com/JetBrains/JetBrainsMono) | 2.304 | `peelprint/static/fonts/jetbrains-mono/OFL.txt` |
| [Archivo Black](https://github.com/Omnibus-Type/ArchivoBlack) | 1.101 | `peelprint/static/fonts/archivo-black/OFL.txt` |

The font files are the upstream WOFF2 files, with one exception: Roboto
Condensed is published as TrueType only, and its files were re-compressed to
WOFF2 with fontTools (glyphs, tables and names unchanged).

Origins, commits and checksums: `peelprint/static/fonts/SOURCES.txt`.
