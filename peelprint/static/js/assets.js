// Image assets in the browser: decoding for the renderer and client-side SVG
// rasterisation (DESIGN.md §5, §8). This module uses the DOM; render.js does
// not.
//
// SVG never reaches the renderer as SVG. It is drawn once through an <img>
// element (where scripts do not run and external resources do not load) onto
// a canvas, and only the resulting pixels are used. Either flow works:
//   * rasterise before upload: prepareAssetUpload(file) turns an SVG into a
//     PNG file to POST to /api/assets, or
//   * rasterise at load: loadImage() detects SVG bytes however the server
//     labels them (it must not serve image/svg+xml) and rasterises them.

/** Longest side, in pixels, an SVG is rasterised to by default (6 in at 300 dpi). */
export const SVG_RASTER_MAX_PX = 1800;

/** True when `text` (the start of a file) looks like an SVG document. */
export function looksLikeSvg(text) {
  const head = String(text).slice(0, 4096).replace(/^﻿/, '');
  return /^\s*(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*|<!DOCTYPE[^>[]*(?:\[[^\]]*\])?\s*>\s*)*<svg[\s>]/i.test(head);
}

async function blobIsSvg(blob) {
  if (blob.type === 'image/svg+xml') return true;
  if (/^image\/(png|jpeg|gif|webp)$/.test(blob.type)) return false;
  return looksLikeSvg(await blob.slice(0, 4096).text());
}

function parseLength(value) {
  if (value == null) return null;
  const m = /^\s*([0-9]*\.?[0-9]+(?:e[-+]?[0-9]+)?)\s*(px|pt|pc|mm|cm|in)?\s*$/i.exec(value);
  if (!m) return null;
  const unit = (m[2] || 'px').toLowerCase();
  const factor = { px: 1, pt: 96 / 72, pc: 16, mm: 96 / 25.4, cm: 96 / 2.54, in: 96 }[unit];
  const n = parseFloat(m[1]) * factor;
  return n > 0 ? n : null;
}

function makeCanvas(width, height) {
  if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(width, height);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function canvasToPngBlob(canvas) {
  if (typeof canvas.convertToBlob === 'function') return canvas.convertToBlob({ type: 'image/png' });
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('could not encode PNG'))), 'image/png');
  });
}

/**
 * Rasterise an SVG to a PNG, entirely in the browser.
 *
 * `svg` is the SVG source as a string, Blob or File.
 * opts: {
 *   maxPx = SVG_RASTER_MAX_PX   longest side of the result
 *   widthPx?, heightPx?         exact size instead (aspect ratio is not kept
 *                               if both are given)
 *   background?                 CSS colour painted first; default transparent
 * }
 * The intrinsic size comes from the viewBox, else from width/height.
 * Resolves to { blob, width, height } (blob is image/png). Rejects when the
 * text is not a drawable SVG.
 */
