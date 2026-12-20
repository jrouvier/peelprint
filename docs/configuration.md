# Configuration

Configuration is one TOML file. PeelPrint reads it and never writes it.
Settings changed through the UI or API are stored separately in
`settings.json` in the data directory.

## Where the config file is found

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

## Where the data directory is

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
| `queue.json` | The [print queue](print-queue.md) |
| `fonts/` | [Fonts you add](fonts.md), one folder per family |

There is no database. Back up the directory to back up everything.

## Example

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

## Top-level keys

| Key | Default | Meaning |
|---|---|---|
| `listen` | `"0.0.0.0:8080"` | `host:port` to bind. Write IPv6 hosts in brackets: `"[::]:8080"`. |
| `data_dir` | see above | The data directory. |
| `fonts_dir` | `fonts/` in the data directory | Fonts added on this server, one folder per family. See [Fonts](fonts.md). |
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

## `[[printer]]` keys

| Key | Default | Meaning |
|---|---|---|
| `id` | required | Short name used in URLs: 1 to 64 characters of `a-z`, `0-9`, `-` or `_`, starting with a letter or digit. |
| `uri` | required | `ipp://`, `ipps://`, `http://` or `https://` URI of the queue or printer. `ipp` and `ipps` default to port 631. URIs with embedded credentials are refused. |
| `name` | the `id` | Display name. |
| `tls_verify` | `true` | Set to `false` to accept a self-signed certificate on an `ipps://` or `https://` printer. |
| `feed_rotation` | `90` | `0`, `90`, `180` or `270`. See [Calibration](printers.md#calibration). |
| `format` | `"auto"` | `"auto"`, `"pdf"` or `"pwg-raster"`. See [Print format](printers.md#print-format-pdf-or-pwg-raster). |
| `default_media` | the printer's own default | A media keyword the printer advertises, or a stock id from the catalog such as `"dymo-30252"`. |
| `options` | `{}` | Extra job options. See [Extra driver options](printers.md#extra-driver-options). |
| `media_mode` | `"keyword"` | `"keyword"` sends the size as the IPP `media` keyword. `"media-col"` sends it as a `media-col` collection with the size in hundredths of a millimetre. Try `"media-col"` if a label prints at the wrong size. |
| `favorite_media` | `[]` | The label sizes you have for this printer, as media keywords or stock ids: `["dymo-30252", "dymo-30336"]`. They lead the label size list in the editor. The star next to a size in that list changes this setting. |
| `lead_in_page` | `false` | Start every job with a blank label, for tape printers that feed blank tape before the first label. See [Lead-in page](printers.md#lead-in-page). |

`feed_rotation`, `format`, `default_media`, `options`, `media_mode`,
`favorite_media` and `lead_in_page` can also be changed at run time (`PUT /api/printers/{id}/settings`). Those changes are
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

## Environment variables

| Variable | Meaning |
|---|---|
| `PEELPRINT_CONFIG` | Path to the config file. |
| `PEELPRINT_DATA` | The data directory. Overrides `data_dir` in the file. Also the first place the config file is looked for. |

## Command line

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
