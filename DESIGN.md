# PeelPrint — Design

PeelPrint is a small, self-hosted, web-based label designer for thermal label
printers (DYMO LabelWriter, Zebra, Brother QL, Rollo, and similar) that are
driven by CUPS or speak IPP directly. Run it on a home server next to the
printer, open it in any browser, design a label, and print it. Nothing needs to
be installed on the client, and no vendor app, account or cloud service is
involved.

Status: design approved, implementation not started.

---

## 1. Why this exists

- Vendor label software (DYMO Connect, Brother P-touch Editor) is heavy, works
  on only some desktop OSes, and often needs a USB-attached printer, a vendor
  account, or a "supported" printer before it will work.
- Many people already have a CUPS server (a Raspberry Pi, a NAS, a Proxmox
  container) with the label printer shared on the network. Nothing small and
  browser-based exists to *design* labels for that setup.
- gLabels is a capable desktop app, but it is a desktop app: it has to be
  installed on every client and has no API for printing from automations.

## 2. Goals

1. **Zero client install.** Everything runs in a modern browser (Safari, Chrome,
   Firefox, desktop and tablet).
2. **What you see is what prints.** The preview is the exact 1-bit bitmap sent
   to the printer, at the printer's resolution.
3. **Tiny server footprint.** A Python 3.11+ process with **no runtime
   dependencies beyond the standard library** and under 50 MB RSS. It fits in a
   256–512 MB LXC or on a Pi Zero 2.
4. **Printer-agnostic.** It talks to any IPP endpoint: a CUPS queue, local or
   remote, or an IPP Everywhere printer. It reads the media sizes and resolution
   from the printer itself.
5. **Reusable templates** with variables (`{{name}}`), CSV/batch printing and
   serial counters.
6. **Polished enough for strangers.** Good defaults, a clean UI, docs,
   packaging (pipx, Docker, systemd), tests and CI.

### Non-goals (for v1)

- Sheet labels on A4/Letter (Avery-style sheets). gLabels does that well.
- User accounts and multi-tenant permissions. Access control is a reverse
  proxy's job, though optional basic auth is provided.
- Talking to printers over raw USB, or vendor protocols directly (Brother QL
  raster, ZPL generation). CUPS or IPP is the abstraction. ZPL output may come
  later (§12).
- A native mobile app.

## 3. Architecture

```
┌──────────────── Browser ─────────────────┐        ┌──────── PeelPrint server (Python, stdlib) ───────┐
│ Editor UI (vanilla JS, ES modules)       │  JSON  │ HTTP API + static files                          │
│ Renderer: template JSON + vars → canvas  │ ─────▶ │ Template store (JSON files on disk)              │
│ → 1-bit bitmap at printer dpi            │        │ Printer registry (config + IPP discovery)        │
│ Preview = the exact bitmap that prints   │        │ Document writer: bitmap → PDF or PWG raster      │
└──────────────────────────────────────────┘        │ IPP client: Get-Printer-Attributes, Print-Job,   │
                                                    │             Get-Jobs                             │
                                                    └───────────────────────┬──────────────────────────┘
                                                                            │ IPP (http://host:631/printers/X)
                                                                  ┌─────────▼─────────┐
                                                                  │ CUPS queue / IPP  │──USB──▶ printer
                                                                  │ Everywhere printer│
                                                                  └───────────────────┘
```

### Key decisions

**D1. Rendering happens in the browser, and the server sends a raster.**
The browser renders the label onto a `<canvas>` at the printer's native
resolution (for example 300 dpi). It then converts the result to 1-bit
(threshold for text and vector shapes, a dither for photos) and uploads it.
The server wraps that bitmap in a one-page document of the exact media size
(PDF or PWG raster, see D5) and submits it.
- Why: the preview is pixel-identical to the output. The server needs no fonts,
  no image libraries and no rendering stack. Barcodes are rendered at exact
  module widths in device pixels, so they scan reliably.
- Cost: headless printing (from an API call with no browser) needs a renderer on
  the server. That is planned as a later phase (§12, "Server-side rendering"),
  so the renderer **must be a pure module** with no DOM access beyond a canvas
  context: `render(template, vars, {dpi, widthPx, heightPx}) → ImageData`.
  Keep it that way.

**D2. Fonts ship with PeelPrint.** Templates may use only bundled web fonts, so
a template renders identically from every client machine. Ship a small curated
set of OFL-licensed fonts as WOFF2 in `static/fonts/`, each with its licence:
- Inter (UI and general text)
- Atkinson Hyperlegible (high legibility at small sizes)
- Roboto Condensed (long text on narrow labels)
- JetBrains Mono (part numbers, IPs, MACs)
- one bold display face, such as Archivo Black or Bebas Neue

Added 2026-12-16: Barlow Condensed, IBM Plex Sans, IBM Plex Mono, Liberation
Sans (Arial-compatible widths), B612 and B612 Mono. SOURCES.txt records where
each file came from.

Fonts can also be added on the server, never taken from the client: the fonts
folder (`fonts_dir`, default `fonts/` in the data directory) holds one folder
per family, named as the family; the weight and style come from the end of
each file name (`-Bold`, `-LightItalic`). `GET /api/fonts` lists them,
re-reading the folder each time, and `GET /api/fonts/{id}.{ext}` serves only
listed files (`peelprint/userfonts.py`). The web app adds them to `FONTS`
(`model.addFonts`) at start-up; the MCP server registers them with its
canvas and re-reads the list at most every 30 s. A bundled family wins over
a server family of the same name. Users' guide: docs/fonts.md.

Wait for `document.fonts.ready` before every render.

**D3. The server speaks IPP itself and has no CUPS dependency.** Implement a
small IPP/2.0 encoder and decoder in stdlib Python (about 300 lines). Only these
operations are needed: Get-Printer-Attributes, Print-Job, Get-Jobs and
Cancel-Job. This lets PeelPrint run in a Docker container or on a different host
from CUPS, and point at `ipp://cups-host:631/printers/QUEUE`. Do **not** shell
out to `lp`. The prototype did, and it tied the app to a local CUPS install.

