import { test } from 'node:test';
import assert from 'node:assert/strict';
import bwipjs from '../peelprint/static/vendor/bwip-js/bwip-js.mjs';
import { renderBarcode, matrixModules, BarcodeError, clearBarcodeCache, BWIPJS_VERSION } from '../peelprint/static/js/barcode.js';
import { pixelRuns } from '../peelprint/static/js/bitmap.js';
import { SYMBOLOGIES } from '../peelprint/static/js/model.js';

const SAMPLE = {
  code128: 'ABC-123',
  'gs1-128': '(01)09521234543213',
  code39: 'ABC 123',
  code93: 'TEST93',
  ean13: '5901234123457',
  ean8: '96385074',
  upca: '012345678905',
  upce: '01234565',
  itf14: '15400141288763',
  interleaved2of5: '12345670',
  codabar: 'A1234B',
  pdf417: 'PeelPrint PDF417',
  datamatrix: 'PeelPrint DM',
  azteccode: 'PeelPrint Aztec',
  qrcode: 'https://example.com/peelprint',
};

// Bar/space widths of row y, without the white margins.
function bars(bitmap, y) {
  const { first, runs } = pixelRuns(bitmap, y);
  const r = runs.slice();
  if (first === 0) r.shift();
  if (r.length % 2 === 0) r.pop();
  return r;
}

// Mirrors barcode.js: Code 93 always carries its mandatory check characters.
const encoderOpts = (symbology) => (symbology === 'code93' ? { includecheck: true } : {});

test('vendored bwip-js is the pinned version', () => {
  assert.match(BWIPJS_VERSION, /^4\.11\.4 /);
});

test('every listed symbology has a sample and renders', () => {
  assert.deepEqual(Object.keys(SAMPLE).sort(), Object.keys(SYMBOLOGIES).sort());
  for (const [symbology, text] of Object.entries(SAMPLE)) {
    const r = renderBarcode({ symbology, text, widthPx: 900, heightPx: 300 });
    assert.equal(r.fits, true, symbology);
    assert.ok(r.bitmap.width <= 900 && r.bitmap.height <= 300, symbology);
    assert.ok(r.moduleWidthPx >= 1 && Number.isInteger(r.moduleWidthPx), symbology);
    assert.ok(r.bitmap.data.some((v) => v === 1), symbology);
  }
});

// Symbologies whose bars are whole multiples of the module in the BWIPP data.
const INTEGER_LINEAR = ['code128', 'gs1-128', 'code39', 'code93', 'ean13', 'ean8', 'upca', 'upce', 'codabar'];

test('linear: at k = 1 the bitmap is the encoder\'s own bar/space widths', () => {
  for (const symbology of INTEGER_LINEAR) {
    const text = SAMPLE[symbology];
    const sbs = bwipjs.raw(SYMBOLOGIES[symbology].bcid, text, encoderOpts(symbology))[0].sbs.slice();
    if (sbs.length % 2 === 0) sbs.pop(); // trailing space
    const modules = sbs.reduce((a, b) => a + b, 0);
    const r = renderBarcode({ symbology, text, widthPx: modules, heightPx: 40 });
    assert.equal(r.moduleWidthPx, 1, symbology);
    assert.equal(r.bitmap.width, modules, symbology);
    assert.deepEqual(bars(r.bitmap, 0), sbs, symbology);
  }
});

test('linear: every bar and space is exactly k device pixels per module, k = 1..6', () => {
  for (const symbology of INTEGER_LINEAR) {
    const text = SAMPLE[symbology];
    const sbs = bwipjs.raw(SYMBOLOGIES[symbology].bcid, text, encoderOpts(symbology))[0].sbs.slice();
    if (sbs.length % 2 === 0) sbs.pop();
    const modules = sbs.reduce((a, b) => a + b, 0);
    for (let k = 1; k <= 6; k++) {
      // A box a little wider than k modules must still give exactly k, never a fraction more.
      const r = renderBarcode({ symbology, text, widthPx: modules * k + (k - 1), heightPx: 90 });
      assert.equal(r.moduleWidthPx, k, `${symbology} k=${k}`);
      assert.equal(r.bitmap.height, 90);
      assert.equal(r.verified, true);
      for (const y of [0, 45, 89]) {
        assert.deepEqual(bars(r.bitmap, y), sbs.map((m) => m * k), `${symbology} k=${k} row ${y}`);
      }
    }
  }
});

