// render.js without a browser: everything that does not need the canvas to
// draw (square rects, straight lines, barcodes, shape clipping, variables,
// warnings) runs against a stub that only hands out pixel buffers. Text,
// images, ellipses and rounded corners are checked in a real browser with
// static/dev/render-demo.html.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { render, renderDetailed, clipToShape, setCanvasFactory } from '../peelprint/static/js/render.js';
import { pixelRuns, prepareUpload, unpack1bit, base64ToBytes, rotateBitmap } from '../peelprint/static/js/bitmap.js';
import { renderBarcode } from '../peelprint/static/js/barcode.js';

function stubCanvas(width = 1, height = 1) {
  const canvas = { width, height };
  const fail = (name) => () => { throw new Error(`stub canvas cannot ${name}`); };
  canvas.ctx = {
    canvas,
    createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
    save() {}, restore() {}, setTransform() {}, clearRect() {}, beginPath() {}, rect() {}, clip() {},
    getImageData: fail('getImageData'), measureText: fail('measureText'),
  };
  canvas.getContext = () => canvas.ctx;
  return canvas;
}
const createCanvas = (w, h) => stubCanvas(w, h);

// 25.4 x 12.7 mm at 300 dpi = 300 x 150 px, 1 mm = 11.811 px; at 254 dpi 1 mm = 10 px.
const label = (objects, extra = {}) => ({
  peelprint: 1, name: 't', media: { width_mm: 25.4, height_mm: 12.7 }, shape: 'rect', variables: [], objects, ...extra,
});
const at = (bmp, x, y) => bmp.data[y * bmp.width + x];
const ink = (bmp) => bmp.data.reduce((a, b) => a + b, 0);
const OPTS = { dpi: 254, createCanvas };

test('render() returns opaque black-and-white ImageData of the label size', () => {
  const t = label([{ id: 'r', type: 'rect', x: 1, y: 1, w: 2, h: 3, stroke_mm: 0, fill: true }]);
  const img = render(t, {}, OPTS);
  assert.deepEqual([img.width, img.height], [254, 127]);
  assert.equal(img.data.length, 254 * 127 * 4);
  const px = (x, y) => [...img.data.subarray((y * 254 + x) * 4, (y * 254 + x) * 4 + 4)];
  assert.deepEqual(px(0, 0), [255, 255, 255, 255]);
  assert.deepEqual(px(10, 10), [0, 0, 0, 255]);
  assert.deepEqual(px(29, 39), [0, 0, 0, 255]);
  assert.deepEqual(px(30, 39), [255, 255, 255, 255]);
  assert.deepEqual(px(29, 40), [255, 255, 255, 255]);
  const values = new Set(img.data);
  assert.deepEqual([...values].sort((a, b) => a - b), [0, 255]);
});

test('size: defaults from media and dpi, overridable, dpi required', () => {
  const t = label([]);
  assert.deepEqual([render(t, {}, { dpi: 300, createCanvas }).width, render(t, {}, { dpi: 300, createCanvas }).height], [300, 150]);
  const r = renderDetailed(t, {}, { dpi: 203, createCanvas });
  assert.deepEqual([r.widthPx, r.heightPx, r.dpi], [203, 102, 203]);
  const o = renderDetailed(t, {}, { dpi: 203, widthPx: 208, heightPx: 100, createCanvas });
  assert.deepEqual([o.bitmap.width, o.bitmap.height], [208, 100]);
  assert.throws(() => render(t, {}, { createCanvas }), /dpi is required/);
  assert.equal(renderDetailed(t, {}, { ...OPTS, imageData: false }).imageData, null);
});

