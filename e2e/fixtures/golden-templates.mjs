// Fixture templates for the renderer golden tests (DESIGN.md §10).
//
// Each fixture: {
//   id        golden file name (without .pbm)
//   template  a v1 template
//   dpi       resolution to render at
//   feed?     feed_rotation applied after rendering, as printing does (0)
//   vars?, n? variable values and serial counter
//   portable  true when the output is pure JavaScript arithmetic (barcodes,
//             square-cornered fills, rotations, label-shape clipping), so one
//             golden file serves every platform. Anything drawn through the
//             canvas (text, curves, slanted lines, scaled images) depends on
//             the platform's rasteriser and has a golden file per platform.
//   barcodes? what zxing-wasm must read back: [{ format, text, count? }]
//   warnings? warning codes the render may report (default: none)
//   bug?      a known application bug makes this test fail; it is marked as
//             an expected failure and names the bug
// }
//
// Images are made in the page from pixel arithmetic (see golden.spec.mjs),
// never decoded from a file, and named by `asset`:
//   e2e-gradient  300 x 150 grey ramps and a radial falloff (opaque)
//   e2e-logo      120 x 80 black arrow on a transparent ground

import { readFileSync } from 'node:fs';
import { SYMBOLOGY_CASES } from './symbologies.mjs';

const ICONS = new Map(JSON.parse(readFileSync(new URL('../../peelprint/static/vendor/mdi/icons.json', import.meta.url), 'utf8')).icons.map((i) => [i[0], i[1]]));
const icon = (id, name, x, y, w, h, extra = {}) => ({ id, type: 'icon', x, y, w, h, rotate: 0, icon: `mdi:${name}`, path: ICONS.get(name), invert: false, ...extra });

/** Fixed clock for {{today}} and {{time}}: 2026-12-15 09:30 UTC. */
export const NOW = Date.UTC(2026, 11, 15, 9, 30, 0);

export const FONT_FAMILIES = ['Inter', 'Atkinson Hyperlegible', 'Roboto Condensed', 'JetBrains Mono', 'Archivo Black'];

const tpl = (name, width_mm, height_mm, objects, extra = {}) => ({
  peelprint: 1,
  name,
  media: { width_mm, height_mm, stock: null },
  orientation: width_mm >= height_mm ? 'landscape' : 'portrait',
  shape: 'rect',
  variables: [],
  objects,
  ...extra,
});

const text = (id, x, y, w, h, str, extra = {}) => ({
  id, type: 'text', x, y, w, h, rotate: 0, text: str, font: 'Inter', size_pt: 10, weight: 400, italic: false,
  align: 'left', valign: 'top', fit: 'none', line_height: 1.2, invert: false, ...extra,
});
const rect = (id, x, y, w, h, extra = {}) => ({ id, type: 'rect', x, y, w, h, rotate: 0, stroke_mm: 0.3, fill: false, radius_mm: 0, ...extra });
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-');

const fixtures = [];

// ---------------------------------------------------------------- text ---

// Every bundled font, in every face it ships.
for (const font of FONT_FAMILIES) {
  const faces = font === 'Archivo Black'
    ? [[400, false, 'Regular']]
    : [[400, false, 'Regular'], [700, false, 'Bold'], [400, true, 'Italic'], [700, true, 'Bold italic']];
  fixtures.push({
    id: `text-font-${slug(font)}-300`,
    dpi: 300,
    template: tpl(`Font ${font}`, 88.9, 36, faces.map(([weight, italic, label], i) => text(
      `t${i}`, 3, 3 + i * 7.5, 83, 7, `${label}: Hamburgefonstiv 0123 &@ ÀÉßøñ`,
      { font, weight, italic, size_pt: 8 },
    ))),
  });
}
fixtures.push({
  id: 'text-font-inter-203',
  dpi: 203,
  template: tpl('Font Inter 203', 88.9, 28.6, [
    text('t0', 3, 3, 83, 7, 'Inter at 203 dpi: Hamburgefonstiv 0123', { size_pt: 10 }),
    text('t1', 3, 11, 83, 7, 'Bold 8 pt: the quick brown fox', { size_pt: 8, weight: 700 }),
    text('t2', 3, 19, 83, 7, 'Small 6 pt italic: jumps over the lazy dog', { size_pt: 6, italic: true }),
  ]),
});

