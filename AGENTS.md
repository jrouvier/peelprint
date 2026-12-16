# AGENTS.md

Guidance for AI coding agents working in this repository. Humans should start
with README.md and CONTRIBUTING.md.

PeelPrint is a self-hosted, browser-based label designer for thermal label
printers driven by CUPS or IPP. DESIGN.md is the approved spec and the source
of truth: read it before changing behaviour, and update it when a decision
changes.

## Hard rules

- **Do not read gLabels or glabels-qt source code** (GPL-3.0), and do not copy
  code from other label software. PeelPrint is MIT-licensed. Using gLabels as a
  product reference (screenshots, feature lists) is fine. See CONTRIBUTING.md.
- **Never send jobs to a real printer** unless the user asks for that specific
  print. Test against the fake IPP printer (`tests/fakeipp.py`). Read-only
  queries (Get-Printer-Attributes) to a real printer are acceptable only when
  the user has pointed you at it.
- **The server has no runtime dependencies.** Python 3.11+ standard library
  only. pytest and ruff are dev dependencies. Node and npm packages belong
  only to `mcp/` (optional) and dev tooling.
- **The frontend has no build step and no runtime dependencies** beyond the
  vendored bwip-js. Plain ES modules served as-is; nothing loads from a CDN
  (the CSP forbids it). Node is dev tooling only.
- **No subprocess calls on the request path.** The server speaks IPP itself;
  never shell out to `lp`.
- **Commits:** no AI attribution of any kind (no `Co-Authored-By` trailers, no
  "Generated with" lines). Do not commit or push unless asked.
- **No private deployment details** (real host names, IP addresses) in tracked
  files. Use placeholders such as `cups-host` or `labels.example.lan`.
  `.handoff/` is git-ignored and may hold such notes.

## Layout

- `peelprint/`: the server.
  - `server.py`: HTTP server, routing, Host/CSRF/auth checks, body limits, static files.
  - `api.py`: endpoint handlers.
  - `ipp.py`: IPP/2.0 encoder, decoder and client.
  - `pdf.py`, `pwgraster.py`: bitmap to PDF (1-bit stencil mask) or PWG raster.
  - `printers.py`: printer registry, capability cache, stock catalog matching.
  - `store.py`: templates, assets, history, settings, print queue; atomic writes.
  - `patterns.py`: server-rendered calibration and pixel test patterns.
  - `config.py`, `__main__.py`: config loading and the CLI.
  - `data/stock.json`: the label stock catalog.
- `peelprint/static/`: the frontend.
  - Pure core in `js/`: `model.js`, `vars.js`, `render.js`, `barcode.js`,
    `dither.js`, `bitmap.js`, `csv.js`, `geometry.js` (media matching,
    orientation, margins), `preflight.js` (hard/soft issues, print body).
    The MCP server imports these too: keep them free of DOM access.
  - Browser-only helpers in `js/`: `fonts.js`, `assets.js`.
  - The app: `index.html`, `app.css`, `js/main.js`, `js/editor.js`,
    `js/api.js`, `js/ui/`.
  - Vendored code: `fonts/` and `vendor/bwip-js/`.
  - `dev/`: a render demo, served from a checkout but excluded from the package.
- `tests/`: pytest suite, `fakeipp.py`, fixtures (one captured from a real CUPS
  DYMO queue, scrubbed).
- `tests-js/`: node unit tests for the frontend core.
- `e2e/`: optional Playwright smoke and renderer golden tests, with their own
  `package.json`.
- `mcp/`: the optional MCP server (Node, own `package.json` and lockfile;
  DESIGN.md D10). `src/cli.js` (transports), `src/server.js` (tools),
  `src/renderer.js` (core on @napi-rs/canvas), `src/guide.js` (format guide
  generated from `model.js`), `src/peelprint.js` (HTTP client), `test/`.
- `contrib/`: systemd unit, Dockerfile, compose example, Proxmox LXC recipe.

## Commands

```sh
python3 -m venv .venv && .venv/bin/pip install -e '.[dev]'
.venv/bin/ruff check .
.venv/bin/pytest
node --test 'tests-js/*.test.mjs'                 # Node >= 22.7

# fake printer and server, for manual or browser testing
.venv/bin/python -m tests.fakeipp --port 8631 --save-dir /tmp/pp-docs
.venv/bin/peelprint serve --config /path/to/config.toml

# MCP server (from mcp/): starts the server and fake printer itself
npm ci && npm test

# e2e (from e2e/): npm ci && npx playwright install chromium --only-shell
npx playwright test                    # all
npx playwright test --project=golden --update-snapshots   # regenerate goldens
```

Run ruff, pytest and the node tests before reporting work as done (and the
MCP tests when you change `mcp/` or the shared core). Run the
e2e suite when you change the UI, the renderer or the print path. Stop any
servers you start.

## Invariants that are easy to break

- **The renderer stays pure.** `render(template, vars, {dpi, widthPx, heightPx})`
  must not touch the DOM beyond an injected canvas, so it can run server-side
  later.
- **What you see is what prints.** The preview is the exact 1-bit bitmap that
  is uploaded. Barcodes are drawn at whole device pixels per module, never
  scaled by a fractional factor.
- **Bitmap encoding:**
  - `1bit` is MSB-first, rows padded to bytes, and a set bit is black.
  - `gray8` uses 0 for black.
  - `feed_rotation` is the clockwise rotation from design orientation to page
    orientation.
  - Client (`bitmap.js`) and server (`pdf.py`, `pwgraster.py`) must agree.
- **Orientation:** templates are in design orientation, while printer media
  and margins are in page orientation. The reference DYMO uses
  `feed_rotation = 270`.
- **Templates:**
  - Never silently drop unknown keys. Templates with unknown keys or a newer
    `peelprint` version load read-only.
  - Variable syntax is `{{key}}`, and `\{{` is a literal `{{` (DESIGN.md §4).
- **Security:**
  - Mutating requests need a JSON content type and pass the Origin and Host
    checks.
  - Slugs and asset hashes are validated before they reach a path.
  - No `innerHTML` with user or printer data.
  - Avoid regexes with nested quantifiers on untrusted input; a ReDoS has
    happened here before.
- **Hardware results** (DESIGN.md D5 and D6):
  - PDF and PWG raster both print pixel-exact on the reference DYMO.
  - Its driver clips everything outside the advertised margins.
  - Keep calibration and test patterns inside the imageable area.