**D4. Media comes from the printer.** On startup, and when refreshed, call
Get-Printer-Attributes. From the result, read:
- `media-supported` and `media-col-database` (sizes and margins)
- `media-default`
- `printer-resolution-supported` and `printer-resolution-default`
- `document-format-supported`
- `pwg-raster-document-type-supported` and
  `pwg-raster-document-resolution-supported`
- `printer-state` and `printer-state-reasons`

The sizes are matched against a bundled **label stock catalog**
(`peelprint/data/stock.json`) to show human names. For example, a
28.6 × 88.9 mm item becomes "DYMO 30252 Address 1-1/8″ × 3-1/2″". Match on
dimensions within ±0.5 mm. Unmatched sizes show their dimensions.
- CUPS publishes PPD sizes as PWG self-describing names
  (`custom_27.86x88.9mm_27.86x88.9mm`, `oe_…`, `na_…`), so the vendor product
  number is lost. That is why the catalog exists. Seed it with:
  - DYMO LW stock: 30252, 30253, 30256, 30320, 30321, 30323, 30324, 30327,
    30330, 30332, 30334, 30336, 30346, 30347, 30364, 30374, 30383, 99010,
    99012, 99014, 1744907 (4XL shipping), S0722550
  - Brother DK: DK-1201, 1202, 1203, 1204, 1208, 1209, 1221, 2205, 2210, 2251
    (continuous)
  - Common 203 dpi 4×6, 2×1, 2.25×1.25 and 1×1 direct-thermal sizes
    (Zebra, Rollo)

  The catalog is plain JSON so people can add stock by pull request.
- Media that is both continuous and variable-length (tape, Brother continuous
  rolls) has a "length: auto/fixed" property: see D14.

**D5. Printing submits a PDF or PWG raster, chosen per printer.** Both writers
are built in M1. Each printer has a `format` setting:
- `auto` (default): send `application/pdf` when the printer lists it in
  `document-format-supported`, which every CUPS queue does. Otherwise send
  `image/pwg-raster`.
- `pdf` or `pwg-raster`: force that format. Refuse with a clear error if the
  printer doesn't advertise it.

Why both:
- PDF is accepted by every CUPS queue and carries the physical page size, but
  CUPS rasterises it again (`pdftopdf`, then Ghostscript or Poppler) before the
  driver sees it. The output matches the preview only if that chain maps the
  bitmap 1:1. To give it the best chance, set the MediaBox to exactly
  `px × 72 / dpi`, place the image to cover it exactly, and send
  `print-scaling=none`.
- PWG raster (PWG 5102.4) carries the bitmap itself, so nothing is re-rendered.
  It is the required format for IPP Everywhere printers, where PDF is optional.
  Since we already have a 1-bit or 8-bit bitmap, writing it is simple (about
  100 lines). Use `black_1` when `pwg-raster-document-type-supported` lists it,
  otherwise `sgray_8`.

A 1-bit bitmap is written into the PDF as a stencil mask (`/ImageMask true`,
painted black), not as a 1-bit `/DeviceGray` image. Poppler smooths small
images even with `/Interpolate false`, which turns 1-pixel lines grey; it never
smooths a stencil mask. An 8-bit (`gray8`) bitmap has to stay an image, so it
is not guaranteed to survive a Poppler chain 1:1.

The M1 hardware check prints a pixel-exactness pattern (1-pixel lines and a
checkerboard) in both formats. **Result (2026-12-15, DYMO LabelWriter 450
Turbo, CUPS with `printer-driver-dymo`, 30323 stock):** the queue accepts both
formats, and the PDF and PWG raster prints are indistinguishable, with 1-pixel
lines and checkerboards resolved in both. So `auto` keeps preferring PDF. If
another queue is found where PDF is not 1:1, set `format = "pwg-raster"` for
that printer.
- Job attributes: `media` (the keyword the printer advertised),
  `print-scaling=none`, `copies`, `job-name`, and `printer-resolution` when the
  printer supports more than one.
- **Extra vendor options.** CUPS passes unknown job-template attributes through
  to the filters as PPD options, the same as `lp -o Name=Value`. Per printer,
  config may list extra options, sent as name/keyword job attributes. Example
  for DYMO: `DymoPrintDensity=Normal`, `DymoPrintQuality=Text`,
  `DymoHalftoning=NLL`. The bitmap is already 1-bit, so the driver must not
  halftone it again. **Verify on real hardware** that this pass-through works
  over IPP as it does with `lp -o`. If it doesn't, document the alternative:
  set the defaults on the queue with `lpadmin -p Q -o DymoPrintDensity=…`.

**D6. Orientation is calibrated per printer, not guessed.** Label printers feed
the short edge first, so a 3.5″ × 1.1″ address label is a 1.1″-wide,
3.5″-long page as far as CUPS is concerned. The user designs in the natural
orientation (landscape). Before upload, the renderer rotates the bitmap into
page orientation by a per-printer `feed_rotation` (0, 90, 180 or 270).
Provide a **calibration print**: one label with a large arrow, the text "THIS
EDGE OUT FIRST", and "TOP" marked. Then show a 4-way picker ("which way does
the arrow point?") that sets `feed_rotation`. Default to 90 and let the
calibration fix it. The calibration label must keep everything inside the
printer's imageable area: the DYMO does not print the first 5.4 mm of a 30323
label, and anything placed there is clipped.

