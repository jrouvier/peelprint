// The template format guide an LLM reads before designing a label.
//
// The field tables, fonts, symbologies and enums are generated from the
// frontend's own model.js, so the guide cannot drift from what the renderer
// and the validator accept. The prose around them follows DESIGN.md §4.

function describeField(name, spec) {
  const parts = [];
  if (spec.type === 'enum') parts.push(`one of ${spec.values.map((v) => JSON.stringify(v)).join(', ')}`);
  else if (spec.type === 'string-or-null') parts.push('string or null');
  else parts.push(spec.type);
  if (spec.required) parts.push('required');
  else if (spec.default !== undefined) parts.push(`default ${JSON.stringify(spec.default)}`);
  if (spec.min !== undefined) parts.push(`min ${spec.min}`);
  if (spec.max !== undefined) parts.push(`max ${spec.max}`);
  if (spec.exclusiveMin !== undefined) parts.push(`> ${spec.exclusiveMin}`);
  return `  - \`${name}\`: ${parts.join(', ')}`;
}

const OBJECT_NOTES = {
  text: 'Text in a box. `size_pt` is in typographic points. `\\n` starts a new line; long lines wrap at spaces. `fit`: "none" draws at size_pt, "shrink" reduces the size until the text fits the box (never below 4 pt), "grow" makes it as large as fits. `invert` draws white text on a black box. `padding_mm` keeps that much room free inside the box on every side: the text is wrapped, aligned and fitted in the box less the padding, while the black box of inverted text keeps the full `w` × `h`. For a white-on-black title, set `invert: true` and a `padding_mm` of about 0.5 to 1.',
  barcode: 'A 1D or stacked barcode, drawn at whole device pixels per module so it scans. Linear symbologies stretch their bars to the box height; `show_text` prints the human-readable digits under linear codes. Stacked and matrix codes keep their own aspect inside the box. Data that the symbology cannot encode (wrong length, check digit, characters) is a hard error and the label will not print. The box holds no quiet zone unless you set `padding_mm`: the code is then drawn that far inside the box and the whole box is white, covering anything beneath it. Otherwise keep clear space around the box yourself (10 modules each side of a Code 128).',
  qr: 'A QR code of `data` with error correction `ecc` (L, M, Q, H). Square modules, centred in the box; make the box square. A QR code needs a quiet zone of 4 modules all round: set `padding_mm` (about 1 to 1.5 mm for a small code) and the code is drawn that far inside the box, with the whole box white, covering anything beneath it; or keep that much clear space around the box yourself.',
  image: 'A picture uploaded to PeelPrint, referenced by `asset` (the 64-character SHA-256 of the upload). Dithered to 1 bit. `padding_mm` keeps the picture that far inside the box on every side. This MCP server cannot upload images; only reuse asset hashes from existing templates.',
  icon: 'A pictogram from the bundled Material Design Icons library, filled black. Find a name with `search_icons` and write `"icon": "mdi:<name>"`; **leave `path` out** and this server fills in the outline (`path` is SVG path data on a 24 × 24 grid, and is what actually draws: templates you read back have it). The icon keeps its square shape, as large as fits the box and centred, so make the box square. `invert` draws it white on a black box; `padding_mm` keeps the icon that far inside the box on every side (the black box keeps its full size), so the icon is drawn `2 × padding_mm` smaller than the box. Icons smaller than about 1.5 mm at 300 dpi lose their fine lines; prefer the solid variant over `-outline` for small sizes. **An icon chosen per label:** write a variable as the name, `"icon": "{{symbol}}"`, declare `symbol` in `variables` (its `default` may be an icon name), and pass an icon name as its value (`"mdi:alert"`, `"alert"`); such an object has no `path`. An empty value draws no icon; a name that is not in the library is a hard error.',
  rect: 'A box. `stroke_mm` is the outline width; `fill: true` fills it black; `radius_mm` rounds the corners.',
  ellipse: 'An ellipse inside the box. `stroke_mm` outline, `fill` black fill.',
  line: 'A straight line from (x, y) to (x2, y2), `stroke_mm` thick. It has no w/h.',
};

