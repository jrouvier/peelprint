// The PeelPrint renderer (DESIGN.md D1, §4):
//
//     render(template, vars, { dpi, widthPx, heightPx }) -> ImageData
//
// A pure module. It never touches `document`, `window` or the network. The
// only platform object it uses is a 2D canvas context, obtained from an
// injectable factory, so the same file can run in a server-side JS runtime
// that provides a canvas (DESIGN.md §12, M6).
//
// HOW A LABEL BECOMES ONE BIT PER PIXEL
//
// The output is built directly as a 1-bit bitmap (1 = black). Objects are
// drawn one at a time, in array order (later objects cover earlier ones):
//
//   text            drawn with the canvas on a transparent scratch surface,
//                   then thresholded on coverage (alpha >= 128)
//   rect/line/      square-cornered rects and horizontal/vertical lines are
//   ellipse         filled as whole device pixels; rounded rects, ellipses and
//                   slanted lines go through the canvas and the same threshold
//   icon            its outline (path data on a 24 x 24 grid) is filled on the
//                   canvas at the size of the box, then thresholded like text
//   image           scaled by the canvas, converted to gray, then turned to
//                   1 bit by the object's `dither` method
//   barcode / qr    produced by barcode.js as an exact bitmap with a whole
//                   number of device pixels per module and copied in pixel for
//                   pixel. No canvas transform ever touches a barcode.
//
// Geometry: every length is millimetres * dpi / 25.4. Box edges are rounded to
// whole device pixels first, so shapes are crisp and neighbours share edges.
// `x, y, w, h` is the footprint on the label; `rotate` turns the content
// inside it (see model.js). Text, icons, images, barcodes and QR codes are
// laid out in that box less `padding_mm` on every side. The box keeps its
// size: it is black to its edge under inverted text or an inverted icon, and
// white to its edge around a barcode or QR code that has padding (its quiet
// zone).
//
// FONTS: the canvas draws with whatever fonts the host has loaded. In a
// browser, await ensureFonts(template) from fonts.js before calling render(),
// or the first render may use a fallback font.

import {
  mmToPx, ptToPx, pxToPt, labelPixelSize, withDefaults, resolveFace, shapeCornerRadiusMm,
  OBJECT_SCHEMA, SYMBOLOGIES,
} from './model.js';
import { createContext, substitute } from './vars.js';
import { alphaMask, rgbaToGray, ditherGray } from './dither.js';
import { rotateBitmap, bitmapToRGBA } from './bitmap.js';
import { renderBarcode } from './barcode.js';
import { ICON_GRID, MIN_ICON_PX, iconSteps, tracePath, isVariableIcon } from './icons.js';

/** `fit: "shrink"` and `"grow"` never go below this size. */
export const MIN_FIT_SIZE_PT = 4;

// ------------------------------------------------------ canvas factory ---

let defaultFactory = null;

/**
 * Set the function render() uses to get its scratch canvas when the caller
 * passes none: (width, height) => canvas-like object with getContext('2d').
 * Without one, OffscreenCanvas is used when the runtime has it.
 * A server-side runtime would pass e.g. (w, h) => createCanvas(w, h).
 */
export function setCanvasFactory(factory) {
  defaultFactory = factory;
  scratch = null;
}

let defaultIcons = null;

/**
 * Give render() the icon library (icons.js iconLibrary()) it looks names up
 * in for icon objects whose icon is a `{{variable}}`. Callers may pass
 * { icons } per render instead. Without a library such an icon is reported
 * as icon-missing; icons that carry their own `path` never need one.
 */
export function setIconLibrary(library) {
  defaultIcons = library ?? null;
}

let scratch = null; // { factory, canvas, ctx }

function getScratch(opts, width, height) {
  if (opts.ctx) {
    const canvas = opts.ctx.canvas;
    if (canvas.width < width) canvas.width = width;
    if (canvas.height < height) canvas.height = height;
    return opts.ctx;
  }
  if (opts.canvas) {
    if (opts.canvas.width < width) opts.canvas.width = width;
    if (opts.canvas.height < height) opts.canvas.height = height;
    return opts.canvas.getContext('2d', { willReadFrequently: true });
  }
  const factory = opts.createCanvas ?? defaultFactory ?? (
    typeof OffscreenCanvas === 'function' ? (w, h) => new OffscreenCanvas(w, h) : null
  );
  if (!factory) {
    throw new Error(
      'render(): no canvas available. Pass { createCanvas }, { canvas } or { ctx }, or call setCanvasFactory().',
    );
  }
  if (!scratch || scratch.factory !== factory) {
    const canvas = factory(width, height);
    scratch = { factory, canvas, ctx: canvas.getContext('2d', { willReadFrequently: true }) };
  }
  if (scratch.canvas.width < width) scratch.canvas.width = width;
  if (scratch.canvas.height < height) scratch.canvas.height = height;
  return scratch.ctx;
}

// ------------------------------------------------------------ geometry ---