// fit: shrink and grow, with the box drawn round each frame.
const fitObjects = [
  rect('f1', 3, 3, 40, 8, { stroke_mm: 0.1 }),
  text('s1', 3, 3, 40, 8, 'Shrink: this sentence is far too long for its box at 24 pt', { size_pt: 24, fit: 'shrink', valign: 'middle' }),
  rect('f2', 46, 3, 40, 14, { stroke_mm: 0.1 }),
  text('g1', 46, 3, 40, 14, 'Grow', { size_pt: 6, fit: 'grow', align: 'center', valign: 'middle', weight: 700 }),
  rect('f3', 3, 13, 40, 14, { stroke_mm: 0.1 }),
  text('s2', 3, 13, 40, 14, 'Shrink also wraps long text over several lines', { size_pt: 20, fit: 'shrink', align: 'center' }),
  rect('f4', 46, 20, 40, 7, { stroke_mm: 0.1 }),
  text('g2', 46, 20, 40, 7, 'Grow, two\nlines', { size_pt: 30, fit: 'grow', align: 'right', valign: 'bottom', font: 'Roboto Condensed' }),
];
for (const dpi of [203, 300]) {
  fixtures.push({ id: `text-fit-${dpi}`, dpi, template: tpl('Fit', 88.9, 30, fitObjects) });
}

// Alignment, inversion, wrapping and line height.
fixtures.push({
  id: 'text-layout-300',
  dpi: 300,
  template: tpl('Layout', 88.9, 36, [
    text('a1', 3, 3, 40, 6, 'Left top', { size_pt: 9 }),
    text('a2', 3, 3, 40, 6, 'Right', { size_pt: 9, align: 'right', valign: 'bottom' }),
    text('a3', 46, 3, 40, 9, 'INVERTED', { size_pt: 14, weight: 700, align: 'center', valign: 'middle', invert: true }),
    text('a4', 3, 12, 40, 21, 'Wrapped at spaces to the frame width, never inside a word: antidisestablishment', { size_pt: 9, line_height: 1.0 }),
    text('a5', 46, 14, 40, 19, 'Line height 1.6\nsecond line\nthird', { size_pt: 8, line_height: 1.6, align: 'center', valign: 'bottom', font: 'Atkinson Hyperlegible' }),
  ]),
});

// Variables, with a fixed clock and serial.
fixtures.push({
  id: 'text-variables-300',
  dpi: 300,
  n: 7,
  vars: { item: 'Basmati rice' },
  warnings: ['undefined-variable'],
  template: tpl('Variables', 88.9, 28.6, [
    text('v1', 3, 2, 83, 8, '{{item}}', { size_pt: 16, weight: 700, fit: 'shrink' }),
    text('v2', 3, 11, 83, 6, 'Packed {{today:%b %d, %Y}} at {{time}}, no. {{n:04}}', { size_pt: 9 }),
    text('v3', 3, 18, 83, 6, 'Typo stays visible: {{iten}}; escaped: \\{{item}}', { size_pt: 7, font: 'JetBrains Mono' }),
  ], { variables: [{ key: 'item', label: 'Item', default: '' }] }),
});

// ------------------------------------------------------------ barcodes ---

for (const dpi of [203, 300]) {
  for (const c of SYMBOLOGY_CASES) {
    fixtures.push({
      id: `barcode-${c.id}-${dpi}`,
      dpi,
      portable: true,
      barcodes: [{ format: c.format, text: c.expect }],
      warnings: c.warnings,
      bug: c.bug,
      template: tpl(`Barcode ${c.id}`, c.label[0], c.label[1], [c.object]),
    });
  }
}

// ---------------------------------------------------------------- image ---

// 300 x 150 px source in a box that is exactly 300 x 150 px at 300 dpi
// (25.4 x 12.7 mm at x = 2.54 mm), so nothing is resampled and the result
// depends only on the dither code.
for (const [method, invert] of [['threshold', false], ['floyd-steinberg', false], ['atkinson', false], ['atkinson', true]]) {
  fixtures.push({
    id: `image-${method}${invert ? '-invert' : ''}-300`,
    dpi: 300,
    template: tpl(`Image ${method}`, 30.48, 17.78, [
      { id: 'i1', type: 'image', x: 2.54, y: 2.54, w: 25.4, h: 12.7, rotate: 0, asset: 'e2e-gradient', dither: method, threshold: 128, invert, fit: 'contain' },
    ]),
  });
}
// Scaled (cover and stretch) through the canvas: platform-specific.
fixtures.push({
  id: 'image-scaled-203',
  dpi: 203,
  template: tpl('Image scaled', 60, 25, [
    { id: 'i1', type: 'image', x: 2, y: 2, w: 26, h: 21, rotate: 0, asset: 'e2e-gradient', dither: 'floyd-steinberg', threshold: 128, invert: false, fit: 'cover' },
    { id: 'i2', type: 'image', x: 31, y: 2, w: 27, h: 21, rotate: 0, asset: 'e2e-logo', dither: 'threshold', threshold: 128, invert: false, fit: 'stretch' },
  ]),
});

