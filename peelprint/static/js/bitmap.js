// 1-bit bitmaps and the upload encodings (DESIGN.md D6, §5).
// Pure module: no DOM, no canvas.
//
// A Bitmap is { width, height, data } where `data` is a Uint8Array holding one
// byte per pixel, row-major from the top-left, 1 = BLACK (ink), 0 = white.
//
// ---------------------------------------------------------------------------
// WIRE FORMAT of POST /api/printers/{id}/print  (client side of §5)
//
//   width_px, height_px   size of the bitmap AS SENT, i.e. after rotation
//                         into page orientation.
//   bitmap_b64            standard base64 (RFC 4648 alphabet, with `=` padding,
//                         no line breaks) of the bytes described below.
//
//   encoding "1bit":
//     - rows top to bottom; each row is ceil(width_px / 8) bytes, so the whole
//       payload is ceil(width_px / 8) * height_px bytes;
//     - within a byte the MOST significant bit (0x80) is the LEFTMOST pixel;
//     - a SET bit (1) is BLACK (the printer burns that dot); a clear bit (0)
//       is white. This is the PBM (P4) / PWG `black_1` polarity. A PDF
//       /DeviceGray 1-bit image reads 1 as white, so the PDF writer needs
//       `/Decode [1 0]` (or must invert the bytes);
//     - the unused low bits of the last byte of each row are 0.
//
//   encoding "gray8":
//     - one byte per pixel, rows top to bottom, no padding:
//       width_px * height_px bytes;
//     - 0 = BLACK, 255 = white (PWG `sgray_8` / PDF DeviceGray polarity).
//       Only those two values are ever sent.
//
// feed_rotation (D6): rotateBitmap() turns the picture CLOCKWISE by that many
// degrees. With feed_rotation = 90 the top edge of the design becomes the
// right-hand edge of the page as sent, and a W x H design is sent H x W.
// ---------------------------------------------------------------------------

/** A new bitmap filled with `fill` (0 = white, 1 = black). */
export function createBitmap(width, height, fill = 0) {
  const data = new Uint8Array(width * height);
  if (fill) data.fill(1);
  return { width, height, data };
}

/** Independent copy of a bitmap. */
export function cloneBitmap(bitmap) {
  return { width: bitmap.width, height: bitmap.height, data: bitmap.data.slice() };
}

/**
 * Rotate a bitmap clockwise by 0, 90, 180 or 270 degrees. Exact pixel
 * permutation, no resampling. Returns a new bitmap (also for 0).
 * Source pixel (x, y) lands at:
 *    90: (h - 1 - y, x)        size h x w
 *   180: (w - 1 - x, h - 1 - y) size w x h
 *   270: (y, w - 1 - x)        size h x w
 */
export function rotateBitmap(bitmap, degrees) {
  const { width: w, height: h, data } = bitmap;
  const turn = ((degrees % 360) + 360) % 360;
  if (turn === 0) return cloneBitmap(bitmap);
  if (turn !== 90 && turn !== 180 && turn !== 270) {
    throw new RangeError(`rotation must be 0, 90, 180 or 270, got ${degrees}`);
  }
  if (turn === 180) {
    const out = new Uint8Array(w * h);
    for (let i = 0, n = w * h; i < n; i++) out[n - 1 - i] = data[i];
    return { width: w, height: h, data: out };
  }
  const out = new Uint8Array(w * h);
  if (turn === 90) {
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) out[x * h + (h - 1 - y)] = data[y * w + x];
    }
  } else {
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) out[(w - 1 - x) * h + y] = data[y * w + x];
    }
  }
  return { width: h, height: w, data: out };
}

/**
 * Pack to the "1bit" encoding: MSB-first, each row padded to a whole byte,
 * 1 = black. See the wire-format note at the top of this file.
 */
export function pack1bit(bitmap) {
  const { width, height, data } = bitmap;
  const stride = (width + 7) >> 3;
  const out = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const src = y * width;
    const dst = y * stride;
    for (let x = 0; x < width; x++) {
      if (data[src + x]) out[dst + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  return out;
}

/** Inverse of pack1bit. Padding bits are ignored. */
export function unpack1bit(bytes, width, height) {
  const stride = (width + 7) >> 3;
  if (bytes.length < stride * height) {
    throw new RangeError(`1bit data too short: need ${stride * height} bytes, got ${bytes.length}`);
  }
  const data = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      data[y * width + x] = (bytes[y * stride + (x >> 3)] >> (7 - (x & 7))) & 1;
    }
  }
  return { width, height, data };
}

/** Pack to the "gray8" encoding: one byte per pixel, 0 = black, 255 = white. */
export function packGray8(bitmap) {
  const out = new Uint8Array(bitmap.data.length);
  for (let i = 0; i < out.length; i++) out[i] = bitmap.data[i] ? 0 : 255;
  return out;
}

/** Inverse of packGray8; a byte below `level` is black. */
export function unpackGray8(bytes, width, height, level = 128) {
  if (bytes.length < width * height) {
    throw new RangeError(`gray8 data too short: need ${width * height} bytes, got ${bytes.length}`);
  }
  const data = new Uint8Array(width * height);
  for (let i = 0; i < data.length; i++) data[i] = bytes[i] < level ? 1 : 0;
  return { width, height, data };
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Standard base64 with padding. Does not rely on btoa or Buffer. */
export function bytesToBase64(bytes) {
  const parts = [];
  const CHUNK = 3 * 8192;
  for (let start = 0; start < bytes.length; start += CHUNK) {
    const end = Math.min(bytes.length, start + CHUNK);
    let s = '';
    let i = start;
    for (; i + 2 < end; i += 3) {
      const v = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
      s += B64[v >> 18] + B64[(v >> 12) & 63] + B64[(v >> 6) & 63] + B64[v & 63];
    }
    if (i < end) {
      const rest = end - i;
      const v = (bytes[i] << 16) | (rest === 2 ? bytes[i + 1] << 8 : 0);
      s += B64[v >> 18] + B64[(v >> 12) & 63] + (rest === 2 ? B64[(v >> 6) & 63] : '=') + '=';
    }
    parts.push(s);
  }
  return parts.join('');
}

/** Decode standard base64 (padding optional, whitespace ignored). */
export function base64ToBytes(text) {
  const clean = String(text).replace(/[\s=]+/g, '');
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let acc = 0;
  let bits = 0;
  let o = 0;
  for (let i = 0; i < clean.length; i++) {
    const v = B64.indexOf(clean[i]);
    if (v < 0) throw new SyntaxError(`invalid base64 character at ${i}`);
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (acc >> bits) & 0xff;
    }
  }
  return out.subarray(0, o);
}

