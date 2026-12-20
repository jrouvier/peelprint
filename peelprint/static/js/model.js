// PeelPrint template model (DESIGN.md §4, format version 1).
//
// Pure module: no DOM, no canvas, no imports. Safe to load in any JS runtime.
//
// All template lengths are millimetres. The origin is the label's top-left
// corner in design orientation; x grows right, y grows down.
//
// Geometry conventions this module (and render.js) fix, because §4 leaves
// them open:
//
// * `x, y, w, h` is ALWAYS the object's axis-aligned footprint on the label,
//   whatever `rotate` is. `rotate` (0/90/180/270, clockwise) turns the
//   *content* inside that footprint: at 90 or 270 the content is laid out in
//   an h-wide, w-tall frame and then turned. Hit-testing, snapping and resize
//   handles therefore never need to know about rotation. Use rotateObject()
//   to turn an object and keep its centre.
// * A line runs from (x, y) to (x2, y2); it has no w/h.
// * `media.width_mm` / `media.height_mm` are the design-orientation size.
//   `orientation` is descriptive metadata kept in step by setOrientation().
// * `media.continuous` marks a label for a continuous roll (D14): `along`
//   names the side of the design that runs along the roll ('width' or
//   'height'), and the other side is the roll's width. With `length: 'auto'`
//   the label is as long as its objects need (continuousLength()), and the
//   stored size along the roll is only the length it had when last saved.

import { pathProblem, isVariableIcon } from './icons.js';

export const FORMAT_VERSION = 1;

export const MM_PER_INCH = 25.4;
export const PT_PER_INCH = 72;

// ---------------------------------------------------------------- units ---

/** Millimetres to device pixels at `dpi` (unrounded). */
export function mmToPx(mm, dpi) {
  return (mm * dpi) / MM_PER_INCH;
}

/** Device pixels at `dpi` to millimetres. */
export function pxToMm(px, dpi) {
  return (px * MM_PER_INCH) / dpi;
}

/** Typographic points (1/72 in) to millimetres. */
export function ptToMm(pt) {
  return (pt * MM_PER_INCH) / PT_PER_INCH;
}

/** Millimetres to typographic points. */
export function mmToPt(mm) {
  return (mm * PT_PER_INCH) / MM_PER_INCH;
}

/** Typographic points to device pixels at `dpi` (unrounded). */
export function ptToPx(pt, dpi) {
  return (pt * dpi) / PT_PER_INCH;
}

/** Device pixels at `dpi` to typographic points. */
export function pxToPt(px, dpi) {
  return (px * PT_PER_INCH) / dpi;
}

/**
 * Whole-pixel size of a template's label at `dpi`, in design orientation.
 * This is what render() uses when widthPx/heightPx are not given.
 */
export function labelPixelSize(template, dpi) {
  return {
    widthPx: Math.max(1, Math.round(mmToPx(template.media.width_mm, dpi))),
    heightPx: Math.max(1, Math.round(mmToPx(template.media.height_mm, dpi))),
  };
}

// ---------------------------------------------------------- vocabulary ---

export const OBJECT_TYPES = ['text', 'barcode', 'qr', 'image', 'icon', 'rect', 'line', 'ellipse'];
export const ROTATIONS = [0, 90, 180, 270];
export const SHAPES = ['rect', 'rounded', 'ellipse'];
export const ORIENTATIONS = ['landscape', 'portrait'];
export const TEXT_ALIGN = ['left', 'center', 'right'];
export const TEXT_VALIGN = ['top', 'middle', 'bottom'];
export const TEXT_FIT = ['none', 'shrink', 'grow'];
export const IMAGE_FIT = ['contain', 'cover', 'stretch'];
export const DITHER_METHODS = ['threshold', 'floyd-steinberg', 'atkinson'];
export const QR_ECC = ['L', 'M', 'Q', 'H'];

/** Variable names the renderer provides itself; templates cannot redefine them. */
export const BUILTIN_VARIABLES = ['today', 'time', 'n'];

/** Keys a template variable may use: a letter or underscore, then word characters; at most 64 long. */
export const VARIABLE_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/**
 * Bundled fonts (D2). `faces` lists the files that actually ship; any other
 * weight a template asks for is matched to the nearest face by resolveFace(),
 * the same way the browser's own font matching would.
 * `file` is relative to static/fonts/.
 */