test('rect: filled, stroked inside the box, stroke at least one pixel', () => {
  const filled = renderDetailed(label([{ id: 'r', type: 'rect', x: 2, y: 1, w: 5, h: 4, fill: true, stroke_mm: 0 }]), {}, OPTS).bitmap;
  assert.equal(ink(filled), 50 * 40);
  assert.deepEqual(pixelRuns(filled, 10).runs, [20, 50, 184]);
  assert.deepEqual(pixelRuns(filled, 20, true).runs, [10, 40, 77]);

  const stroked = renderDetailed(label([{ id: 'r', type: 'rect', x: 2, y: 1, w: 5, h: 4, fill: false, stroke_mm: 0.3 }]), {}, OPTS).bitmap;
  assert.deepEqual(pixelRuns(stroked, 10).runs, [20, 50, 184], 'top edge row is solid');
  assert.deepEqual(pixelRuns(stroked, 30).runs, [20, 3, 44, 3, 184], '0.3 mm = 3 px, inside the 50 px box');
  assert.deepEqual(pixelRuns(stroked, 45, true).runs, [10, 3, 34, 3, 77]);
  assert.equal(ink(stroked), 50 * 40 - 44 * 34);

  const hair = renderDetailed(label([{ id: 'r', type: 'rect', x: 2, y: 1, w: 5, h: 4, stroke_mm: 0.01 }]), {}, OPTS);
  assert.deepEqual(pixelRuns(hair.bitmap, 30).runs, [20, 1, 48, 1, 184]);
  assert.equal(hair.objects[0].strokePx, 1);
  const none = renderDetailed(label([{ id: 'r', type: 'rect', x: 2, y: 1, w: 5, h: 4, stroke_mm: 0, fill: false }]), {}, OPTS);
  assert.equal(ink(none.bitmap), 0);
  const thick = renderDetailed(label([{ id: 'r', type: 'rect', x: 2, y: 1, w: 5, h: 4, stroke_mm: 2.5 }]), {}, OPTS);
  assert.equal(ink(thick.bitmap), 50 * 40, 'a stroke wider than half the box fills it');
});

test('rect is clipped to the label and may start off it', () => {
  const b = renderDetailed(label([{ id: 'r', type: 'rect', x: -1, y: -1, w: 3, h: 3, fill: true, stroke_mm: 0 }]), {}, OPTS).bitmap;
  assert.equal(ink(b), 20 * 20);
  const off = renderDetailed(label([{ id: 'r', type: 'rect', x: 40, y: 40, w: 3, h: 3, fill: true, stroke_mm: 0 }]), {}, OPTS).bitmap;
  assert.equal(ink(off), 0);
});

test('lines: horizontal and vertical are whole pixels, centred on the coordinate', () => {
  const b = renderDetailed(label([
    { id: 'h', type: 'line', x: 1, y: 5, x2: 11, y2: 5, stroke_mm: 0.4 },
    { id: 'v', type: 'line', x: 20, y: 2, x2: 20, y2: 9, stroke_mm: 0.2 },
    { id: 'back', type: 'line', x: 24, y: 11, x2: 22, y2: 11, stroke_mm: 0.1 },
  ]), {}, OPTS).bitmap;
  assert.deepEqual(pixelRuns(b, 50).runs, [10, 100, 89, 2, 53], 'row through the horizontal line and the vertical one');
  assert.deepEqual(pixelRuns(b, 30, true).runs, [48, 4, 75], '0.4 mm = 4 px centred on y = 50');
  assert.deepEqual(pixelRuns(b, 199, true).runs, [20, 70, 37], 'vertical line from y=20 to 90');
  assert.deepEqual(pixelRuns(b, 110).runs, [220, 20, 14], 'end points may be given right to left');
});

test('later objects cover earlier ones; barcodes are opaque', () => {
  const t = label([
    { id: 'bg', type: 'rect', x: 0, y: 0, w: 25.4, h: 12.7, fill: true, stroke_mm: 0 },
    { id: 'q', type: 'qr', x: 2, y: 2, w: 8, h: 8, data: 'HELLO', ecc: 'L' },
  ]);
  const r = renderDetailed(t, {}, OPTS);
  const q = r.objects[1];
  assert.equal(q.modulesWide, 21);
  assert.equal(q.moduleWidthPx, 3, '80 px box / 21 modules -> 3 px');
  assert.deepEqual(q.symbolPx, { w: 63, h: 63 });
  // Centred in its 80 px box: starts at 20 + floor((80 - 63) / 2) = 28.
  const row = pixelRuns(r.bitmap, 28).runs;
  assert.equal(row[0], 28 + 21, 'black background runs into the 7-module finder edge');
  assert.ok(row.slice(1, -1).every((n) => n % 3 === 0), 'every run inside the symbol is whole modules');
  const expected = renderBarcode({ symbology: 'qrcode', text: 'HELLO', widthPx: 80, heightPx: 80, ecc: 'L' }).bitmap;
  for (let y = 0; y < 63; y++) for (let x = 0; x < 63; x++) {
    if (at(r.bitmap, 28 + x, 28 + y) !== expected.data[y * 63 + x]) assert.fail(`pixel ${x},${y}`);
  }
});

