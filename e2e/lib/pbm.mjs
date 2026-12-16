// Binary PBM (P4) helpers for Node: the same layout as bitmap.js toPBM(),
// one bit per pixel, rows padded to whole bytes, 1 = black.

export function parsePBM(buf) {
  const head = /^P4\s+(?:#[^\n]*\n\s*)*(\d+)\s+(?:#[^\n]*\n\s*)*(\d+)\s/.exec(buf.toString('latin1', 0, Math.min(buf.length, 200)));
  if (!head) throw new Error('not a binary PBM (P4) file');
  const width = Number(head[1]);
  const height = Number(head[2]);
  const offset = head[0].length;
  const stride = Math.ceil(width / 8);
  if (buf.length < offset + stride * height) throw new Error('PBM file is truncated');
  const data = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      data[y * width + x] = (buf[offset + y * stride + (x >> 3)] >> (7 - (x & 7))) & 1;
    }
  }
  return { width, height, data };
}

/** RGBA pixels (black on white) with a white border of `pad` pixels, for zxing-wasm. */
export function toRGBA(bitmap, pad = 0) {
  const W = bitmap.width + 2 * pad;
  const H = bitmap.height + 2 * pad;
  const data = new Uint8ClampedArray(W * H * 4).fill(255);
  for (let y = 0; y < bitmap.height; y++) {
    for (let x = 0; x < bitmap.width; x++) {
      if (!bitmap.data[y * bitmap.width + x]) continue;
      const p = ((y + pad) * W + x + pad) * 4;
      data[p] = 0;
      data[p + 1] = 0;
      data[p + 2] = 0;
    }
  }
  return { width: W, height: H, data };
}

/** Count and bounding box of the pixels that differ between two bitmaps of one size. */
export function diffBitmaps(a, b) {
  let count = 0;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < a.height; y++) {
    for (let x = 0; x < a.width; x++) {
      if (a.data[y * a.width + x] === b.data[y * b.width + x]) continue;
      count++;
      x0 = Math.min(x0, x);
      y0 = Math.min(y0, y);
      x1 = Math.max(x1, x);
      y1 = Math.max(y1, y);
    }
  }
  return count ? { count, box: { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 } } : { count: 0 };
}

/** Grey PGM (P5) picture of a diff: black = in both, red-ish grey = only one. Viewable anywhere. */
export function diffPGM(a, b) {
  const header = Buffer.from(`P5\n${a.width} ${a.height}\n255\n`, 'latin1');
  const body = Buffer.alloc(a.width * a.height, 255);
  for (let i = 0; i < body.length; i++) {
    const pa = a.data[i];
    const pb = b.data[i];
    body[i] = pa && pb ? 0 : pa !== pb ? 128 : 255;
  }
  return Buffer.concat([header, body]);
}