test('linear with text: bars stay exact, the symbol fills the box height', () => {
  for (const symbology of INTEGER_LINEAR) {
    const text = SAMPLE[symbology];
    const sbs = bwipjs.raw(SYMBOLOGIES[symbology].bcid, text, encoderOpts(symbology))[0].sbs.slice();
    if (sbs.length % 2 === 0) sbs.pop();
    for (const [w, h] of [[354, 106], [240, 72], [600, 200], [820, 150]]) {
      const plain = renderBarcode({ symbology, text, widthPx: w, heightPx: h });
      const r = renderBarcode({ symbology, text, widthPx: w, heightPx: h, showText: true });
      const label = `${symbology} ${w}x${h}`;
      assert.equal(r.verified, true, label);
      assert.ok(r.moduleWidthPx <= plain.moduleWidthPx, label);
      assert.ok(r.bitmap.width <= w && r.bitmap.height <= h, `${label}: ${r.bitmap.width}x${r.bitmap.height}`);
      if (r.fits) assert.equal(r.bitmap.height, h, label);
      assert.deepEqual(bars(r.bitmap, 2), sbs.map((m) => m * r.moduleWidthPx), label);
      // The text rows differ from the bar rows.
      assert.notDeepEqual(bars(r.bitmap, r.bitmap.height - 2), bars(r.bitmap, 2), label);
    }
  }
});

test('interleaved 2 of 5 and ITF-14: runs are whole multiples of k', () => {
  for (const symbology of ['interleaved2of5', 'itf14']) {
    for (const showText of [false, true]) {
      // A 1-pixel-wide box cannot hold it, so this is the natural k = 1 symbol.
      const one = renderBarcode({ symbology, text: SAMPLE[symbology], widthPx: 1, heightPx: 80, showText });
      assert.equal(one.moduleWidthPx, 1);
      const three = renderBarcode({ symbology, text: SAMPLE[symbology], widthPx: one.bitmap.width * 3 + 2, heightPx: 240, showText });
      assert.equal(three.moduleWidthPx, 3);
      const u = pixelRuns(one.bitmap, 20).runs;
      const s = pixelRuns(three.bitmap, 61).runs;
      assert.deepEqual(s, u.map((m) => m * 3), `${symbology} text=${showText}`);
    }
  }
});

test('matrix: modules equal the encoder grid, k x k pixels each', () => {
  for (const symbology of ['qrcode', 'datamatrix', 'azteccode']) {
    const text = SAMPLE[symbology];
    const raw = bwipjs.raw(SYMBOLOGIES[symbology].bcid, text, encoderOpts(symbology))[0];
    const m = matrixModules(symbology, text);
    assert.deepEqual([m.cols, m.rows], [raw.pixx, raw.pixy], symbology);
    assert.deepEqual([...m.data], raw.pixs.map((v) => (v ? 1 : 0)), symbology);
    for (let k = 1; k <= 5; k++) {
      const r = renderBarcode({ symbology, text, widthPx: m.cols * k + k - 1, heightPx: m.rows * k + 7 });
      assert.equal(r.moduleWidthPx, k, `${symbology} k=${k}`);
      assert.deepEqual([r.bitmap.width, r.bitmap.height], [m.cols * k, m.rows * k]);
      for (let y = 0; y < r.bitmap.height; y++) {
        for (let x = 0; x < r.bitmap.width; x++) {
          const want = m.data[Math.floor(y / k) * m.cols + Math.floor(x / k)];
          if (r.bitmap.data[y * r.bitmap.width + x] !== want) assert.fail(`${symbology} k=${k} pixel ${x},${y}`);
        }
      }
    }
  }
});

