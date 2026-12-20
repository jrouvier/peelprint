// Page and design orientation, media matching and printable-margin checks.
//
// Pure module: no DOM, no canvas. Shared by the web app (main.js, ui/) and
// the MCP server (mcp/), so both lay a template out on a printer's media the
// same way.
//
// Templates are in DESIGN orientation; printer media are in PAGE orientation
// (width across the print head, height along the feed). `feed_rotation` (D6)
// is the clockwise turn that takes the design bitmap to the page bitmap for a
// label designed across the feed (the usual landscape label on a portrait
// page). A label designed the other way round on the same media needs a
// quarter turn less, so a design is never squeezed into the wrong aspect.

import { objectBounds, isContinuous, continuousAxis, continuousLength } from './model.js';

/** "88.9" style millimetres for messages. */
export function fmtMm(v) {
  return String(Math.round(v * 100) / 100);
}

/** "88.9 × 28.6 mm" */
export function fmtSize(w, h_) {
  return `${fmtMm(Math.round(w * 10) / 10)} × ${fmtMm(Math.round(h_ * 10) / 10)} mm`;
}

const close = (a, b, tol) => Math.abs(a - b) <= tol;

/**
 * The printer media item a template's media corresponds to, or null. A
 * label for a continuous roll (media.continuous) matches the roll of its
 * width; any other label matches a fixed size, never a roll.
 */
export function matchMedia(templateMedia, mediaList) {
  if (!templateMedia || !mediaList) return null;
  const { width_mm: w, height_mm: h, stock } = templateMedia;
  let best = null;
  if (templateMedia.continuous) {
    const across = templateMedia.continuous.along === 'height' ? w : h;
    for (const m of mediaList) {
      const d = Math.abs(m.width_mm - across);
      if (m.continuous && d <= 0.5 && (!best || d < best.rank)) best = { rank: d, m };
    }
    return best ? best.m : null;
  }
  for (const m of mediaList) {
    if (m.continuous) continue;
    const d = Math.min(
      Math.max(Math.abs(m.width_mm - w), Math.abs(m.height_mm - h)),
      Math.max(Math.abs(m.width_mm - h), Math.abs(m.height_mm - w)),
    );
    const sameStock = Boolean(stock) && (m.stock === stock || (m.stock_also ?? []).includes(stock));
    if (d > (sameStock ? 1.5 : 0.5)) continue;
    const rank = d - (sameStock ? 10 : 0);
    if (!best || rank < best.rank) best = { rank, m };
  }
  return best ? best.m : null;
}

/** Clockwise rotation (0/90/180/270) from design to page for this template on this media. */
export function pageRotation(templateMedia, media, feedRotation) {
  const r = ((Number(feedRotation) || 0) % 360 + 360) % 360;
  // On a roll the page is as long as the label, so its shape says nothing:
  // the side of the design that runs along the roll is the page's height.
  const roll = templateMedia.continuous && media.continuous;
  const square = !roll && close(media.width_mm, media.height_mm, 0.5);
  if (square) return r;
  const designWide = roll ? templateMedia.continuous.along !== 'height' : templateMedia.width_mm >= templateMedia.height_mm;
  const pageWide = roll ? false : media.width_mm >= media.height_mm;
  const needSwap = designWide !== pageWide;
  const swaps = r % 180 === 90;
  if (swaps === needSwap) return r;
  return swaps ? r - 90 : r + 90;
}

/** Page-orientation margins turned into design orientation. */
export function designMargins(pageMargins, rotation) {
  if (!pageMargins) return null;
  const sides = ['top', 'right', 'bottom', 'left'];
  const out = {};
  sides.forEach((side, i) => {
    out[side] = pageMargins[sides[(i + rotation / 90) % 4]] ?? 0;
  });
  return out;
}