**Margins are trusted, with a small inset.** CUPS raster drivers clip to the
PPD's imageable area, so nothing in a margin ever prints. The pixel test
pattern measures the real boundary with an edge-offset comb at each edge.
Result on the reference DYMO (2026-12-15, 30323 stock, 300 dpi): the real
boundary is within 2 px (0.17 mm) of the advertised one on every edge (bottom
+1, right −1, left 0, top about −1 to −2). So no per-printer margin correction
is needed. The editor treats the advertised margins as the edge of the
printable area and warns about objects closer than 0.5 mm to it. The reference
DYMO's measured `feed_rotation` is 270.

**D7. Storage is plain files.** It lives in `$PEELPRINT_DATA` (default
`/var/lib/peelprint` or `~/.local/share/peelprint`):
- `templates/<slug>.json`, one file per template, human-readable and
  git-friendly
- `assets/<sha256>.<ext>`: uploaded images, content-addressed, referenced from
  templates by hash
- `config.toml` (read with stdlib `tomllib`), with settings editable in the UI
  written back to `settings.json`, so the program never has to write TOML
- `history.jsonl`: the last N print jobs (template, variables, printer, time and
  job id), so "reprint last" works

No database.

**D8. The frontend is vanilla JS with no build step.** Use ES modules, served
as-is. Vendor these third-party libraries into `static/vendor/`, with pinned
versions and licence files:
- **bwip-js** (MIT): every barcode symbology, including QR, Code128, DataMatrix,
  EAN/UPC, Code39 and PDF417. Use this one library rather than several.

Nothing else should be needed. Hand-write the editor: selection, drag,
resize handles, snapping and undo stack. It's a few hundred lines and avoids
Fabric.js or Konva weight. Contributors can clone and run with no Node.js.
Node is used only for optional dev tooling (eslint, Playwright tests).

**D9. A shared print queue on the server.** Labels can be collected and
printed together later, by people in the web app and by MCP clients (D10).
- The queue is `queue.json` in the data directory, written atomically like
  everything else. Item: `{id, added, source, name, template, slug, vars, n,
  copies}`. `template` is a full snapshot taken when the label is queued, so
  what was queued is what prints even if the template is edited or deleted
  later. `source` is `"ui"`, `"mcp"` or any short string (`"api"` when absent).
- `GET/POST/DELETE /api/queue` and `DELETE /api/queue/{id}` (§5). Items are
  validated like saved templates; the queue holds at most 500 items and 16 MB.
  `GET` carries an ETag, so the page polls it cheaply.
- Rendering stays in the client (D1). A label sent with `POST
  /api/printers/{id}/print` may carry a `queue_id`: it is left out when the
  item is no longer queued (so two clients printing the same queue do not
  print a label twice, apart from a narrow race), and the item is removed once
  the printer accepted the job. Queued labels of one size print as one job,
  one size after another (D12).
  A stopped or failed "Print all" therefore resumes with what is left. History
  entries record `queue_id` and `queue_source`.
- "Print all" uses the same preflight as a batch: every item is rendered first;
  hard issues (including a label size the selected printer does not have)
  block the run and name the items, soft issues ask.
- In the queue list a thumbnail opens a full-size preview of the item as it
  prints on the selected printer. Edit opens the item's snapshot in the editor
  (an unsaved document, with its values for the exact preview); the item stays
  queued unchanged until "Update in queue" sends `PUT /api/queue/{id}`, which
  stores the edited item in the same place under a new id (items never change
  under an id, so clients may cache by it). If the item left the queue in the
  meantime the server answers 404 and the page offers to queue it anew.

**D10. An MCP server, in Node, beside the Python server.** `mcp/` lets an LLM
design labels, preview the exact bitmap, save templates and queue labels.
- It is a separate Node program with its own `package.json` and lockfile, so
  Node and npm packages are needed only by people who use it. The Python server
  stays standard-library only and the frontend stays build-free.
- It renders with the frontend's pure core (render.js, barcode.js, model.js,
  vars.js, bitmap.js, dither.js) on `@napi-rs/canvas` (Skia, prebuilt for
  macOS arm64/x64 and Linux x64/arm64). Logic both need lives in pure modules
  with unit tests rather than in `main.js`: `geometry.js` (media matching,
  page rotation, design margins, margin warnings) and `preflight.js` (hard and
  soft issues, print jobs and their request bodies).
- Fonts: Skia loads the bundled WOFF2 files directly. @napi-rs/canvas draws
  every face of a multi-face family with the same face, so each face is
  registered under its own name and the context rewrites `ctx.font` to it.
  Text may differ from Chromium by the odd dot; the PNG preview is exactly the
  bitmap this path prints.
- It talks to PeelPrint over the HTTP API as a script would (JSON, no Origin),
  with optional basic auth. Transports: stdio and stateless Streamable HTTP
  (Host allow-list, cross-origin refusal, optional bearer token).
- By default it can only queue; `--allow-print` registers the print tools.
  There are no tools to delete templates or change printer settings.

**D11. Icons are a vendored library, and a template carries the outline.**
An `icon` object draws a pictogram from the bundled
[Material Design Icons](https://pictogrammers.com/library/mdi/) set (Apache
2.0; about 7,200 icons, each a single filled path on a 24 × 24 grid, which
suits a 1-bit print head: no dithering, crisp at any size).
- The library is one generated JSON file, `static/vendor/mdi/icons.json`
  (names, path data, aliases, categories), built by
  `tools/build_mdi_icons.py` from the `@mdi/svg` package. It is fetched only
  when the icon picker opens. Icons the package marks as deprecated, which are
  the brand logos, are left out: they are trademarks, and upstream is removing
  them.
- The object stores the **path data itself** (`path`) next to the name
  (`icon`, for example `"mdi:alert"`). The path is what draws; the name is a
  label for people. Upstream renames and removes icons between releases, so a
  template that held only a name could change or break after an update or on
  another server. With the path inside, a template stays complete on its own,
  like every other object except images.
- `icons.js` parses the path grammar itself (arcs become Béziers) and plays it
  into the canvas context, rather than using `Path2D`. That keeps the renderer
  pure and identical in the browser and on the MCP server's canvas, and lets
  the client and the server refuse anything that is not path data. The server
  checks only the character set and the length.
