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

## Icons

| Component | Version | Licence | Licence text |
|---|---|---|---|
| [Material Design Icons](https://pictogrammers.com/library/mdi/) by Pictogrammers and contributors (the icon library of the editor's Icon tool) | 7.4.47 | Pictogrammers Free License: icons under Apache 2.0 | `peelprint/static/vendor/mdi/LICENSE` |

The icons are shipped as one generated file, `icons.json`, holding each icon's
name, unmodified path data, aliases and categories. The 259 icons upstream
marks as deprecated (the brand logos) are not included. An icon placed on a
label is copied into that template as its path data. Origin and checksum:
`peelprint/static/vendor/mdi/VERSION.txt`.

## Fonts

All fonts are under the SIL Open Font License 1.1.

| Font | Version | Licence text |
|---|---|---|
| [Inter](https://github.com/rsms/inter) | 4.1 | `peelprint/static/fonts/inter/OFL.txt` |
| [Atkinson Hyperlegible](https://github.com/googlefonts/atkinson-hyperlegible) | 1.006 | `peelprint/static/fonts/atkinson-hyperlegible/OFL.txt` |
| [Roboto Condensed](https://github.com/googlefonts/roboto-3-classic) | 3.016 | `peelprint/static/fonts/roboto-condensed/OFL.txt` |
| [JetBrains Mono](https://github.com/JetBrains/JetBrainsMono) | 2.304 | `peelprint/static/fonts/jetbrains-mono/OFL.txt` |
| [Archivo Black](https://github.com/Omnibus-Type/ArchivoBlack) | 1.101 | `peelprint/static/fonts/archivo-black/OFL.txt` |
| [Barlow Condensed](https://github.com/jpt/barlow) | 1.408 | `peelprint/static/fonts/barlow-condensed/OFL.txt` |
| [IBM Plex Sans](https://github.com/IBM/plex) | 3.006 (package 1.3.6) | `peelprint/static/fonts/ibm-plex-sans/OFL.txt` |
| [IBM Plex Mono](https://github.com/IBM/plex) | 2.005 (package 2.5.0) | `peelprint/static/fonts/ibm-plex-mono/OFL.txt` |
| [Liberation Sans](https://github.com/liberationfonts/liberation-fonts) | 2.1.5 | `peelprint/static/fonts/liberation-sans/OFL.txt` |
| [B612](https://github.com/polarsys/b612) | 1.008 | `peelprint/static/fonts/b612/OFL.txt` |
| [B612 Mono](https://github.com/polarsys/b612) | 1.008 | `peelprint/static/fonts/b612-mono/OFL.txt` |

The font files are the upstream WOFF2 files where upstream publishes WOFF2
(Inter, Atkinson Hyperlegible, JetBrains Mono, Archivo Black, IBM Plex Sans
and Mono). Roboto Condensed, Barlow Condensed, Liberation Sans, B612 and B612
Mono are published as TrueType only; their static fonts were re-compressed to
WOFF2 with fontTools (glyphs, tables and names unchanged).

Origins, commits and checksums: `peelprint/static/fonts/SOURCES.txt`.