// Whole-pixel box of an object: { x0, y0, w, h } (w, h >= 1).
function pixelBox(obj, scale) {
  const x0 = Math.round(obj.x * scale);
  const y0 = Math.round(obj.y * scale);
  const x1 = Math.round((obj.x + obj.w) * scale);
  const y1 = Math.round((obj.y + obj.h) * scale);
  return { x0, y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) };
}

// The box an object's content is laid out in: the object's box less
// `padding_mm` on every side, in whole pixels, so the room left is the same
// on opposite sides. Padding never takes the last pixel: a box too small for
// its padding keeps a content box of at least 1 x 1.
function contentBox(obj, box, scale) {
  const want = obj.padding_mm > 0 ? Math.round(obj.padding_mm * scale) : 0;
  const p = Math.max(0, Math.min(want, Math.floor((Math.min(box.w, box.h) - 1) / 2)));
  if (p === 0) return box;
  return { x0: box.x0 + p, y0: box.y0 + p, w: box.w - 2 * p, h: box.h - 2 * p };
}

// Size of the content frame: the box, with sides swapped on a quarter turn.
function localSize(box, rotate) {
  return rotate === 90 || rotate === 270 ? { lw: box.h, lh: box.w } : { lw: box.w, lh: box.h };
}

// Canvas transform taking the content frame onto the box. Integer matrices
// only, so a quarter turn never blurs anything.
function setLocalTransform(ctx, box, rotate) {
  const { x0, y0, w, h } = box;
  switch (rotate) {
    case 90: ctx.setTransform(0, 1, -1, 0, x0 + w, y0); break;
    case 180: ctx.setTransform(-1, 0, 0, -1, x0 + w, y0 + h); break;
    case 270: ctx.setTransform(0, -1, 1, 0, x0, y0 + h); break;
    default: ctx.setTransform(1, 0, 0, 1, x0, y0);
  }
}

// Map a rectangle in the content frame to device pixels.
function localRectToDevice(box, rotate, lx, ly, lw, lh) {
  const { x0, y0, w, h } = box;
  switch (rotate) {
    case 90: return { x: x0 + w - ly - lh, y: y0 + lx, w: lh, h: lw };
    case 180: return { x: x0 + w - lx - lw, y: y0 + h - ly - lh, w: lw, h: lh };
    case 270: return { x: x0 + ly, y: y0 + h - lx - lw, w: lh, h: lw };
    default: return { x: x0 + lx, y: y0 + ly, w: lw, h: lh };
  }
}