test('QR: finder pattern runs and error-correction level', () => {
  const r = renderBarcode({ symbology: 'qrcode', text: 'HELLO', widthPx: 105, heightPx: 105, ecc: 'L' });
  assert.equal(r.modulesWide, 21);
  assert.equal(r.moduleWidthPx, 5);
  assert.deepEqual(pixelRuns(r.bitmap, 0).runs.slice(0, 1), [35], 'top edge of a finder is 7 modules');
  assert.deepEqual(pixelRuns(r.bitmap, 12).runs.slice(0, 5), [5, 5, 15, 5, 5], 'finder row is 1:1:3:1:1');
  const long = 'https://example.com/a/fairly/long/path?with=query&and=more';
  const l = matrixModules('qrcode', long, { ecc: 'L' });
  const h = matrixModules('qrcode', long, { ecc: 'H' });
  assert.ok(h.cols > l.cols, 'level H needs a bigger symbol');
});

test('stacked (PDF417): uniform integer scale', () => {
  const one = renderBarcode({ symbology: 'pdf417', text: SAMPLE.pdf417, widthPx: 150, heightPx: 60 });
  assert.equal(one.moduleWidthPx, 1);
  const r = renderBarcode({ symbology: 'pdf417', text: SAMPLE.pdf417, widthPx: one.bitmap.width * 4 + 3, heightPx: 400 });
  assert.equal(r.moduleWidthPx, 4);
  assert.deepEqual(pixelRuns(r.bitmap, 0).runs, pixelRuns(one.bitmap, 0).runs.map((m) => m * 4));
  assert.deepEqual(pixelRuns(r.bitmap, 0).runs.slice(0, 2), [32, 4], 'PDF417 start pattern begins 8 bars, 1 space');
});

test('too small a box: k stays 1, fits is false, nothing is scaled down', () => {
  const r = renderBarcode({ symbology: 'code128', text: 'ABC-123', widthPx: 60, heightPx: 20 });
  assert.equal(r.fits, false);
  assert.equal(r.moduleWidthPx, 1);
  assert.equal(r.bitmap.width, 112);
  const q = renderBarcode({ symbology: 'qrcode', text: 'HELLO', widthPx: 10, heightPx: 10 });
  assert.equal(q.fits, false);
  assert.deepEqual([q.bitmap.width, q.moduleWidthPx], [21, 1]);
});

test('bad data throws BarcodeError with a readable message', () => {
  const fails = (spec, pattern) => assert.throws(
    () => renderBarcode({ widthPx: 300, heightPx: 100, ...spec }),
    (e) => e instanceof BarcodeError && pattern.test(e.message) && !/bwipp\./.test(e.message),
  );
  fails({ symbology: 'ean13', text: '123' }, /12 or 13 digits/);
  fails({ symbology: 'ean13', text: '5901234123458' }, /check digit/i);
  fails({ symbology: 'code39', text: 'lower' }, /Code 39/);
  fails({ symbology: 'code128', text: '' }, /empty/);
  fails({ symbology: 'qrcode', text: '' }, /empty/);
  fails({ symbology: 'nope', text: 'x' }, /Unknown symbology/);
  // Errors are cached too, and still thrown the second time.
  fails({ symbology: 'ean13', text: '123' }, /12 or 13 digits/);
  assert.throws(() => matrixModules('code128', 'x'), BarcodeError);
});

test('results are cached and reproducible', () => {
  const spec = { symbology: 'code128', text: 'CACHE-1', widthPx: 400, heightPx: 80, showText: true };
  const a = renderBarcode(spec);
  assert.equal(renderBarcode(spec), a);
  clearBarcodeCache();
  const b = renderBarcode(spec);
  assert.notEqual(b, a);
  assert.deepEqual(b.bitmap, a.bitmap);
});