/**
 * Everything needed to draw and print `template` on `printer`:
 * { dpi, dpiParam, media, rotation, labelW, labelH, widthPx, heightPx,
 *   margins, problem, continuous }. `media` is null when the printer has no
 * such size (or there is no printer); the label then takes the template's
 * own size. `printer` is an entry of GET /api/printers.
 *
 * For a label on a continuous roll, `continuous` is { along, auto, lengthMm,
 * minMm, maxMm }: its length (automatic or fixed, held to what the printer
 * takes) replaces the template's stored size along the roll.
 */
export function computeGeometry(template, printer) {
  const caps = printer?.capabilities ?? null;
  const tm = template.media;
  const roll = isContinuous(template);
  const geo = {
    dpi: 300, dpiParam: null, media: null, rotation: 0, labelW: tm.width_mm, labelH: tm.height_mm,
    widthPx: null, heightPx: null, margins: null, problem: null, continuous: null,
  };
  if (roll) {
    const along = continuousAxis(template);
    const lengthMm = continuousLength(template);
    geo.continuous = { along, auto: tm.continuous.length !== 'fixed', lengthMm, minMm: null, maxMm: null };
    if (along === 'width') geo.labelW = lengthMm;
    else geo.labelH = lengthMm;
  }
  if (!printer) {
    geo.problem = 'No printer is set up yet.';
    return geo;
  }
  if (!caps) {
    geo.problem = `${printer.name} is offline${printer.error ? `: ${printer.error}` : '.'}`;
    return geo;
  }
  const rd = caps.resolution_default;
  let atDefault = true;
  if (rd && rd.x === rd.y) geo.dpi = rd.x;
  else {
    const sq = (caps.resolutions ?? []).find((r) => r.x === r.y);
    if (sq) {
      geo.dpi = sq.x;
      geo.dpiParam = sq.x;
      atDefault = false;
    } else if (rd) {
      geo.dpi = rd.x;
      geo.problem = `${printer.name} only reports a ${rd.x}×${rd.y} dpi resolution, which is not supported.`;
    } else geo.problem = `${printer.name} does not report its resolution.`;
  }
  const media = matchMedia(tm, caps.media);
  if (!media) {
    const what = roll
      ? `${fmtMm(Math.round((geo.continuous.along === 'width' ? tm.height_mm : tm.width_mm) * 10) / 10)} mm continuous roll`
      : `${fmtSize(tm.width_mm, tm.height_mm)} label`;
    geo.problem = geo.problem ?? `${printer.name} has no ${what}. Choose one of its label sizes to print.`;
    return geo;
  }
  geo.media = media;
  geo.rotation = pageRotation(tm, media, printer.settings?.feed_rotation ?? 90);
  const swap = geo.rotation % 180 === 90;
  const px = (mm) => Math.max(1, Math.round((mm / 25.4) * geo.dpi));
  const pageW = atDefault && media.width_px ? media.width_px : px(media.width_mm);
  // A roll's label is as long as it needs to be, within what the printer takes.
  let pageLen = media.height_mm;
  if (roll) {
    geo.continuous.minMm = media.min_height_mm ?? 0;
    geo.continuous.maxMm = media.height_mm;
    pageLen = Math.min(Math.max(geo.continuous.lengthMm, geo.continuous.minMm), geo.continuous.maxMm);
    geo.continuous.lengthMm = pageLen;
  }
  const pageH = !roll && atDefault && media.height_px ? media.height_px : px(pageLen);
  geo.labelW = swap ? pageLen : media.width_mm;
  geo.labelH = swap ? media.width_mm : pageLen;
  geo.widthPx = swap ? pageH : pageW;
  geo.heightPx = swap ? pageW : pageH;
  geo.margins = designMargins(media.margins_mm, geo.rotation);
  return geo;
}

/** Why `printer` cannot print with this geometry right now, or null. */
export function printBlocker(geo, printer) {
  if (!printer) return 'Set up a printer first.';
  if (geo.problem) return geo.problem;
  if (printer.resolved?.format_error) return printer.resolved.format_error;
  return null;
}