export async function rasterizeSvg(svg, opts = {}) {
  const text = typeof svg === 'string' ? svg : await svg.text();
  const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
  const root = doc.documentElement;
  if (!root || root.nodeName.toLowerCase() !== 'svg' || doc.getElementsByTagName('parsererror').length > 0) {
    throw new Error('Not a valid SVG file');
  }
  let iw = null;
  let ih = null;
  const vb = (root.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
  if (vb.length === 4 && vb.every(Number.isFinite) && vb[2] > 0 && vb[3] > 0) {
    iw = vb[2];
    ih = vb[3];
  } else {
    iw = parseLength(root.getAttribute('width'));
    ih = parseLength(root.getAttribute('height'));
    if (iw && ih) root.setAttribute('viewBox', `0 0 ${iw} ${ih}`);
  }
  if (!iw || !ih) {
    iw = 300;
    ih = 150;
  }
  let width;
  let height;
  if (opts.widthPx && opts.heightPx) {
    width = opts.widthPx;
    height = opts.heightPx;
    root.setAttribute('preserveAspectRatio', 'none');
  } else if (opts.widthPx) {
    width = opts.widthPx;
    height = (opts.widthPx * ih) / iw;
  } else if (opts.heightPx) {
    height = opts.heightPx;
    width = (opts.heightPx * iw) / ih;
  } else {
    const s = (opts.maxPx ?? SVG_RASTER_MAX_PX) / Math.max(iw, ih);
    width = iw * s;
    height = ih * s;
  }
  width = Math.max(1, Math.round(width));
  height = Math.max(1, Math.round(height));
  // Explicit pixel size on the root: Firefox will not draw an SVG image
  // without one, and it makes every browser rasterise at the target size.
  root.setAttribute('width', String(width));
  root.setAttribute('height', String(height));

  const source = new Blob([new XMLSerializer().serializeToString(doc)], { type: 'image/svg+xml' });
  const url = URL.createObjectURL(source);
  try {
    const img = new Image();
    img.decoding = 'async';
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(new Error('The SVG could not be drawn'));
      img.src = url;
    });
    const canvas = makeCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (opts.background) {
      ctx.fillStyle = opts.background;
      ctx.fillRect(0, 0, width, height);
    }
    ctx.drawImage(img, 0, 0, width, height);
    return { blob: await canvasToPngBlob(canvas), width, height };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Get a file ready for POST /api/assets: an SVG is rasterised to a PNG File
 * (same base name, .png); anything else is returned unchanged.
 * opts are passed to rasterizeSvg().
 */
export async function prepareAssetUpload(file, opts = {}) {
  if (!(await blobIsSvg(file))) return file;
  const { blob } = await rasterizeSvg(file, opts);
  const name = (file.name || 'image.svg').replace(/\.svgz?$/i, '') + '.png';
  return new File([blob], name, { type: 'image/png' });
}

/**
 * Decode an image for the renderer.
 * `source` is a URL string, Blob or File. SVG content is rasterised first
 * (see the note at the top). Resolves to an ImageBitmap (or an
 * HTMLImageElement where createImageBitmap is missing).
 * opts: { svg?: options for rasterizeSvg, fetch?: fetch implementation }
 */
export async function loadImage(source, opts = {}) {
  let blob = source;
  if (typeof source === 'string') {
    const res = await (opts.fetch ?? fetch)(source);
    if (!res.ok) throw new Error(`Could not load image (${res.status})`);
    blob = await res.blob();
  }
  if (await blobIsSvg(blob)) blob = (await rasterizeSvg(blob, opts.svg)).blob;
  if (typeof createImageBitmap === 'function') return createImageBitmap(blob);
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(new Error('The image could not be decoded'));
      img.src = url;
    });
    return img;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Default asset URL (DESIGN.md §5). */
export function assetUrl(hash) {
  return `/api/assets/${encodeURIComponent(hash)}`;
}

/**
 * Load every image a template refers to, for render()'s `images` option.
 * opts: {
 *   urlFor = assetUrl     (hash) => URL
 *   cache?: Map           hash -> image (or a Promise of one); reused and filled, so
 *                         repeated renders and batches decode each asset once
 *   fetch?, svg?          as loadImage
 * }
 * Resolves to { images: Map<hash, image>, failed: [{ asset, error }] }.
 * A failed asset is simply absent from `images`; render() then draws a crossed
 * box and reports `image-missing`.
 */
export async function loadTemplateImages(template, opts = {}) {
  const urlFor = opts.urlFor ?? assetUrl;
  const cache = opts.cache ?? new Map();
  const images = new Map();
  const failed = [];
  const hashes = new Set();
  for (const obj of template?.objects ?? []) {
    if (obj && obj.type === 'image' && typeof obj.asset === 'string' && obj.asset !== '') hashes.add(obj.asset);
  }
  await Promise.all([...hashes].map(async (hash) => {
    try {
      if (!cache.has(hash)) cache.set(hash, loadImage(urlFor(hash), opts));
      const img = await cache.get(hash);
      cache.set(hash, img);
      images.set(hash, img);
    } catch (error) {
      cache.delete(hash);
      failed.push({ asset: hash, error });
    }
  }));
  return { images, failed };
}
