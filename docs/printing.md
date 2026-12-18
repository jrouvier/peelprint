# Printing

**Print** in the top bar (or Ctrl/⌘ P) prints the open label on the selected
printer. What happens next depends on the label:

- **No variables:** it prints straight away, as many copies as the box next
  to the Print button says.
- **Variables, or the serial number `{{n}}`:** a print form opens first. This
  form is also where batch printing lives.

A variable is a `{{name}}` placeholder in a text, barcode or QR code. Add one
under **Variables** in the right-hand panel when nothing is selected; see
[Templates](templates.md#variables).

## One label

The **One label** tab of the print form has a field for each variable, filled
with its default or the value you used last time. Type `\n` in a value to
start a new line. The preview on the right is
the exact bitmap that will print, and updates as you type. Set **Copies**,
then press **Print**, or **Add to queue** to print it later with others (see
[Print queue](print-queue.md)).

A variable that names an [icon](icons.md#an-icon-chosen-when-printing) has a
**Choose…** button next to its field, which opens the icon chooser.

## A batch from a spreadsheet

To print one label per row of a spreadsheet or CSV file:

1. Open a label that has at least one variable. A label without variables has
   no print form, so there is no Batch tab to find.
2. Press **Print**, then choose the **Batch** tab.
3. Paste the rows into the box, straight from a spreadsheet, or press
   **Upload a .csv file**.
4. Check the row count and the preview of the first three labels, then press
   **Print *N* labels**.

The first row names the columns, and each further row is one label:

```csv
item,origin
Basmati rice,"Punjab, India"
Rolled oats,Scotland
Red lentils,Turkey
```

- **Matching columns to variables.** A column fills the variable whose key or
  label matches its heading. Case does not matter, and neither does the
  difference between spaces, underscores and hyphens: "Item Name" fills
  `item_name`.
- **Columns that match nothing** are ignored, and the form lists them.
- **Variables with no column** use their default on every label.
- **Separators.** Commas, tabs and semicolons are detected, so rows copied
  from a spreadsheet paste as they are.
- **Quotes.** Put a value in double quotes when it contains the separator or
  a line break, and write `""` for a quote inside it. Spaces around an
  unquoted value are dropped.
- **Line breaks.** Write `\n` where a value should start a new line, which
  keeps a multi-line address in one cell:

  ```csv
  name,address
  Ann Lee,12 High St\nLeeds\nLS1 1AA
  Raj Patel,"Flat 4, 9 Mill Lane\nYork\nYO1 7HH"
  ```

  A real line break inside a quoted cell works too. To print a backslash
  followed by n, write `\\n`.
- **Copies of each** prints every row that many times.

### Serial numbers

`{{n}}` counts up through a batch: 1 on the first row, 2 on the second.
**{{n}} starts at** sets the first number, and `{{n:04}}` pads it with zeros
(`0007`).

A label that uses `{{n}}` but has no variables of its own gets a simpler
Batch tab: you give the **Number of labels** instead of rows.

## Checks before anything prints

A batch is rendered completely before the first label is sent.

- A row that would print wrong stops the whole batch and is named: a barcode
  that cannot encode its data, a missing image, an icon name that does not
  exist, a label size the printer does not have.
- Softer problems, such as a substituted font, ask **Print anyway**.
- Text that does not fit its box, and anything too close to the edge of the
  printable area, show as warnings under the preview.

Labels are then sent to the printer together, as one job of several pages
(a long batch as a few), so the printer feeds them one after another instead
of stopping after each label. If the run is stopped or the printer fails
part-way, the message says how many were printed.

## Changing the label roll

PeelPrint remembers the label size each printer last printed on, and takes it
to be the roll that is loaded. Printing a label of another size first asks
you to **Change the label roll**: load the new roll, then press **Roll
changed, print**. The same applies to calibration and test labels, and to
labels printed by an AI assistant over [MCP](mcp.md), which is told to ask
you before it goes on.

## Afterwards

**Jobs** in the top bar shows the print queue, the jobs still at the printer
(which can be cancelled) and the history. A label in the history that was
printed from a saved template can be printed again with the same values.