- The icon keeps its square shape: it is drawn as large as fits its box,
  centred, turned by `rotate`, and thresholded on coverage like text. `invert`
  draws it white on a black box, and `padding_mm` keeps it clear of the box's
  edges (§4). An icon under 18 dots across gets a warning,
  because its 2-unit strokes fall below 1.5 dots.
- **An icon may be chosen when printing.** When `icon` holds a variable
  (`"{{symbol}}"`) the object has no `path`: the filled-in value is looked up
  in the library when the label is drawn (the renderer is handed the library
  through `setIconLibrary()` or `opts.icons`, as it is handed a canvas). An
  empty value draws nothing; an unknown name is a hard issue (`icon-missing`),
  so a typo never prints as a blank. This is the one case that depends on the
  library of the server that prints, which is the price of choosing by name.
  The print form shows the icon chooser for a variable that an icon uses;
  variables themselves stay untyped strings.
- The MCP server has `search_icons`, and fills in `path` for an icon object
  that gives only a name, so a model never copies path data.
- Adding the type did not change the format version: an older PeelPrint opens
  such a template read-only, as it does any object type it does not know.

**D12. Labels of one size print as one job, and a new size is confirmed.**
A label printer feeds the pages of one job one after another. Between
separate jobs it finishes each one on its own; a DYMO feeds the label out and
backs up before the next. And it cannot tell which roll is loaded.
- `POST /api/printers/{id}/print` takes `pages: [{bitmap_b64, copies?,
  queue_id?, vars?, template?}]`, all the same size, and sends them as one
  multi-page PDF or PWG raster document. A page's copies repeat the page (a
  PDF shares the image); a single page keeps IPP `copies`. One label in
  `bitmap_b64` is still accepted. A job holds at most 500 labels, copies
  included, and a request at most 4 MB; the clients (`JobBatcher` in
  `preflight.js`) close a job when the label size changes or it would pass
  either limit, so a long batch is a few jobs, not hundreds.
- Queue items whose `queue_id` has left the queue are dropped from the job
  (`queue_skipped`); the request is refused only when none is left. Each label
  gets its own history entry, with the shared `job_id`.
- The server remembers the media each printer last printed on
  (`loaded_media.json`; `loaded_media` in `GET /api/printers`), as a stand-in
  for the roll that is loaded. A print or calibration label on another media
  is refused with `409 media_change` (naming both sizes) unless the request
  has `confirm_media` set to its media keyword. The web app then asks "Change
  the label roll", and sends it again once confirmed. The MCP tools fail with
  instructions to ask the user, and take `label_roll_confirmed: true` on the
  next call. Nothing is asked when no media is on record yet.
- "Print all" (web app) and `print_queue` (MCP) order the queue by size: the
  loaded roll's labels first, then each other size in the order it first
  appears. The web app pauses with the same question before each new size.
  `print_queue` prints one size per call, and the reply lists the labels still
  queued and the roll to ask for next.

**D13. Tape printers: a lead-in page, and the queue's driver options.**
The DYMO LabelManager 420P (tape, through CUPS with the LabelManager 400 PPD)
feeds about 7 mm of blank tape before a job's first label, so the tape does not
jam. With the driver's chain marks on, marks print between the labels of a job
but not between that blank start and label 1.
- A per-printer `lead_in_page` setting (default off) puts one blank page, the
  size of the labels, before the first label of every job, calibration prints
  included. Its chain mark shows where label 1 starts. With the setting on, a
  single label's IPP `copies` become pages, or the printer would repeat the
  blank page with every copy; such a job is held to the same 500 labels as a
  `pages` request. The reply's `pages` and `copies` still describe
  the labels asked for, and `lead_in_page` says whether the blank page was
  added. Off by default: on die-cut stock (the LabelWriter) it wastes a label.
- **Result (2026-12-19, 420P, 12 mm tape, chain marks on, continuous paper
  on):** a job of the blank lead-in page and one label came out as the usual
  ~7 mm blank start, a chain mark, then the label. The blank page itself takes
  no tape, so a completely blank page is enough; it needs no mark.
- CUPS does not report a driver's own options in Get-Printer-Attributes, but
  it serves the queue's PPD at `/printers/<queue>.ppd`. When a printer's URI
  path is `/printers/<name>` or `/classes/<name>`, the server fetches that file
  on each refresh and reads its PickOne and Boolean `*OpenUI` options
  (`ppd.py`; not `PageSize`, `PageRegion` or `Resolution`, which PeelPrint
  sets). They are `capabilities.driver_options`: keyword, label, choices and
  the queue's default. The printer settings offer each one as a choice,
  stored in `options` and sent with every job (D5). This is how chain marks
  (`DymoCutOptions`) and continuous paper (`DymoContinuousPaper`) are turned on
  and off, with no DYMO option names in PeelPrint. A missing PPD (a driverless
  printer) means no driver options; it is not an error.
- With the 420P's continuous paper on, the driver cuts each label off after
  its last printed dot, whatever the page length, but keeps any blank tape
  before the first one (measured: a "1" 22.6 mm into a 50.8 mm page printed
  22 mm after the chain mark, and the tape ended right after it). So on
  continuous tape a label's length runs from its leading edge to its last ink,
  and content should start at the leading edge. With continuous paper off,
  the driver pads each label to about 40 mm.

