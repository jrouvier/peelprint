# Printer setup

How to make a printer print the label the right way up, at the right size
and pixel for pixel: the feed direction, the print format, driver options, the
lead-in page for tape printers and the label stock catalog.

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

## Your label sizes

A printer lists every size its driver knows, often dozens, while you probably
have two or three rolls. The label size list in the top bar therefore leads
with:

- **Your labels:** the sizes you starred. Point at a size and press the star
  at the end of its row. Stars are stored on the server, per printer
  (`favorite_media`, see [Configuration](configuration.md#printer-keys)), so
  every browser shows the same list.
- **Recently printed:** the last five sizes actually printed on this printer.

Every other size is still there below, and the search box finds any of them by
product number or dimensions.

## Tape and continuous rolls

A printer that cuts labels to length, such as a tape label maker, lists each
roll as one very long "size": a 12 mm tape shows up as 12.1 × 1411.1 mm, the
whole roll. PeelPrint recognises these when the printer also reports the range
of lengths it can cut, and shows them as **12.1 mm continuous**. It never
prints a label the length of the roll.

On a continuous size, the Label panel has a **Length** setting:

- **Automatic** makes the label as long as its objects need. It ends as far
  after the last object as the first object is from the start, so the objects
  sit in the middle. An empty label is 40 mm long so there is room to work.
- **Fixed** keeps the length you type, whatever is on the label.

**Orientation** says which way the design runs: along the roll (the usual
tape label, text running down the tape) or across it.

The length follows the objects' frames, not the ink inside them: a wide text
box makes a long label even if its text is short. Size the box to the text.
Every label of a batch has the same length.

Calibration and test prints on a continuous size are 40 mm long. A very long
size that the printer does not report a length range for cannot be cut short,
so PeelPrint refuses to print a test label on it; choose a shorter size.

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

On a Mac, keep `auto` or `pdf`. PDF prints pixel-exact there with the same
printer and DYMO's macOS driver. macOS lists PWG raster for every queue, but
with the DYMO driver the job was accepted and then failed inside macOS's own
conversion, before anything reached the printer. It shows as stopped under
**Jobs**.

### Extra driver options

`options` are sent with each job as extra IPP job attributes. The aim is the
effect of `lp -o Name=Value`, for PPD options such as the DYMO driver's
`DymoPrintDensity`. Values may be strings, integers or booleans. Up to 64
options are allowed, and the attributes PeelPrint sets itself (`media`,
`copies` and so on) cannot be overridden.

For a CUPS queue (a URI ending in `/printers/QUEUE`), PeelPrint reads the
queue's own options from its PPD, which CUPS serves at
`/printers/QUEUE.ppd`. The same list is shown by `lpoptions -p QUEUE -l`.
**Printer settings → Driver options** offers each one as a choice, next to
"Queue default", which leaves the queue's own setting alone. A choice made
there is stored in `options`. The label size and resolution are left out,
because PeelPrint sets them itself. Options the PPD does not list can still be
added as `Name = Value` rows below the choices. A printer without a PPD
(driverless IPP Everywhere) shows only the rows.

On a DYMO LabelManager queue, this is where to turn chain marks
(`DymoCutOptions`: Cut or ChainMarks), continuous paper
(`DymoContinuousPaper`) and a chain mark after the last label
(`DymoPrintChainMarksAtDocEnd`) on or off.

Whether CUPS applies options sent this way has not yet been confirmed on
hardware. If an option has no effect, set it as a default on the queue
instead:

```sh
lpadmin -p DYMO_LW450T -o DymoPrintDensity=Normal
```

The bitmap is already 1-bit, so choose driver settings that do not halftone it
again.

## Lead-in page

Some tape printers feed blank tape before the first label of every job, so the
tape doesn't jam. The DYMO LabelManager 420P feeds about 7 mm. With chain marks
on, the driver marks the tape between the labels of a job, but not between that
blank start and the first label.

Turn on **Printer settings → Lead-in page** (`lead_in_page = true`) and every
job starts with a blank label of the same size. Its chain mark shows where
your first label starts, so the blank start can be cut off cleanly. On the
420P with continuous paper on, the blank label takes no tape at all: the job
comes out as the blank start, a chain mark, then your first label. A single
label printed in
several copies is sent as that many pages after the blank one, so the blank
label prints once per job.

Leave it off on die-cut labels, such as a LabelWriter's: there the blank page
uses up a whole label.

With continuous paper on, the 420P ends each label right after its last
printed dot, whatever the label size, but it keeps blank tape before the first
one. Place the content against the edge that comes out first, or the label
starts with an empty stretch.

## Label stock

Printers report media as bare dimensions. `peelprint/data/stock.json` maps
those dimensions back to product names, matching within 0.5 mm. It currently
lists common DYMO LabelWriter and Brother DK die-cut labels and generic
direct-thermal sizes. A size with no match is shown by its dimensions and
works just the same. Being in the catalog says nothing about whether a printer
has been tested.

Additions are welcome; see [CONTRIBUTING.md](../CONTRIBUTING.md).
