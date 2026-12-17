# Questions and answers

Short answers to what people ask before they install PeelPrint, with links to
the page that has the detail.

## Will it work with my printer?

If CUPS can print to it, or it speaks IPP itself, it should. Only one printer
has been tested so far, a DYMO LabelWriter 450 Turbo.
[Printer compatibility](compatibility.md) lists what is known and shows how to
check yours with two test labels.

## Why does it need CUPS or IPP? Can it talk to the printer directly?

PeelPrint draws the label and leaves driving the print head to software that
already does it well. CUPS has drivers for most label printers, and newer
printers accept IPP without a driver. Talking to printers over raw USB or in a
vendor's own protocol is not planned for version 1.

## Does it work on a Mac or on Windows?

Any computer with a browser can design and print. What matters is the machine
the printer is attached to: Linux and Mac both print through CUPS, Windows
does not. [Where the printer can be plugged in](install.md#where-the-printer-can-be-plugged-in)
has the details and what to do on Windows.

## Can I print sheets of labels on A4 or Letter paper?

No. PeelPrint designs one label at a time for roll-fed printers. Desktop label
programs with sheet templates are the right tool for that.

## Does anything leave my network?

No. The server makes no outgoing connections except to the printers you
configure. The page loads its fonts, icons and barcode library from the
PeelPrint server itself, never from a CDN, and there are no accounts and no
telemetry.

## Can I use it from a phone or a tablet?

Yes, in its browser; there is no native app, and none is planned. The editor
is laid out for a screen about 1024 pixels wide, so designing a label from
scratch wants a laptop or a tablet. On a phone it is cramped but usable, and
printing another label from a template you already have works fine. It is
developed and tested in Chromium; Safari and Firefox have not been tested yet,
on any device.

## Can several people use it at once?

Yes. Templates, the [print queue](print-queue.md) and your starred label sizes
live on the server, so every browser sees the same ones. There are no user
accounts: everyone who can reach PeelPrint can do everything. If two people
save the same template, the second save is refused instead of silently
overwriting the first.

## Can I put it on the internet?

Not as it comes. It has no login and serves plain HTTP, because it is meant
for a network you trust. To reach it from outside, put it behind a reverse
proxy that adds TLS and authentication. [Security](security.md) explains what
the server does and does not defend against.

## Can a script print a label?

Partly. Everything the editor does goes through the [HTTP API](api.md), and a
script can use it to manage templates, the queue and printers. But labels are
drawn in the browser, so a script cannot yet say "print this template with
these values"; it can only submit a bitmap it has drawn itself. The
[MCP server](mcp.md) fills that gap for AI assistants: it has its own copy of
the renderer.

## Can an AI assistant print without asking me?

Only if you allow it. By default the [MCP server](mcp.md) lets an assistant
design, preview and queue labels, and a person presses **Print all**. Start it
with `--allow-print` to let the assistant print as well.

## Which barcodes can it make?

Code 128, Code 39, EAN, UPC, ITF, Data Matrix, QR and others, drawn by the
bwip-js library at a whole number of printer dots per bar. The editor warns
when a code is too small to scan or its data does not fit the symbology.

## Can I use my own fonts and pictures?

Yes. Drop font files into the `fonts/` folder of the data directory
([Fonts](fonts.md)), and add PNG, JPEG, GIF, WebP or SVG images in the editor.
Pictures are converted to pure black and white, with a choice of dithering.
There are also about 7,200 [icons](icons.md) built in.

## Where is my data, and how do I back it up?

In one data directory: templates as JSON files, uploaded images, the queue,
the print history and settings. Copy the directory to back it up.
[Configuration](configuration.md) says where it is.

## What does it cost?

Nothing. PeelPrint is free software under the MIT licence.