export const FONTS = [
  {
    family: 'Inter',
    use: 'General text',
    faces: [
      { weight: 400, italic: false, file: 'inter/Inter-Regular.woff2' },
      { weight: 400, italic: true, file: 'inter/Inter-Italic.woff2' },
      { weight: 700, italic: false, file: 'inter/Inter-Bold.woff2' },
      { weight: 700, italic: true, file: 'inter/Inter-BoldItalic.woff2' },
    ],
  },
  {
    family: 'Atkinson Hyperlegible',
    use: 'High legibility at small sizes',
    faces: [
      { weight: 400, italic: false, file: 'atkinson-hyperlegible/AtkinsonHyperlegible-Regular.woff2' },
      { weight: 400, italic: true, file: 'atkinson-hyperlegible/AtkinsonHyperlegible-Italic.woff2' },
      { weight: 700, italic: false, file: 'atkinson-hyperlegible/AtkinsonHyperlegible-Bold.woff2' },
      { weight: 700, italic: true, file: 'atkinson-hyperlegible/AtkinsonHyperlegible-BoldItalic.woff2' },
    ],
  },
  {
    family: 'Roboto Condensed',
    use: 'Long text on narrow labels',
    faces: [
      { weight: 400, italic: false, file: 'roboto-condensed/RobotoCondensed-Regular.woff2' },
      { weight: 400, italic: true, file: 'roboto-condensed/RobotoCondensed-Italic.woff2' },
      { weight: 700, italic: false, file: 'roboto-condensed/RobotoCondensed-Bold.woff2' },
      { weight: 700, italic: true, file: 'roboto-condensed/RobotoCondensed-BoldItalic.woff2' },
    ],
  },
  {
    family: 'JetBrains Mono',
    use: 'Part numbers, IPs, MACs',
    faces: [
      { weight: 400, italic: false, file: 'jetbrains-mono/JetBrainsMono-Regular.woff2' },
      { weight: 400, italic: true, file: 'jetbrains-mono/JetBrainsMono-Italic.woff2' },
      { weight: 700, italic: false, file: 'jetbrains-mono/JetBrainsMono-Bold.woff2' },
      { weight: 700, italic: true, file: 'jetbrains-mono/JetBrainsMono-BoldItalic.woff2' },
    ],
  },
  {
    family: 'Archivo Black',
    use: 'Bold display',
    faces: [{ weight: 400, italic: false, file: 'archivo-black/ArchivoBlack-Regular.woff2' }],
  },  {
    family: 'Barlow Condensed',
    use: 'Narrow and very legible; more text per line',
    faces: [
      { weight: 400, italic: false, file: 'barlow-condensed/BarlowCondensed-Regular.woff2' },
      { weight: 400, italic: true, file: 'barlow-condensed/BarlowCondensed-Italic.woff2' },
      { weight: 700, italic: false, file: 'barlow-condensed/BarlowCondensed-Bold.woff2' },
      { weight: 700, italic: true, file: 'barlow-condensed/BarlowCondensed-BoldItalic.woff2' },
    ],
  },
  {
    family: 'IBM Plex Sans',
    use: 'Clean technical labels',
    faces: [
      { weight: 400, italic: false, file: 'ibm-plex-sans/IBMPlexSans-Regular.woff2' },
      { weight: 400, italic: true, file: 'ibm-plex-sans/IBMPlexSans-Italic.woff2' },
      { weight: 700, italic: false, file: 'ibm-plex-sans/IBMPlexSans-Bold.woff2' },
      { weight: 700, italic: true, file: 'ibm-plex-sans/IBMPlexSans-BoldItalic.woff2' },
    ],
  },
  {
    family: 'IBM Plex Mono',
    use: 'Monospaced, for codes and serials',
    faces: [
      { weight: 400, italic: false, file: 'ibm-plex-mono/IBMPlexMono-Regular.woff2' },
      { weight: 400, italic: true, file: 'ibm-plex-mono/IBMPlexMono-Italic.woff2' },
      { weight: 700, italic: false, file: 'ibm-plex-mono/IBMPlexMono-Bold.woff2' },
      { weight: 700, italic: true, file: 'ibm-plex-mono/IBMPlexMono-BoldItalic.woff2' },
    ],
  },
  {
    family: 'Liberation Sans',
    use: 'Same widths as Arial and Helvetica',
    faces: [
      { weight: 400, italic: false, file: 'liberation-sans/LiberationSans-Regular.woff2' },
      { weight: 400, italic: true, file: 'liberation-sans/LiberationSans-Italic.woff2' },
      { weight: 700, italic: false, file: 'liberation-sans/LiberationSans-Bold.woff2' },
      { weight: 700, italic: true, file: 'liberation-sans/LiberationSans-BoldItalic.woff2' },
    ],
  },
  {
    family: 'B612',
    use: 'Cockpit-display legibility at tiny sizes',
    faces: [
      { weight: 400, italic: false, file: 'b612/B612-Regular.woff2' },
      { weight: 400, italic: true, file: 'b612/B612-Italic.woff2' },
      { weight: 700, italic: false, file: 'b612/B612-Bold.woff2' },
      { weight: 700, italic: true, file: 'b612/B612-BoldItalic.woff2' },
    ],
  },
  {
    family: 'B612 Mono',
    use: 'Monospaced cockpit legibility',
    faces: [
      { weight: 400, italic: false, file: 'b612-mono/B612Mono-Regular.woff2' },
      { weight: 400, italic: true, file: 'b612-mono/B612Mono-Italic.woff2' },
      { weight: 700, italic: false, file: 'b612-mono/B612Mono-Bold.woff2' },
      { weight: 700, italic: true, file: 'b612-mono/B612Mono-BoldItalic.woff2' },
    ],
  },
];

export const FONT_FAMILIES = FONTS.map((f) => f.family);