test('padding on a QR code or barcode: a white box, with the symbol inside the padding', () => {
  const qr = (extra) => ({ id: 'q', type: 'qr', x: 2, y: 2, w: 8, h: 8, data: 'HELLO', ecc: 'L', ...extra });
  const bg = { id: 'bg', type: 'rect', x: 0, y: 0, w: 25.4, h: 12.7, fill: true, stroke_mm: 0 };
  // No padding, or none asked for: the same label.
  assert.deepEqual(renderDetailed(label([bg, qr({ padding_mm: 0 })]), {}, OPTS).bitmap.data, renderDetailed(label([bg, qr({})]), {}, OPTS).bitmap.data);

  // 1 mm is 10 px: the 80 px box at 20 leaves 60 px for the code, which gives
  // 2 px modules (42 px), centred at 30 + floor((60 - 42) / 2) = 39.
  const r = renderDetailed(label([bg, qr({ padding_mm: 1 })]), {}, OPTS);
  const q = r.objects[1];
  assert.equal(q.moduleWidthPx, 2);
  assert.deepEqual(q.symbolPx, { w: 42, h: 42 });
  assert.deepEqual(q.box, { x: 20, y: 20, w: 80, h: 80 }, 'the footprint is the whole box');
  assert.deepEqual(r.warnings, []);
  const expected = renderBarcode({ symbology: 'qrcode', text: 'HELLO', widthPx: 60, heightPx: 60, ecc: 'L' }).bitmap;
  for (let y = 0; y < 127; y++) for (let x = 0; x < 254; x++) {
    const inBox = x >= 20 && x < 100 && y >= 20 && y < 100;
    const inSymbol = x >= 39 && x < 81 && y >= 39 && y < 81;
    // Black background, a white box, and the symbol pixel for pixel.
    const want = !inBox ? 1 : (inSymbol ? expected.data[(y - 39) * 42 + (x - 39)] : 0);
    if (at(r.bitmap, x, y) !== want) assert.fail(`pixel ${x},${y}`);
  }

  // A turned barcode: the same symbol as in a box smaller by the padding.
  const bar = (rotate, extra) => ({ id: 'b', type: 'barcode', x: 1, y: 1, w: rotate ? 8 : 22, h: rotate ? 22 : 8, rotate, symbology: 'code128', data: 'XY-9', ...extra });
  const reference = renderBarcode({ symbology: 'code128', text: 'XY-9', widthPx: 200, heightPx: 60 }).bitmap;
  for (const rotate of [0, 90]) {
    const t = renderDetailed(label([bg, bar(rotate, { padding_mm: 1 })], { media: { width_mm: 25.4, height_mm: 25.4 } }), {}, OPTS);
    const want = rotateBitmap(reference, rotate);
    const { box, symbolPx } = t.objects[1];
    assert.deepEqual(symbolPx, { w: want.width, h: want.height }, `rotate ${rotate}`);
    const ox = box.x + 10 + Math.floor((box.w - 20 - symbolPx.w) / 2);
    const oy = box.y + 10 + Math.floor((box.h - 20 - symbolPx.h) / 2);
    for (let y = 0; y < box.h; y++) for (let x = 0; x < box.w; x++) {
      const sx = box.x + x - ox;
      const sy = box.y + y - oy;
      const inSymbol = sx >= 0 && sx < symbolPx.w && sy >= 0 && sy < symbolPx.h;
      if (at(t.bitmap, box.x + x, box.y + y) !== (inSymbol ? want.data[sy * symbolPx.w + sx] : 0)) assert.fail(`rotate ${rotate} pixel ${x},${y}`);
    }
    assert.equal(at(t.bitmap, box.x - 1, box.y + 5), 1, 'the background is untouched outside the box');
  }

  // The padding counts when a code does not fit.
  const tight = renderDetailed(label([qr({ w: 3, h: 3, padding_mm: 1 })]), {}, OPTS);
  assert.deepEqual(tight.warnings.map((w) => w.code), ['barcode-too-small']);
  assert.match(tight.warnings[0].message, /at least 4\.1 x 4\.1 mm at this resolution with its padding/);
  assert.match(renderDetailed(label([qr({ w: 1, h: 1 })]), {}, OPTS).warnings[0].message, /at least 2\.1 x 2\.1 mm at this resolution; it overflows/);
});