**D14. Continuous rolls: a label as long as it needs to be.**
A printer that cuts labels to length (tape, a continuous roll) lists each roll
as a size at its nominal full length: the 420P's 12 mm tape is
`custom_12.14x1411.11mm`, and it is the queue's default media. Nothing may
ever print at that length.
- **Finding the rolls.** Such a printer also lists a size whose `y-dimension`
  is a range, in `media-col-database` or `media-size-supported`: the custom
  lengths it takes. A fixed size is a roll when a custom size may have its width
  and it is as long as that range's upper bound or at least a metre long:
  drivers list a roll at a nominal length (1411.11 mm), which is the end of
  the range under one DYMO driver and not under another.
  Its media item has `continuous: true` and `min_height_mm` (the range's lower
  bound), is named by its width ("12.1 mm continuous"), and takes its margins
  at the two ends from the range's entry (a custom size's margins) and across
  the roll from its own. `height_mm` is the nominal length, or the longest
  custom length if that is shorter: the longest label.
- **Printing.** On a continuous media item the bitmap must be the roll's width
  and may be any length from `min_height_mm` to `height_mm`. The job names a
  custom size of the bitmap's own length (`custom_12.14x23.99mm_…`, or the
  same in `media-col`), never the roll's. The request still names the roll's
  keyword, which is also what `loaded_media` remembers: changing the length
  is not changing the roll. The reply's `media_sent` is the size the printer
  was told.
- **Test prints.** A calibration or pixel test label on a roll is 40 mm long
  (or the shortest the printer takes). On a fixed size longer than 500 mm,
  which is a roll the printer gave no length range for, the test print is
  refused (`media_too_long`).
- **Templates.** `media.continuous: { along, length }` marks a label for a
  roll. `along` is the side of the design that runs along the roll (`width`
  or `height`); the other side is the roll's width, and a printer's roll of
  that width (within 0.5 mm) is its media. A label without `continuous` never
  matches a roll, so a template sized to a whole roll cannot print.
  `length` is `fixed` (the stored size along the roll) or `auto`: from the
  start of the label to the far edge of its last object, plus the gap the
  first object leaves at the start, so the objects sit in the middle; 40 mm
  with no objects. The length is held to what the printer takes. With `auto`
  the stored size along the roll is only the length at the last save.
  The length comes from the objects' frames, not from their ink, so every
  label of a batch has the same length and they still go as one job (D12).
- **Editor.** A roll is offered in the label size list; a new label on a
  printer whose default media is a roll is an automatic-length label along
  it. The Label panel has Length (Automatic, or Fixed with a number) and the
  orientation reads "Along the roll" or "Across the roll". The label takes
  its new length when a drag ends, not under the pointer.
- **Result (2026-12-19, 420P, 12 mm tape, LabelManager 400 PPD, chain marks
  and continuous paper on, lead-in page on):** a 20 mm automatic-length label
  (86 × 142 dots, sent as `custom_12.14x20.04mm_…`) printed as one short
  label: the blank leader, the chain mark, then the text starting 2 mm after
  the mark, as designed. CUPS turns the custom size into a page of that
  length (34 × 56 pt, 85 × 140 dots at 180 dpi, ink dot for dot), checked
  with `cupsfilter` and the queue's PPD without printing.
- With continuous paper on, the driver still ends the label right after its
  last ink (D13), so the blank that an automatic length leaves after the last
  object does not come out on this printer: the gap before the first object
  does, the gap after it does not.
- The pages of one job follow each other with no gap, and the chain mark is
  printed over the boundary: a line 0.4 mm from the end of a page ran into
  the mark. Keep about 1 mm clear at each end of a label.
- **Which driver (2026-12-19).** There is no PPD for the 420P, and the
  DYMO driver's other tape models place the print differently across the
  tape. Measured on 12 mm tape (86 columns) with a label of full-width lines
  and two diagonals from page edge to page edge, numbered every 10 columns:

  | PPD | Columns printed | Printed band, in dots from one tape edge |
  |---|---|---|
  | LabelManager 400 | 22 to 85 (64) | 3 to 67: everything 19 dots (2.7 mm) off |
  | LabelManager PnP | 24 to 63 (40) | 3 to 43 |
  | **LabelManager 450** | 5 to 84 (80) | 3 to 82: centred to within 2 dots |

  Use the LabelManager 450 PPD. All three print dot for dot; the 400 and
  PnP start their line of dots at the same place and send too few of them.
  The shift does not depend on what is on the label. With the 450 PPD the
  advertised margins (0.99 mm a side) lie inside what really prints.
- The driver's `DymoLabelAlignment` option does not move the print across
  the tape (tested with the 400 PPD). `Left` turns the page half a turn and
  puts about 17 mm of blank tape before a 7 mm label. Leave it at its
  default.
- With the 450 PPD a custom size may be up to 18.06 mm wide, so the 19 mm and
  24 mm rolls are not continuous media: they stay fixed sizes too long to
  print a test label on.

## 4. Template format (v1)

All lengths are in **millimetres** (floats). The origin is the label's top-left,
in design orientation. The format is versioned so later changes can migrate it.

```json
{
  "peelprint": 1,
  "name": "Pantry jar",
  "media": { "width_mm": 88.9, "height_mm": 28.6, "stock": "dymo-30252" },
  "orientation": "landscape",
  "shape": "rect",               // rect | rounded | ellipse (affects guides/clipping only)
  "variables": [
    { "key": "item", "label": "Item", "default": "" },
    { "key": "date", "label": "Date", "default": "{{today}}" }
  ],
  "objects": [
    { "id": "o1", "type": "text", "x": 3, "y": 2, "w": 82, "h": 14, "rotate": 0,
      "text": "{{item}}", "font": "Inter", "size_pt": 22, "weight": 700, "italic": false,
      "align": "center", "valign": "middle", "fit": "shrink", "line_height": 1.1,
      "invert": false },
    { "id": "o2", "type": "barcode", "x": 3, "y": 17, "w": 30, "h": 9,
      "symbology": "code128", "data": "{{sku}}", "show_text": false },
    { "id": "o3", "type": "qr", "x": 70, "y": 10, "w": 16, "h": 16, "data": "https://…", "ecc": "M" },
    { "id": "o4", "type": "image", "x": 0, "y": 0, "w": 20, "h": 20, "asset": "sha256…",
      "dither": "atkinson", "threshold": 128, "invert": false, "fit": "contain" },
    { "id": "o5", "type": "rect", "x": 1, "y": 1, "w": 86, "h": 26, "stroke_mm": 0.4,
      "fill": false, "radius_mm": 2 },
    { "id": "o6", "type": "line", "x": 3, "y": 16, "x2": 85, "y2": 16, "stroke_mm": 0.3 },
    { "id": "o7", "type": "ellipse", "x": 0, "y": 0, "w": 10, "h": 10, "stroke_mm": 0.3, "fill": true },
    { "id": "o8", "type": "icon", "x": 60, "y": 2, "w": 8, "h": 8, "rotate": 0, "icon": "mdi:alert",
      "path": "M13 14H11V9H13M13 18H11V16H13M1 21H23L12 2L1 21Z", "invert": false }
  ]
}
```