/** The guide as Markdown. `model` is model.js. */
export function formatGuide(model) {
  const lines = [];
  const push = (...l) => lines.push(...l);
  push(
    '# PeelPrint label template format (version 1)',
    '',
    'A label is a JSON template. PeelPrint renders it to a 1-bit (black and white) bitmap at the printer\'s resolution; what `preview_label` shows is exactly what prints.',
    '',
    '## Units and coordinates',
    '',
    '- Every length is in **millimetres** (floats), except text `size_pt` (points, 1 pt = 1/72 in = 0.3528 mm).',
    '- The origin is the label\'s **top-left corner in design orientation**: x grows right, y grows down.',
    '- `media.width_mm` × `media.height_mm` is the label size as you design it (design orientation). Use a size the printer has: `list_printers` gives each label size in design orientation (landscape and portrait) with its printable margins. PeelPrint turns the bitmap to the printer\'s feed direction itself.',
    '- **Continuous rolls** (tape): `list_printers` marks them `continuous`, with the roll\'s width and the range of label lengths. Add `media.continuous: { along, length }`. `along` is the side of your design that runs along the roll: `"width"` (the usual tape label, text along the tape; then `media.height_mm` is the roll\'s width) or `"height"` (`media.width_mm` is the roll\'s width). `length: "auto"` makes the label as long as its objects need: it ends as far after the last object as the first object is from the start, so place objects from that small gap onwards and the size you give along the roll is ignored. `length: "fixed"` keeps the size you give. Never use a roll\'s maximum length as a label size.',
    '- Keep ink inside the **printable area**: the printer cannot print in its margins (the DYMO address label loses about 5.8 mm at one end), and anything within 0.5 mm of that edge gets a warning. See **Layout** below for how to place things inside it.',
    '- `x, y, w, h` is always the object\'s axis-aligned footprint on the label. `rotate` (0, 90, 180, 270, clockwise) turns the content inside that footprint: rotated 90/270, text runs down the box, laid out in an h-wide, w-tall frame.',
    '- Objects are drawn in array order; later objects cover earlier ones. Each object needs a unique `id` string (e.g. "o1", "o2").',
    '- At 300 dpi, 1 mm is 11.8 dots; thin strokes below about 0.2 mm may vanish. Text below about 6 pt is hard to read on a thermal label.',
    '',
    '## Template document',
    '',
  );
  for (const [name, spec] of Object.entries(model.TEMPLATE_SCHEMA)) push(describeField(name, spec));
  push(
    '',
    '`peelprint` must be 1. `orientation` is descriptive ("landscape" when width ≥ height). `shape` "rounded" or "ellipse" clips the label to that outline (for round labels).',
    '',
    '`media`:',
  );
  for (const [name, spec] of Object.entries(model.MEDIA_SCHEMA)) push(describeField(name, spec));
  push('', '`variables[]` (user-defined fields filled in at print time):');
  for (const [name, spec] of Object.entries(model.VARIABLE_SCHEMA)) push(describeField(name, spec));
  push(
    '',
    'Unknown keys anywhere make the template read-only in the editor, so do not invent fields. To store data of your own (an id, settings your program needs), put it under the top-level `app` object, one key per program: `"app": { "myapp": { ... } }`. PeelPrint keeps it as it is and never reads it.',
    '',
    '## Objects',
    '',
  );
  for (const [type, schema] of Object.entries(model.OBJECT_SCHEMA)) {
    push(`### \`${type}\``, '', OBJECT_NOTES[type] ?? '', '');
    for (const [name, spec] of Object.entries(schema)) {
      if (name === 'type') push(`  - \`type\`: "${type}"`);
      else push(describeField(name, spec));
    }
    push('');
  }
  push('## Fonts', '', 'Only these fonts exist (`font` must be one of the family names): the ones bundled with PeelPrint, plus any marked "Added on this server". Any other family is drawn with Inter and reported as a substitution. A weight or italic the family lacks is matched to the nearest face (also reported).', '');
  for (const f of model.FONTS) {
    const faces = f.faces.map((face) => `${face.weight}${face.italic ? ' italic' : ''}`).join(', ');
    push(`- **${f.family}** (${f.use}): ${faces}`);
  }
  push('', '## Barcode symbologies (`barcode.symbology`)', '');
  for (const [key, s] of Object.entries(model.SYMBOLOGIES)) push(`- \`${key}\`: ${s.label} (${s.kind})`);
  push(
    '',
    'For QR codes prefer the `qr` object type.',
    '',
    '## Variables',
    '',
    '- Write `{{key}}` in a text object\'s `text` or a barcode/QR `data` to insert a value at print time. Declare every user key in `variables` (with an optional `default` and a human `label`).',
    `- Built-ins (do not declare them): ${model.BUILTIN_VARIABLES.map((v) => `\`{{${v}}}\``).join(', ')}.`,
    '  - `{{today}}` is the ISO date; `{{today:%d %b %Y}}` formats it strftime-style (%Y %m %d %b %B %a %A %H %M %S …).',
    '  - `{{time}}` is the current time; `{{n}}` is the serial counter of a batch (`n` in `queue_labels`), `{{n:04}}` zero-pads it.',
    '- A `{{key}}` that is neither declared nor built in prints as written and is reported as an undefined variable.',
    '- Escape: `\\{{` prints a literal `{{`. The backslash is special only directly before `{{`. A literal backslash followed by a variable is `\\\\{{key}}`.',
    '- A variable default may itself use built-ins, e.g. `"default": "{{today}}"`.',
    '- In a variable\'s value or default, a line break may be given as a real newline or as the two characters backslash-n; a literal backslash followed by n is two backslashes then n.',
    '',
    '## Layout',
    '',
    '- **Do not draw a border or frame around the label** unless the user asks for one. The printable margins are usually unequal (a DYMO label loses about 1.5 mm at one end and over 5 mm at the other), so a frame at the printable edge comes out visibly off-centre on the sticker.',
    '- **Centre on the label, not on the printable area.** The eye judges against the edge of the sticker. On each axis take the larger of the two margins as the inset on both sides: on a 100.84 mm wide label with margins of 1.52 mm and 5.42 mm, keep content between x = 5.42 and x = 95.42, which is centred on x = 50.42.',
    '- Give left and right the same inset from the label edge, and top and bottom the same.',
    '- A filled block (an inverted title bar, for example) is fine when it is centred on the label in the same way.',
    '',
    '## Worked example',
    '',
    'A 88.9 × 28.6 mm (DYMO 30252) address-style pantry label with a variable name, a date and a Code 128 barcode:',
    '',
    '```json',
    JSON.stringify(EXAMPLE, null, 2),
    '```',
    '',
    'Workflow: `list_printers` → pick a label size → write the template → `preview_label` (look at the image and fix every warning) → `save_template` → `queue_labels` with values for the variables.',
  );
  return lines.join('\n');
}

export const EXAMPLE = {
  peelprint: 1,
  name: 'Pantry jar',
  media: { width_mm: 88.9, height_mm: 28.6, stock: 'dymo-30252' },
  orientation: 'landscape',
  shape: 'rect',
  variables: [
    { key: 'item', label: 'Item', default: '' },
    { key: 'date', label: 'Packed on', default: '{{today:%d %b %Y}}' },
  ],
  objects: [
    { id: 'o1', type: 'text', x: 3, y: 2, w: 70, h: 14, text: '{{item}}', font: 'Inter', size_pt: 24, weight: 700, align: 'left', valign: 'middle', fit: 'shrink' },
    { id: 'o2', type: 'text', x: 3, y: 17, w: 40, h: 8, text: 'Packed {{date}}', font: 'Atkinson Hyperlegible', size_pt: 10, valign: 'middle' },
    { id: 'o3', type: 'barcode', x: 46, y: 17, w: 34, h: 8, symbology: 'code128', data: 'PJ-{{n:04}}' },
    { id: 'o4', type: 'line', x: 3, y: 16, x2: 80, y2: 16, stroke_mm: 0.3 },
    { id: 'o5', type: 'icon', x: 71, y: 3, w: 10, h: 10, icon: 'mdi:silverware-fork-knife' },
  ],
};
