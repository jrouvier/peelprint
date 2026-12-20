# Templates

A label design is saved as a template and reused: open it, fill in its
variables, print. Templates are normally made in the editor; this page
describes the file behind one, for editing by hand or generating from a
script.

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
- A label for a [continuous roll](printers.md#tape-and-continuous-rolls) has
  `"continuous": { "along": "width", "length": "auto" }` in `media`. `along`
  is the side of the design that runs along the roll, `width` or `height`;
  the other side is the roll's width. `length` is `auto` (as long as the
  objects need; the stored size along the roll is then only the length at the
  last save) or `fixed` (the stored size).
- Object types are `text`, `barcode`, `qr`, `image`, `icon`, `rect`, `line`
  and `ellipse`. Every object needs a unique `id`, `x` and `y`, and `w` and `h`
  (a `line` has `x2` and `y2` instead). `rotate` is 0, 90, 180 or 270.
- Text `fit` is `none`, `shrink` (reduce the size until the text fits its box)
  or `grow` (fill the box). It is applied after variables are filled in, so
  every label in a batch is fitted on its own.
- `padding_mm` on a `text`, `barcode`, `qr`, `image` or `icon` keeps that
  much room free inside the box on every side: the content is laid out in
  what is left. It is 0 when absent.
  - With `invert` the black box keeps its full size, so
    `"invert": true, "padding_mm": 1` gives white text that stops 1 mm short
    of the edges of its black box.
  - A `barcode` or `qr` with padding has a white box, which is its quiet
    zone: the clear space a scanner needs around the code (four modules all
    round for a QR code). The white covers whatever lies beneath the box.
- Text uses fonts served by PeelPrint, never the client's system fonts, so a
  template looks the same from every client. Eleven families come with it
  (Inter, Atkinson Hyperlegible, Roboto Condensed, Barlow Condensed, JetBrains
  Mono, IBM Plex Sans and Mono, Liberation Sans, B612, B612 Mono and Archivo
  Black). To add your own, put them in the `fonts/` folder of the data
  directory: see [Fonts](fonts.md).
- An `image` refers to an uploaded file by its hash (`"asset": "<sha256>"`),
  with `dither` set to `threshold`, `floyd-steinberg` or `atkinson`.
- An `icon` holds the outline it draws as SVG path data on a 24 × 24 grid
  (`"path": "M13 14H11V9H13..."`), filled black, and the name it came from
  (`"icon": "mdi:alert"`). `invert` draws it white on a black box. See
  [Icons](icons.md).
- Keys the server does not know are kept as they are, never dropped, but the
  editor opens such a template read-only.
- `app` is the place for a program's own data: settings it needs when it
  updates the template, or its own identifier for it. Give it one key per
  program, `"app": { "myapp": { "id": "shelf-b7" } }`. PeelPrint keeps what
  is inside as it is and never reads it, and the template stays editable.
  Duplicating a template copies `app` too.
- A template's slug, its file name and URL, is 1 to 64 characters of `a-z`,
  `0-9` and `-`, and does not start with `-`.

## Variables

Variables can be used in a text object's `text`, in the `data` of barcodes
and QR codes, and as the name of an icon (`"icon": "{{symbol}}"`), which is
then chosen for each label: see [Icons](icons.md#an-icon-chosen-when-printing).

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
- **Line breaks in a value.** The two characters `\n` in a value or a default
  start a new line, so an address fits in one field or one spreadsheet cell:
  `12 High St\nLeeds\nLS1 1AA`. Write `\\n` for a real backslash followed by
  n. No other backslash is special in a value (`C:\temp` is left alone), and
  this applies to values only, not to the text typed on the label itself.
- **The backslash is special only directly before `{{`.** Anywhere else it is
  an ordinary character, and a single `{` or `}` needs no escape. To print a
  backslash followed by a variable's value, double it: `\\{{dir}}`.
- A `{{...}}` that is neither a template variable nor a built-in is printed
  exactly as written, and reported as a warning. It never prints blank, so a
  typo such as `{{iten}}` shows up in the preview.
