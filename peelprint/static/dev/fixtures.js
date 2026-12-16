// Fixture templates for the renderer demo page and for golden tests.
// Each entry: { id, title, note?, template, vars?, n? }.
// Image assets named demo-photo, demo-logo and demo-svg are produced by
// render-demo.js; nothing here needs a server.

const base = (name, width_mm, height_mm, extra = {}) => ({
  peelprint: 1,
  name,
  media: { width_mm, height_mm, stock: null },
  orientation: width_mm >= height_mm ? 'landscape' : 'portrait',
  shape: 'rect',
  variables: [],
  objects: [],
  ...extra,
});

const text = (id, x, y, w, h, str, extra = {}) => ({
  id, type: 'text', x, y, w, h, rotate: 0, text: str, font: 'Inter', size_pt: 10, weight: 400, italic: false,
  align: 'left', valign: 'top', fit: 'none', line_height: 1.2, invert: false, ...extra,
});
const frame = (id, x, y, w, h) => ({ id, type: 'rect', x, y, w, h, stroke_mm: 0.1, fill: false, radius_mm: 0 });

export const FIXTURES = [
  {
    id: 'design-example',
    title: 'DESIGN.md §4 example (pantry jar)',
    vars: { item: 'Basmati rice', sku: 'PP-000123' },
    template: base('Pantry jar', 88.9, 28.6, {
      variables: [
        { key: 'item', label: 'Item', default: '' },
        { key: 'date', label: 'Date', default: '{{today}}' },
        { key: 'sku', label: 'SKU', default: '' },
      ],
      objects: [
        { id: 'o5', type: 'rect', x: 1, y: 1, w: 86.9, h: 26.6, stroke_mm: 0.4, fill: false, radius_mm: 2 },
        text('o1', 3, 2, 82, 13, '{{item}}', { size_pt: 22, weight: 700, align: 'center', valign: 'middle', fit: 'shrink', line_height: 1.1 }),
        { id: 'o6', type: 'line', x: 3, y: 15.5, x2: 85.9, y2: 15.5, stroke_mm: 0.3 },
        { id: 'o2', type: 'barcode', x: 3, y: 17, w: 34, h: 9, symbology: 'code128', data: '{{sku}}', show_text: false },
        text('o8', 39, 17, 28, 9, 'Packed {{date}}\n{{sku}}', { font: 'JetBrains Mono', size_pt: 7, valign: 'middle' }),
        { id: 'o3', type: 'qr', x: 72, y: 16.5, w: 10, h: 10, data: 'https://example.com/p/{{sku}}', ecc: 'M' },
      ],
    }),
  },
  {
    id: 'all-types',
    title: 'Every object type',
    template: base('All types', 100, 60, {
      objects: [
        text('t1', 2, 2, 60, 8, 'Text: Inter 14 pt bold', { size_pt: 14, weight: 700 }),
        text('t2', 2, 10, 60, 6, 'Italic, right aligned', { italic: true, align: 'right', size_pt: 10 }),
        text('t3', 2, 17, 30, 8, 'INVERTED', { invert: true, align: 'center', valign: 'middle', weight: 700, size_pt: 12 }),
        { id: 'b1', type: 'barcode', x: 2, y: 28, w: 40, h: 12, symbology: 'code128', data: 'PEEL-0042', show_text: true },
        { id: 'q1', type: 'qr', x: 46, y: 26, w: 16, h: 16, data: 'https://example.com/peelprint', ecc: 'M' },
        { id: 'i1', type: 'image', x: 66, y: 2, w: 32, h: 24, asset: 'demo-photo', dither: 'atkinson', threshold: 128, invert: false, fit: 'cover' },
        { id: 'r1', type: 'rect', x: 66, y: 28, w: 14, h: 10, stroke_mm: 0.5, fill: false, radius_mm: 0 },
        { id: 'r2', type: 'rect', x: 82, y: 28, w: 16, h: 10, stroke_mm: 0.5, fill: false, radius_mm: 3 },
        { id: 'r3', type: 'rect', x: 66, y: 40, w: 14, h: 8, stroke_mm: 0, fill: true, radius_mm: 2 },
        { id: 'r4', type: 'rect', x: 82, y: 40, w: 16, h: 8, stroke_mm: 0, fill: true, radius_mm: 0 },
        { id: 'e1', type: 'ellipse', x: 2, y: 44, w: 20, h: 14, stroke_mm: 0.6, fill: false },
        { id: 'e2', type: 'ellipse', x: 24, y: 44, w: 14, h: 14, stroke_mm: 0, fill: true },
        { id: 'e3', type: 'ellipse', x: 40, y: 48, w: 22, h: 8, stroke_mm: 0.3, fill: false },
        { id: 'l1', type: 'line', x: 66, y: 51, x2: 98, y2: 51, stroke_mm: 0.3 },
        { id: 'l2', type: 'line', x: 66, y: 53, x2: 98, y2: 53, stroke_mm: 1 },
        { id: 'l3', type: 'line', x: 64, y: 2, x2: 64, y2: 58, stroke_mm: 0.2 },
        { id: 'l4', type: 'line', x: 66, y: 58, x2: 98, y2: 54.5, stroke_mm: 0.4 },
      ],
    }),
  },
  {
    id: 'rotations',
    title: 'rotate 0 / 90 / 180 / 270',
    note: 'Each column is one rotation. Boxes are the object footprints; content turns clockwise inside them.',
    template: base('Rotations', 100, 78, {
      objects: [0, 90, 180, 270].flatMap((rot, i) => {
        const x = 2 + i * 25;
        const wide = rot === 0 || rot === 180;
        const tb = wide ? { x, y: 2, w: 22, h: 7 } : { x: x + 7, y: 2, w: 7, h: 16 };
        const bb = wide ? { x, y: 20, w: 22, h: 8 } : { x: x + 6, y: 19, w: 9, h: 22 };
        const ib = wide ? { x: x + 2, y: 60, w: 18, h: 12 } : { x: x + 5, y: 58, w: 12, h: 18 };
        return [
          frame(`f${rot}a`, tb.x, tb.y, tb.w, tb.h),
          text(`t${rot}`, tb.x, tb.y, tb.w, tb.h, `Rot ${rot}`, { rotate: rot, size_pt: 11, weight: 700, valign: 'middle' }),
          { id: `b${rot}`, type: 'barcode', ...bb, rotate: rot, symbology: 'code128', data: `R${rot}`, show_text: true },
          { id: `q${rot}`, type: 'qr', x: x + 6, y: 44, w: 10, h: 10, rotate: rot, data: `ROT${rot}`, ecc: 'M' },
          frame(`f${rot}i`, ib.x, ib.y, ib.w, ib.h),
          { id: `i${rot}`, type: 'image', ...ib, rotate: rot, asset: 'demo-logo', dither: 'threshold', threshold: 128, invert: false, fit: 'contain' },
        ];
      }),
    }),
  },
  {
    id: 'text-fit',
    title: 'Text fit: none / shrink / grow',
    note: 'Thin frames are the text boxes. Left column short text, right column long text.',
    template: base('Text fit', 100, 64, {
      objects: [
        ...['none', 'shrink', 'grow'].flatMap((fit, i) => {
          const y = 2 + i * 14;
          return [
            frame(`fs${i}`, 2, y, 46, 12),
            text(`s${i}`, 2, y, 46, 12, `${fit}: Salt`, { fit, size_pt: 14, align: 'center', valign: 'middle', weight: 700 }),
            frame(`fl${i}`, 52, y, 46, 12),
            text(`l${i}`, 52, y, 46, 12, `${fit}: a rather long label text that will not fit on one line`, {
              fit, size_pt: 14, align: 'center', valign: 'middle', weight: 700,
            }),
          ];
        }),
        frame('fg1', 2, 45, 30, 17),
        text('g1', 2, 45, 30, 17, 'GROW', { fit: 'grow', font: 'Archivo Black', align: 'center', valign: 'middle', line_height: 1 }),
        frame('fg2', 34, 45, 30, 17),
        text('g2', 34, 45, 30, 17, 'Line one\nLine two\nThree', { fit: 'grow', align: 'center', valign: 'middle', line_height: 1.1 }),
        frame('fg3', 66, 45, 32, 17),
        text('g3', 66, 45, 32, 17, 'shrink keeps explicit\nline breaks and wraps the rest of the words', {
          fit: 'shrink', size_pt: 12, font: 'Roboto Condensed', valign: 'bottom', align: 'right',
        }),
      ],
    }),
  },
  {
    id: 'text-styles',
    title: 'Fonts, weights, alignment, line height, invert',
    template: base('Text styles', 100, 62, {
      objects: [
        text('a1', 2, 2, 50, 5, 'Inter Regular 0123456789', { size_pt: 9 }),
        text('a2', 2, 7, 50, 5, 'Inter Bold Italic', { size_pt: 9, weight: 700, italic: true }),
        text('a3', 2, 12, 50, 5, 'Atkinson Hyperlegible Il1 O0', { size_pt: 9, font: 'Atkinson Hyperlegible' }),
        text('a4', 2, 17, 50, 5, 'Atkinson Bold', { size_pt: 9, font: 'Atkinson Hyperlegible', weight: 700 }),
        text('a5', 2, 22, 50, 5, 'Roboto Condensed for narrow labels', { size_pt: 9, font: 'Roboto Condensed' }),
        text('a6', 2, 27, 50, 5, 'JetBrains Mono 192.168.0.1', { size_pt: 9, font: 'JetBrains Mono' }),
        text('a7', 2, 32, 50, 6, 'Archivo Black', { size_pt: 12, font: 'Archivo Black' }),
        text('a8', 2, 39, 50, 4, 'Tiny 5 pt text: the quick brown fox 0123456789', { size_pt: 5 }),
        text('a9', 2, 43, 50, 4, 'Tiny 5 pt Atkinson: the quick brown fox 0123456789', { size_pt: 5, font: 'Atkinson Hyperlegible' }),
        ...['left', 'center', 'right'].flatMap((align, i) => ['top', 'middle', 'bottom'].flatMap((valign, j) => {
          const x = 56 + i * 14.5;
          const y = 2 + j * 10;
          return [frame(`fa${i}${j}`, x, y, 13.5, 9), text(`al${i}${j}`, x, y, 13.5, 9, `${align}\n${valign}`, { align, valign, size_pt: 6 })];
        })),
        frame('flh1', 56, 33, 20, 14),
        text('lh1', 56, 33, 20, 14, 'line\nheight\n1.0', { line_height: 1, size_pt: 8 }),
        frame('flh2', 78, 33, 20, 14),
        text('lh2', 78, 33, 20, 14, 'line\nheight\n1.6', { line_height: 1.6, size_pt: 8 }),
        text('inv1', 2, 49, 46, 11, 'INVERT {{n:03}}', { invert: true, align: 'center', valign: 'middle', size_pt: 16, weight: 700 }),
        text('inv2', 56, 49, 42, 11, 'inverted, grow', { invert: true, fit: 'grow', align: 'center', valign: 'middle', font: 'Roboto Condensed', weight: 700 }),
      ],
    }),
    n: 7,
  },
  {
    id: 'barcodes',
    title: 'Barcodes: Code 128, QR and friends',
    note: 'Module widths are whole device pixels; the page lists them and checks pixel runs.',
    template: base('Barcodes', 100, 62, {
      objects: [
        { id: 'c128', type: 'barcode', x: 3, y: 3, w: 42, h: 12, symbology: 'code128', data: 'PEEL-0042', show_text: false },
        { id: 'c128t', type: 'barcode', x: 3, y: 18, w: 42, h: 14, symbology: 'code128', data: 'PEEL-0042', show_text: true },
        { id: 'ean', type: 'barcode', x: 3, y: 35, w: 34, h: 16, symbology: 'ean13', data: '5901234123457', show_text: true },
        { id: 'c39', type: 'barcode', x: 3, y: 53, w: 42, h: 7, symbology: 'code39', data: 'ABC-123', show_text: false },
        { id: 'qrM', type: 'qr', x: 50, y: 3, w: 20, h: 20, data: 'https://example.com/peelprint', ecc: 'M' },
        { id: 'qrH', type: 'qr', x: 74, y: 3, w: 20, h: 20, data: 'https://example.com/peelprint', ecc: 'H' },
        { id: 'dm', type: 'barcode', x: 50, y: 27, w: 12, h: 12, symbology: 'datamatrix', data: 'PEEL-0042' },
        { id: 'az', type: 'barcode', x: 65, y: 27, w: 12, h: 12, symbology: 'azteccode', data: 'PEEL-0042' },
        { id: 'upc', type: 'barcode', x: 50, y: 42, w: 30, h: 12, symbology: 'upca', data: '012345678905', show_text: true },
        { id: 'pdf', type: 'barcode', x: 50, y: 55, w: 46, h: 6, symbology: 'pdf417', data: 'PeelPrint' },
        { id: 'bad', type: 'barcode', x: 83, y: 27, w: 14, h: 12, symbology: 'ean13', data: 'not digits', show_text: false },
      ],
    }),
  },
  {
    id: 'images',
    title: 'Images: dither methods and fit',
    note: 'Top row: threshold, Floyd-Steinberg, Atkinson, Atkinson inverted. Bottom: contain, cover, stretch, SVG.',
    template: base('Images', 100, 60, {
      objects: [
        ...['threshold', 'floyd-steinberg', 'atkinson'].map((dither, i) => ({
          id: `d${i}`, type: 'image', x: 2 + i * 24.5, y: 2, w: 23, h: 27, asset: 'demo-photo', dither, threshold: 128, invert: false, fit: 'cover',
        })),
        { id: 'd3', type: 'image', x: 75.5, y: 2, w: 23, h: 27, asset: 'demo-photo', dither: 'atkinson', threshold: 128, invert: true, fit: 'cover' },
        ...['contain', 'cover', 'stretch'].flatMap((fit, i) => [
          frame(`ff${i}`, 2 + i * 24.5, 32, 23, 26),
          { id: `f${i}`, type: 'image', x: 2 + i * 24.5, y: 32, w: 23, h: 26, asset: 'demo-logo', dither: 'threshold', threshold: 128, invert: false, fit },
        ]),
        frame('fsvg', 75.5, 32, 23, 26),
        { id: 'svg', type: 'image', x: 75.5, y: 32, w: 23, h: 26, asset: 'demo-svg', dither: 'threshold', threshold: 128, invert: false, fit: 'contain' },
      ],
    }),
  },
  {
    id: 'shape-rounded',
    title: 'Label shape: rounded (clipped)',
    template: base('Rounded', 60, 30, {
      shape: 'rounded',
      objects: [
        { id: 'bg', type: 'rect', x: -2, y: -2, w: 64, h: 34, stroke_mm: 0, fill: true, radius_mm: 0 },
        text('t', 6, 6, 48, 18, 'ROUNDED', { invert: true, align: 'center', valign: 'middle', size_pt: 20, weight: 700 }),
      ],
    }),
  },
  {
    id: 'shape-ellipse',
    title: 'Label shape: ellipse (clipped)',
    template: base('Round', 40, 40, {
      shape: 'ellipse',
      objects: [
        { id: 'bg', type: 'rect', x: 0, y: 0, w: 40, h: 40, stroke_mm: 0, fill: true, radius_mm: 0 },
        text('t', 6, 12, 28, 16, 'ROUND', { invert: true, fit: 'grow', align: 'center', valign: 'middle', weight: 700 }),
      ],
    }),
  },
  {
    id: 'variables',
    title: 'Variables, built-ins, escapes, undefined keys',
    vars: { item: 'Flour', dir: 'home' },
    n: 42,
    template: base('Variables', 100, 40, {
      variables: [
        { key: 'item', label: 'Item', default: '' },
        { key: 'date', label: 'Date', default: '{{today:%b %d, %Y}}' },
        { key: 'dir', label: 'Dir', default: '' },
      ],
      objects: [
        text('v1', 2, 2, 96, 5, 'item={{item}}  date={{date}}  today={{today}}  time={{time}}', { size_pt: 8, font: 'JetBrains Mono' }),
        text('v2', 2, 8, 96, 5, 'n={{n}}  n:04={{n:04}}  fmt={{today:%A %d %B %Y}}', { size_pt: 8, font: 'JetBrains Mono' }),
        text('v3', 2, 14, 96, 5, 'escaped: \\{{item}}   path: C:\\\\{{dir}}\\file   lone: { } }}', { size_pt: 8, font: 'JetBrains Mono' }),
        text('v4', 2, 20, 96, 5, 'undefined stays visible: {{iten}} and {{n:xx}}', { size_pt: 8, font: 'JetBrains Mono' }),
        { id: 'v5', type: 'barcode', x: 2, y: 27, w: 50, h: 11, symbology: 'code128', data: 'SN-{{n:06}}', show_text: true },
        { id: 'v6', type: 'qr', x: 84, y: 25, w: 14, h: 14, data: '{{item}}/{{n}}', ecc: 'L' },
      ],
    }),
  },
];
