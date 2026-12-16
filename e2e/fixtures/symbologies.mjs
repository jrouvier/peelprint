// One case per barcode symbology the template model exposes (model.js
// SYMBOLOGIES), plus the separate `qr` object type. `expect` is the text
// zxing-wasm must read back and `format` its name for the symbology. Check
// digits that the encoder appends are part of `expect`.
//
// Every symbol has a generous quiet zone: the box sits well inside the label.

const linear = (id, symbology, data, { w = 44, h = 14, show_text = false, label = [60, 22] } = {}) => ({
  label,
  object: { id: 'b1', type: 'barcode', x: (label[0] - w) / 2, y: (label[1] - h) / 2, w, h, rotate: 0, symbology, data, show_text },
});
const square = (symbology, data, size = 18, label = [34, 30]) => ({
  label,
  object: { id: 'b1', type: 'barcode', x: (label[0] - size) / 2, y: (label[1] - size) / 2, w: size, h: size, rotate: 0, symbology, data, show_text: false },
});

export const SYMBOLOGY_CASES = [
  { id: 'code128', format: 'Code128', expect: 'PEEL-0042', ...linear('code128', 'code128', 'PEEL-0042') },
  { id: 'code128-text', format: 'Code128', expect: 'Shelf A7', ...linear('code128-text', 'code128', 'Shelf A7', { show_text: true }) },
  { id: 'gs1-128', format: 'Code128', expect: '(01)09506000134352(17)261231', ...linear('gs1-128', 'gs1-128', '(01)09506000134352(17)261231', { w: 56, label: [76, 22] }) },
  { id: 'code39', format: 'Code39', expect: 'PEEL42', ...linear('code39', 'code39', 'PEEL42') },
  { id: 'code93', format: 'Code93', expect: 'PEEL93', ...linear('code93', 'code93', 'PEEL93') },
  { id: 'ean13', format: 'EAN13', expect: '5901234123457', ...linear('ean13', 'ean13', '590123412345', { w: 34, show_text: true, label: [50, 24] }) },
  { id: 'ean8', format: 'EAN8', expect: '96385074', ...linear('ean8', 'ean8', '9638507', { w: 26, show_text: true, label: [40, 24] }) },
  // zxing reports UPC-A and UPC-E as the 13-digit EAN-13 number they stand
  // for: 036000291452 is 0036000291452, and UPC-E 01234565 expands to
  // UPC-A 012345000065.
  { id: 'upca', format: 'UPCA', expect: '0036000291452', ...linear('upca', 'upca', '03600029145', { w: 34, show_text: true, label: [50, 24] }) },
  { id: 'upce', format: 'UPCE', expect: '0012345000065', ...linear('upce', 'upce', '0123456', { w: 20, show_text: true, label: [36, 24] }) },
  // ITF-14 always takes barcode.js's fallback path (bars exact, text drawn
  // from the one-pixel raster), so it always warns "barcode-unverified".
  { id: 'itf14', format: 'ITF', expect: '15400141288763', warnings: ['barcode-unverified'], ...linear('itf14', 'itf14', '1540014128876', { w: 62, h: 22, show_text: true, label: [82, 32] }) },
  { id: 'interleaved2of5', format: 'ITF', expect: '12345678', ...linear('interleaved2of5', 'interleaved2of5', '12345678', { w: 30, label: [46, 22] }) },
  { id: 'codabar', format: 'Codabar', expect: 'A0123456789B', ...linear('codabar', 'codabar', 'A0123456789B') },
  { id: 'pdf417', format: 'PDF417', expect: 'PeelPrint PDF417', ...linear('pdf417', 'pdf417', 'PeelPrint PDF417', { w: 50, h: 16, label: [62, 24] }) },
  { id: 'datamatrix', format: 'DataMatrix', expect: 'PeelPrint DM 0042', ...square('datamatrix', 'PeelPrint DM 0042') },
  { id: 'azteccode', format: 'Aztec', expect: 'PeelPrint Aztec', ...square('azteccode', 'PeelPrint Aztec') },
  { id: 'qrcode', format: 'QRCode', expect: 'https://example.com/qr', ...square('qrcode', 'https://example.com/qr') },
  {
    id: 'qr-object',
    format: 'QRCode',
    expect: 'https://example.com/peelprint?n=0042',
    label: [34, 30],
    object: { id: 'q1', type: 'qr', x: 8, y: 6, w: 18, h: 18, rotate: 0, data: 'https://example.com/peelprint?n=0042', ecc: 'H' },
  },
];
