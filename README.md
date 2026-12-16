# PeelPrint

PeelPrint is a small, self-hosted web label designer for thermal label
printers that are driven by CUPS or speak IPP. It runs on a home server next
to the printer. You open it in a browser, design a label and print it. Nothing
is installed on the client, and no vendor app, account or cloud service is
involved.

![The PeelPrint editor with a pantry-jar label on DYMO 30252 address labels](docs/screenshot-editor-light.png)

<p>
<img src="docs/screenshot-editor-dark.png" width="49%" alt="The same label in the dark theme">
<img src="docs/screenshot-print-batch.png" width="49%" alt="The print form with a five-row CSV batch and a preview of the first three labels">
</p>

The editor in the light and dark themes, and the print form previewing a CSV
batch. The printer in these screenshots is the fake IPP printer from the test
suite.

## Status

Version 0.1 is feature-complete, but the package is still marked pre-release
(`0.1.0.dev0`) and is not on PyPI yet.

- The server, the HTTP API, the PDF and PWG raster writers, the IPP client,
  the browser-side renderer and the editor UI are implemented and tested.
- It is developed against one printer: a DYMO LabelWriter 450 Turbo on a CUPS
  queue. The hardware checks on that printer are done (see DESIGN.md D5 and
  D6): labels come out at the right size and the right way up, PDF and PWG
  raster both print pixel-exact, and the margins the printer advertises are
  accurate to within 2 pixels.