- `rotate` takes only 0, 90, 180 or 270 in v1. That's enough for labels and
  keeps hit-testing simple.
- `padding_mm` (text, barcodes, QR codes, images and icons; optional, 0 when
  absent) is room kept free inside the box, the same on all four sides. The
  content is laid out in the box less the padding: wrapping, alignment and
  `fit` for text, the module size of a barcode or QR code, the scaling of an
  image, the size of an icon. The box itself does not change:
  - under inverted text or an inverted icon it stays black to its edge, so
    the white content stands clear of the edges;
  - around a barcode or QR code that has padding it is white to its edge and
    covers what lies beneath, so the padding is the quiet zone a scanner
    needs. Without padding only the symbol itself is opaque, as before.
  It is rounded to whole dots, and it never takes the last dot of a box too
  small for it. One value serves every side, so turning an object changes
  nothing about it. Shapes have no content and so no padding.
- `fit` for text is `none`, `shrink` (reduce the size until it fits the box) or
  `grow` (fill the box). It is applied after variables are substituted, so
  auto-fit works per label in batch printing.
- **Variables:**
  - user-defined `{{key}}`
  - built-ins:
    - `{{today}}` (ISO date) and `{{today:%b %d, %Y}}` (strftime-style format)
    - `{{time}}`
    - `{{n}}` (the serial counter during a batch)
    - `{{n:04}}` (zero-padded serial)
  - Escape: `\{{` prints a literal `{{`. The backslash is special only directly
    before `{{`; anywhere else it is an ordinary character, and a lone `{` or
    `}` needs no escape. A literal backslash followed by a variable is written
    `\\{{dir}}`.
  - A `{{…}}` whose key is not defined (neither a template variable nor a
    built-in) renders as-is, and the editor and print form show a warning. It
    never prints blank, so a typo such as `{{iten}}` is visible in the preview.
- Unknown keys or newer `peelprint` versions must load read-only, with a
  warning. Never silently drop data.
- `app` (optional, top level) holds opaque data for the programs that create
  or use the template, one key per program, e.g.
  `"app": { "goeshere": { "front_mm": [17.3, 71.3] } }`. PeelPrint checks only
  that it is an object, never reads or changes what is inside, keeps it on
  save and on duplicate, and does not treat it as an unknown key, so the
  template stays editable. Its contents are not rendered.

## 5. HTTP API

