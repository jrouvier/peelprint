# Icons

PeelPrint comes with the [Material Design Icons](https://pictogrammers.com/library/mdi/)
library by Pictogrammers: about 7,200 pictograms, from warning signs and
arrows to food, tools, weather, transport and network gear. They suit a
thermal printer well. Each icon is a single solid shape, so it prints as crisp
black and white at any size, with no dithering.

## Adding an icon to a label

1. Press **Icon** in the Insert list, or the `C` key.
2. Type what you are looking for. Every word has to match the icon's name, one
   of its other names, or its category: `warning`, `arrow left`, `recycle`.
   The category list narrows the results the same way.
3. Click an icon, or press Enter to take the first result.

The icon lands in the middle of the label. Drag, resize and rotate it like any
other object. In the panel on the right, **Change…** swaps it for another icon
and keeps its place and size, and **White on black** inverts it. **Padding**
keeps the icon that far from the edges of its box, which is what gives a
white icon a black border around it.

An icon keeps its square shape. In a box that is not square it is drawn as
large as fits, in the middle.

## An icon chosen when printing

An icon can be a variable, like a piece of text: the template fixes where it
goes and how big it is, and each label names the icon to draw. A hazard label
can then carry a different symbol for each product, including in a
[batch](printing.md#a-batch-from-a-spreadsheet).

1. Select the icon. Under **Which icon** in the right-hand panel choose
   **Chosen when printing (new variable)…**, or an existing variable.
   A new variable is called `icon`, and the icon you had becomes its default,
   so the label looks the same until you give another value. Rename it under
   **Variables** like any other variable.
2. Press **Print**. The print form has a field for the variable with a
   **Choose…** button that opens the icon chooser. You can also type a name.

A value is the icon's name as the chooser shows it when you point at an icon:
`mdi:alert`, or just `alert`. Capitals, spaces and underscores are forgiven,
so `Arrow Left` finds `arrow-left`. In a CSV batch, put the names in the
column for that variable:

```csv
item,icon
Bleach,alert
Petrol,fire
Water,
```

- **An empty value draws no icon.** That row simply has none.
- **A name that is not in the library stops the print**, and the row is named,
  so a typo never comes out as a blank space.
- To go back to one fixed icon, choose **Always this icon** and pick it.

Such an icon is looked up in the library of the PeelPrint server that prints
it, so a name must exist there. A fixed icon does not depend on that: its
outline is stored in the template.

## Choosing icons that print well

- Many icons come in several versions: the plain name is solid, `-outline` is
  drawn in thin lines, and `-circle`, `-box` and `-off` are what they say.
- **Small icons want the solid version.** The thin lines of an outline icon
  are one twelfth of the icon's width: about 0.4 mm on a 5 mm icon, which is
  5 dots at 300 dpi and prints fine, but only 1 dot on a 1 mm icon.
- PeelPrint warns when an icon is under 18 dots across (1.5 mm at 300 dpi,
  2.3 mm at 203 dpi), where fine lines start to break up. Turn on **Exact
  preview** to see the dots that will print.

## Brand logos

The library used to include company logos. Its maintainers have marked them as
deprecated and are removing them, and logos are trademarks whatever the
licence of the drawing. PeelPrint leaves them out. To put a logo you may use
on a label, add it as an [image](templates.md).

## How a template stores an icon

A template keeps the icon's outline itself, not just its name:

```json
{ "id": "o3", "type": "icon", "x": 60, "y": 2, "w": 8, "h": 8,
  "icon": "mdi:alert",
  "path": "M13 14H11V9H13M13 18H11V16H13M1 21H23L12 2L1 21Z" }
```

- `path` is what is drawn: SVG path data on a 24 × 24 grid, filled black.
- `icon` records where it came from. It is only a label.
- `invert` (optional) draws the icon white on a black box, and `rotate` turns
  it by 0, 90, 180 or 270 degrees.
- `padding_mm` (optional, 0 when absent) is room kept free inside the box on
  every side; the icon is drawn in what is left.
- An icon chosen when printing has a variable as its name and no `path`:
  `"icon": "{{symbol}}"`.

Because the outline travels with the template, a label looks the same on
another PeelPrint server, and keeps looking the same after the icon library is
updated, even if the icon was renamed or removed upstream.

## Your own outlines

`path` accepts any SVG path data, so a hand-edited template can carry a shape
that is not in the library. Take the `d` attribute of a single `<path>` drawn
on a `0 0 24 24` viewBox and leave `icon` out. The editor then shows the
object as "Custom outline". For artwork with several paths, strokes or
another viewBox, use an image instead.

A path may be at most 20,000 characters. PeelPrint refuses a template whose
`path` is not path data and says where it stops making sense.

## With the MCP server

An assistant finds icons with the `search_icons` tool and writes only the
name (`"icon": "mdi:alert"`); the [MCP server](mcp.md) fills in the outline
before it previews, saves or queues the label. It can also make the icon a
variable (`"icon": "{{symbol}}"`) and give a name for each label it queues.

## Licence

Material Design Icons are distributed under the Pictogrammers Free License,
with the icons under Apache 2.0. The licence text ships with PeelPrint in
`peelprint/static/vendor/mdi/LICENSE`; see
[THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).