// Clamp a device rectangle to the label; null when nothing is left.
function clampRect(r, width, height) {
  const x0 = Math.max(0, Math.floor(r.x));
  const y0 = Math.max(0, Math.floor(r.y));
  const x1 = Math.min(width, Math.ceil(r.x + r.w));
  const y1 = Math.min(height, Math.ceil(r.y + r.h));
  if (x1 <= x0 || y1 <= y0) return null;
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

// ------------------------------------------------------- bitmap output ---

function fillRect(out, x, y, w, h, value) {
  const r = clampRect({ x, y, w, h }, out.width, out.height);
  if (!r) return;
  for (let yy = r.y; yy < r.y + r.h; yy++) {
    out.data.fill(value, yy * out.width + r.x, yy * out.width + r.x + r.w);
  }
}

// Set pixels of `out` to `value` wherever mask (w x h at x, y) is 1.
function paintMask(out, mask, x, y, w, h, value) {
  for (let yy = 0; yy < h; yy++) {
    const dst = (y + yy) * out.width + x;
    const src = yy * w;
    for (let xx = 0; xx < w; xx++) {
      if (mask[src + xx]) out.data[dst + xx] = value;
    }
  }
}

// Copy an opaque bitmap into `out` with its top-left at (x, y), clipped.
function blit(out, bmp, x, y) {
  const xs = Math.max(0, -x);
  const ys = Math.max(0, -y);
  const xe = Math.min(bmp.width, out.width - x);
  const ye = Math.min(bmp.height, out.height - y);
  if (xe <= xs || ye <= ys) return;
  for (let yy = ys; yy < ye; yy++) {
    out.data.set(bmp.data.subarray(yy * bmp.width + xs, yy * bmp.width + xe), (y + yy) * out.width + x + xs);
  }
}

// Draw on the scratch canvas inside `region` (device pixels) and return the
// RGBA pixels of that region. `draw` receives the context with an identity
// transform and a cleared region.
function drawToRegion(ctx, region, draw) {
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(region.x, region.y, region.w, region.h);
  ctx.beginPath();
  ctx.rect(region.x, region.y, region.w, region.h);
  ctx.clip();
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
  ctx.fillStyle = '#000';
  ctx.strokeStyle = '#000';
  try {
    draw(ctx);
  } finally {
    ctx.restore();
  }
  return ctx.getImageData(region.x, region.y, region.w, region.h).data;
}

// ---------------------------------------------------------------- text ---

function cssFont(face, sizePx) {
  return `${face.italic ? 'italic ' : ''}${face.weight} ${sizePx}px "${face.family}"`;
}

function wrapParagraph(ctx, paragraph, maxWidth) {
  if (paragraph === '') return [''];
  const words = paragraph.split(' ');
  const lines = [];
  let line = words[0];
  for (let i = 1; i < words.length; i++) {
    const candidate = `${line} ${words[i]}`;
    if (ctx.measureText(candidate.trimEnd()).width <= maxWidth + 0.01) {
      line = candidate;
    } else {
      lines.push(line.trimEnd());
      line = words[i];
    }
  }
  lines.push(line.trimEnd());
  return lines;
}

// Lay the text out at one size. Returns { lines: [{ text, width }], sizePx,
// lineHeightPx, blockWidth, blockHeight, fits }.
function layoutAt(ctx, face, paragraphs, sizePx, lineHeight, lw, lh) {
  ctx.font = cssFont(face, sizePx);
  const lines = [];
  let blockWidth = 0;
  for (const p of paragraphs) {
    for (const text of wrapParagraph(ctx, p, lw)) {
      const width = ctx.measureText(text).width;
      if (width > blockWidth) blockWidth = width;
      lines.push({ text, width });
    }
  }
  const lineHeightPx = sizePx * lineHeight;
  const blockHeight = lines.length * lineHeightPx;
  return {
    lines, sizePx, lineHeightPx, blockWidth, blockHeight,
    fits: blockWidth <= lw + 0.5 && blockHeight <= lh + 0.5,
  };
}

/**
 * Lay out a text object's (already substituted) string in a frame of
 * lw x lh device pixels, applying `fit`. Exposed for the editor (caret
 * placement, "what size did shrink pick").
 *
 * Text breaks at `\n`, and long lines wrap at spaces to the frame width; a
 * single word is never split. Sizes are searched in quarter-pixel steps.
 *   none   - size_pt as given; may overflow (fits: false)
 *   shrink - size_pt if it fits, else the largest smaller size that does
 *   grow   - the largest size that fits the frame, whatever size_pt says
 *
 * Returns { lines: [{ text, width }], sizePx, lineHeightPx, blockWidth,
 * blockHeight, fits, face } where `face` is model.resolveFace()'s result.
 */
export function layoutText(ctx, obj, text, lw, lh, dpi) {
  const face = resolveFace(obj.font, obj.weight, obj.italic);
  const paragraphs = String(text).replace(/\r\n?/g, '\n').split('\n');
  const lineHeight = obj.line_height > 0 ? obj.line_height : 1.2;
  const at = (px) => layoutAt(ctx, face, paragraphs, px, lineHeight, lw, lh);
  const quarter = (px) => Math.max(1, Math.floor(px * 4)) / 4;
  const basePx = quarter(ptToPx(obj.size_pt, dpi));
  const minPx = Math.min(basePx, quarter(ptToPx(MIN_FIT_SIZE_PT, dpi)));

  // Largest size in [loPx, hiPx] (quarter pixels) that fits, assuming loPx fits.
  const search = (loPx, hiPx) => {
    let lo = Math.round(loPx * 4);
    let hi = Math.round(hiPx * 4);
    let best = at(lo / 4);
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      const l = at(mid / 4);
      if (l.fits) {
        lo = mid;
        best = l;
      } else {
        hi = mid;
      }
    }
    return best;
  };

  let layout;
  if (obj.fit === 'shrink') {
    layout = at(basePx);
    if (!layout.fits && basePx > minPx) {
      const smallest = at(minPx);
      layout = smallest.fits ? search(minPx, basePx) : smallest;
    }
  } else if (obj.fit === 'grow') {
    const floorPx = Math.min(minPx, quarter(lh / lineHeight));
    const ceilPx = Math.max(floorPx, quarter(lh / lineHeight));
    const top = at(ceilPx);
    if (top.fits) layout = top;
    else {
      const smallest = at(floorPx);
      layout = smallest.fits ? search(floorPx, ceilPx) : smallest;
    }
  } else {
    layout = at(basePx);
  }
  return { ...layout, face };
}

