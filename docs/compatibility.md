# Printer compatibility

PeelPrint has been developed and checked against one printer so far. This page
says exactly what has been tested, what ought to work, what will not, and how
to find out where your printer stands.

## Tested

| Printer | How it is connected | Result |
|---|---|---|
| DYMO LabelWriter 450 Turbo | A CUPS queue with `printer-driver-dymo`, 300 dpi | Works. Labels come out at the right size and the right way up. PDF and PWG raster both print pixel for pixel. The margins the printer reports are accurate to within 2 pixels (0.17 mm). `feed_rotation` is 270. |
| DYMO LabelWriter 450 Turbo | USB on a Mac, with DYMO's macOS driver (macOS prints through CUPS), 300 dpi | Works as far as it was checked: the printer is found, its label sizes are listed with names, and the calibration label prints. PDF prints pixel for pixel. `feed_rotation` is 270, as on Linux. Use PDF: a PWG raster job is accepted and then fails inside macOS, and nothing prints. |
| DYMO LabelManager 420P (D1 tape) | A CUPS queue with `printer-driver-dymo` and the **LabelManager 450** PPD (there is none for the 420P), 180 dpi | Works on 12 mm tape: pixel for pixel, centred on the tape, labels cut to length (see [Tape and continuous rolls](printers.md#tape-and-continuous-rolls)). `feed_rotation` is 90. Do not use the LabelManager 400 or PnP PPD: they print a narrower band 2.7 mm off the middle of the tape. Turn on the [lead-in page](printers.md#lead-in-page) for a chain mark before the first label. |

The editor is developed and tested in Chromium (Chrome, Edge and other
browsers built on it). Safari and Firefox have not been tested yet.

## Should work

Any printer that offers an IPP endpoint and accepts PDF or PWG raster. In
practice that means:

- **A printer on a CUPS queue**, with whatever driver CUPS needs for it. CUPS
  accepts PDF for every queue, so PeelPrint can always send something.
- **A driverless (IPP Everywhere) printer**, reached directly. These must
  accept PWG raster.

This is what the design intends, not something that has been checked on
hardware. The label stock catalog lists DYMO LabelWriter and Brother DK labels
and some generic direct-thermal sizes so that sizes have names; being in the
catalog says nothing about whether a printer has been tested.

## Will not work

- A printer that is only reachable over raw USB or only speaks a vendor
  protocol, with no CUPS queue in front of it. CUPS or IPP is the only way in.
- Sheets of labels on A4 or Letter paper. PeelPrint designs one label at a
  time for roll-fed printers.

## Check your printer

Three steps, and the first two need only one label each:

1. Run `peelprint discover` and add the printer
   ([Installing](install.md)). If it shows as offline, see
   [Troubleshooting](troubleshooting.md).
2. Print the calibration label and set the feed direction
   ([Calibration](printers.md#calibration)). The label must be the right size,
   with nothing clipped.
3. Print the pixel pattern as PDF and as PWG raster
   ([Print format](printers.md#print-format-pdf-or-pwg-raster)) and keep
   whichever comes out as an even grey with crisp edges.

## Report a printer

Whether it worked or not, a report helps the next person with the same
printer. Open an issue on GitHub and say:

- the printer model and the label stock in it;
- how it is connected: the CUPS version and driver, or "driverless";
- the `format` and `feed_rotation` that worked, if any did;
- what the calibration label and the pixel pattern looked like. A phone photo
  in macro mode is ideal.

The full hardware checklist used before a release is in
[CONTRIBUTING.md](../CONTRIBUTING.md).
