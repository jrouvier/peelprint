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
batch (press **Print** on a label that has variables, then the **Batch** tab:
see [Printing](docs/printing.md#a-batch-from-a-spreadsheet)). The printer in these screenshots is the fake IPP printer from the test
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
  [Extra driver options](docs/printers.md#extra-driver-options)) reach the CUPS driver.
  Anything that offers an IPP endpoint and accepts PDF or PWG raster should
  work in principle, but that is a design intention, not a tested claim.

## What it is

- **A browser-based label designer.** Text, barcodes (via bwip-js), QR codes,
  images, icons, boxes, lines and ellipses, laid out in millimetres.
- **About 7,200 icons built in.** The [Material Design Icons](docs/icons.md)
  library, searchable in the editor: warning signs, arrows, food, tools,
  devices and more, drawn as crisp 1-bit shapes at any size.
- **What you see is what prints.** The browser renders the label to a 1-bit
  bitmap at the printer's resolution. That bitmap is the preview, and it is the
  bitmap that is sent to the printer.
- **A small server.** One Python 3.11+ process that uses the standard library
  only: no runtime dependencies, no database, no build step for the frontend.
- **Printer-agnostic.** It talks IPP to a CUPS queue (local or remote) or to
  an IPP printer directly, and reads media sizes and resolution from the
  printer. A bundled catalog turns bare sizes into names such as
  "DYMO 30252 Address 1-1/8″ × 3-1/2″".
- **Reusable templates.** A label is saved as a template with `{{name}}`
  placeholders and a built-in date, time and serial counter. See
  [Templates](docs/templates.md).
- **Batches from a spreadsheet.** Paste rows or upload a CSV file and print
  one label per row. See [Printing](docs/printing.md).
- **Fonts that travel with the label.** Eleven bundled families, served by
  PeelPrint itself so a label looks the same from every client, and a folder
  for [your own fonts](docs/fonts.md).
- **A shared print queue.** Collect labels from any browser and print them
  together later. See [Print queue](docs/print-queue.md).
- **An optional MCP server**, so an AI assistant can design, preview and queue
  labels. See [MCP server](docs/mcp.md).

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
means a CUPS queue on Linux or a Mac
([where the printer can be plugged in](docs/install.md#where-the-printer-can-be-plugged-in),
including what to do on Windows). PeelPrint is not published to PyPI yet, so install it from
a checkout or a git URL:

```sh
git clone <repository URL> peelprint
pipx install ./peelprint
```

Find your printer. `discover` asks the CUPS server on `localhost:631` (or the
host you name) and prints one `[[printer]]` block per queue:

```sh
peelprint discover
```

Paste the block into `~/.local/share/peelprint/config.toml`:

```toml
[[printer]]
id = "dymo"
name = "DYMO LabelWriter 450 Turbo"
uri = "ipp://localhost:631/printers/DYMO_LW450T"
```

Start the server and open `http://localhost:8080/`:

```sh
peelprint serve
```

Then [calibrate the feed direction](docs/printers.md#calibration), so labels
come out the right way up.

[Installing PeelPrint](docs/install.md) has the details, and recipes for
Docker, a Proxmox LXC with a USB printer, and a Raspberry Pi.

PeelPrint is meant for a trusted LAN: out of the box it has no login and
serves plain HTTP. Read [Security](docs/security.md) before exposing it any
further.

## Documentation

| Document | What it covers |
|---|---|
| [Installing](docs/install.md) | pipx, Docker, Proxmox LXC, Raspberry Pi. |
| [Configuration](docs/configuration.md) | The config file, the data directory, every setting, environment variables and the command line. |
| [Printer setup](docs/printers.md) | Calibrating the feed direction, PDF or PWG raster, driver options, the label stock catalog. |
| [Printer compatibility](docs/compatibility.md) | What has been tested, what should work, and how to report a printer. |
| [Printing](docs/printing.md) | Printing one label, filling in variables, and batches from a spreadsheet or CSV file. |
| [Templates](docs/templates.md) | The template file format and variables. |
| [Fonts](docs/fonts.md) | The bundled fonts and how to add your own. |
| [Icons](docs/icons.md) | The icon library, how icons print, and custom outlines. |
| [Print queue](docs/print-queue.md) | Collecting labels and printing them together. |
| [MCP server](docs/mcp.md) | Letting an AI assistant design, preview and queue labels. |
| [HTTP API](docs/api.md) | The endpoints and the print request. |
| [Security](docs/security.md) | What the server defends against, and running behind a reverse proxy. |
| [Troubleshooting](docs/troubleshooting.md) | Offline printers, sideways labels, wrong sizes, `403` and `421` answers. |
| [Questions and answers](docs/faq.md) | Other printers, phones, the internet, and what PeelPrint will not do. |

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md) for the development setup, the fake IPP
printer and the hardware test checklist. [DESIGN.md](DESIGN.md) is the design
document; where it and the code disagree, the code and the documents above
describe what actually happens.

## Licence

PeelPrint is released under the [MIT licence](LICENSE).

It bundles bwip-js (MIT), eleven font families under the SIL Open Font
License 1.1 and the Material Design Icons (Apache 2.0). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