function drawText(env, obj, text) {
  const { ctx, out, scale, dpi } = env;
  const outer = pixelBox(obj, scale);
  const box = contentBox(obj, outer, scale);
  const { lw, lh } = localSize(box, obj.rotate);
  const layout = layoutText(ctx, obj, text, lw, lh, dpi);
  const { lines, sizePx, lineHeightPx, blockHeight } = layout;

  ctx.font = cssFont(layout.face, sizePx);
  const m = ctx.measureText('Hg');
  const ascent = m.fontBoundingBoxAscent ?? m.actualBoundingBoxAscent ?? sizePx * 0.8;
  const descent = m.fontBoundingBoxDescent ?? m.actualBoundingBoxDescent ?? sizePx * 0.2;

  let top = 0;
  if (obj.valign === 'middle') top = (lh - blockHeight) / 2;
  else if (obj.valign === 'bottom') top = lh - blockHeight;
  const placed = lines.map((line, i) => {
    let x = 0;
    if (obj.align === 'center') x = (lw - line.width) / 2;
    else if (obj.align === 'right') x = lw - line.width;
    const baseline = top + i * lineHeightPx + (lineHeightPx - (ascent + descent)) / 2 + ascent;
    return { text: line.text, x: Math.round(x), y: Math.round(baseline) };
  });

  // Region to read back: the ink, with room for overhang, and the whole box
  // when inverted.
  const pad = Math.ceil(sizePx * 0.75) + 2;
  let lx0 = Math.min(0, ...placed.map((p) => p.x)) - pad;
  let lx1 = Math.max(lw, ...placed.map((p, i) => p.x + lines[i].width)) + pad;
  let ly0 = Math.min(0, top) - pad;
  let ly1 = Math.max(lh, top + blockHeight) + pad;
  if (!obj.invert) {
    lx0 = Math.min(...placed.map((p) => p.x)) - pad;
    lx1 = Math.max(...placed.map((p, i) => p.x + lines[i].width)) + pad;
    ly0 = top - pad;
    ly1 = top + blockHeight + pad;
  }
  const region = clampRect(
    localRectToDevice(box, obj.rotate, Math.floor(lx0), Math.floor(ly0), Math.ceil(lx1 - lx0), Math.ceil(ly1 - ly0)),
    out.width, out.height,
  );
  const info = {
    fontSizePt: pxToPt(sizePx, dpi), lines: lines.length, fits: layout.fits,
    font: layout.face.family, weight: layout.face.weight, italic: layout.face.italic,
  };
  // The black box of inverted text is the whole object, padding included.
  if (obj.invert) fillRect(out, outer.x0, outer.y0, outer.w, outer.h, 1);
  if (!region) return info;

  const rgba = drawToRegion(ctx, region, (c) => {
    setLocalTransform(c, box, obj.rotate);
    c.font = cssFont(layout.face, sizePx);
    c.textBaseline = 'alphabetic';
    c.textAlign = 'left';
    if ('direction' in c) c.direction = 'ltr';
    if ('fontKerning' in c) c.fontKerning = 'normal';
    for (const p of placed) if (p.text !== '') c.fillText(p.text, p.x, p.y);
  });
  const mask = alphaMask(rgba, region.w, region.h);
  if (obj.invert) {
    // White text only shows on the black box; outside it there is nothing to
    // knock out. The region read back may be smaller than a padded box.
    const x0 = Math.max(outer.x0, region.x);
    const y0 = Math.max(outer.y0, region.y);
    const x1 = Math.min(outer.x0 + outer.w, region.x + region.w);
    const y1 = Math.min(outer.y0 + outer.h, region.y + region.h);
    for (let yy = y0; yy < y1; yy++) {
      for (let xx = x0; xx < x1; xx++) {
        if (mask[(yy - region.y) * region.w + (xx - region.x)]) out.data[yy * out.width + xx] = 0;
      }
    }
  } else {
    paintMask(out, mask, region.x, region.y, region.w, region.h, 1);
  }
  return info;
}

// -------------------------------------------------------------- shapes ---

function strokePx(obj, scale) {
  return obj.stroke_mm > 0 ? Math.max(1, Math.round(obj.stroke_mm * scale)) : 0;
}

function roundedRectPath(c, x, y, w, h, r) {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  c.moveTo(x + rr, y);
  c.lineTo(x + w - rr, y);
  if (rr > 0) c.arc(x + w - rr, y + rr, rr, -Math.PI / 2, 0);
  c.lineTo(x + w, y + h - rr);
  if (rr > 0) c.arc(x + w - rr, y + h - rr, rr, 0, Math.PI / 2);
  c.lineTo(x + rr, y + h);
  if (rr > 0) c.arc(x + rr, y + h - rr, rr, Math.PI / 2, Math.PI);
  c.lineTo(x, y + rr);
  if (rr > 0) c.arc(x + rr, y + rr, rr, Math.PI, Math.PI * 1.5);
  c.closePath();
}

// The stroke of rects and ellipses lies wholly inside the box.
function drawRect(env, obj) {
  const { ctx, out, scale } = env;
  const box = pixelBox(obj, scale);
  const sw = strokePx(obj, scale);
  const solid = obj.fill || (sw > 0 && sw * 2 >= Math.min(box.w, box.h));
  if (!solid && sw === 0) return {};
  const radius = Math.min(Math.round((obj.radius_mm || 0) * scale), Math.floor(Math.min(box.w, box.h) / 2));
  if (radius <= 0) {
    if (solid) fillRect(out, box.x0, box.y0, box.w, box.h, 1);
    else {
      fillRect(out, box.x0, box.y0, box.w, sw, 1);
      fillRect(out, box.x0, box.y0 + box.h - sw, box.w, sw, 1);
      fillRect(out, box.x0, box.y0, sw, box.h, 1);
      fillRect(out, box.x0 + box.w - sw, box.y0, sw, box.h, 1);
    }
    return { strokePx: sw };
  }
  const region = clampRect({ x: box.x0, y: box.y0, w: box.w, h: box.h }, out.width, out.height);
  if (!region) return { strokePx: sw };
  const rgba = drawToRegion(ctx, region, (c) => {
    c.beginPath();
    roundedRectPath(c, box.x0, box.y0, box.w, box.h, radius);
    if (!solid) roundedRectPath(c, box.x0 + sw, box.y0 + sw, box.w - 2 * sw, box.h - 2 * sw, radius - sw);
    c.fill('evenodd');
  });
  paintMask(out, alphaMask(rgba, region.w, region.h), region.x, region.y, region.w, region.h, 1);
  return { strokePx: sw };
}

