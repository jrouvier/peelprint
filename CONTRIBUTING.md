# Contributing to PeelPrint

Thanks for helping. Read [DESIGN.md](DESIGN.md) first: it explains what
PeelPrint is for and why it is built the way it is. Two constraints from it
shape most reviews:

- The server uses the Python standard library only. Do not add runtime
  dependencies.
- The frontend is plain ES modules with no build step. Node.js is a
  development tool only; running PeelPrint must never need it.

## One rule about other projects' code

**Do not read the source code of gLabels or glabels-qt while working on
PeelPrint.** They are GPL-3.0, and PeelPrint is MIT. Keeping that source out of
contributors' heads is what keeps PeelPrint free to stay permissively
licensed. Using gLabels as a product (running it, looking at screenshots,
reading feature lists) is fine.

By contributing you agree that your contribution is released under the MIT
licence.

## Development setup

You need Python 3.11 or newer. Node.js 22.7 or newer is needed only for the
JavaScript tests.

```sh
git clone <repository URL> peelprint
cd peelprint
python3 -m venv .venv
. .venv/bin/activate
pip install -e ".[dev]"
```

Run the checks:

```sh
pytest                    # Python tests
ruff check .              # Python lint
node --test 'tests-js/*.test.mjs'     # JavaScript tests; no npm install needed
```

CI runs these on Python 3.11, 3.12 and 3.13, and also lints
`peelprint/static/js` with ESLint. To run ESLint locally:

```sh
npm install --no-save --no-package-lock eslint@9 @eslint/js@9 globals@16
npx eslint peelprint/static/js mcp/src mcp/test
```

That creates a `node_modules` directory, which is ignored by git. There is no
`package.json`, on purpose.

Run the server from the checkout with:

```sh
python -m peelprint serve --config my-config.toml --data-dir ./data --verbose
```

## The fake IPP printer

`tests/fakeipp.py` is a stand-in print server, so you can work on PeelPrint
without a printer and without wasting labels. Nothing is ever printed. Run it
from the repository root:

```sh
python -m tests.fakeipp --save-dir ./labels
```

| Option | Default | Meaning |
|---|---|---|
| `--port` | `8631` | TCP port |
| `--host` | `127.0.0.1` | Bind address |
| `--save-dir DIR` | off | Write every received document to `DIR` |
| `--job-seconds N` | `3.0` | How long a job stays in `processing` before it completes |

It serves two printers:

| URI | What it is |
|---|---|
| `ipp://127.0.0.1:8631/printers/DYMO_LW450T` | A CUPS queue for a DYMO LabelWriter 450 Turbo. Its attributes were captured from real hardware. Accepts PDF and PWG raster. |
| `ipp://127.0.0.1:8631/ipp/print` | A made-up 203 dpi IPP Everywhere label printer. Accepts PWG raster (8-bit grey) only and reports job attributes it does not support. It exercises code paths; it is not a model of any real product. |

Point PeelPrint at it with a config such as:

```toml
listen = "127.0.0.1:8080"

[[printer]]
id = "dymo"
name = "Fake DYMO"
uri = "ipp://127.0.0.1:8631/printers/DYMO_LW450T"

[[printer]]
id = "everywhere"
name = "Fake IPP Everywhere"
uri = "ipp://127.0.0.1:8631/ipp/print"
```

`peelprint discover 127.0.0.1:8631` works against it too.

With `--save-dir`, each job leaves `job-NNNN.json` (the job attributes
PeelPrint sent) and the document itself: `job-NNNN.pdf`, or `job-NNNN.pwg`
together with `job-NNNN.pbm` or `.pgm`, the decoded bitmap, which most image
viewers open. That is the quickest way to see exactly what would have gone to
the printer.

The Python API tests use the same fake printer in-process; see
`tests/conftest.py`. The fixtures are described in `tests/fixtures/README.md`.

## End-to-end and golden tests (optional)

`e2e/` holds Playwright tests that run the real server and the UI in
Chromium against the fake printer, plus renderer golden tests (DESIGN.md
§10). They need Node.js and are self-contained in `e2e/`:

```sh
cd e2e
npm ci
npx playwright install chromium --only-shell
npx playwright test                       # everything
npx playwright test --project=smoke       # UI flows only
npx playwright test --project=golden      # renderer goldens only
```

The config starts the fake printer and PeelPrint on free ports in 8820–8829
(override with `PEELPRINT_E2E_PORTS=lo-hi`), with a throwaway data
directory, and stops them afterwards. It uses `../.venv/bin/python`, or
`$PEELPRINT_PYTHON`. Every test fails on a console error or a CSP violation.