/**
 * Encode a bitmap for the print endpoint, without rotating it.
 * Returns { width_px, height_px, encoding, bitmap_b64 } ready to spread into
 * the request body.
 */
export function encodeBitmap(bitmap, encoding = '1bit') {
  let bytes;
  if (encoding === '1bit') bytes = pack1bit(bitmap);
  else if (encoding === 'gray8') bytes = packGray8(bitmap);
  else throw new RangeError(`encoding must be "1bit" or "gray8", got ${encoding}`);
  return { width_px: bitmap.width, height_px: bitmap.height, encoding, bitmap_b64: bytesToBase64(bytes) };
}

/**
 * The whole client-side output step: rotate a design-orientation bitmap into
 * page orientation by the printer's `feed_rotation`, then encode it.
 * opts: { feedRotation = 0, encoding = '1bit' }
 * Returns { width_px, height_px, encoding, bitmap_b64, bitmap } where `bitmap`
 * is the rotated Bitmap (useful for showing exactly what was sent).
 */
export function prepareUpload(bitmap, opts = {}) {
  const rotated = rotateBitmap(bitmap, opts.feedRotation ?? 0);
  return { ...encodeBitmap(rotated, opts.encoding ?? '1bit'), bitmap: rotated };
}

/**
 * Bitmap from RGBA pixels (an ImageData or anything with width, height and
 * data): a pixel is black when its luma, composited over white, is below
 * `level`. render() output is already pure black and white, so this is exact
 * for it.
 */
export function bitmapFromImageData(imageData, level = 128) {
  const { width, height, data } = imageData;
  const out = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < out.length; i++, p += 4) {
    const a = data[p + 3];
    const y = (data[p] * 299 + data[p + 1] * 587 + data[p + 2] * 114) / 1000;
    out[i] = 255 - ((255 - y) * a) / 255 < level ? 1 : 0;
  }
  return { width, height, data: out };
}

/**
 * Write a bitmap into RGBA pixels: black is 0,0,0,255 and white 255,255,255,255.
 * `target` is an existing Uint8ClampedArray/Uint8Array of width*height*4 bytes
 * (for example imageData.data); a new Uint8ClampedArray is made when omitted.
 * Returns the array.
 */
export function bitmapToRGBA(bitmap, target) {
  const n = bitmap.data.length;
  const out = target ?? new Uint8ClampedArray(n * 4);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const v = bitmap.data[i] ? 0 : 255;
    out[p] = v;
    out[p + 1] = v;
    out[p + 2] = v;
    out[p + 3] = 255;
  }
  return out;
}

/**
 * Binary PBM (P4) file bytes for a bitmap. P4 has the same bit layout and
 * polarity as the "1bit" encoding, so this is a header plus pack1bit().
 * Used for golden files (DESIGN.md §10).
 */
export function toPBM(bitmap) {
  const header = `P4\n${bitmap.width} ${bitmap.height}\n`;
  const body = pack1bit(bitmap);
  const out = new Uint8Array(header.length + body.length);
  for (let i = 0; i < header.length; i++) out[i] = header.charCodeAt(i);
  out.set(body, header.length);
  return out;
}

/** Parse a binary PBM (P4) file back into a bitmap. Comments in the header are handled. */
export function fromPBM(bytes) {
  let pos = 0;
  const token = () => {
    for (;;) {
      while (pos < bytes.length && /\s/.test(String.fromCharCode(bytes[pos]))) pos++;
      if (bytes[pos] !== 0x23) break;
      while (pos < bytes.length && bytes[pos] !== 0x0a) pos++;
    }
    let s = '';
    while (pos < bytes.length && !/\s/.test(String.fromCharCode(bytes[pos]))) s += String.fromCharCode(bytes[pos++]);
    return s;
  };
  if (token() !== 'P4') throw new SyntaxError('not a binary PBM (P4) file');
  const width = parseInt(token(), 10);
  const height = parseInt(token(), 10);
  if (!(width > 0) || !(height > 0)) throw new SyntaxError('bad PBM dimensions');
  pos++;
  return unpack1bit(bytes.subarray(pos), width, height);
}

/**
 * Lengths of the alternating runs along row `y` (or column `x` when
 * `vertical`), starting with the colour of the first pixel:
 * { first: 0 | 1, runs: number[] }. Handy for checking barcode module widths.
 */
export function pixelRuns(bitmap, index, vertical = false) {
  const { width, height, data } = bitmap;
  const len = vertical ? height : width;
  const at = (i) => (vertical ? data[i * width + index] : data[index * width + i]);
  const runs = [];
  let cur = at(0);
  let n = 0;
  for (let i = 0; i < len; i++) {
    const v = at(i);
    if (v === cur) n++;
    else {
      runs.push(n);
      cur = v;
      n = 1;
    }
  }
  runs.push(n);
  return { first: at(0), runs };
}