function drawEllipse(env, obj) {
  const { ctx, out, scale } = env;
  const box = pixelBox(obj, scale);
  const sw = strokePx(obj, scale);
  const solid = obj.fill || (sw > 0 && sw * 2 >= Math.min(box.w, box.h));
  if (!solid && sw === 0) return {};
  const region = clampRect({ x: box.x0, y: box.y0, w: box.w, h: box.h }, out.width, out.height);
  if (!region) return { strokePx: sw };
  const cx = box.x0 + box.w / 2;
  const cy = box.y0 + box.h / 2;
  const rgba = drawToRegion(ctx, region, (c) => {
    c.beginPath();
    if (solid) {
      c.ellipse(cx, cy, box.w / 2, box.h / 2, 0, 0, Math.PI * 2);
      c.fill();
    } else {
      c.ellipse(cx, cy, (box.w - sw) / 2, (box.h - sw) / 2, 0, 0, Math.PI * 2);
      c.lineWidth = sw;
      c.stroke();
    }
  });
  paintMask(out, alphaMask(rgba, region.w, region.h), region.x, region.y, region.w, region.h, 1);
  return { strokePx: sw };
}

// An icon keeps its square shape: it is drawn as large as fits the box,
// centred, and `rotate` turns it inside the box.
function drawIcon(env, obj, path) {
  const { ctx, out } = env;
  const outer = pixelBox(obj, env.scale);
  const box = contentBox(obj, outer, env.scale);
  const steps = iconSteps(path);
  const { lw, lh } = localSize(box, obj.rotate);
  const sizePx = Math.min(lw, lh);
  const k = sizePx / ICON_GRID;
  const info = { sizePx };
  // The black box of an inverted icon is the whole object, padding included.
  if (obj.invert) fillRect(out, outer.x0, outer.y0, outer.w, outer.h, 1);
  const region = clampRect({ x: box.x0, y: box.y0, w: box.w, h: box.h }, out.width, out.height);
  if (!region) return info;
  const rgba = drawToRegion(ctx, region, (c) => {
    setLocalTransform(c, box, obj.rotate);
    c.beginPath();
    tracePath(c, steps, k, (lw - sizePx) / 2, (lh - sizePx) / 2);
    c.fill();
  });
  paintMask(out, alphaMask(rgba, region.w, region.h), region.x, region.y, region.w, region.h, obj.invert ? 0 : 1);
  return info;
}

// A line is centred on the segment from (x, y) to (x2, y2), with butt ends.
function drawLine(env, obj) {
  const { ctx, out, scale } = env;
  const sw = strokePx(obj, scale);
  if (sw === 0) return {};
  const ax = obj.x * scale;
  const ay = obj.y * scale;
  const bx = obj.x2 * scale;
  const by = obj.y2 * scale;
  if (obj.y === obj.y2) {
    const x0 = Math.round(Math.min(ax, bx));
    const x1 = Math.round(Math.max(ax, bx));
    fillRect(out, x0, Math.round(ay - sw / 2), Math.max(1, x1 - x0), sw, 1);
    return { strokePx: sw };
  }
  if (obj.x === obj.x2) {
    const y0 = Math.round(Math.min(ay, by));
    const y1 = Math.round(Math.max(ay, by));
    fillRect(out, Math.round(ax - sw / 2), y0, sw, Math.max(1, y1 - y0), 1);
    return { strokePx: sw };
  }
  const pad = sw + 2;
  const region = clampRect(
    { x: Math.min(ax, bx) - pad, y: Math.min(ay, by) - pad, w: Math.abs(bx - ax) + 2 * pad, h: Math.abs(by - ay) + 2 * pad },
    out.width, out.height,
  );
  if (!region) return { strokePx: sw };
  const rgba = drawToRegion(ctx, region, (c) => {
    c.beginPath();
    c.moveTo(ax, ay);
    c.lineTo(bx, by);
    c.lineWidth = sw;
    c.lineCap = 'butt';
    c.stroke();
  });
  paintMask(out, alphaMask(rgba, region.w, region.h), region.x, region.y, region.w, region.h, 1);
  return { strokePx: sw };
}