// -------------------------------------------------------------- shapes ---

const shapeObjects = [
  rect('r1', 2, 2, 16, 10, { stroke_mm: 0.5 }),
  rect('r2', 20, 2, 16, 10, { stroke_mm: 0.5, radius_mm: 3 }),
  rect('r3', 38, 2, 16, 10, { stroke_mm: 0, fill: true }),
  rect('r4', 56, 2, 16, 10, { stroke_mm: 0, fill: true, radius_mm: 2 }),
  rect('r5', 74, 2, 12, 10, { stroke_mm: 0.1 }),
  { id: 'e1', type: 'ellipse', x: 2, y: 14, w: 20, h: 12, rotate: 0, stroke_mm: 0.6, fill: false },
  { id: 'e2', type: 'ellipse', x: 24, y: 14, w: 12, h: 12, rotate: 0, stroke_mm: 0, fill: true },
  { id: 'e3', type: 'ellipse', x: 38, y: 16, w: 22, h: 8, rotate: 0, stroke_mm: 0.2, fill: false },
  { id: 'l1', type: 'line', x: 62, y: 15, x2: 86, y2: 15, stroke_mm: 0.3 },
  { id: 'l2', type: 'line', x: 62, y: 18, x2: 86, y2: 18, stroke_mm: 1 },
  { id: 'l3', type: 'line', x: 87.5, y: 2, x2: 87.5, y2: 26, stroke_mm: 0.2 },
  { id: 'l4', type: 'line', x: 62, y: 26, x2: 86, y2: 20.5, stroke_mm: 0.4 },
];
for (const dpi of [203, 300]) {
  fixtures.push({ id: `shapes-${dpi}`, dpi, template: tpl('Shapes', 88.9, 28.6, shapeObjects) });
}

// Square-cornered fills and straight lines never touch the canvas.
fixtures.push({
  id: 'shapes-exact-300',
  dpi: 300,
  portable: true,
  template: tpl('Exact shapes', 50, 20, [
    rect('r1', 1, 1, 48, 18, { stroke_mm: 0.1 }),
    rect('r2', 3, 3, 10, 6, { stroke_mm: 0.5 }),
    rect('r3', 15, 3, 10, 6, { stroke_mm: 0, fill: true }),
    rect('r4', 27, 3, 4, 14, { stroke_mm: 3 }),
    { id: 'l1', type: 'line', x: 33, y: 5, x2: 47, y2: 5, stroke_mm: 0.1 },
    { id: 'l2', type: 'line', x: 33, y: 8, x2: 47, y2: 8, stroke_mm: 0.75 },
    { id: 'l3', type: 'line', x: 40, y: 10, x2: 40, y2: 17, stroke_mm: 0.3 },
  ]),
});

// Label shapes: a solid fill clipped to a rounded or elliptical label.
for (const shape of ['rounded', 'ellipse']) {
  fixtures.push({
    id: `label-shape-${shape}-203`,
    dpi: 203,
    portable: true,
    template: tpl(`Shape ${shape}`, 50, 30, [rect('r1', 0, 0, 50, 30, { stroke_mm: 0, fill: true })], { shape }),
  });
}

// ---------------------------------------------------- object rotations ---