- Not tested yet: Safari and Firefox (the editor is developed and tested in
  Chromium); any printer other than the DYMO; whether vendor driver options
  sent over IPP (the `options` setting, see
  [Extra driver options](#extra-driver-options)) reach the CUPS driver.
  Anything that offers an IPP endpoint and accepts PDF or PWG raster should
  work in principle, but that is a design intention, not a tested claim.

## What it is

- **A browser-based label designer.** Text, barcodes (via bwip-js), QR codes,
  images, boxes, lines and ellipses, laid out in millimetres.
- **What you see is what prints.** The browser renders the label to a 1-bit
  bitmap at the printer's resolution. That bitmap is the preview, and it is the
  bitmap that is sent to the printer.
- **A small server.** One Python 3.11+ process that uses the standard library
  only: no runtime dependencies, no database, no build step for the frontend.
- **Printer-agnostic.** It talks IPP to a CUPS queue (local or remote) or to
  an IPP printer directly, and reads media sizes and resolution from the
  printer. A bundled catalog turns bare sizes into names such as
  "DYMO 30252 Address 1-1/8″ × 3-1/2″".
- **Templates with variables.** `{{name}}` placeholders, built-in date, time
  and serial counter, and CSV batches.

## What it is not

These are non-goals for version 1:

- Sheet labels on A4 or Letter (Avery-style sheets). gLabels does that well.
- User accounts or multi-user permissions. Access control is a reverse proxy's
  job. A single optional basic-auth user is provided.
- Talking to printers over raw USB or in vendor protocols (Brother QL raster,
  ZPL). CUPS or IPP is the only way in.
- Printing without a browser. Labels are rendered in the browser, so a script
  cannot yet say "print template X with these values". It can only submit a
  bitmap it has rendered itself.
- A native mobile app.

## Quick start

You need Python 3.11 or newer and a printer reachable over IPP, which usually
means a CUPS queue. The examples use `cups-host` for the machine that runs
CUPS; use `localhost` if that is the same machine.

### 1. pipx, on the same host as CUPS

PeelPrint is not published to PyPI yet, so install it from a checkout or a git
URL:

```sh
# from a checkout
git clone <repository URL> peelprint
pipx install ./peelprint

# or straight from git
pipx install "git+<repository URL>"
```

Once it is published this will be `pipx install peelprint`.

Then find your printer and write a config file:

```sh
peelprint discover                 # asks CUPS on localhost:631
peelprint discover cups-host       # or another CUPS server
```

`discover` prints one `[[printer]]` block per queue, ready to paste. Put it in
`~/.local/share/peelprint/config.toml` (see [Configuration](#configuration) for
the other places PeelPrint looks):

```toml
[[printer]]
id = "dymo"
name = "DYMO LabelWriter 450 Turbo"
uri = "ipp://localhost:631/printers/DYMO_LW450T"
```

Start the server:

```sh
peelprint serve
```

It listens on `0.0.0.0:8080` by default. Check it with
`curl http://localhost:8080/healthz`, then
[calibrate the feed direction](#calibration).

To run it as a service, see `contrib/peelprint.service`.

### 2. Docker

The container needs neither CUPS nor USB access. It reaches the printer over
IPP on another host.

```sh
docker build -f contrib/Dockerfile -t peelprint .
docker run -d --name peelprint -p 8080:8080 \
  -v peelprint-data:/data \
  -v "$PWD/config.toml:/etc/peelprint/config.toml:ro" \
  peelprint
```

The image runs as a non-root user (uid 10001) and keeps its state in the
`/data` volume. The config file must exist before you start the container and
must be readable by that user (mode 0644). In it, point `uri` at the CUPS host
by name or address. `localhost` inside the container is the container itself.

If you bind-mount a host directory on `/data` instead of using a named volume,
make it writable by uid 10001.

`contrib/docker-compose.yml` does the same with Compose, and includes an
optional, untested example of a CUPS container.

### 3. Proxmox LXC with a USB label printer

This is the reference deployment: an unprivileged Debian 13 container that runs
CUPS and PeelPrint, with the printer's kernel `usblp` device passed in from the
Proxmox host. The full recipe is in
[`contrib/proxmox-lxc.md`](contrib/proxmox-lxc.md).

### 4. Raspberry Pi

Follow recipe 1. Raspberry Pi OS based on Debian 12 or newer has a new enough
Python (3.11+). Install CUPS and the printer's driver first, add the printer to
CUPS in the usual way, then run `peelprint discover`.

A note on `usblp`: the `/dev/usb/lp0` passthrough described in the Proxmox
recipe exists to get a USB printer into an unprivileged container. On a Pi
that runs CUPS directly on the host you should not need it. (This paragraph is
an inference from the design, and PeelPrint has not been tested on a Pi.)

## Configuration

Configuration is one TOML file. PeelPrint reads it and never writes it.
Settings changed through the UI or API are stored separately in
`settings.json` in the data directory.

### Where the config file is found

The first of these that applies:

1. `peelprint serve --config FILE`
2. `$PEELPRINT_CONFIG`
3. `$PEELPRINT_DATA/config.toml`, if `PEELPRINT_DATA` is set
4. `/etc/peelprint/config.toml`
5. `config.toml` in the default data directory

A path given by 1 or 2 must exist. If no file is found, PeelPrint starts with
the defaults and no printers.

Note that `--data-dir` and the `data_dir` key do not affect this search. Only
the `PEELPRINT_DATA` variable does.

### Where the data directory is

The first of these that is set:

1. `peelprint serve --data-dir DIR`
2. `$PEELPRINT_DATA`
3. `data_dir` in the config file
4. `/var/lib/peelprint`, if that directory exists and is writable
5. `$XDG_DATA_HOME/peelprint`, or `~/.local/share/peelprint`

It holds:

| Path | Contents |
|---|---|
| `templates/<slug>.json` | One template per file, human-readable |
| `assets/<sha256>.<ext>` | Uploaded images, addressed by content hash |
| `settings.json` | Printers added and settings changed through the UI or API |
| `history.jsonl` | The most recent print jobs |

There is no database. Back up the directory to back up everything.

### Example

```toml
listen = "0.0.0.0:8080"
data_dir = "/var/lib/peelprint"
trusted_origins = ["https://labels.example.lan"]

# Optional basic auth. Generate the hash with: peelprint hash-password
# auth = { user = "admin", password_hash = "pbkdf2_sha256$..." }

[[printer]]
id = "dymo"
name = "DYMO LabelWriter 450 Turbo"
uri = "ipp://cups-host:631/printers/DYMO_LW450T"
feed_rotation = 90
format = "auto"
default_media = "dymo-30252"
options = { DymoPrintDensity = "Normal", DymoPrintQuality = "Text" }
```

A commented copy is in `contrib/config.example.toml`.

### Top-level keys

| Key | Default | Meaning |
|---|---|---|
| `listen` | `"0.0.0.0:8080"` | `host:port` to bind. Write IPv6 hosts in brackets: `"[::]:8080"`. |
| `data_dir` | see above | The data directory. |
| `auth` | none | `{ user = "...", password_hash = "..." }` turns on HTTP basic auth for one user. `/healthz` stays open. |
| `trusted_origins` | `[]` | Extra origins allowed to make changes, for reverse proxies. Each entry is a full origin (`"https://labels.example.lan"`) or a bare `host` or `host:port`. |
| `allowed_hosts` | `[]` | Extra host names the server answers to, on top of the defaults: any IP address, `localhost`, the machine's host name, its FQDN and `<hostname>.local`, and the hosts in `trusted_origins`. A request whose `Host` header names anything else gets `421`. Add the DNS name you use to reach PeelPrint if it is not one of those. `["*"]` turns the check off. |
| `allow_ui_printers` | `"first-run"` | Whether printers can be added through the web interface and API. `"first-run"`: only while no printer is configured at all. `true`: always (at most 8). `false`: never. |
| `history_limit` | `200` | How many print jobs `history.jsonl` keeps. |
| `print_rate_limit` | `10` | Print requests allowed per client address per second. `0` turns the limit off. |
| `max_copies` | `100` | Upper bound on `copies` in one print request. |
| `ipp_timeout` | `10` | Seconds to wait for a printer to answer. |
| `ipp_user` | `"peelprint"` | The `requesting-user-name` sent to the printer. It is the job owner CUPS shows. |

Unknown keys are ignored with a warning in the log. An invalid value stops the
server at start-up with a message that names the key.

### `[[printer]]` keys

| Key | Default | Meaning |
|---|---|---|
| `id` | required | Short name used in URLs: 1 to 64 characters of `a-z`, `0-9`, `-` or `_`, starting with a letter or digit. |
| `uri` | required | `ipp://`, `ipps://`, `http://` or `https://` URI of the queue or printer. `ipp` and `ipps` default to port 631. URIs with embedded credentials are refused. |
| `name` | the `id` | Display name. |
| `tls_verify` | `true` | Set to `false` to accept a self-signed certificate on an `ipps://` or `https://` printer. |
| `feed_rotation` | `90` | `0`, `90`, `180` or `270`. See [Calibration](#calibration). |
| `format` | `"auto"` | `"auto"`, `"pdf"` or `"pwg-raster"`. See [Print format](#print-format-pdf-or-pwg-raster). |
| `default_media` | the printer's own default | A media keyword the printer advertises, or a stock id from the catalog such as `"dymo-30252"`. |
| `options` | `{}` | Extra job options. See [Extra driver options](#extra-driver-options). |
| `media_mode` | `"keyword"` | `"keyword"` sends the size as the IPP `media` keyword. `"media-col"` sends it as a `media-col` collection with the size in hundredths of a millimetre. Try `"media-col"` if a label prints at the wrong size. |

`feed_rotation`, `format`, `default_media`, `options` and `media_mode` can also
be changed at run time (`PUT /api/printers/{id}/settings`). Those changes are
stored in `settings.json` and **take precedence over `config.toml`**. To go
back to the value in the file, set the key to `null` through the API.

Printers can also be added at run time (`POST /api/printers`), subject to
`allow_ui_printers`: by default only while no printer is configured, so that a
fresh install can be set up from the browser. Only `ipp://` and `ipps://` URIs
are accepted there, and at most 8 printers. They are stored in `settings.json`
too. A printer defined in `config.toml` cannot be removed through the API.

If `settings.json` exists but cannot be parsed, PeelPrint leaves it untouched,
carries on with the values from `config.toml`, logs an error, and answers every
attempt to save settings with `500` (code `settings_corrupt`) until the file is
repaired or removed.

### Environment variables

| Variable | Meaning |
|---|---|
| `PEELPRINT_CONFIG` | Path to the config file. |
| `PEELPRINT_DATA` | The data directory. Overrides `data_dir` in the file. Also the first place the config file is looked for. |

### Command line

```
peelprint serve [-c FILE] [-l HOST:PORT] [-d DIR] [-v]
peelprint discover [HOST[:PORT]]
peelprint hash-password
peelprint version
```

- `serve` runs the web server. `-c/--config`, `-l/--listen` and
  `-d/--data-dir` override the file; `-v/--verbose` logs every request.
- `discover` lists the queues on a CUPS server (default `localhost:631`) as
  `[[printer]]` blocks. It sends one `CUPS-Get-Printers` request. It does not
  browse the network (no DNS-SD), so it finds CUPS queues only; for a
  stand-alone IPP printer, write the URI yourself.
- `hash-password` asks for a password twice, or reads one line from standard
  input when that is not a terminal, and prints the hash for `auth`.

## Print format: PDF or PWG raster

PeelPrint always has a finished bitmap at the printer's resolution. The
`format` setting decides how that bitmap is wrapped for the printer, and that
choice affects how faithfully it reaches the print head.

- **`pdf`** sends a one-page PDF whose page is exactly the size of the bitmap
  (`pixels × 72 / dpi` points) with the image covering it, and asks for
  `print-scaling=none`. Every CUPS queue accepts PDF. But CUPS rasterises the
  PDF again before the driver sees it, so the output matches the preview only
  if that step maps the bitmap to the print head 1:1.
- **`pwg-raster`** sends the bitmap itself as PWG raster (PWG 5102.4), 1 bit
  per pixel when the printer supports `black_1` and 8-bit grey otherwise.
  Nothing has to re-render it. Driverless (IPP Everywhere) printers must
  accept it; PDF is optional for them. A printer may accept PWG raster at
  fewer resolutions than it prints at, and PeelPrint refuses a job at a
  resolution the printer does not list.
- **`auto`**, the default, sends PDF when the printer advertises
  `application/pdf` and PWG raster otherwise.

A forced format the printer does not advertise is refused with an error that
lists what the printer does accept. It is never silently switched.

Which of the two is pixel-exact on a given queue has to be measured. PeelPrint
can print a test pattern for this: 1-pixel lines, 1-pixel and 2-pixel
checkerboards and a 1-pixel frame on the outermost pixels of the page.

```sh
curl -X POST -H 'Content-Type: application/json' \
  -d '{"pattern": "pixels", "format": "pdf"}' \
  http://localhost:8080/api/printers/dymo/calibrate

curl -X POST -H 'Content-Type: application/json' \
  -d '{"pattern": "pixels", "format": "pwg-raster"}' \
  http://localhost:8080/api/printers/dymo/calibrate
```

Each label is captioned with its pixel size, resolution and format. Printed
1:1, the fine bands look like an even grey with crisp edges. Moiré or uneven
banding means something rescaled the bitmap on the way. A missing edge of the
frame means the size or position is off. Set `format` to whichever prints
cleanly.

On the reference DYMO queue (CUPS with `printer-driver-dymo`) both formats
print pixel-exact, so `auto` prefers PDF. If another queue does not print the
PDF 1:1, set `format = "pwg-raster"` for that printer.

### Extra driver options

`options` are sent with each job as extra IPP job attributes. The aim is the
effect of `lp -o Name=Value`, for PPD options such as the DYMO driver's
`DymoPrintDensity`. Values may be strings, integers or booleans. Up to 64
options are allowed, and the attributes PeelPrint sets itself (`media`,
`copies` and so on) cannot be overridden.

Whether CUPS applies options sent this way has not yet been confirmed on
hardware. If an option has no effect, set it as a default on the queue
instead:

```sh
lpadmin -p DYMO_LW450T -o DymoPrintDensity=Normal
```

The bitmap is already 1-bit, so choose driver settings that do not halftone it
again.

## Calibration

Label printers feed the short edge first, so the page the printer sees is
usually turned relative to the way you read the label. PeelPrint does not
guess the turn. Each printer has a `feed_rotation` (0, 90, 180 or 270; default
90), which is the clockwise rotation applied to your design to make the page
that is sent.

To find the right value, print the calibration label:

```sh
curl -X POST -H 'Content-Type: application/json' -d '{}' \
  http://localhost:8080/api/printers/dymo/calibrate
```

It prints a large arrow under the words "TOP" and "THIS EDGE OUT FIRST". Hold
the printed label the way you want to design on it and note which way the
arrow points:

| Arrow points | `feed_rotation` |
|---|---|
| up | 0 |
| left | 90 |
| down | 180 |
| right | 270 |

Then store the answer, in `config.toml` or with:

```sh
curl -X PUT -H 'Content-Type: application/json' -d '{"feed_rotation": 90}' \
  http://localhost:8080/api/printers/dymo/settings
```

The calibration request also accepts `media` (a media keyword; default: the
printer's default media), `dpi`, `format` and `copies`.

## Security

PeelPrint is meant for a trusted LAN. Out of the box it has no login, and it
serves plain HTTP only.

**Before exposing it beyond a trusted LAN, put it behind a reverse proxy that
terminates TLS and authenticates users.**

Without authentication, anyone who can reach the port can print, cancel jobs
and change templates and settings. Adding a printer makes the server send IPP
requests to a host and port of the caller's choosing, so by default it is only
possible until the first printer exists (`allow_ui_printers`).

What the server does itself:

- **Optional basic auth** for one user (`auth` in the config; hash made by
  `peelprint hash-password`, PBKDF2-SHA256). Failed attempts are throttled per
  client address. Basic auth sends the password with every request, so use it
  only behind TLS. `/healthz` is exempt so health checks keep working.
- **CSRF defence.** A request that changes anything is refused unless its
  `Origin` header (or `Referer`, when there is no `Origin`) names the same
  host and port as its `Host` header, or matches `trusted_origins`. Requests
  with neither header, such as those from `curl` and scripts, are accepted
  unless the browser-only `Sec-Fetch-Site` header marks them as cross-site.
  `POST` and `PUT` bodies must be `application/json` (image uploads may also
  be raw image bytes), which an HTML form cannot send.
- **Host check (DNS rebinding).** Every request except `/healthz` must carry a
  `Host` header that is an IP address or one of the server's own names (see
  `allowed_hosts`); the port is not compared. Anything else is refused with
  `421` and the code `host_not_allowed`, and the log names the host to add.
  Without this, a web page on another site could point its own domain at
  PeelPrint's address and talk to it as if it were same-origin.
- **Adding printers.** `POST /api/printers` is governed by `allow_ui_printers`
  (`403`, code `printers_locked`, when closed), takes only `ipp://` and
  `ipps://` URIs, and stops at 8 printers. When a printer cannot be reached,
  the API reports only a category (`connection refused`, `timed out`,
  `host not found`, `TLS error`, `connection failed`, `not an IPP printer` or
  `printer returned an IPP error: <status>`). The full error is in the server
  log, which is where to look when a printer will not connect.
- **No shell.** Request handling never starts a subprocess. Printing is done by
  a built-in IPP client.
- **Validated paths.** Template slugs must match `^[a-z0-9][a-z0-9-]{0,63}$`
  and assets are addressed only by SHA-256 hash.
- **Uploads.** Images are identified by their magic bytes (PNG, JPEG, GIF,
  WebP, SVG; 5 MB at most). SVG is never served as `image/svg+xml`; it is
  returned as a download and rasterised by the browser.
- **Headers.** Every response carries
  `Content-Security-Policy: default-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'`
  and `X-Content-Type-Options: nosniff`. Uploaded images are served with a
  stricter policy (`default-src 'none'; sandbox`). Nothing is loaded from a
  CDN.
- **Limits.** Request bodies are capped per endpoint and refused with `413`
  before they are read: 4 MB for print and calibrate, 1 MB for a template,
  7 MB for an image upload (5 MB of image as base64), 64 kB elsewhere. At most
  two requests with a body over 1 MB are handled at a time; others wait a few
  seconds and then get `503` with `Retry-After`. JSON must be strict: `NaN`
  and `Infinity` are refused with `400`. Print and calibration requests are
  rate-limited per client address (`print_rate_limit`), so a stuck script
  cannot empty a roll.
- **Concurrent edits.** `GET` and `PUT /api/templates/{slug}` return an `ETag`.
  A save sent with `If-Match: <etag>` (or `If-None-Match: *` for "create
  only") is refused with `412` if someone else saved first. Saves without
  those headers overwrite, as before.

### Behind a reverse proxy

- Either pass the original `Host` header through to PeelPrint, or list the
  public origin in `trusted_origins`. Otherwise every change is refused with
  `403` and the code `csrf`.
- If the proxy passes the public `Host` through and every request gets `421`,
  that name is not known to PeelPrint: add it to `allowed_hosts` (hosts listed
  in `trusted_origins` are allowed already).
- Bind PeelPrint to loopback (`listen = "127.0.0.1:8080"`) when the proxy is on
  the same host, so the proxy cannot be bypassed.
- PeelPrint sees the proxy's address as the client. It does not read
  `X-Forwarded-For`. The print rate limit and the sign-in throttle therefore
  apply to all users of the proxy together.

## HTTP API in brief

Request and response bodies are JSON. Errors have the form
`{"error": "<message>", "code": "<code>"}` with a matching HTTP status.

| Method | Path | Purpose |
|---|---|---|
| GET | `/healthz` | Liveness: `{"status": "ok", "version": "..."}`. Never requires auth. |
| GET | `/api/printers` | Printers with state, settings and cached capabilities (media list with catalog names, sizes in mm and pixels, margins, resolutions, formats). |
| POST | `/api/printers` | Add a printer: `{uri, name?, id?, tls_verify?}`. |
| DELETE | `/api/printers/{id}` | Remove a printer that was added through the API. |
| POST | `/api/printers/{id}/refresh` | Query the printer's attributes again. |
| GET, PUT | `/api/printers/{id}/settings` | Read or change `feed_rotation`, `format`, `default_media`, `options`, `media_mode`. `PUT` takes any subset; `null` resets a key. |
| POST | `/api/printers/{id}/print` | Print a bitmap. See below. |
| POST | `/api/printers/{id}/calibrate` | Print a server-rendered test label: `{pattern?: "arrow" \| "pixels", media?, dpi?, format?, copies?}`. |
| GET | `/api/printers/{id}/jobs` | Active and recent jobs. `?which=active` for active only, `?limit=N`. |
| DELETE | `/api/printers/{id}/jobs/{job}` | Cancel a job. |
| GET | `/api/templates` | List of `{slug, name, media, updated}`. |
| GET, PUT, DELETE | `/api/templates/{slug}` | Read, save (validated, 1 MB at most) or delete a template. |
| POST | `/api/assets` | Upload an image, as `{"data_b64": "..."}` or as the raw bytes with an image content type. Returns `{hash, ext, mime, size}`. |
| GET | `/api/assets/{hash}` | Download an image. |
| GET | `/api/stock` | The label stock catalog. |
| GET | `/api/history` | Recent prints, newest first. `?limit=N`, `?printer=ID`. |
| GET | `/api/queue` | The shared print queue, oldest first: `{items, count, max_items}`, with an `ETag` (send `If-None-Match` to poll cheaply). |
| POST | `/api/queue` | Add labels: `{items: [{template, slug?, name?, vars?, copies?, n?, source?}]}`. Returns the created items. |
| DELETE | `/api/queue/{id}` | Remove one queued label. |
| DELETE | `/api/queue` | Clear the queue. |

The print request:

```json
{
  "media": "custom_27.86x88.9mm_27.86x88.9mm",
  "width_px": 329,
  "height_px": 1050,
  "encoding": "1bit",
  "bitmap_b64": "...",
  "copies": 1,
  "job_name": "Pantry jar",
  "template": "pantry-jar",
  "vars": { "item": "Flour" }
}
```

- `media` is a keyword from the printer's media list and is required.
- The bitmap must already be in page orientation (rotated by `feed_rotation`)
  and at the printer's resolution. A bitmap whose size does not match the media
  is refused, with a hint if it looks unrotated.
- `encoding` is `"1bit"` (rows packed most significant bit first and padded to
  whole bytes; a set bit is black) or `"gray8"`.
- Optional: `copies`, `job_name`, `dpi` (for printers with more than one
  resolution), `format` (overrides the printer's setting for this job), and
  `template` and `vars`, which are only recorded in the history.
- Optional `queue_id`: the label comes from the print queue. It is refused
  (`404 queue_item_not_found`, nothing printed) when that item is no longer
  queued, and removed from the queue once the printer has accepted the job.
- The response includes the IPP `job_id`, the format that was used and
  `unsupported_attributes`, the job attributes the printer said it ignored.

## Templates

A template is one JSON file. All lengths are millimetres, and the origin is the
top-left corner of the label as you read it.

```json
{
  "peelprint": 1,
  "name": "Pantry jar",
  "media": { "width_mm": 88.9, "height_mm": 28.6, "stock": "dymo-30252" },
  "orientation": "landscape",
  "shape": "rect",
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
      "symbology": "code128", "data": "{{item}}", "show_text": false },
    { "id": "o3", "type": "qr", "x": 70, "y": 10, "w": 16, "h": 16,
      "data": "https://example.com/", "ecc": "M" },
    { "id": "o4", "type": "rect", "x": 1, "y": 1, "w": 86, "h": 26,
      "stroke_mm": 0.4, "fill": false, "radius_mm": 2 },
    { "id": "o5", "type": "line", "x": 3, "y": 16, "x2": 85, "y2": 16, "stroke_mm": 0.3 }
  ]
}
```

- `peelprint` is the format version, currently 1. The server refuses to save a
  template with a newer version than it understands.
- `shape` is `rect`, `rounded` or `ellipse`. `orientation` is `landscape` or
  `portrait`.
- Object types are `text`, `barcode`, `qr`, `image`, `rect`, `line` and
  `ellipse`. Every object needs a unique `id`, `x` and `y`, and `w` and `h`
  (a `line` has `x2` and `y2` instead). `rotate` is 0, 90, 180 or 270.
- Text `fit` is `none`, `shrink` (reduce the size until the text fits its box)
  or `grow` (fill the box). It is applied after variables are filled in, so
  every label in a batch is fitted on its own.
- Text may use only the bundled fonts, so a template looks the same from every
  client: Inter, Atkinson Hyperlegible, Roboto Condensed, JetBrains Mono and
  Archivo Black.
- An `image` refers to an uploaded file by its hash (`"asset": "<sha256>"`),
  with `dither` set to `threshold`, `floyd-steinberg` or `atkinson`.
- Keys the server does not know are kept as they are, never dropped.
- A template's slug, its file name and URL, is 1 to 64 characters of `a-z`,
  `0-9` and `-`, and does not start with `-`.

### Variables

Variables can be used in a text object's `text` and in the `data` of barcodes
and QR codes.

| Write | Prints |
|---|---|
| `{{key}}` | The value of the template variable `key`. |
| `{{today}}` | Today's date, as `2026-12-15`. |
| `{{today:%b %d, %Y}}` | Today's date in a strftime-style format: `Dec 15, 2026`. Month and day names are always English. |
| `{{time}}` | The time, as `14:05`. Takes a format too: `{{time:%H:%M:%S}}`. |
| `{{n}}` | The serial number of the label within a batch, starting at 1. |
| `{{n:04}}` | The serial number padded with zeros to 4 digits: `0007`. |
| `\{{` | A literal `{{`. |

- Variable keys start with a letter or `_`, followed by letters, digits or
  `_`. Spaces inside the braces are ignored.
- Dates and times are those of the browser that prints.
- A variable's `default` may itself use the built-ins, as `date` does above.
- **The backslash is special only directly before `{{`.** Anywhere else it is
  an ordinary character, and a single `{` or `}` needs no escape. To print a
  backslash followed by a variable's value, double it: `\\{{dir}}`.
- A `{{...}}` that is neither a template variable nor a built-in is printed
  exactly as written, and reported as a warning. It never prints blank, so a
  typo such as `{{iten}}` shows up in the preview.

## Print queue

Labels can be collected and printed together later. **Queue** next to Print
adds the open label with its last-used values and the copies; in the print
form, **Add to queue** adds the label, or one label per row of a CSV batch.
The badge next to Queue counts what is waiting; it opens the **Queue** tab of
the Queue, jobs and history panel, which lists every label with a preview, its
values, copies and where it came from, and has Remove, Clear and **Print all**.

- The queue lives on the server (`queue.json` in the data directory) and is
  shared by every browser and by the [MCP server](#mcp-server). The page polls
  it, so labels added elsewhere appear without a reload.
- Each queued label is a snapshot of its template: editing or deleting the
  template afterwards does not change what prints.
- Print all renders every label first, with the same checks as a batch: a
  label that would print wrong (a barcode that cannot encode its data, a
  missing image, a label size the selected printer does not have) blocks the
  run and is named; softer problems ask "Print anyway". Labels are then sent in
  order; each one leaves the queue as soon as the printer accepts it, so a run
  that was stopped, or failed, resumes with what is left.
- The queue holds at most 500 labels. History entries record that a print came
  from the queue.

## MCP server

`mcp/` is an [MCP](https://modelcontextprotocol.io) server that lets an AI
assistant (Claude Desktop, Claude Code, any MCP client) design labels from
scratch, fill in existing templates, see the exact bitmap that would print,
save templates and queue labels. It talks to a running PeelPrint server over
the HTTP API. It is optional: it needs Node.js 22.7 or newer and a few npm
packages, which nobody else has to install; the PeelPrint server itself stays
Python standard library only.

It renders with the web app's own renderer on a native canvas
([@napi-rs/canvas](https://github.com/Brooooooklyn/canvas), prebuilt for macOS,
Linux x64 and arm64), with the bundled fonts. Text can differ from the
browser's rendering by the odd dot; barcodes, shapes and layout are the same
code. The preview it returns is exactly the bitmap it would print.

### Install

From a checkout of this repository (the MCP server uses `peelprint/static/`):

```sh
cd mcp
npm ci
node src/cli.js --help
```

Set `PEELPRINT_STATIC_DIR` if the frontend is somewhere else (for example
inside an installed wheel).

### Tools

| Tool | What it does |
|---|---|
| `get_format_guide` | The template format: units, coordinates, every object type and field, fonts, symbologies, variables, an example. Generated from the code. |
| `list_printers` | Printers, their resolution and label sizes, in design orientation with printable margins. |
| `list_templates`, `get_template` | Saved templates and their variables; `get_template` returns the `etag` needed to update one. |
| `preview_label` | Render a saved or inline template with values: the exact 1-bit bitmap as a PNG (plus an enlarged copy when it is small) and every issue and warning. |
| `save_template` | Create a template, or update one with the etag from `get_template`; a stale etag or an existing slug is refused, never overwritten. Validation errors come back as a list of paths and messages. |
| `queue_labels` | Queue one or many labels (slug or inline template, values, copies). Each is rendered first; labels with hard issues are refused with the reason. |
| `list_queue`, `remove_from_queue` | Look at and tidy the queue. |
| `print_label`, `print_queue` | Only with printing enabled: print now, with the same checks as the web app. `print_queue` resumes with what is left after a failure. |

There is no tool to delete templates or change printer settings.

### Settings

| Flag | Environment | Default | |
|---|---|---|---|
| `--url` | `PEELPRINT_URL` | `http://127.0.0.1:8080` | The PeelPrint server. Its host name must be one PeelPrint accepts (`localhost`, an IP address, its own name, or one in `allowed_hosts`). |
| | `PEELPRINT_USER`, `PEELPRINT_PASSWORD` | | PeelPrint's basic-auth credentials, if it has `auth` set. |
| `--allow-print` | `PEELPRINT_MCP_ALLOW_PRINT=1` | off | Register `print_label` and `print_queue`. Without it the assistant can only queue labels, and a person prints them. |
| `--http` | `PEELPRINT_MCP_TRANSPORT=http` | stdio | Serve Streamable HTTP instead of stdio. |
| `--host`, `--port` | `PEELPRINT_MCP_HOST`, `PEELPRINT_MCP_PORT` | `127.0.0.1`, `8765` | Where the HTTP transport listens; the endpoint is `/mcp`. |
| `--allowed-hosts` | `PEELPRINT_MCP_ALLOWED_HOSTS` | | Comma-separated host names the HTTP transport answers to besides localhost (DNS-rebinding defence). |
| | `PEELPRINT_MCP_TOKEN` | | Require `Authorization: Bearer <token>` on the HTTP transport. |

The MCP server sends requests the way a script does (JSON, no `Origin`), which
PeelPrint's CSRF check accepts.

### Claude Desktop and Claude Code (stdio)

Claude Desktop, in `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "peelprint": {
      "command": "node",
      "args": ["/path/to/peelprint/mcp/src/cli.js"],
      "env": { "PEELPRINT_URL": "http://labels.example.lan:8080" }
    }
  }
}
```

Claude Code:

```sh
claude mcp add peelprint --env PEELPRINT_URL=http://labels.example.lan:8080 \
  -- node /path/to/peelprint/mcp/src/cli.js
```

Add `"PEELPRINT_MCP_ALLOW_PRINT": "1"` (or `--allow-print`) to let the
assistant print as well as queue.

### Streamable HTTP, next to the PeelPrint server

```sh
PEELPRINT_URL=http://127.0.0.1:8080 PEELPRINT_MCP_TOKEN=$(openssl rand -hex 16) \
  node mcp/src/cli.js --http --port 8765
claude mcp add --transport http peelprint http://127.0.0.1:8765/mcp \
  --header "Authorization: Bearer <token>"
```

### Security

- **Anyone who can reach the MCP HTTP endpoint can do whatever it allows**:
  read templates, save templates, queue labels and, with `--allow-print`, print
  them. It listens on `127.0.0.1` by default. To serve other machines, bind it
  to a trusted interface and set `PEELPRINT_MCP_TOKEN`, or put it behind a
  reverse proxy with authentication, and list its public name in
  `--allowed-hosts`. Requests whose `Origin` is another site are refused.
- The stdio transport is only reachable by the program that started it.
- Leave printing off unless you want an assistant to use the printer
  unattended; queued labels wait for a person to press Print all.
- The MCP server has the same access to PeelPrint as any other API client; if
  PeelPrint uses basic auth, the credentials live in the MCP server's
  environment.

## Label stock

Printers report media as bare dimensions. `peelprint/data/stock.json` maps
those dimensions back to product names, matching within 0.5 mm. It currently
lists common DYMO LabelWriter and Brother DK die-cut labels and generic
direct-thermal sizes. A size with no match is shown by its dimensions and
works just the same. Being in the catalog says nothing about whether a printer
has been tested.

Additions are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md).

## Troubleshooting

- **A printer shows as `offline`.** `GET /api/printers` gives the reason in
  `error`. Check that the URI is reachable from where PeelPrint runs and that
  CUPS shares the queue with other hosts
  (`cupsctl --share-printers --remote-any` on the CUPS host).
- **The printer answers `400 bad request`.** CUPS rejects requests whose host
  name it does not recognise. Use the CUPS host's IP address in the URI, or add
  the name you use as a `ServerAlias` in `cupsd.conf` on the CUPS host.
- **`403` with code `csrf`.** The browser's origin does not match the `Host`
  header PeelPrint received. See [Behind a reverse proxy](#behind-a-reverse-proxy).
- **The label prints sideways or upside down.** Run the
  [calibration](#calibration).
- **`bitmap_size_mismatch`.** The bitmap was rendered for a different media
  size or resolution, or was not rotated into page orientation.
- **The label prints at the wrong size or scaled.** Print the pixel pattern in
  both formats, then try `media_mode = "media-col"`.

## Development

The MCP server's tests start a PeelPrint server and the fake printer
themselves: `cd mcp && npm ci && npm test`.

See [CONTRIBUTING.md](CONTRIBUTING.md) for the development setup, the fake IPP
printer and the hardware test checklist. [DESIGN.md](DESIGN.md) is the design
document; where it and the code disagree, the code and this README describe
what actually happens.

## Licence

PeelPrint is released under the [MIT licence](LICENSE).

It bundles bwip-js (MIT) and five font families under the SIL Open Font
License 1.1. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