// A crossed box, drawn where an image or barcode cannot be.
function drawPlaceholder(env, obj) {
  const { ctx, out, scale } = env;
  const box = pixelBox(obj, scale);
  const sw = Math.max(1, Math.round(0.15 * scale));
  const region = clampRect({ x: box.x0, y: box.y0, w: box.w, h: box.h }, out.width, out.height);
  if (!region) return;
  const rgba = drawToRegion(ctx, region, (c) => {
    c.lineWidth = sw;
    c.strokeRect(box.x0 + sw / 2, box.y0 + sw / 2, box.w - sw, box.h - sw);
    c.beginPath();
    c.moveTo(box.x0, box.y0);
    c.lineTo(box.x0 + box.w, box.y0 + box.h);
    c.moveTo(box.x0 + box.w, box.y0);
    c.lineTo(box.x0, box.y0 + box.h);
    c.stroke();
  });
  paintMask(out, alphaMask(rgba, region.w, region.h), region.x, region.y, region.w, region.h, 1);
}

// --------------------------------------------------------------- image ---

function sourceSize(img) {
  const w = img.naturalWidth || img.videoWidth || img.displayWidth || img.width;
  const h = img.naturalHeight || img.videoHeight || img.displayHeight || img.height;
  return { w: Number(w) || 0, h: Number(h) || 0 };
}

function lookupImage(images, asset) {
  if (!images || !asset) return null;
  if (typeof images.get === 'function') return images.get(asset) ?? null;
  return images[asset] ?? null;
}

function drawImage(env, obj) {
  const { ctx, out, scale, warn } = env;
  const img = lookupImage(env.images, obj.asset);
  const size = img ? sourceSize(img) : { w: 0, h: 0 };
  if (!img || !size.w || !size.h) {
    drawPlaceholder(env, obj);
    warn('image-missing', obj, obj.asset ? `Image ${String(obj.asset).slice(0, 12)} is not loaded` : 'No image chosen');
    return {};
  }
  const box = contentBox(obj, pixelBox(obj, scale), scale);
  const { lw, lh } = localSize(box, obj.rotate);
  let dw = lw;
  let dh = lh;
  if (obj.fit !== 'stretch') {
    const s = obj.fit === 'cover' ? Math.max(lw / size.w, lh / size.h) : Math.min(lw / size.w, lh / size.h);
    dw = Math.max(1, Math.round(size.w * s));
    dh = Math.max(1, Math.round(size.h * s));
  }
  const dx = Math.round((lw - dw) / 2);
  const dy = Math.round((lh - dh) / 2);
  const region = clampRect({ x: box.x0, y: box.y0, w: box.w, h: box.h }, out.width, out.height);
  if (!region) return {};
  const rgba = drawToRegion(ctx, region, (c) => {
    setLocalTransform(c, box, obj.rotate);
    c.imageSmoothingEnabled = true;
    if ('imageSmoothingQuality' in c) c.imageSmoothingQuality = 'high';
    c.drawImage(img, dx, dy, dw, dh);
  });
  const { gray, alpha } = rgbaToGray(rgba, region.w, region.h);
  const bits = ditherGray(gray, region.w, region.h, {
    method: obj.dither, threshold: obj.threshold, invert: obj.invert,
  });
  // Opaque where the picture is: its white pixels cover what lies beneath.
  for (let yy = 0; yy < region.h; yy++) {
    const dst = (region.y + yy) * out.width + region.x;
    const src = yy * region.w;
    for (let xx = 0; xx < region.w; xx++) {
      if (alpha[src + xx] >= 128) out.data[dst + xx] = bits[src + xx];
    }
  }
  return { imagePx: { w: dw, h: dh } };
}

// ------------------------------------------------------------ barcodes ---

function drawBarcode(env, obj, text, symbology, extra) {
  const { out, scale, warn } = env;
  const outer = pixelBox(obj, scale);
  const box = contentBox(obj, outer, scale);
  const pad = box.x0 - outer.x0;
  const { lw, lh } = localSize(box, obj.rotate);
  let result;
  try {
    result = renderBarcode({ symbology, text, widthPx: lw, heightPx: lh, ...extra });
  } catch (e) {
    drawPlaceholder(env, obj);
    warn('barcode-error', obj, e && e.message ? e.message : String(e));
    return {};
  }
  if (!result.fits) {
    const needMm = (v) => Math.ceil(((v + 2 * pad) / scale) * 10) / 10;
    warn(
      'barcode-too-small', obj,
      `Barcode needs at least ${needMm(result.bitmap.width)} x ${needMm(result.bitmap.height)} mm at this resolution${pad ? ' with its padding' : ''}; it overflows its box`,
    );
  }
  const bmp = rotateBitmap(result.bitmap, obj.rotate);
  // Padding is the quiet zone: the box is white to its edges, whatever lies
  // beneath, and the symbol sits inside it. Without padding only the symbol
  // itself is opaque.
  if (pad > 0) fillRect(out, outer.x0, outer.y0, outer.w, outer.h, 0);
  blit(out, bmp, box.x0 + Math.floor((box.w - bmp.width) / 2), box.y0 + Math.floor((box.h - bmp.height) / 2));
  return {
    moduleWidthPx: result.moduleWidthPx, modulesWide: result.modulesWide, modulesHigh: result.modulesHigh,
    symbolPx: { w: bmp.width, h: bmp.height }, verified: result.verified,
  };
}