const FACE_WEIGHTS = new Set([100, 200, 300, 400, 500, 600, 700, 800, 900]);

/**
 * Add the families a PeelPrint server offers on top of the bundled ones
 * (GET /api/fonts, DESIGN.md D2): [{ family, faces: [{ weight, italic, file }] }],
 * where `file` is an absolute URL path. FONTS and FONT_FAMILIES grow in
 * place. A bundled family always wins over a server one of the same name, and
 * a family already added is replaced (its files may have changed). Returns
 * the families that were added or replaced.
 */
export function addFonts(families) {
  const added = [];
  for (const fam of Array.isArray(families) ? families : []) {
    if (!fam || typeof fam.family !== 'string' || !fam.family || /["\\]/.test(fam.family)) continue;
    const faces = (Array.isArray(fam.faces) ? fam.faces : [])
      .filter((f) => f && FACE_WEIGHTS.has(f.weight) && typeof f.file === 'string' && f.file.startsWith('/'))
      .map((f) => ({ weight: f.weight, italic: Boolean(f.italic), file: f.file }));
    if (!faces.length) continue;
    const at = FONTS.findIndex((f) => f.family === fam.family);
    if (at >= 0 && !FONTS[at].server) continue;
    const entry = { family: fam.family, use: 'Added on this server', server: true, faces };
    if (at >= 0) FONTS[at] = entry;
    else {
      FONTS.push(entry);
      FONT_FAMILIES.push(fam.family);
    }
    added.push(entry);
  }
  return added;
}
export const DEFAULT_FONT = 'Inter';

/**
 * The bundled face that will actually draw `font` at `weight`/`italic`.
 * Returns { family, weight, italic, file, exact, known }:
 * `known` is false when the family is not bundled (the default font is used),
 * `exact` is false when the weight or italic had to be substituted.
 * A missing italic falls back to the upright face rather than a synthesised
 * slant, so every client draws the same glyphs.
 */
export function resolveFace(font, weight = 400, italic = false) {
  let entry = FONTS.find((f) => f.family === font);
  const known = Boolean(entry);
  if (!entry) entry = FONTS.find((f) => f.family === DEFAULT_FONT);
  const wantItalic = Boolean(italic);
  let pool = entry.faces.filter((f) => f.italic === wantItalic);
  if (pool.length === 0) pool = entry.faces;
  const w = Number.isFinite(weight) ? weight : 400;
  // CSS font-matching order: an exact weight first; for 400-500 the other
  // weights in that band, then lighter, then heavier; below 400 lighter first;
  // above 500 heavier first.
  const rank = (f) => {
    const d = f.weight - w;
    if (d === 0) return 0;
    if (w >= 400 && w <= 500) {
      if (f.weight >= 400 && f.weight <= 500) return Math.abs(d);
      return (d < 0 ? 1000 : 2000) + Math.abs(d);
    }
    if (w < 400) return (d < 0 ? 1000 : 2000) + Math.abs(d);
    return (d > 0 ? 1000 : 2000) + Math.abs(d);
  };
  const face = pool.slice().sort((a, b) => rank(a) - rank(b))[0];
  return {
    family: entry.family,
    weight: face.weight,
    italic: face.italic,
    file: face.file,
    exact: known && face.weight === w && face.italic === wantItalic,
    known,
  };
}

/**
 * Barcode symbologies a `barcode` object may name. `bcid` is the bwip-js
 * encoder; `kind` decides layout in the renderer:
 *   linear  - bars stretch to the box height, `show_text` is honoured
 *   stacked - drawn at its natural aspect, `show_text` ignored
 *   matrix  - square modules, `show_text` ignored
 */
export const SYMBOLOGIES = {
  code128: { bcid: 'code128', kind: 'linear', label: 'Code 128' },
  'gs1-128': { bcid: 'gs1-128', kind: 'linear', label: 'GS1-128' },
  code39: { bcid: 'code39', kind: 'linear', label: 'Code 39' },
  code93: { bcid: 'code93', kind: 'linear', label: 'Code 93' },
  ean13: { bcid: 'ean13', kind: 'linear', label: 'EAN-13' },
  ean8: { bcid: 'ean8', kind: 'linear', label: 'EAN-8' },
  upca: { bcid: 'upca', kind: 'linear', label: 'UPC-A' },
  upce: { bcid: 'upce', kind: 'linear', label: 'UPC-E' },
  itf14: { bcid: 'itf14', kind: 'linear', label: 'ITF-14' },
  interleaved2of5: { bcid: 'interleaved2of5', kind: 'linear', label: 'Interleaved 2 of 5' },
  codabar: { bcid: 'rationalizedCodabar', kind: 'linear', label: 'Codabar' },
  pdf417: { bcid: 'pdf417', kind: 'stacked', label: 'PDF417' },
  datamatrix: { bcid: 'datamatrix', kind: 'matrix', label: 'Data Matrix' },
  azteccode: { bcid: 'azteccode', kind: 'matrix', label: 'Aztec' },
  qrcode: { bcid: 'qrcode', kind: 'matrix', label: 'QR Code' },
};

// -------------------------------------------------------------- schema ---

const num = (extra = {}) => ({ type: 'number', ...extra });
const str = (extra = {}) => ({ type: 'string', ...extra });
const bool = (extra = {}) => ({ type: 'boolean', ...extra });
const oneOf = (values, extra = {}) => ({ type: 'enum', values, ...extra });

const BOX = {
  id: str({ required: true, minLength: 1 }),
  type: str({ required: true }),
  x: num({ required: true }),
  y: num({ required: true }),
  w: num({ required: true, exclusiveMin: 0 }),
  h: num({ required: true, exclusiveMin: 0 }),
  rotate: oneOf(ROTATIONS, { default: 0 }),
};

// Room kept free inside the box on every side, for the objects that put
// content in their box (text, barcode, qr, image, icon): the content is laid
// out in the box less this much. The box itself keeps its size: it stays
// black to its edge under inverted text or an inverted icon, and a barcode
// or QR code with padding has a white box, so the padding is its quiet zone.
const PADDING = { padding_mm: num({ default: 0, min: 0 }) };

/**
 * Field tables for every object type: { type, required?, default?, values?,
 * min?, max?, exclusiveMin?, minLength? }. A field without `required` is
 * optional and takes `default` when absent. Any key not listed here is an
 * "unknown key" (template loads read-only, data kept).
 */
export const OBJECT_SCHEMA = {
  text: {
    ...BOX,
    text: str({ required: true }),
    font: str({ default: DEFAULT_FONT }),
    size_pt: num({ default: 12, exclusiveMin: 0 }),
    weight: num({ default: 400, min: 1, max: 1000 }),
    italic: bool({ default: false }),
    align: oneOf(TEXT_ALIGN, { default: 'left' }),
    valign: oneOf(TEXT_VALIGN, { default: 'top' }),
    fit: oneOf(TEXT_FIT, { default: 'none' }),
    line_height: num({ default: 1.2, exclusiveMin: 0 }),
    invert: bool({ default: false }),
    ...PADDING,
  },
  barcode: {
    ...BOX,
    symbology: oneOf(Object.keys(SYMBOLOGIES), { required: true }),
    data: str({ required: true }),
    show_text: bool({ default: false }),
    ...PADDING,
  },
  qr: {
    ...BOX,
    data: str({ required: true }),
    ecc: oneOf(QR_ECC, { default: 'M' }),
    ...PADDING,
  },
  image: {
    ...BOX,
    asset: str({ required: true }),
    dither: oneOf(DITHER_METHODS, { default: 'atkinson' }),
    threshold: num({ default: 128, min: 0, max: 255 }),
    invert: bool({ default: false }),
    fit: oneOf(IMAGE_FIT, { default: 'contain' }),
    ...PADDING,
  },
  icon: {
    ...BOX,
    // Where the picture came from ("mdi:alert"); only a label for people.
    // With a variable in it ("{{symbol}}") the icon is chosen when printing:
    // the value is looked up in the icon library and `path` is not used.
    icon: str({ default: '' }),
    // The picture itself: SVG path data on a 24 x 24 grid, filled black.
    // Required unless `icon` holds a variable (validateTemplate checks that).
    path: str({ minLength: 1 }),
    invert: bool({ default: false }),
    ...PADDING,
  },
  rect: {
    ...BOX,
    stroke_mm: num({ default: 0.3, min: 0 }),
    fill: bool({ default: false }),
    radius_mm: num({ default: 0, min: 0 }),
  },
  ellipse: {
    ...BOX,
    stroke_mm: num({ default: 0.3, min: 0 }),
    fill: bool({ default: false }),
  },
  line: {
    id: str({ required: true, minLength: 1 }),
    type: str({ required: true }),
    x: num({ required: true }),
    y: num({ required: true }),
    x2: num({ required: true }),
    y2: num({ required: true }),
    stroke_mm: num({ default: 0.3, min: 0 }),
    // Accepted so generic editor code may write it, but it has no effect: a
    // line's direction is given entirely by its end points.
    rotate: oneOf(ROTATIONS, { default: 0 }),
  },
};

export const TEMPLATE_SCHEMA = {
  peelprint: num({ required: true }),
  name: str({ required: true }),
  media: { type: 'object', required: true },
  orientation: oneOf(ORIENTATIONS, { default: 'landscape' }),
  shape: oneOf(SHAPES, { default: 'rect' }),
  variables: { type: 'array', default: [] },
  objects: { type: 'array', required: true },
  // Opaque data for the programs that create or use the template, one key
  // per program: { "goeshere": { ... } }. PeelPrint keeps it as it is and
  // never reads it, so nothing in it makes the template read-only.
  app: { type: 'object' },
};

export const MEDIA_SCHEMA = {
  width_mm: num({ required: true, exclusiveMin: 0 }),
  height_mm: num({ required: true, exclusiveMin: 0 }),
  stock: { type: 'string-or-null', default: null },
  // Present on a label for a continuous roll: see CONTINUOUS_SCHEMA.
  continuous: { type: 'object' },
};

export const CONTINUOUS_AXES = ['width', 'height'];
export const CONTINUOUS_LENGTHS = ['auto', 'fixed'];

export const CONTINUOUS_SCHEMA = {
  // The side of the design that runs along the roll.
  along: oneOf(CONTINUOUS_AXES, { required: true }),
  // 'auto': as long as the objects need. 'fixed': the stored size.
  length: oneOf(CONTINUOUS_LENGTHS, { default: 'auto' }),
};

/** How long an automatic-length label with no objects is, in mm. */
export const EMPTY_CONTINUOUS_MM = 40;

export const VARIABLE_SCHEMA = {
  key: str({ required: true, minLength: 1 }),
  label: str({ default: '' }),
  default: str({ default: '' }),
};

// ------------------------------------------------------------ creation ---

/** Deep copy of plain JSON data. */
export function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/**
 * A new, empty, valid v1 template.
 * opts: { name?, width_mm?, height_mm?, stock?, shape? }. Defaults to a
 * DYMO 30252 address label (88.9 x 28.6 mm) designed landscape.
 */
export function newTemplate(opts = {}) {
  const width = opts.width_mm ?? 88.9;
  const height = opts.height_mm ?? 28.6;
  return {
    peelprint: FORMAT_VERSION,
    name: opts.name ?? 'Untitled',
    media: { width_mm: width, height_mm: height, stock: opts.stock ?? null },
    orientation: orientationOf(width, height),
    shape: opts.shape ?? 'rect',
    variables: [],
    objects: [],
  };
}

/** Is `template` a label for a continuous roll (media.continuous)? */
export function isContinuous(template) {
  return isPlainObject(template?.media?.continuous);
}

/** The side of a continuous label that runs along the roll: 'width' or 'height'. */
export function continuousAxis(template) {
  return template.media.continuous.along === 'height' ? 'height' : 'width';
}

/**
 * How long a continuous label is, in mm, before a printer's limits.
 * A fixed length is the stored size along the roll. An automatic length
 * runs from the start of the label to the far edge of its last object, plus
 * the gap the first object leaves at the start, so the objects sit in the
 * middle. A label with no objects is EMPTY_CONTINUOUS_MM long.
 */
export function continuousLength(template) {
  const width = continuousAxis(template) === 'width';
  const stored = width ? template.media.width_mm : template.media.height_mm;
  if (template.media.continuous.length === 'fixed') return stored;
  let near = Infinity;
  let far = -Infinity;
  for (const obj of template.objects ?? []) {
    const b = objectBounds(obj);
    const a = width ? b.x : b.y;
    const z = a + (width ? b.w : b.h);
    if (!Number.isFinite(a) || !Number.isFinite(z)) continue;
    near = Math.min(near, a);
    far = Math.max(far, z);
  }
  if (far === -Infinity) return EMPTY_CONTINUOUS_MM;
  return Math.round(Math.max(far + Math.max(0, near), 1) * 100) / 100;
}

/** A label's size in design orientation, { width_mm, height_mm }: an automatic length as it is now. */
export function labelSize(template) {
  const { width_mm, height_mm } = template.media;
  if (!isContinuous(template)) return { width_mm, height_mm };
  const length = continuousLength(template);
  return continuousAxis(template) === 'height' ? { width_mm, height_mm: length } : { width_mm: length, height_mm };
}

/**
 * Sets an automatic-length label's stored size along the roll to the length
 * its objects need now, so what is saved and listed is its present size.
 * Changes `template` itself; does nothing to any other label.
 */
export function syncContinuousSize(template) {
  if (!isContinuous(template) || template.media.continuous.length === 'fixed') return template;
  template.media[continuousAxis(template) === 'height' ? 'height_mm' : 'width_mm'] = continuousLength(template);
  return template;
}

/** 'landscape' when width >= height, else 'portrait'. */
export function orientationOf(widthMm, heightMm) {
  return widthMm >= heightMm ? 'landscape' : 'portrait';
}

/**
 * Returns a copy of `template` in the requested orientation, swapping the
 * media width and height if needed. Objects are not moved.
 */
export function setOrientation(template, orientation) {
  const t = clone(template);
  if (orientationOf(t.media.width_mm, t.media.height_mm) !== orientation && t.media.width_mm !== t.media.height_mm) {
    const w = t.media.width_mm;
    t.media.width_mm = t.media.height_mm;
    t.media.height_mm = w;
  }
  t.orientation = orientation;
  return t;
}

/** The defaults for the optional fields of `type` (no id, no geometry). */
export function objectDefaults(type) {
  const schema = OBJECT_SCHEMA[type];
  if (!schema) throw new Error(`Unknown object type: ${type}`);
  const out = {};
  for (const [key, spec] of Object.entries(schema)) {
    if ('default' in spec) out[key] = spec.default;
  }
  return out;
}

const NEW_OBJECT = {
  text: { w: 40, h: 10, text: 'Text' },
  barcode: { w: 40, h: 12, symbology: 'code128', data: '12345678' },
  qr: { w: 18, h: 18, data: 'https://example.com' },
  image: { w: 20, h: 20, asset: '' },
  // A plain filled circle, so a new icon is valid before one is chosen.
  icon: { w: 12, h: 12, path: 'M12 2A10 10 0 1 0 12 22A10 10 0 1 0 12 2Z' },
  rect: { w: 30, h: 15 },
  ellipse: { w: 15, h: 15 },
  line: {},
};

/** Smallest unused id of the form o1, o2, ... for `template`. */
export function nextObjectId(template) {
  const used = new Set((template?.objects ?? []).map((o) => o && o.id));
  let n = used.size + 1;
  for (let i = 1; i <= used.size + 1; i++) {
    if (!used.has(`o${i}`)) {
      n = i;
      break;
    }
  }
  return `o${n}`;
}

/**
 * A new object of `type` with every field written out explicitly, centred on
 * the template's label when `template` is given, and with an id unused in it.
 * `overrides` are applied last. The object is NOT added to the template.
 */
export function newObject(type, overrides = {}, template = null) {
  if (!OBJECT_SCHEMA[type]) throw new Error(`Unknown object type: ${type}`);
  const mediaW = template?.media?.width_mm ?? 88.9;
  const mediaH = template?.media?.height_mm ?? 28.6;
  const base = { id: nextObjectId(template), type };
  if (type === 'line') {
    const len = Math.min(30, mediaW * 0.6);
    Object.assign(base, {
      x: round3((mediaW - len) / 2),
      y: round3(mediaH / 2),
      x2: round3((mediaW + len) / 2),
      y2: round3(mediaH / 2),
    });
  } else {
    const w = Math.min(NEW_OBJECT[type].w, mediaW);
    const h = Math.min(NEW_OBJECT[type].h, mediaH);
    Object.assign(base, { x: round3((mediaW - w) / 2), y: round3((mediaH - h) / 2), w, h });
  }
  const { w: _w, h: _h, ...content } = NEW_OBJECT[type];
  return { ...base, ...objectDefaults(type), ...content, ...overrides };
}

function round3(v) {
  return Math.round(v * 1000) / 1000;
}

/**
 * `obj` with every optional field filled in from the schema defaults.
 * Returns a new object; unknown keys are kept. Used by the renderer so it
 * never has to guess, and handy for a properties panel.
 */
export function withDefaults(obj) {
  const schema = OBJECT_SCHEMA[obj?.type];
  if (!schema) return { ...obj };
  return { ...objectDefaults(obj.type), ...obj };
}

/** Axis-aligned footprint of an object in mm: { x, y, w, h }. Works for lines. */
export function objectBounds(obj) {
  if (obj.type === 'line') {
    const x = Math.min(obj.x, obj.x2);
    const y = Math.min(obj.y, obj.y2);
    return { x, y, w: Math.abs(obj.x2 - obj.x), h: Math.abs(obj.y2 - obj.y) };
  }
  return { x: obj.x, y: obj.y, w: obj.w, h: obj.h };
}

/**
 * Returns a copy of `obj` turned clockwise by `delta` degrees (a multiple of
 * 90) about the centre of its footprint. Box objects swap w and h on a
 * quarter turn and have `rotate` updated; a line has its end points turned.
 */
export function rotateObject(obj, delta) {
  const turns = (((Math.round(delta / 90) % 4) + 4) % 4);
  const out = { ...obj };
  if (turns === 0) return out;
  if (obj.type === 'line') {
    const cx = (obj.x + obj.x2) / 2;
    const cy = (obj.y + obj.y2) / 2;
    const turn = (px, py) => {
      let dx = px - cx;
      let dy = py - cy;
      for (let i = 0; i < turns; i++) [dx, dy] = [-dy, dx];
      return [round3(cx + dx), round3(cy + dy)];
    };
    [out.x, out.y] = turn(obj.x, obj.y);
    [out.x2, out.y2] = turn(obj.x2, obj.y2);
    return out;
  }
  if (turns % 2 === 1) {
    const cx = obj.x + obj.w / 2;
    const cy = obj.y + obj.h / 2;
    out.w = obj.h;
    out.h = obj.w;
    out.x = round3(cx - out.w / 2);
    out.y = round3(cy - out.h / 2);
  }
  out.rotate = ((obj.rotate ?? 0) + turns * 90) % 360;
  return out;
}

/**
 * Corner radius (mm) used to clip a `shape: "rounded"` label. The format has
 * no field for it, so it is fixed: 3 mm, limited to half the shorter side.
 */
export function shapeCornerRadiusMm(template) {
  return Math.min(3, template.media.width_mm / 2, template.media.height_mm / 2);
}

// ---------------------------------------------------------- validation ---

function typeName(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function checkField(value, spec, path, errors) {
  const err = (code, message) => errors.push({ path, code, message });
  switch (spec.type) {
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        err('type', `${path} must be a finite number, got ${typeName(value)}`);
        return;
      }
      if ('min' in spec && value < spec.min) err('range', `${path} must be at least ${spec.min}`);
      if ('max' in spec && value > spec.max) err('range', `${path} must be at most ${spec.max}`);
      if ('exclusiveMin' in spec && value <= spec.exclusiveMin) {
        err('range', `${path} must be greater than ${spec.exclusiveMin}`);
      }
      return;
    case 'string':
      if (typeof value !== 'string') {
        err('type', `${path} must be a string, got ${typeName(value)}`);
        return;
      }
      if ('minLength' in spec && value.length < spec.minLength) err('range', `${path} must not be empty`);
      return;
    case 'string-or-null':
      if (value !== null && typeof value !== 'string') {
        err('type', `${path} must be a string or null, got ${typeName(value)}`);
      }
      return;
    case 'boolean':
      if (typeof value !== 'boolean') err('type', `${path} must be true or false, got ${typeName(value)}`);
      return;
    case 'enum':
      if (!spec.values.includes(value)) {
        err('enum', `${path} must be one of ${spec.values.map((v) => JSON.stringify(v)).join(', ')}`);
      }
      return;
    case 'object':
      if (!isPlainObject(value)) err('type', `${path} must be an object, got ${typeName(value)}`);
      return;
    case 'array':
      if (!Array.isArray(value)) err('type', `${path} must be an array, got ${typeName(value)}`);
      return;
    default:
      throw new Error(`bad schema type ${spec.type}`);
  }
}

function checkRecord(record, schema, path, errors, unknown) {
  for (const [key, spec] of Object.entries(schema)) {
    const p = path ? `${path}.${key}` : key;
    if (!(key in record) || record[key] === undefined) {
      if (spec.required) errors.push({ path: p, code: 'required', message: `${p} is required` });
      continue;
    }
    checkField(record[key], spec, p, errors);
  }
  for (const key of Object.keys(record)) {
    if (!(key in schema)) unknown.push(path ? `${path}.${key}` : key);
  }
}

/**
 * Validate a parsed template against the v1 schema. Never mutates it.
 *
 * Returns { ok, readOnly, errors, warnings, unknownKeys, version }.
 *  - errors:   [{ path, code, message }]. `ok` is false when there are any;
 *              such a template must not be saved or printed.
 *  - warnings: same shape. Rendering still works.
 *  - readOnly: true when the template has unknown keys, unknown object types
 *              or a newer `peelprint` version. The UI must open it for viewing
 *              and printing only and must not write it back, so nothing this
 *              version does not understand is ever dropped (§4).
 *  - unknownKeys: paths of the keys this version does not know.
 *
 * A template from a NEWER format version is validated leniently: everything
 * that would be an error is reported as a warning instead, `ok` stays true and
 * `readOnly` is set, so it can still be previewed best-effort.
 *
 * Warning codes: newer-version, unknown-key, unknown-object-type,
 * unknown-font, font-substituted, reserved-variable-key, orientation-mismatch,
 * and (newer versions only) the downgraded error codes.
 * Error codes: type, required, range, enum, version, duplicate-id,
 * duplicate-variable, variable-key, path.
 */
export function validateTemplate(template) {
  const errors = [];
  const warnings = [];
  const unknownKeys = [];
  let readOnly = false;

  if (!isPlainObject(template)) {
    return {
      ok: false,
      readOnly: false,
      errors: [{ path: '', code: 'type', message: `template must be an object, got ${typeName(template)}` }],
      warnings,
      unknownKeys,
      version: null,
    };
  }

  const version = template.peelprint;
  let newer = false;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    errors.push({
      path: 'peelprint',
      code: 'version',
      message: 'peelprint must be a positive integer format version',
    });
  } else if (version > FORMAT_VERSION) {
    newer = true;
    readOnly = true;
    warnings.push({
      path: 'peelprint',
      code: 'newer-version',
      message: `This template was saved by a newer PeelPrint (format ${version}; this version reads format ${FORMAT_VERSION}). It is opened read-only.`,
    });
  }

  checkRecord(template, TEMPLATE_SCHEMA, '', errors, unknownKeys);
  if (typeof template.name === 'string' && template.name.trim() === '') {
    errors.push({ path: 'name', code: 'range', message: 'name must not be empty' });
  }

  if (isPlainObject(template.media)) {
    checkRecord(template.media, MEDIA_SCHEMA, 'media', errors, unknownKeys);
    if (isPlainObject(template.media.continuous)) {
      checkRecord(template.media.continuous, CONTINUOUS_SCHEMA, 'media.continuous', errors, unknownKeys);
    }
    const { width_mm: w, height_mm: h } = template.media;
    if (
      typeof w === 'number' && typeof h === 'number' && w !== h &&
      // An automatic-length label changes shape as its objects move.
      !isPlainObject(template.media.continuous) &&
      ORIENTATIONS.includes(template.orientation) && orientationOf(w, h) !== template.orientation
    ) {
      warnings.push({
        path: 'orientation',
        code: 'orientation-mismatch',
        message: `orientation is "${template.orientation}" but the media is ${w} x ${h} mm; the media size is used as given`,
      });
    }
  }

  if (Array.isArray(template.variables)) {
    const seen = new Set();
    template.variables.forEach((v, i) => {
      const path = `variables[${i}]`;
      if (!isPlainObject(v)) {
        errors.push({ path, code: 'type', message: `${path} must be an object, got ${typeName(v)}` });
        return;
      }
      checkRecord(v, VARIABLE_SCHEMA, path, errors, unknownKeys);
      if (typeof v.key !== 'string' || v.key === '') return;
      if (!VARIABLE_KEY_RE.test(v.key)) {
        errors.push({
          path: `${path}.key`,
          code: 'variable-key',
          message: `Variable key "${v.key}" must start with a letter or underscore, contain only letters, digits and underscores, and be at most 64 characters`,
        });
      }
      if (BUILTIN_VARIABLES.includes(v.key)) {
        warnings.push({
          path: `${path}.key`,
          code: 'reserved-variable-key',
          message: `"${v.key}" is a built-in variable; the built-in value is used and this definition is ignored`,
        });
      }
      if (seen.has(v.key)) {
        errors.push({ path: `${path}.key`, code: 'duplicate-variable', message: `Variable "${v.key}" is defined twice` });
      }
      seen.add(v.key);
    });
  }

  if (Array.isArray(template.objects)) {
    const ids = new Set();
    template.objects.forEach((obj, i) => {
      const path = `objects[${i}]`;
      if (!isPlainObject(obj)) {
        errors.push({ path, code: 'type', message: `${path} must be an object, got ${typeName(obj)}` });
        return;
      }
      const schema = typeof obj.type === 'string' ? OBJECT_SCHEMA[obj.type] : undefined;
      if (!schema) {
        if (typeof obj.type === 'string' && obj.type !== '') {
          readOnly = true;
          warnings.push({
            path: `${path}.type`,
            code: 'unknown-object-type',
            message: `Object type "${obj.type}" is not known to this version; it is kept but not drawn`,
          });
        } else {
          errors.push({ path: `${path}.type`, code: 'required', message: `${path}.type is required` });
        }
      } else {
        checkRecord(obj, schema, path, errors, unknownKeys);
        if (obj.type === 'icon' && obj.path === undefined && !isVariableIcon(obj)) {
          errors.push({ path: `${path}.path`, code: 'required', message: `${path}.path is required (the outline of the icon), unless icon holds a {{variable}}` });
        }
        if (obj.type === 'icon' && typeof obj.path === 'string' && obj.path !== '') {
          const problem = pathProblem(obj.path);
          if (problem) errors.push({ path: `${path}.path`, code: 'path', message: `${path}.path is not an icon outline: ${problem}` });
        }
        if (obj.type === 'text' && typeof obj.font === 'string') {
          const face = resolveFace(obj.font, obj.weight ?? 400, obj.italic ?? false);
          if (!face.known) {
            warnings.push({
              path: `${path}.font`,
              code: 'unknown-font',
              message: `Font "${obj.font}" is not bundled; ${DEFAULT_FONT} is used instead`,
            });
          } else if (!face.exact) {
            warnings.push({
              path: `${path}.weight`,
              code: 'font-substituted',
              message: `${obj.font} has no ${obj.italic ? 'italic ' : ''}weight ${obj.weight ?? 400}; ${face.weight}${face.italic ? ' italic' : ''} is used`,
            });
          }
        }
      }
      if (typeof obj.id === 'string' && obj.id !== '') {
        if (ids.has(obj.id)) {
          errors.push({ path: `${path}.id`, code: 'duplicate-id', message: `Object id "${obj.id}" is used twice` });
        }
        ids.add(obj.id);
      } else if (!schema) {
        errors.push({ path: `${path}.id`, code: 'required', message: `${path}.id is required` });
      }
    });
  }

  if (unknownKeys.length > 0) {
    readOnly = true;
    for (const path of unknownKeys) {
      warnings.push({
        path,
        code: 'unknown-key',
        message: `"${path}" is not known to this version; it is kept, and the template is opened read-only`,
      });
    }
  }

  if (newer && errors.length > 0) {
    for (const e of errors.splice(0)) warnings.push(e);
  }

  return {
    ok: errors.length === 0,
    readOnly,
    errors,
    warnings,
    unknownKeys,
    version: typeof version === 'number' ? version : null,
  };
}

/**
 * Parse (if given a JSON string) and validate a template.
 * Returns { template, ...validateTemplate(template) }. `template` is the
 * parsed data exactly as stored: nothing is stripped, defaulted or migrated,
 * so saving it back is lossless. `template` is null and `ok` false when the
 * input is not parseable JSON.
 */
export function loadTemplate(input) {
  let template = input;
  if (typeof input === 'string') {
    try {
      template = JSON.parse(input);
    } catch (e) {
      return {
        template: null,
        ok: false,
        readOnly: false,
        errors: [{ path: '', code: 'json', message: `Not valid JSON: ${e.message}` }],
        warnings: [],
        unknownKeys: [],
        version: null,
      };
    }
  }
  return { template, ...validateTemplate(template) };
}

/**
 * Canonical JSON text for saving or exporting: two-space indent, trailing
 * newline, keys in the order they are held. Unknown keys are written out too.
 */
export function serializeTemplate(template) {
  return `${JSON.stringify(template, null, 2)}\n`;
}
