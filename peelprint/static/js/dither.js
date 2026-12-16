// 1-bit conversion (DESIGN.md D1, §4). Pure module: typed arrays in, typed
// arrays out; no DOM, no canvas.
//
// Conventions used throughout PeelPrint's frontend:
//   gray: Uint8Array, one byte per pixel, row-major, 0 = black, 255 = white
//   bits: Uint8Array, one byte per pixel, row-major, 1 = BLACK (ink), 0 = white
//
// Text and vector shapes are converted by a plain coverage threshold
// (alphaMask). Images use the method named by the object's `dither` key:
// `threshold`, `floyd-steinberg` or `atkinson`.

/** Alpha (coverage) at or above this counts as ink for text and vector shapes. */
export const COVERAGE_THRESHOLD = 128;

/** Rec. 601 luma of an sRGB pixel, 0..255 (integer). */
export function luma(r, g, b) {
  return (r * 299 + g * 587 + b * 114 + 500) / 1000 | 0;
}

/**
 * Split RGBA pixels into a gray plane and an alpha plane.
 * The gray value is the pixel's luma composited over white by its alpha, so a
 * half-transparent black pixel is mid-gray.
 * Returns { gray: Uint8Array, alpha: Uint8Array }, each width*height long.
 */
export function rgbaToGray(rgba, width, height) {
  const n = width * height;
  const gray = new Uint8Array(n);
  const alpha = new Uint8Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const a = rgba[p + 3];
    const y = luma(rgba[p], rgba[p + 1], rgba[p + 2]);
    gray[i] = a === 255 ? y : 255 - (((255 - y) * a + 127) / 255 | 0);
    alpha[i] = a;
  }
  return { gray, alpha };
}

/**
 * Coverage mask for anti-aliased text and shapes drawn on a transparent
 * canvas: bits[i] = 1 where alpha >= level.
 */
export function alphaMask(rgba, width, height, level = COVERAGE_THRESHOLD) {
  const n = width * height;
  const bits = new Uint8Array(n);
  for (let i = 0, p = 3; i < n; i++, p += 4) bits[i] = rgba[p] >= level ? 1 : 0;
  return bits;
}

/** Plain threshold: a pixel is black when gray < level. */
export function threshold(gray, width, height, level = 128) {
  const n = width * height;
  const bits = new Uint8Array(n);
  for (let i = 0; i < n; i++) bits[i] = gray[i] < level ? 1 : 0;
  return bits;
}

/**
 * Floyd-Steinberg error diffusion, left to right, top to bottom.
 * Weights 7/16 right, 3/16 below-left, 5/16 below, 1/16 below-right.
 * `level` is the quantisation threshold (128 is neutral; higher prints darker).
 */
export function floydSteinberg(gray, width, height, level = 128) {
  const n = width * height;
  const work = new Float32Array(n);
  for (let i = 0; i < n; i++) work[i] = gray[i];
  const bits = new Uint8Array(n);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    const last = y === height - 1;
    for (let x = 0; x < width; x++) {
      const i = row + x;
      const old = work[i];
      const black = old < level;
      bits[i] = black ? 1 : 0;
      const err = old - (black ? 0 : 255);
      if (err === 0) continue;
      if (x + 1 < width) work[i + 1] += (err * 7) / 16;
      if (!last) {
        if (x > 0) work[i + width - 1] += (err * 3) / 16;
        work[i + width] += (err * 5) / 16;
        if (x + 1 < width) work[i + width + 1] += err / 16;
      }
    }
  }
  return bits;
}

/**
 * Atkinson dithering: 1/8 of the error to each of six neighbours (right,
 * right+1, below-left, below, below-right, two below); the remaining 2/8 is
 * dropped, which keeps highlights and shadows clean on thermal paper.
 */
export function atkinson(gray, width, height, level = 128) {
  const n = width * height;
  const work = new Float32Array(n);
  for (let i = 0; i < n; i++) work[i] = gray[i];
  const bits = new Uint8Array(n);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const i = row + x;
      const old = work[i];
      const black = old < level;
      bits[i] = black ? 1 : 0;
      const err = (old - (black ? 0 : 255)) / 8;
      if (err === 0) continue;
      if (x + 1 < width) work[i + 1] += err;
      if (x + 2 < width) work[i + 2] += err;
      if (y + 1 < height) {
        if (x > 0) work[i + width - 1] += err;
        work[i + width] += err;
        if (x + 1 < width) work[i + width + 1] += err;
      }
      if (y + 2 < height) work[i + 2 * width] += err;
    }
  }
  return bits;
}

/**
 * Convert a gray plane to bits with the named method.
 * opts: { method = 'threshold' | 'floyd-steinberg' | 'atkinson',
 *         threshold = 128, invert = false }
 * `invert` swaps black and white before conversion. An unknown method throws.
 */
export function ditherGray(gray, width, height, opts = {}) {
  const method = opts.method ?? 'threshold';
  const level = opts.threshold ?? 128;
  let src = gray;
  if (opts.invert) {
    src = new Uint8Array(gray.length);
    for (let i = 0; i < gray.length; i++) src[i] = 255 - gray[i];
  }
  switch (method) {
    case 'threshold':
      return threshold(src, width, height, level);
    case 'floyd-steinberg':
      return floydSteinberg(src, width, height, level);
    case 'atkinson':
      return atkinson(src, width, height, level);
    default:
      throw new Error(`Unknown dither method: ${method}`);
  }
}