// --------------------------------------------------------------- shape ---

/**
 * Clip a design-orientation bitmap to the label shape, in place: pixels whose
 * centre lies outside a `rounded` or `ellipse` label become white. `rect`
 * changes nothing. Pure arithmetic, no canvas.
 */
export function clipToShape(bitmap, shape, cornerRadiusPx = 0) {
  const { width: w, height: h, data } = bitmap;
  if (shape === 'ellipse') {
    const rx = w / 2;
    const ry = h / 2;
    for (let y = 0; y < h; y++) {
      const ny = (y + 0.5 - ry) / ry;
      const half = Math.sqrt(Math.max(0, 1 - ny * ny)) * rx;
      const xa = Math.max(0, Math.ceil(rx - half - 0.5));
      const xb = Math.min(w, Math.floor(rx + half - 0.5) + 1);
      if (xa >= xb) data.fill(0, y * w, (y + 1) * w);
      else {
        data.fill(0, y * w, y * w + xa);
        data.fill(0, y * w + xb, (y + 1) * w);
      }
    }
  } else if (shape === 'rounded') {
    const r = Math.max(0, Math.min(cornerRadiusPx, w / 2, h / 2));
    if (r <= 0) return bitmap;
    const rows = Math.ceil(r);
    for (let i = 0; i < rows; i++) {
      const dy = r - (i + 0.5);
      if (dy <= 0) continue;
      const inset = r - Math.sqrt(Math.max(0, r * r - dy * dy));
      const cut = Math.min(w, Math.max(0, Math.ceil(inset - 0.5)));
      for (const y of [i, h - 1 - i]) {
        if (y < 0 || y >= h) continue;
        data.fill(0, y * w, y * w + cut);
        data.fill(0, (y + 1) * w - cut, (y + 1) * w);
      }
    }
  }
  return bitmap;
}

// ---------------------------------------------------------------- main ---

/**
 * Render one label and report everything the UI needs to know about it.
 *
 * template  a v1 template (see model.js). It is not modified.
 * vars      { key: value } for the template's variables (typed values, or one
 *           CSV row). Missing keys take the variable's default.
 * opts: {
 *   dpi:        printer resolution, required
 *   widthPx?, heightPx?: bitmap size in design orientation; defaults to the
 *               media size at `dpi`, rounded (model.labelPixelSize)
 *   icons?:     icon library for icons named by a variable (see setIconLibrary)
 *   images?:    Map or plain object: asset hash -> decoded image (ImageBitmap,
 *               HTMLImageElement, canvas). See assets.js loadTemplateImages().
 *   n?:         serial counter for {{n}} (default 1)
 *   now?:       Date for {{today}} / {{time}} (default: current time)
 *   clip?:      apply the template `shape` clipping (default true)
 *   imageData?: also build the RGBA ImageData (default true)
 *   createCanvas?(w, h) | canvas? | ctx?: scratch canvas to draw on; see
 *               setCanvasFactory(). Its contents are overwritten.
 * }
 *
 * Returns {
 *   bitmap:     { width, height, data } one byte per pixel, 1 = black. This is
 *               what bitmap.js prepareUpload() takes.
 *   imageData:  ImageData of the same picture (opaque, pure black and white),
 *               or null when opts.imageData is false
 *   widthPx, heightPx, dpi
 *   undefined:  string[]  `{{...}}` keys left as written (see vars.js)
 *   warnings:   [{ code, objectId, message, key? }] with codes
 *               undefined-variable, text-overflow, font-substituted,
 *               barcode-error, barcode-too-small, barcode-unverified,
 *               image-missing, icon-missing, icon-too-small,
 *               unknown-object-type, object-error
 *   objects:    [{ id, type, box: { x, y, w, h } (device px footprint), text?,
 *               fontSizePt?, lines?, fits?, moduleWidthPx?, modulesWide?,
 *               symbolPx?, strokePx?, sizePx? }] one per object drawn
 * }
 */