All endpoints are JSON. Mutating requests must use `Content-Type:
application/json` and pass the Origin/Host check (CSRF defence, §8).

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/printers` | Configured printers with cached capabilities: media list (catalog-matched), dpi, state, `feed_rotation`, extra options |
| POST | `/api/printers/{id}/refresh` | Re-query IPP attributes |
| GET | `/api/printers/{id}/jobs` | Recent and active jobs (IPP Get-Jobs) |
| DELETE | `/api/printers/{id}/jobs/{job}` | Cancel a job |
| POST | `/api/printers/{id}/print` | Body: `{media, width_px, height_px, encoding: "1bit"\|"gray8", job_name, template?, confirm_media?, pages: [{bitmap_b64, copies?, queue_id?, vars?, template?}]}` (or one label as `bitmap_b64`, `copies`, `queue_id`, `vars`). The bitmaps are already in page orientation and at the printer's dpi, and print as one job (D12). |
| POST | `/api/printers/{id}/calibrate` | Print the orientation calibration label. The server renders this one itself, a simple arrow, so it works before the client knows the rotation. |
| GET/PUT | `/api/printers/{id}/settings` | `feed_rotation`, `format`, default media, extra options, `lead_in_page` |
| GET | `/api/templates` | List of `{slug, name, media, updated}` |
| GET/PUT/DELETE | `/api/templates/{slug}` | Template CRUD. PUT validates against the schema. |
| POST | `/api/assets` | Image upload (≤ 5 MB, PNG/JPEG/GIF/WebP/SVG), returns `{hash}`. SVG is rasterised client-side and never served back as `image/svg+xml`, to rule out XSS. |
| GET | `/api/assets/{hash}` | Serve the asset |
| GET | `/api/stock` | The label stock catalog |
| GET | `/api/history` | Last N prints |
| GET | `/api/fonts` | Fonts added on this server (D2): `{families: [{family, faces: [{weight, italic, file, format}]}], problems}` |
| GET | `/api/fonts/{id}.{ext}` | One of those font files |
| GET/POST/DELETE | `/api/queue` | The shared print queue (D9): list, add `{items: [...]}`, clear |
| PUT | `/api/queue/{id}` | Replace one queued label `{item: {...}}`, keeping its place; it gets a new id |
| DELETE | `/api/queue/{id}` | Remove one queued label |
| GET | `/healthz` | Liveness, for Docker and systemd |

- 1-bit encoding packs MSB-first, rows padded to bytes. This is 8× smaller than
  gray8, which matters for 4×6 labels at 300 dpi.
- Cap request bodies at 16 MB.

## 6. UI

A single-page app with three areas, keyboard-first and touch-usable:

1. **Top bar:**
   - printer picker, with a state dot (idle, printing, stopped, offline)
   - media picker with a search box. A printer lists dozens of sizes and a
     person has two or three, so the picker leads with the sizes starred on
     this printer (the `favorite_media` printer setting, kept on the server so
     every browser sees them), then the sizes last printed on it (from the
     print history), then catalog names, then bare sizes
   - **New**, which starts an empty label (the rail's template browser has
     the same action)
   - template name and save
   - **Print** button with copies
2. **Left rail:** insert Text / Barcode / QR / Image / Icon (D11) / Box / Line /
   Ellipse, and
   a template browser (open, duplicate, delete, import and export JSON).
3. **Canvas:** the label at its true aspect ratio, with:
   - zoom to fit by default, pinch and ctrl-wheel zoom
   - mm rulers
   - the printer's non-printable margins shown hatched, from `media-col-database`
     margins or the PPD imageable area
   - snap to label edges, centre lines and other objects (alignment guides)
   - an **"Exact preview"** toggle that shows the 1-bit render
4. **Right panel:** properties of the selected object, and when nothing is
   selected, the template's variables.

Print flow:
- If the template has variables, **Print** opens a small form with one field per
  variable, defaults filled in, and the last-used values remembered.
- A **Batch** tab in that form takes pasted CSV or TSV, or an uploaded `.csv`.
  The header row maps to variables, and the form shows a row count and a
  preview of the first three labels. Copies apply per row.
- Show success or failure toasts with the job id, and poll the job until it
  completes.

Editing:
- Undo/redo, 100 levels.
- Shortcuts: arrows to nudge (shift for ×10), `Delete`, duplicate (`⌘/Ctrl-D`),
  copy and paste between templates, `T`/`B`/`Q`/`I`/`C`/`R`/`L`/`E` insert tools,
  `⌘/Ctrl-P` print, `⌘/Ctrl-S` save.
- Double-click text to edit it in place.

Looks:
- Light and dark themes (`prefers-color-scheme`).
- Usable at 1024 px wide; tablet portrait works for printing from existing
  templates.

First run:
- If no printers are configured, show a setup card. It explains `config.toml`,
  or accepts an IPP URI in the UI and writes it to `settings.json`.
- Then offer the calibration print.

## 7. Configuration

```toml
# /etc/peelprint/config.toml   (or $PEELPRINT_CONFIG)
listen = "0.0.0.0:8080"
data_dir = "/var/lib/peelprint"
# Optional basic auth (bcrypt is not in stdlib; use PBKDF2 from hashlib, store "pbkdf2_sha256$iter$salt$hash")
# auth = { user = "admin", password_hash = "pbkdf2_sha256$..." }
trusted_origins = []          # extra Origins allowed for CSRF check (reverse proxies)

[[printer]]
id = "dymo"
name = "DYMO LabelWriter 450 Turbo"
uri = "ipp://localhost:631/printers/DYMO_LW450T"
feed_rotation = 90
format = "auto"               # auto | pdf | pwg-raster (D5)
default_media = "dymo-30252"
options = { DymoPrintDensity = "Normal", DymoPrintQuality = "Text", DymoHalftoning = "NLL" }
```

- `peelprint hash-password` prints a password hash for the `auth` setting.
- `peelprint discover` lists IPP printers found on a CUPS host
  (`CUPS-Get-Printers` against `localhost:631`). DNS-SD browsing would need a
  dependency, so it isn't included.

## 8. Security

- **LAN-only by default.** The README says plainly: put PeelPrint behind a
  reverse proxy with auth before exposing it beyond a trusted LAN.
- **CSRF.** Reject mutating requests whose `Origin` (or, if that is absent,
  `Referer`) host doesn't match `Host` or `trusted_origins`. Require a JSON
  content type, which blocks simple form posts.
- **Paths.** Template slugs must match `^[a-z0-9][a-z0-9-]{0,63}$`. Assets are
  addressed by hash only. No user input ever reaches a filesystem path
  unvalidated.
- **No subprocess calls** anywhere on the request path (D3).
- **Content-Security-Policy:**
  `default-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'`.
  No CDN loads at runtime; everything is vendored.
- **Uploads.** Check magic bytes. Store SVG but never serve it inline; serve
  everything with `X-Content-Type-Options: nosniff`.
- **Limits.** Rate-limit print requests per client (for example 10 per second),
  so a stuck script can't drain a roll of labels.

## 9. Repository layout

```
peelprint/
├── DESIGN.md
├── README.md                 # pitch, screenshots, quick start, links to docs/
├── docs/                     # user documentation, one page per topic
├── LICENSE
├── pyproject.toml            # hatchling; console script `peelprint`; no runtime deps
├── peelprint/
│   ├── __init__.py
│   ├── __main__.py           # CLI: serve | discover | hash-password | version
│   ├── server.py             # ThreadingHTTPServer, routing, CSRF, auth, static
│   ├── api.py                # handlers
│   ├── ipp.py                # IPP encode/decode + client ops
│   ├── pdf.py                # bitmap → 1-page PDF (1-bit stencil mask, Flate)
│   ├── pwgraster.py          # bitmap → PWG raster (black_1 or sgray_8)
│   ├── printers.py           # registry, capability cache, catalog matching
│   ├── store.py              # templates, assets, history, settings (atomic writes: tmp + rename)
│   ├── config.py
│   ├── data/stock.json
│   └── static/
│       ├── index.html
│       ├── app.css
│       ├── js/ (main.js, editor.js, render.js, model.js, ui/*.js, api.js, csv.js, dither.js)
│       ├── fonts/  (WOFF2 + OFL.txt each)
│       └── vendor/bwip-js/
├── tests/                    # pytest: ipp codec, pdf, store, api (with a fake IPP server), csrf
├── e2e/                      # optional Playwright smoke tests against a fake IPP printer
├── mcp/                      # optional MCP server (Node, own package.json), D10
├── contrib/
│   ├── peelprint.service     # systemd unit (DynamicUser=yes, StateDirectory=peelprint)
│   ├── Dockerfile            # python:3.13-slim, non-root, VOLUME /data, EXPOSE 8080
│   ├── docker-compose.yml    # peelprint + optional cups container example
│   └── proxmox-lxc.md        # USB printer → unprivileged LXC with CUPS (see §11)
└── .github/workflows/ci.yml  # ruff, pytest (3.11–3.13), eslint, playwright (optional job)
```

