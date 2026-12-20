// Barcodes as exact 1-bit bitmaps, via the vendored bwip-js (DESIGN.md D1, D8).
// Pure module: no DOM and no real canvas. bwip-js rasterises in plain JS into
// a buffer this module hands it, so this also runs under Node.
//
// HOW MODULE WIDTHS ARE KEPT EXACT
//
// Every module (the narrowest bar or one matrix cell) is drawn `k` device
// pixels wide, where k is a whole number: the largest that lets the symbol fit
// its box. A barcode is never drawn through a canvas transform and is never
// resampled; the renderer copies this bitmap pixel for pixel, and turns it by
// 90 degree steps with an exact pixel permutation.
//
//  * matrix symbols (QR, Data Matrix, Aztec): the module grid comes from
//    bwipjs.raw() and each cell is written as a k x k block.
//  * stacked symbols (PDF417): rasterised by bwip-js at one pixel per module,
//    then every pixel is replicated k x k.
//  * linear symbols without text: the bar pattern is rasterised by bwip-js at
//    one pixel per module; each column is replicated k times and the bars are
//    filled to the full box height.
//  * linear symbols with human-readable text (or bearer bars, ITF-14):
//    bwip-js rasterises at integer scale k (it draws the text with its
//    built-in OCR-B outlines). Every bar and space of the result is then
//    compared with the one-pixel-per-module raster: each must be exactly k
//    times as wide. If any differed, the one-pixel raster replicated k x k is
//    used instead (exact bars, blocky text) and `verified` is false.
//
// The box does not include a quiet zone. Leave clear space around a barcode
// (10 modules each side for Code 128, 4 modules all round for QR), or give
// the object `padding_mm`: render.js then draws the symbol that far inside a
// white box.

import bwipjs from '../vendor/bwip-js/bwip-js.mjs';
import { SYMBOLOGIES } from './model.js';

export const BWIPJS_VERSION = bwipjs.BWIPJS_VERSION;

/** Thrown when the data cannot be encoded in the symbology. `message` is user-presentable. */
export class BarcodeError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = 'BarcodeError';
    if (cause) this.cause = cause;
  }
}

function cleanMessage(err) {
  let msg = String(err && err.message ? err.message : err);
  // bwip-js messages look like "bwipp.code128badCharacter#1234: Text". Keep the text.
  msg = msg.replace(/^(Error: )?bwipp\.[A-Za-z0-9_]+(#\d+)?:\s*/, '');
  msg = msg.replace(/^bwip-js:\s*/, '');
  return msg.charAt(0).toUpperCase() + msg.slice(1);
}

// Run bwip-js's built-in rasteriser into a plain buffer. Returns
// { width, height, data } with 1 = ink (alpha >= 128).
function rasterize(options) {
  let img = null;
  let w = 0;
  let h = 0;
  const ctx = {
    setTransform() {},
    clearRect() {},
    fillRect() {},
    getImageData(_x, _y, width, height) {
      img = { width, height, data: new Uint8ClampedArray(width * height * 4) };
      return img;
    },
    putImageData() {},
  };
  const canvas = {
    getContext: () => ctx,
    get width() { return w; },
    set width(v) { w = v; },
    get height() { return h; },
    set height(v) { h = v; },
  };
  // Code 93's two check characters are mandatory; bwip-js omits them unless asked.
  if (options.bcid === 'code93') options = { includecheck: true, ...options };
  bwipjs.render(options, bwipjs.drawingCanvas(canvas));
  if (!img) throw new Error('barcode produced no image');
  const data = new Uint8Array(img.width * img.height);
  for (let i = 0, p = 3; i < data.length; i++, p += 4) data[i] = img.data[p] >= 128 ? 1 : 0;
  return { width: img.width, height: img.height, data };
}

function replicate(src, kx, ky) {
  const width = src.width * kx;
  const height = src.height * ky;
  const data = new Uint8Array(width * height);
  for (let y = 0; y < src.height; y++) {
    const rowStart = y * ky * width;
    for (let x = 0; x < src.width; x++) {
      if (src.data[y * src.width + x]) data.fill(1, rowStart + x * kx, rowStart + (x + 1) * kx);
    }
    for (let r = 1; r < ky; r++) data.copyWithin(rowStart + r * width, rowStart, rowStart + width);
  }
  return { width, height, data };
}

function rowsIdentical(bmp) {
  const { width, height, data } = bmp;
  for (let y = 1; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[y * width + x] !== data[x]) return false;
    }
  }
  return true;
}

