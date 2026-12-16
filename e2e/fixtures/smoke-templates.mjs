// Templates the smoke tests store through the API. Both are on DYMO 30252
// address labels (88.9 x 28.6 mm; the CUPS DYMO queue reports 27.86 mm),
// with everything inside the printable area of the fake DYMO.

const media = { width_mm: 88.9, height_mm: 27.86, stock: 'dymo-30252' };

/** No variables, so the Print button prints straight away. `asset` is an uploaded image hash. */
export function shelfTag(asset) {
  return {
    peelprint: 1,
    name: 'Shelf tag',
    media,
    orientation: 'landscape',
    shape: 'rect',
    variables: [],
    objects: [
      { id: 'o1', type: 'rect', x: 7, y: 1.5, w: 79, h: 24.5, rotate: 0, stroke_mm: 0.4, fill: false, radius_mm: 1.5 },
      { id: 'o2', type: 'text', x: 9, y: 2.5, w: 44, h: 8, rotate: 0, text: 'Spice rack', font: 'Inter', size_pt: 16, weight: 700, italic: false, align: 'left', valign: 'middle', fit: 'shrink', line_height: 1.1, invert: false },
      { id: 'o3', type: 'line', x: 9, y: 11.5, x2: 53, y2: 11.5, stroke_mm: 0.3 },
      { id: 'o4', type: 'barcode', x: 9, y: 13, w: 42, h: 11, rotate: 0, symbology: 'code128', data: 'RACK-07', show_text: true },
      { id: 'o5', type: 'qr', x: 66, y: 5, w: 17, h: 17, rotate: 0, data: 'https://example.com/rack/7', ecc: 'M' },
      { id: 'o6', type: 'image', x: 55, y: 3, w: 9, h: 9, rotate: 0, asset, dither: 'atkinson', threshold: 128, invert: false, fit: 'contain' },
      { id: 'o7', type: 'ellipse', x: 56, y: 15, w: 7, h: 7, rotate: 0, stroke_mm: 0.4, fill: false },
    ],
  };
}

/** A variable and the serial counter, for the print form and CSV batches. */
export function pantryJar() {
  return {
    peelprint: 1,
    name: 'Pantry jar',
    media,
    orientation: 'landscape',
    shape: 'rect',
    variables: [{ key: 'item', label: 'Item', default: '' }],
    objects: [
      { id: 'o1', type: 'text', x: 9, y: 2, w: 74, h: 10, rotate: 0, text: '{{item}}', font: 'Inter', size_pt: 22, weight: 700, italic: false, align: 'center', valign: 'middle', fit: 'shrink', line_height: 1.1, invert: false },
      { id: 'o2', type: 'line', x: 9, y: 13, x2: 83, y2: 13, stroke_mm: 0.3 },
      { id: 'o3', type: 'barcode', x: 14, y: 14.5, w: 46, h: 10.5, rotate: 0, symbology: 'code128', data: 'SN{{n:04}}', show_text: true },
      { id: 'o4', type: 'text', x: 62, y: 15, w: 21, h: 9, rotate: 0, text: 'No. {{n}}', font: 'JetBrains Mono', size_pt: 10, weight: 700, italic: false, align: 'right', valign: 'middle', fit: 'shrink', line_height: 1.1, invert: false },
    ],
  };
}