## 10. Testing

- **Unit tests:**
  - IPP: round-trip encode/decode, including collections (`media-col`)
  - PDF: output parses (structure checked by regex/xref, no deps) and has the
    right MediaBox
  - PWG raster: header fields (size, resolution, colour space, bits per pixel)
    and a decode of the packed rows back to the input bitmap
  - catalog matching
  - slug validation
  - CSRF rules
  - atomic store writes
- **Fake IPP printer** (`tests/fakeipp.py`): a stdlib HTTP server that answers
  Get-Printer-Attributes with fixtures captured from a real CUPS DYMO queue and
  a real IPP Everywhere printer, and records Print-Job documents. API tests run
  against it.
- **Renderer golden tests.** Playwright renders fixture templates in Chromium
  and compares the 1-bit output byte-for-byte against committed PBM files.
  Barcodes are also decoded with zxing-wasm in the test, which proves they scan.
- **Manual hardware checklist** in `CONTRIBUTING.md`:
  - calibration
  - a 30252 address label
  - a Code128 label scanned with a phone
  - a 20-row CSV batch
  - cancelling a job

## 11. Deployment recipes to document

1. `pipx install peelprint && peelprint serve`, on the same host as CUPS.
2. Docker. Point at a CUPS host over IPP; the container needs no USB or CUPS.
3. **Proxmox LXC with a USB label printer.** This is the reference recipe and is
   already proven:
   - Debian 13 unprivileged LXC with `cups`, `printer-driver-dymo` and
     `avahi-daemon`.
   - Pass the kernel `usblp` node, not the libusb node, with
     `dev0: /dev/usb/lp0,gid=7,mode=0660`. The `lp0` node has a stable major and
     minor number (180:0), so passthrough survives unplugging and replugging.
     `/dev/bus/usb/BBB/DDD` paths change every time, and libusb's kernel-driver
     detach fails in an unprivileged container.
   - Create the CUPS queue with URI `parallel:/dev/usb/lp0`. The Debian parallel
     backend opens any path.
   - Run `cupsctl --share-printers --remote-any`. CUPS then advertises the queue
     over Bonjour/AirPrint, so macOS and iOS can also print to it natively.
4. Raspberry Pi: the same as 1, with a note on `usblp`.

## 12. Milestones

Each milestone should end in a working, committed state. M1–M4 is the v0.1
release.

- **M1 — Skeleton and printing path.**
  - pyproject, CLI, config, server, static hosting
  - `ipp.py`, `pdf.py`, `pwgraster.py`, printers registry and `/api/printers`
  - the per-printer `format` setting (D5)
  - a minimal page that prints a hard-coded test bitmap
  - the calibration print
  - tests: IPP codec, PDF, PWG raster, fake printer
  - Hardware check: a label comes out the right size and the right way up, and
    the pixel-exactness pattern is printed in both formats to settle what
    `auto` should prefer (D5).
- **M2 — Renderer and editor core.**
  - template model
  - render.js for text, rect, line and ellipse, with 1-bit conversion and
    rotation into page orientation
  - canvas editor: select, move, resize, snapping, undo
  - properties panel
  - bundled fonts
  - template save and load
- **M3 — Barcodes, QR, images.**
  - bwip-js integration
  - image upload, asset store, dithering (threshold, Floyd–Steinberg, Atkinson)
  - Exact preview toggle
- **M4 — Variables and batch.**
  - variable substitution and built-ins
  - print form, CSV batch, serial counter
  - history and "reprint last"
  - jobs panel with cancel
  - Polish pass, README with screenshots, Dockerfile, systemd unit, LXC recipe,
    CI. **Tag v0.1.0.**
- **M5 — Hardening.**
  - basic auth, rate limiting, CSP
  - Playwright golden tests
  - stock catalog expansion
  - accessibility pass (keyboard-only operation, ARIA on panels)
- **M6 — Later and optional.** Any of these, in any order:
  - server-side rendering for headless printing: `POST
    /api/templates/{slug}/print {vars}` for Home Assistant and scripts. Run
    `render.js` in a minimal JS runtime, or port it to Python with optional
    Pillow. **Partly addressed** by the MCP server (D10), which runs
    `render.js` in Node on a native canvas; the Python server still has no
    renderer of its own.
  - continuous and variable-length media
  - ZPL output for Zebra printers without CUPS
  - an MQTT print trigger
  - i18n

## 13. Open questions

- **Licence.** MIT is proposed: permissive, it suits a small utility, and it is
  compatible with bwip-js (MIT) and the OFL fonts. Confirm before the first
  public push. **Do not read gLabels or glabels-qt source** (GPL-3.0) while
  implementing, so the code stays free to license permissively. Using gLabels as
  a product reference (screenshots, feature lists) is fine.
- Does CUPS honour PPD options sent as IPP job attributes (D5) for the DYMO
  driver? Verify in M1.
- ~~Is PDF rasterised 1:1 on the reference DYMO queue, and does that queue
  accept `image/pwg-raster`?~~ Answered: yes to both, so `format = "auto"`
  prefers PDF (D5).
- `media` keyword versus `media-col`. Some CUPS and PPD combinations map custom
  sizes more reliably via `media-col` (`media-size` in hundredths of a mm).
  Implement the keyword first and fall back to `media-col` if a test print comes
  out wrong.