test('barcode: variables are substituted, modules exact, rotation is a pixel permutation', () => {
  const make = (rotate, w, h) => label([
    { id: 'b', type: 'barcode', x: 1, y: 1, w, h, rotate, symbology: 'code128', data: '{{sku}}', show_text: false },
  ], { variables: [{ key: 'sku', label: 'SKU', default: 'AB12' }], media: { width_mm: 25.4, height_mm: 25.4 } });
  const flat = renderDetailed(make(0, 20, 6), { sku: 'XY-9' }, OPTS);
  const info = flat.objects[0];
  assert.equal(info.text, 'XY-9');
  assert.equal(info.moduleWidthPx, 2, '200 px / 79 modules -> 2 px');
  assert.deepEqual(info.symbolPx, { w: 158, h: 60 });
  const reference = renderBarcode({ symbology: 'code128', text: 'XY-9', widthPx: 200, heightPx: 60 }).bitmap;
  const x0 = 10 + Math.floor((200 - 158) / 2);
  assert.deepEqual(pixelRuns(flat.bitmap, 30).runs.slice(1, -1), pixelRuns(reference, 0).runs);
  assert.equal(pixelRuns(flat.bitmap, 30).runs[0], x0);
  assert.ok(pixelRuns(reference, 0).runs.every((n) => n % 2 === 0));

  assert.equal(renderDetailed(make(0, 20, 6), {}, OPTS).objects[0].text, 'AB12', 'default value');

  for (const rotate of [90, 180, 270]) {
    const turned = renderDetailed(make(rotate, rotate === 180 ? 20 : 6, rotate === 180 ? 6 : 20), { sku: 'XY-9' }, OPTS);
    const want = rotateBitmap(reference, rotate);
    const sym = turned.objects[0].symbolPx;
    assert.deepEqual(sym, { w: want.width, h: want.height }, `rotate ${rotate}`);
    const box = turned.objects[0].box;
    const ox = box.x + Math.floor((box.w - sym.w) / 2);
    const oy = box.y + Math.floor((box.h - sym.h) / 2);
    for (let y = 0; y < sym.h; y++) for (let x = 0; x < sym.w; x++) {
      if (at(turned.bitmap, ox + x, oy + y) !== want.data[y * sym.w + x]) assert.fail(`rotate ${rotate} pixel ${x},${y}`);
    }
    assert.equal(ink(turned.bitmap), ink(flat.bitmap));
  }
});

test('warnings: undefined variables, bad barcode data, too-small box, unknown type', () => {
  const t = label([
    { id: 'a', type: 'barcode', x: 1, y: 1, w: 20, h: 4, symbology: 'code128', data: '{{skew}}-{{n:03}}' },
    { id: 'c', type: 'barcode', x: 1, y: 6, w: 2, h: 2, symbology: 'code128', data: 'TOO-LONG-FOR-BOX' },
    { id: 'd', type: 'hologram', x: 0, y: 0 },
    { id: 'e', type: 'qr', x: 15, y: 6, w: 5, h: 5, data: '' },
  ], { variables: [{ key: 'sku', label: '', default: '{{oops}}' }] });
  const stub = stubCanvas();
  // The crossed placeholder box needs real drawing; let it read back empty pixels here.
  stub.ctx.getImageData = (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) });
  for (const k of ['strokeRect', 'moveTo', 'lineTo', 'stroke']) stub.ctx[k] = () => {};
  const r = renderDetailed(t, {}, { dpi: 254, canvas: stub, n: 7 });
  assert.deepEqual(r.undefined, ['oops', 'skew']);
  assert.equal(r.objects[0].text, '{{skew}}-007', 'the undefined key prints as written');
  assert.deepEqual(r.warnings.map((w) => `${w.objectId}:${w.code}`), [
    'null:undefined-variable', 'a:undefined-variable', 'c:barcode-too-small', 'null:unknown-object-type'.replace('null', 'd'),
    'e:barcode-error',
  ]);
  assert.match(r.warnings.find((w) => w.code === 'barcode-error').message, /empty/);
  assert.equal(r.objects.length, 3, 'the unknown object is skipped, the rest are reported');
  assert.equal(r.objects[1].moduleWidthPx, 1);
});

test('the template and vars are not modified', () => {
  const t = label([{ id: 'r', type: 'rect', x: 1, y: 1, w: 2, h: 2 }, { id: 'q', type: 'qr', x: 5, y: 1, w: 6, h: 6, data: '{{a}}' }],
    { variables: [{ key: 'a', label: '', default: 'x' }] });
  const vars = { a: 'value' };
  const before = JSON.stringify([t, vars]);
  renderDetailed(t, vars, OPTS);
  assert.equal(JSON.stringify([t, vars]), before);
});

test('canvas sources: factory option, canvas, ctx, global factory, none', () => {
  const t = label([{ id: 'r', type: 'rect', x: 1, y: 1, w: 2, h: 2, fill: true }]);
  const canvas = stubCanvas(10, 10);
  assert.equal(ink(renderDetailed(t, {}, { dpi: 254, canvas }).bitmap), 400);
  assert.deepEqual([canvas.width, canvas.height], [254, 127], 'a small canvas is enlarged');
  assert.equal(ink(renderDetailed(t, {}, { dpi: 254, ctx: stubCanvas(500, 500).ctx }).bitmap), 400);
  assert.throws(() => renderDetailed(t, {}, { dpi: 254 }), /no canvas available/);
  let made = 0;
  setCanvasFactory((w, h) => { made++; return stubCanvas(w, h); });
  renderDetailed(t, {}, { dpi: 254 });
  renderDetailed(t, {}, { dpi: 254 });
  assert.equal(made, 1, 'the scratch canvas is reused');
  setCanvasFactory(null);
});