// Drop columns and rows that are white all the way across (bwip-js leaves a
// spare pixel at the right and bottom edges).
function crop(bmp) {
  const { width, height, data } = bmp;
  let x0 = width;
  let x1 = -1;
  let y0 = height;
  let y1 = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[y * width + x]) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) return bmp;
  const w = x1 - x0 + 1;
  const h = y1 - y0 + 1;
  if (w === width && h === height) return bmp;
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) out.set(data.subarray((y + y0) * width + x0, (y + y0) * width + x0 + w), y * w);
  return { width: w, height: h, data: out };
}

// Bar and space widths along row y, without the white margins at either end.
function barRuns(bmp, y) {
  const { width, data } = bmp;
  const row = y * width;
  let x0 = 0;
  let x1 = width - 1;
  while (x0 < width && !data[row + x0]) x0++;
  while (x1 > x0 && !data[row + x1]) x1--;
  const runs = [];
  let n = 0;
  let cur = 1;
  for (let x = x0; x <= x1; x++) {
    if (data[row + x] === cur) n++;
    else {
      runs.push(n);
      cur = data[row + x];
      n = 1;
    }
  }
  if (n) runs.push(n);
  return runs;
}

// True when every bar and space in `scaled` is exactly k times the matching
// one in the one-pixel-per-module raster.
function runsMatch(scaledRuns, unitRuns, k) {
  if (scaledRuns.length !== unitRuns.length || unitRuns.length === 0) return false;
  for (let i = 0; i < unitRuns.length; i++) {
    if (scaledRuns[i] !== unitRuns[i] * k) return false;
  }
  return true;
}

const cache = new Map();
const CACHE_LIMIT = 96;

function cached(key, make) {
  if (cache.has(key)) {
    const hit = cache.get(key);
    cache.delete(key);
    cache.set(key, hit);
    if (hit.error) throw hit.error;
    return hit.value;
  }
  let entry;
  try {
    entry = { value: make() };
  } catch (e) {
    entry = { error: e instanceof BarcodeError ? e : new BarcodeError(cleanMessage(e), e) };
  }
  cache.set(key, entry);
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
  if (entry.error) throw entry.error;
  return entry.value;
}

/** Empty the internal barcode cache (tests, memory pressure). */
export function clearBarcodeCache() {
  cache.clear();
}

/**
 * The module grid of a matrix symbol: { cols, rows, data } with data[row *
 * cols + col] = 1 for a dark module. `symbology` is a key of SYMBOLOGIES of
 * kind "matrix". opts: { ecc?: 'L'|'M'|'Q'|'H' } (QR only).
 */
export function matrixModules(symbology, text, opts = {}) {
  const sym = SYMBOLOGIES[symbology];
  if (!sym || sym.kind !== 'matrix') throw new BarcodeError(`"${symbology}" is not a matrix symbology`);
  if (text === '' || text == null) throw new BarcodeError('Barcode data is empty');
  const key = `M|${sym.bcid}|${opts.ecc ?? ''}|${text}`;
  return cached(key, () => {
    const bw = {};
    if (sym.bcid === 'qrcode' && opts.ecc) bw.eclevel = opts.ecc;
    const raw = bwipjs.raw(sym.bcid, String(text), bw);
    const m = raw && raw.find((r) => r && r.pixs);
    if (!m) throw new Error('no module data');
    const cols = m.pixx;
    const rows = m.pixy ?? Math.round(m.pixs.length / cols);
    const data = new Uint8Array(cols * rows);
    for (let i = 0; i < data.length; i++) data[i] = m.pixs[i] ? 1 : 0;
    return { cols, rows, data };
  });
}

/**
 * Draw a barcode to fit a box of widthPx x heightPx device pixels.
 *
 * spec: {
 *   symbology: key of SYMBOLOGIES ('code128', 'qrcode', ...)
 *   text:      data to encode, after variable substitution
 *   widthPx, heightPx: box size in whole device pixels (unrotated frame)
 *   showText?: draw the human-readable line (linear symbologies only)
 *   ecc?:      QR error correction level
 * }
 *
 * Returns {
 *   bitmap:        { width, height, data } 1 = black; fully opaque symbol
 *   moduleWidthPx: k, the whole number of device pixels per module
 *   modulesWide, modulesHigh: symbol size in modules (bars only, for linear)
 *   kind:          'linear' | 'stacked' | 'matrix'
 *   fits:          false when the symbol does not fit the box even at k = 1;
 *                  the bitmap is then larger than the box (still k = 1)
 *   verified:      true when the module widths are exact by construction or
 *                  passed the bar-row comparison described above
 * }
 * Throws BarcodeError when the data cannot be encoded.
 */
