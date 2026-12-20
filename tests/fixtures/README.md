# IPP fixtures

Printer attributes served by the fake IPP printer (`tests/fakeipp.py`).

| File | Origin |
|---|---|
| `cups-dymo-lw450t.ipp` | **Captured from real hardware.** The binary Get-Printer-Attributes response (`requested-attributes = all, media-col-database`) of a CUPS queue for a DYMO LabelWriter 450 Turbo (`printer-driver-dymo`, `lw450t.ppd`). Two same-length byte substitutions were made before committing: the print server's host name became `labels.example.lan` and the `printer-uuid` was zeroed. Everything else is byte-for-byte what CUPS sent. |
| `cups-tape.json` | **Hand-written, not captured.** A 180 dpi tape label maker behind a CUPS queue: fixed lengths, each tape width's roll at its nominal full length, and a custom size range, with the sizes and margins a DYMO LabelManager queue advertises. For continuous media (DESIGN.md D14). |
| `cups-dymo.ppd` | **Hand-written, not captured.** The shape of a CUPS DYMO queue's PPD, served by the fake printer, for the driver options (DESIGN.md D13). |
| `ipp-everywhere-label.json` | **Hand-written, not captured.** A plausible 203 dpi IPP Everywhere label printer that accepts PWG raster (`sgray_8` only) and no PDF. It exists to exercise the code paths the CUPS queue does not; do not treat its values as facts about any real product. |

The fake printer replaces the attributes that depend on where it is running
(`printer-uri-supported`, `printer-state`, `queued-job-count` and similar).

## JSON fixture format

`attributes` is a list of `[name, syntax, [values...]]`. Syntaxes: `integer`,
`boolean`, `enum`, `keyword`, `name`, `text`, `uri`, `charset`, `language`,
`mime`, `resolution` (values are `[x, y, units]`, units 3 = dpi), `range`
(values are `[lower, upper]`), `no-value`, and `collection`, whose values are
objects mapping member names to `[syntax, [values...]]`.