test('clipToShape: rect leaves all, ellipse and rounded cut the corners symmetrically', () => {
  const full = (w, h) => ({ width: w, height: h, data: new Uint8Array(w * h).fill(1) });
  assert.equal(ink(clipToShape(full(40, 20), 'rect')), 800);

  const e = clipToShape(full(100, 100), 'ellipse');
  assert.ok(Math.abs(ink(e) - Math.PI * 2500) < 40, `disc area ${ink(e)}`);
  assert.equal(at(e, 0, 0), 0);
  assert.equal(at(e, 50, 0), 1);
  assert.equal(at(e, 0, 50), 1);
  assert.equal(at(e, 14, 14), 0);
  assert.equal(at(e, 15, 15), 1);
  assert.deepEqual(rotateBitmap(e, 90).data, e.data, 'a circle is symmetric under a quarter turn');
  const wide = clipToShape(full(200, 50), 'ellipse');
  assert.ok(Math.abs(ink(wide) - Math.PI * 100 * 25) < 60);
  assert.deepEqual(rotateBitmap(wide, 180).data, wide.data);

  const r = clipToShape(full(100, 60), 'rounded', 20);
  assert.ok(Math.abs(ink(r) - (6000 - (4 - Math.PI) * 400)) < 30, `rounded area ${ink(r)}`);
  assert.equal(at(r, 0, 0), 0);
  assert.equal(at(r, 5, 5), 0);
  assert.equal(at(r, 6, 6), 1);
  assert.equal(at(r, 20, 0), 1);
  assert.equal(at(r, 0, 20), 1);
  assert.deepEqual(rotateBitmap(r, 180).data, r.data);
  assert.deepEqual(pixelRuns(r, 30).runs, [100], 'the middle rows are untouched');
  assert.equal(ink(clipToShape(full(10, 10), 'rounded', 0)), 100);
});

test('template shape is applied by render, and can be switched off', () => {
  const t = label([{ id: 'bg', type: 'rect', x: -1, y: -1, w: 30, h: 20, fill: true, stroke_mm: 0 }], { shape: 'ellipse' });
  const clipped = renderDetailed(t, {}, OPTS).bitmap;
  assert.equal(at(clipped, 0, 0), 0);
  assert.equal(at(clipped, 127, 63), 1);
  assert.ok(Math.abs(ink(clipped) - Math.PI * 127 * 63.5) < 100);
  assert.equal(ink(renderDetailed(t, {}, { ...OPTS, clip: false }).bitmap), 254 * 127);
  const rounded = renderDetailed({ ...t, shape: 'rounded' }, {}, OPTS).bitmap;
  assert.equal(at(rounded, 0, 0), 0);
  assert.equal(at(rounded, 30, 0), 1, '3 mm corner radius = 30 px');
  assert.equal(at(rounded, 8, 8), 0);
  assert.equal(at(rounded, 9, 9), 1);
});

test('end to end: render, rotate for feed, pack, base64, and back', () => {
  const t = label([
    { id: 'top', type: 'line', x: 0, y: 0.5, x2: 25.4, y2: 0.5, stroke_mm: 1 },
    { id: 'q', type: 'qr', x: 8, y: 3, w: 9, h: 9, data: 'PEELPRINT', ecc: 'M' },
  ]);
  const { bitmap } = renderDetailed(t, {}, { dpi: 203, createCanvas });
  assert.deepEqual([bitmap.width, bitmap.height], [203, 102]);
  const up = prepareUpload(bitmap, { feedRotation: 90, encoding: '1bit' });
  assert.deepEqual([up.width_px, up.height_px], [102, 203]);
  const bytes = base64ToBytes(up.bitmap_b64);
  assert.equal(bytes.length, 13 * 203, 'ceil(102 / 8) bytes per row');
  const page = unpack1bit(bytes, 102, 203);
  // The design's top edge (the thick line) is the page's right-hand edge.
  assert.deepEqual(pixelRuns(page, 20).runs, [94, 8]);
  assert.equal(bytes[12] & 0x03, 0, 'the two padding bits of the 102-pixel row are zero');
  assert.deepEqual(rotateBitmap(page, 270), bitmap);
});