for (const rot of [0, 90, 180, 270]) {
  const wide = rot === 0 || rot === 180;
  fixtures.push({
    id: `rotate-${rot}-300`,
    dpi: 300,
    barcodes: [{ format: 'Code128', text: 'ROT-42' }, { format: 'QRCode', text: `rotate ${rot}` }],
    template: tpl(`Rotate ${rot}`, 70, 50, [
      { ...text('t1', 2, 2, wide ? 30 : 8, wide ? 8 : 30, `Turned ${rot}°`, { size_pt: 12, weight: 700, valign: 'middle' }), rotate: rot },
      { id: 'b1', type: 'barcode', x: 36, y: 4, w: wide ? 30 : 14, h: wide ? 14 : 30, rotate: rot, symbology: 'code128', data: 'ROT-42', show_text: true },
      { id: 'q1', type: 'qr', x: 4, y: 34, w: 14, h: 14, rotate: rot, data: `rotate ${rot}`, ecc: 'M' },
      { id: 'i1', type: 'image', x: 22, y: 36, w: wide ? 15 : 10, h: wide ? 10 : 15, rotate: rot, asset: 'e2e-logo', dither: 'threshold', threshold: 128, invert: false, fit: 'contain' },
      rect('r1', wide ? 44 : 56, wide ? 36 : 26, wide ? 20 : 10, wide ? 10 : 20, { rotate: rot, stroke_mm: 0.4, radius_mm: 2 }),
    ]),
  });
}

// Barcodes alone at every rotation: exact pixel permutations, so portable.
fixtures.push({
  id: 'rotate-barcodes-203',
  dpi: 203,
  portable: true,
  barcodes: [{ format: 'Code128', text: 'TURN', count: 4 }, { format: 'DataMatrix', text: 'turn', count: 4 }],
  template: tpl('Rotated barcodes', 100, 70, [0, 90, 180, 270].flatMap((rot, i) => {
    const wide = rot === 0 || rot === 180;
    const x = 4 + i * 24;
    return [
      { id: `b${rot}`, type: 'barcode', x, y: 4, w: wide ? 18 : 10, h: wide ? 10 : 30, rotate: rot, symbology: 'code128', data: 'TURN', show_text: rot % 180 === 0 },
      { id: `d${rot}`, type: 'barcode', x, y: 48, w: 14, h: 14, rotate: rot, symbology: 'datamatrix', data: 'turn', show_text: false },
    ];
  })),
});

// ---------------------------------------------------------------- icons ---

// Solid and outline icons (lines, curves and arcs), every rotation, a box that
// is not square, white on black, and one small enough to be warned about.
fixtures.push({
  id: 'icons-300',
  dpi: 300,
  warnings: ['icon-too-small'],
  template: tpl('Icons', 60, 30, [
    icon('i1', 'alert', 2, 2, 12, 12),
    icon('i2', 'recycle', 16, 2, 12, 12),
    icon('i3', 'silverware-fork-knife', 30, 2, 12, 12),
    icon('i4', 'alert-circle-outline', 44, 2, 12, 12),
    ...[0, 90, 180, 270].map((rot, i) => icon(`r${rot}`, 'arrow-up-bold', 2 + i * 8, 17, 6, 6, { rotate: rot })),
    icon('wide', 'snowflake', 36, 16, 12, 6),
    icon('inv', 'flash', 50, 16, 8, 12, { invert: true, rotate: 90 }),
    icon('tiny', 'alert', 2, 26, 1.2, 1.2),
    icon('small', 'alert-outline', 5, 25, 3, 3),
  ]),
});

// -------------------------------------------------------- feed_rotation ---

// An asymmetric label (a solid corner mark, an edge rule, a barcode near the
// opposite corner), rotated into page orientation as printing does.
for (const feed of [0, 90, 180, 270]) {
  fixtures.push({
    id: `feed-${feed}-300`,
    dpi: 300,
    feed,
    portable: true,
    barcodes: [{ format: 'Code128', text: 'FEED' }, { format: 'QRCode', text: 'feed' }],
    template: tpl('Feed', 50, 25, [
      rect('corner', 0, 0, 6, 4, { stroke_mm: 0, fill: true }),
      { id: 'top', type: 'line', x: 8, y: 1, x2: 48, y2: 1, stroke_mm: 0.5 },
      { id: 'side', type: 'line', x: 1, y: 6, x2: 1, y2: 23, stroke_mm: 0.3 },
      { id: 'b1', type: 'barcode', x: 18, y: 12, w: 28, h: 10, rotate: 0, symbology: 'code128', data: 'FEED', show_text: false },
      { id: 'q1', type: 'qr', x: 5, y: 8, w: 10, h: 10, rotate: 0, data: 'feed', ecc: 'L' },
    ]),
  });
}

export const FIXTURES = fixtures;