/** How close ink may come to the printable boundary before we say so (D6). */
export const MARGIN_CLEARANCE_MM = 0.5;

/**
 * Soft warnings for ink the printer will clip or nearly clip. The printer
 * prints nothing outside its advertised margins, so every object with black
 * dots outside the printable area, or within MARGIN_CLEARANCE_MM of its edge,
 * gets a warning. Works on the rendered bitmap, so it is the ink that counts
 * and not the object's frame: a text box may overhang as long as its glyphs
 * do not. `bitmap` is in design orientation, like `geo.margins`.
 * `renderAlone(obj)` may return a bitmap of one object by itself.
 */
export function marginWarnings(template, bitmap, geo, renderAlone = null) {
  const m = geo?.margins;
  if (!m || !bitmap || !geo.labelW || !geo.labelH) return [];
  const sx = bitmap.width / geo.labelW;
  const sy = bitmap.height / geo.labelH;
  // Printable area in dots, and the same shrunk by the clearance.
  const hard = { x0: Math.round(m.left * sx), y0: Math.round(m.top * sy), x1: bitmap.width - Math.round(m.right * sx), y1: bitmap.height - Math.round(m.bottom * sy) };
  const soft = { x0: Math.round((m.left + MARGIN_CLEARANCE_MM) * sx), y0: Math.round((m.top + MARGIN_CLEARANCE_MM) * sy), x1: bitmap.width - Math.round((m.right + MARGIN_CLEARANCE_MM) * sx), y1: bitmap.height - Math.round((m.bottom + MARGIN_CLEARANCE_MM) * sy) };
  const inkIn = (x0, y0, x1, y1, safe, from = bitmap) => {
    const bitmap = from;
    // Any black dot in [x0,x1) x [y0,y1) that lies outside `safe`?
    for (let y = y0; y < y1; y++) {
      const rowSafe = y >= safe.y0 && y < safe.y1;
      const row = y * bitmap.width;
      for (let x = x0; x < x1; x++) {
        if (rowSafe && x >= safe.x0 && x < safe.x1) { x = Math.min(x1, safe.x1) - 1; continue; }
        if (bitmap.data[row + x]) return true;
      }
    }
    return false;
  };
  const out = [];
  for (const obj of template.objects) {
    const b = objectBounds(obj);
    const pad = obj.type === 'line' ? (obj.stroke_mm ?? 0.3) / 2 : 0;
    const x0 = Math.max(0, Math.floor((b.x - pad) * sx));
    const y0 = Math.max(0, Math.floor((b.y - pad) * sy));
    const x1 = Math.min(bitmap.width, Math.ceil((b.x + b.w + pad) * sx));
    const y1 = Math.min(bitmap.height, Math.ceil((b.y + b.h + pad) * sy));
    if (x0 >= soft.x0 && y0 >= soft.y0 && x1 <= soft.x1 && y1 <= soft.y1) continue;
    if (!inkIn(x0, y0, x1, y1, soft)) continue;
    // Something is inked there. When objects overlap, draw this one by itself
    // so another object's ink is not blamed on it.
    let own = bitmap;
    if (renderAlone && template.objects.length > 1) {
      try {
        own = renderAlone(obj) ?? bitmap;
      } catch { /* fall back to the shared picture */ }
    }
    if (inkIn(x0, y0, x1, y1, hard, own)) {
      out.push({ code: 'outside-printable', objectId: obj.id, message: 'Part of this is in the hatched edge, where the printer cannot print. It will be cut off.' });
    } else if (inkIn(x0, y0, x1, y1, soft, own)) {
      out.push({ code: 'near-printable-edge', objectId: obj.id, message: `This comes within ${MARGIN_CLEARANCE_MM} mm of the edge of the printable area and may be cut off.` });
    }
  }
  return out;
}