Golden files are PBMs in `e2e/golden/portable/` (pure-JavaScript output,
the same everywhere) and `e2e/golden/<platform>/` (text and curves, which
depend on the platform's rasteriser). After an intended rendering change,
regenerate them and look at the diff before committing:

```sh
npx playwright test --project=golden --update-snapshots
```

`PEELPRINT_SCREENSHOTS=1 npx playwright test --project=screenshots`
regenerates the README screenshots in `docs/`.

## The website

The website is built from `docs/*.md` and the files in `site/`, and published
to GitHub Pages by `.github/workflows/pages.yml` when `main` changes.

```sh
.venv/bin/python site/build.py        # writes _site/
python3 -m http.server -d _site 8000  # then open http://localhost:8000/
```

- A new page in `docs/` must be added to `DOC_NAV` in `site/build.py`; the
  build stops if the two disagree, and if any link or heading anchor is broken.
- The home page, the gallery and the assistant page are HTML fragments in
  `site/pages/`. The home page uses the README screenshots.
- Gallery labels are templates in `site/gallery/`. After changing one, run
  `node site/render_gallery.mjs` (it needs `npm ci` in `mcp/`) and commit the
  pictures it draws.
- When the site compares PeelPrint with other software, it describes kinds
  of software, never a named product.

## Adding label stock

The catalog is `peelprint/data/stock.json`. It maps the bare dimensions a
printer reports back to product names. To add a label, append an entry to the
`stock` list:

```json
{
  "id": "dymo-30252",
  "vendor": "DYMO",
  "part": "30252",
  "name": "Address",
  "size": "1-1/8″ × 3-1/2″",
  "width_mm": 28.57,
  "height_mm": 88.9,
  "length": "fixed",
  "shape": "rect",
  "match_sizes": [[27.86, 88.9]]
}
```

- `id`: unique, lower case, `vendor-part`. Templates and `default_media` refer
  to it, so never change an existing id.
- `vendor`, `part`, `name`, `size`: joined to make the name shown to users
  ("DYMO 30252 Address 1-1/8″ × 3-1/2″"). Use `"Generic"` as the vendor for
  sizes that are not a product; it is left out of the name.
- `width_mm`, `height_mm`: the manufacturer's published dimensions.
  `width_mm` is measured across the roll (along the print head) and
  `height_mm` along the feed direction.
- `length`: `"fixed"` for die-cut labels. Continuous rolls are `"auto"` with
  `"height_mm": null`; they are listed but not matched yet.
- `shape`: `"rect"`, `"rounded"` or `"ellipse"`.
- `match_sizes` (optional): other `[width, height]` pairs that identify the
  same stock, for when a driver reports a page size that differs from the
  published one by more than the 0.5 mm matching tolerance. The example above
  is the size the CUPS DYMO driver reports for a 30252.
- `note` (optional): anything a maintainer should know about the figures.

Matching ignores orientation. When several entries match one size, stock from
the printer's own vendor is preferred, then generic stock, then the closest
size, then catalog order.

In the pull request, say where the dimensions come from (the manufacturer's
data sheet, or the output of `ipptool` or `lpoptions -l` for a real queue).
Run `pytest`; the catalog tests check the file.

## Pull requests

- Keep changes focused, and add or update tests with them.
- `pytest`, `ruff check .` and `node --test 'tests-js/*.test.mjs'` must pass.
- If you change behaviour that the README or a page in `docs/` documents
  (config keys, endpoints, the template format), update it in the same pull
  request.
- If you touch printing, rendering or IPP code, say which parts of the hardware
  checklist below you ran, and on which printer.

## Manual hardware checklist

Automated tests cannot tell whether a label came out right. Before a release,
and after changes to printing, rendering, rotation or IPP code, run this on a
real printer and note the printer model, the driver and the label stock in the
pull request or release notes.

The first two items need only the API. The rest need the editor UI.

1. **Calibration.** Print the calibration label and check that the
   `feed_rotation` it implies is the one that is set (`docs/printers.md` explains how
   to read the arrow):

   ```sh
   curl -X POST -H 'Content-Type: application/json' -d '{}' \
     http://localhost:8080/api/printers/dymo/calibrate
   ```

   The label must be the right size, with nothing clipped.

2. **Pixel-exactness pattern, in both formats.** Print it once as PDF and once
   as PWG raster:

   ```sh
   curl -X POST -H 'Content-Type: application/json' \
     -d '{"pattern": "pixels", "format": "pdf"}' \
     http://localhost:8080/api/printers/dymo/calibrate

   curl -X POST -H 'Content-Type: application/json' \
     -d '{"pattern": "pixels", "format": "pwg-raster"}' \
     http://localhost:8080/api/printers/dymo/calibrate
   ```

   Each label is captioned with its size in pixels, the resolution and the
   format. Look at them under a loupe or a phone camera's macro mode:

   - The bands of 1-pixel lines and the 1-pixel checkerboard should be an even
     grey with crisp edges. Moiré, stripes or blotches mean the bitmap was
     rescaled somewhere between PeelPrint and the print head.
   - The 1-pixel frame sits on the outermost pixels of the page. A missing
     side means the size or the offset is wrong. A side that falls inside the
     printer's unprintable margin is expected to be missing; note which.
   - Record which format is clean. This result decides what `format = "auto"`
     should prefer.

   If the printer refuses one of the formats, record the error message.

3. **A DYMO 30252 address label** (or the nearest stock you have) with text in
   two or three sizes: right size, right way up, text sharp, and positioned as
   in the preview.

4. **A Code 128 barcode label**, scanned with a phone. It must read back the
   exact data, first time.

5. **A 20-row CSV batch** using `{{n}}`: twenty labels, in order, each with its
   own row's values, none missing and none duplicated.

6. **Cancelling a job.** Send a batch, cancel a job that is still queued, and
   check that it does not print and that the jobs list shows it as cancelled.

Also worth recording when you have the printer in front of you: whether the
extra `options` in the printer's config (for example `DymoPrintDensity`)
visibly take effect, and what `unsupported_attributes` the print response
lists.