export function renderDetailed(template, vars = {}, opts = {}) {
  const dpi = opts.dpi;
  if (!(dpi > 0)) throw new RangeError('render(): opts.dpi is required');
  const size = labelPixelSize(template, dpi);
  const width = Math.max(1, Math.round(opts.widthPx ?? size.widthPx));
  const height = Math.max(1, Math.round(opts.heightPx ?? size.heightPx));
  const scale = mmToPx(1, dpi);
  const ctx = getScratch(opts, width, height);

  const out = { width, height, data: new Uint8Array(width * height) };
  const warnings = [];
  const missing = [];
  const objects = [];
  const vctx = createContext(template, vars ?? {}, { now: opts.now, n: opts.n });
  const noteMissing = (keys, obj) => {
    for (const key of keys) {
      if (!missing.includes(key)) missing.push(key);
      warnings.push({
        code: 'undefined-variable', objectId: obj ? obj.id ?? null : null, key,
        message: `{{${key}}} is not a variable of this template; it prints as written`,
      });
    }
  };
  noteMissing(vctx.undefined, null);
  const env = {
    ctx, out, scale, dpi, images: opts.images,
    warn: (code, obj, message) => warnings.push({ code, objectId: obj.id ?? null, message }),
  };
  const sub = (obj, value) => {
    const r = substitute(typeof value === 'string' ? value : '', vctx);
    noteMissing(r.undefined, obj);
    return r.text;
  };

  for (const raw of template.objects ?? []) {
    if (!raw || typeof raw !== 'object') continue;
    if (!OBJECT_SCHEMA[raw.type]) {
      warnings.push({
        code: 'unknown-object-type', objectId: raw.id ?? null,
        message: `Object type "${raw.type}" is not known to this version and was not drawn`,
      });
      continue;
    }
    const obj = withDefaults(raw);
    if (![0, 90, 180, 270].includes(obj.rotate)) obj.rotate = 0;
    let info = {};
    try {
      switch (obj.type) {
        case 'text': {
          const text = sub(obj, obj.text);
          info = { text, ...drawText(env, obj, text) };
          if (info.fits === false) env.warn('text-overflow', obj, 'Text does not fit its box');
          if (info.font !== obj.font || info.weight !== obj.weight || info.italic !== Boolean(obj.italic)) {
            env.warn(
              'font-substituted', obj,
              `Drawn with ${info.font} ${info.weight}${info.italic ? ' italic' : ''} (asked for ${obj.font} ${obj.weight}${obj.italic ? ' italic' : ''})`,
            );
          }
          break;
        }
        case 'barcode': {
          const text = sub(obj, obj.data);
          info = { text, ...drawBarcode(env, obj, text, obj.symbology, { showText: obj.show_text }) };
          break;
        }
        case 'qr': {
          const text = sub(obj, obj.data);
          info = { text, ...drawBarcode(env, obj, text, 'qrcode', { ecc: obj.ecc }) };
          break;
        }
        case 'image': info = drawImage(env, obj); break;
        case 'icon': {
          let path = obj.path;
          if (isVariableIcon(obj)) {
            // Chosen when printing: the filled-in name is looked up.
            const name = sub(obj, obj.icon).trim();
            info = { text: name };
            if (name === '') break; // no icon on this label
            const library = opts.icons ?? defaultIcons;
            const found = library ? library.get(name) : null;
            if (!found) {
              env.warn('icon-missing', obj, library ? `There is no icon named "${name}"` : `The icon library is not loaded, so "${name}" cannot be drawn`);
              break;
            }
            path = found.path;
          }
          info = { ...info, ...drawIcon(env, obj, path) };
          if (info.sizePx < MIN_ICON_PX) env.warn('icon-too-small', obj, `Icon is only ${info.sizePx} dots across; fine lines may break up or vanish`);
          break;
        }
        case 'rect': info = drawRect(env, obj); break;
        case 'ellipse': info = drawEllipse(env, obj); break;
        case 'line': info = drawLine(env, obj); break;
        default: break;
      }
      if (info.verified === false) {
        env.warn('barcode-unverified', obj, 'Barcode drawn from the one-pixel-per-module raster (text may look blocky)');
      }
    } catch (e) {
      env.warn('object-error', obj, `Could not draw this object: ${e && e.message ? e.message : e}`);
    }
    const box = obj.type === 'line'
      ? {
        x: Math.round(Math.min(obj.x, obj.x2) * scale), y: Math.round(Math.min(obj.y, obj.y2) * scale),
        w: Math.round(Math.abs(obj.x2 - obj.x) * scale), h: Math.round(Math.abs(obj.y2 - obj.y) * scale),
      }
      : (({ x0, y0, w, h }) => ({ x: x0, y: y0, w, h }))(pixelBox(obj, scale));
    objects.push({ id: obj.id ?? null, type: obj.type, box, ...info });
  }

  if (opts.clip !== false && template.shape && template.shape !== 'rect') {
    clipToShape(out, template.shape, shapeCornerRadiusMm(template) * scale);
  }

  let imageData = null;
  if (opts.imageData !== false) {
    imageData = ctx.createImageData(width, height);
    bitmapToRGBA(out, imageData.data);
  }
  return { bitmap: out, imageData, widthPx: width, heightPx: height, dpi, undefined: missing, warnings, objects };
}

/**
 * render(template, vars, { dpi, widthPx, heightPx, ...}) -> ImageData
 *
 * The label as it will print: opaque, every pixel pure black (0,0,0) or pure
 * white (255,255,255), in design orientation at the printer's resolution.
 * Takes the same options as renderDetailed(), which also returns warnings and
 * the 1-bit bitmap; use that one when you need either.
 */
export function render(template, vars = {}, opts = {}) {
  return renderDetailed(template, vars, { ...opts, imageData: true }).imageData;
}

/** Symbologies the renderer can draw (re-exported for convenience). */
export { SYMBOLOGIES };