export function renderBarcode(spec) {
  const sym = SYMBOLOGIES[spec.symbology];
  if (!sym) throw new BarcodeError(`Unknown symbology "${spec.symbology}"`);
  const text = spec.text == null ? '' : String(spec.text);
  if (text === '') throw new BarcodeError('Barcode data is empty');
  const W = Math.max(1, Math.floor(spec.widthPx));
  const H = Math.max(1, Math.floor(spec.heightPx));
  const showText = Boolean(spec.showText) && sym.kind === 'linear';
  const key = `R|${sym.bcid}|${W}|${H}|${showText ? 1 : 0}|${spec.ecc ?? ''}|${text}`;
  return cached(key, () => {
    if (sym.kind === 'matrix') {
      const m = matrixModules(spec.symbology, text, { ecc: spec.ecc });
      const k = Math.floor(Math.min(W / m.cols, H / m.rows));
      const bitmap = replicate({ width: m.cols, height: m.rows, data: m.data }, Math.max(1, k), Math.max(1, k));
      return {
        bitmap, moduleWidthPx: Math.max(1, k), modulesWide: m.cols, modulesHigh: m.rows,
        kind: 'matrix', fits: k >= 1, verified: true,
      };
    }

    // One pixel per module, bars only. This raster is the reference for
    // every module width below.
    const unit = cached(`U|${sym.bcid}|${text}`, () => crop(rasterize({ bcid: sym.bcid, text, scale: 1 })));

    if (sym.kind === 'stacked') {
      const k = Math.floor(Math.min(W / unit.width, H / unit.height));
      return {
        bitmap: replicate(unit, Math.max(1, k), Math.max(1, k)), moduleWidthPx: Math.max(1, k),
        modulesWide: unit.width, modulesHigh: unit.height, kind: 'stacked', fits: k >= 1, verified: true,
      };
    }

    // Linear, bars of one height and no text: stretch the bar row ourselves.
    if (!showText && rowsIdentical(unit)) {
      const k = Math.floor(W / unit.width);
      const kk = Math.max(1, k);
      const row = replicate({ width: unit.width, height: 1, data: unit.data.subarray(0, unit.width) }, kk, 1);
      const bitmap = { width: row.width, height: H, data: new Uint8Array(row.width * H) };
      for (let y = 0; y < H; y++) bitmap.data.set(row.data, y * row.width);
      return {
        bitmap, moduleWidthPx: kk, modulesWide: unit.width, modulesHigh: 1,
        kind: 'linear', fits: k >= 1, verified: true,
      };
    }

    // With text, or with bearer bars (ITF-14): bwip-js lays out the symbol.
    const base = { bcid: sym.bcid, text, includetext: showText };
    const unitText = showText ? crop(rasterize({ ...base, scale: 1 })) : unit;
    const extraUnit = Math.max(0, unitText.height - unit.height); // text rows at one pixel per module
    const draw = (scale, barsPx) => crop(rasterize({
      ...base, scale, height: ((Math.max(1, barsPx) + 0.25) / (72 * scale)) * 25.4,
    }));
    // bwip-js makes the bars (requested height + 1) pixels tall, plus any
    // bearer bars; start from the bar height the one-pixel raster implies.
    const fixedUnit = Math.max(0, unit.height - 73);
    let k = Math.max(1, Math.floor(W / unitText.width));
    let out = null;
    for (; k >= 1; k--) {
      let barsPx = H - (extraUnit + fixedUnit) * k - 1;
      if (barsPx < 4 * k && k > 1) continue; // no room left for bars; try narrower modules
      out = draw(k, barsPx);
      for (let attempt = 0; attempt < 4 && out.height !== H; attempt++) {
        const next = barsPx + (H - out.height);
        if (next < 1) break;
        barsPx = next;
        out = draw(k, barsPx);
      }
      if ((out.width <= W && out.height <= H) || k === 1) break;
    }
    const unitMid = Math.floor(unit.height / 2);
    const outMid = Math.floor(Math.max(1, out.height - extraUnit * k) / 2);
    const verified = runsMatch(barRuns(out, outMid), barRuns(unitText, unitMid), k);
    if (!verified) out = replicate(unitText, k, k);
    return {
      bitmap: out, moduleWidthPx: k, modulesWide: unit.width, modulesHigh: 1,
      kind: 'linear', fits: out.width <= W && out.height <= H, verified,
    };
  });
}
