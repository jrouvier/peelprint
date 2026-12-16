// PeelPrint application controller: the open document, printers and media,
// saving, and the print pipeline. The UI modules in ui/ render from this
// object and call back into it; the canvas itself is editor.js.

import { api, ApiError, withRetry } from './api.js';
import { Editor, imageCache, prepareResources } from './editor.js';
import {
  newTemplate, loadTemplate, serializeTemplate, validateTemplate, clone, orientationOf, objectBounds, OBJECT_TYPES,
} from './model.js';
import { renderDetailed } from './render.js';
import { checkVariables } from './vars.js';
import { prepareUpload } from './bitmap.js';
import { prepareAssetUpload, loadImage } from './assets.js';
import { h, toast, confirmDialog, openDialog, pickFile, downloadText, fmtSize } from './ui/dom.js';
import { mountTopbar } from './ui/topbar.js';
import { mountRail } from './ui/rail.js';
import { mountPanel } from './ui/panel.js';
import { mountStage } from './ui/stage.js';
import { openPrintDialog } from './ui/print.js';
import { openActivity } from './ui/activity.js';
import { openPrinterSettings, openAddPrinter, openShortcuts } from './ui/printer.js';

const LS = {
  printer: 'peelprint.printer',
  lastTemplate: 'peelprint.lastTemplate',
  values: 'peelprint.values',
  setupDismissed: 'peelprint.setupDismissed',
  copies: 'peelprint.copies',
};

function lsGet(key, fallback = null) {
  try {
    const v = localStorage.getItem(key);
    return v == null ? fallback : JSON.parse(v);
  } catch {
    return fallback;
  }
}

function lsSet(key, value) {
  try {
    if (value == null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch { /* private mode: nothing is remembered */ }
}

export function slugify(name) {
  const s = String(name).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 56);
  return s || 'label';
}

// ------------------------------------------------------------ geometry ---
//
// Templates are in DESIGN orientation; printer media are in PAGE orientation
// (width across the print head, height along the feed). `feed_rotation` (D6)
// is the clockwise turn that takes the design bitmap to the page bitmap for a
// label designed across the feed (the usual landscape label on a portrait
// page). A label designed the other way round on the same media needs a
// quarter turn less, so a design is never squeezed into the wrong aspect.

const close = (a, b, tol) => Math.abs(a - b) <= tol;

/** The printer media item a template's media corresponds to, or null. */
export function matchMedia(templateMedia, mediaList) {
  if (!templateMedia || !mediaList) return null;
  const { width_mm: w, height_mm: h, stock } = templateMedia;
  let best = null;
  for (const m of mediaList) {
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
  const square = close(media.width_mm, media.height_mm, 0.5);
  if (square) return r;
  const designWide = templateMedia.width_mm >= templateMedia.height_mm;
  const pageWide = media.width_mm >= media.height_mm;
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
 *   margins, problem }. `media` is null when the printer has no such size
 * (or there is no printer); the label then takes the template's own size.
 */
export function computeGeometry(template, printer) {
  const caps = printer?.capabilities ?? null;
  const tm = template.media;
  const geo = {
    dpi: 300, dpiParam: null, media: null, rotation: 0, labelW: tm.width_mm, labelH: tm.height_mm,
    widthPx: null, heightPx: null, margins: null, problem: null,
  };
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
    geo.problem = geo.problem ?? `${printer.name} has no ${fmtSize(tm.width_mm, tm.height_mm)} label. Choose one of its label sizes to print.`;
    return geo;
  }
  geo.media = media;
  geo.rotation = pageRotation(tm, media, printer.settings?.feed_rotation ?? 90);
  const swap = geo.rotation % 180 === 90;
  const px = (mm) => Math.max(1, Math.round((mm / 25.4) * geo.dpi));
  const pageW = atDefault && media.width_px ? media.width_px : px(media.width_mm);
  const pageH = atDefault && media.height_px ? media.height_px : px(media.height_mm);
  geo.labelW = swap ? media.height_mm : media.width_mm;
  geo.labelH = swap ? media.width_mm : media.height_mm;
  geo.widthPx = swap ? pageH : pageW;
  geo.heightPx = swap ? pageW : pageH;
  geo.margins = designMargins(media.margins_mm, geo.rotation);
  return geo;
}

// ----------------------------------------------------------------- app ---

/** Render problems that must never reach the printer: the label would be wrong. */
export const HARD_CODES = new Set(['barcode-error', 'image-missing', 'object-error', 'unknown-object-type', 'font-failed']);
/** Problems the user may knowingly print through. */
export const SOFT_CODES = new Set(['barcode-too-small', 'font-substituted']);

const TYPE_NAMES = { text: 'Text', barcode: 'Barcode', qr: 'QR code', image: 'Image', rect: 'Box', line: 'Line', ellipse: 'Ellipse' };

/**
 * The blocking and "print anyway" problems of one rendered label, as
 * [{ hard, code, message }]. Text overflow, undefined variables and margin
 * warnings are not listed: they stay ordinary warnings.
 */
export function labelIssues(template, result, resources) {
  const out = [];
  for (const f of resources?.failedFonts ?? []) {
    out.push({ hard: true, code: 'font-failed', message: `The font ${f.family} ${f.weight}${f.italic ? ' italic' : ''} could not be loaded, so text would print in the wrong typeface.` });
  }
  for (const w of result?.warnings ?? []) {
    const hard = HARD_CODES.has(w.code);
    if (!hard && !SOFT_CODES.has(w.code)) continue;
    const obj = template.objects.find((o) => o.id === w.objectId);
    const what = obj ? TYPE_NAMES[obj.type] ?? obj.type : null;
    out.push({ hard, code: w.code, message: what ? `${what}: ${w.message}` : w.message });
  }
  return out;
}

/** An Error for a label that was held back; `issues` says why. */
export class LabelProblem extends Error {
  constructor(issues) {
    super(issues[0].message);
    this.name = 'LabelProblem';
    this.issues = issues;
  }
}

const breathe = () => new Promise((r) => setTimeout(r, 0));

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

/** The lines of a preflight report, grouped so a long batch stays readable. */
export function issueLines(list, total, limit = 12) {
  // Same problem on many rows reads as one line with the rows listed.
  const groups = new Map();
  for (const i of list) {
    if (!groups.has(i.message)) groups.set(i.message, []);
    groups.get(i.message).push(i.row);
  }
  const lines = [];
  for (const [message, rows] of groups) {
    const uniq = [...new Set(rows)];
    let where = '';
    if (total > 1) {
      where = uniq.length === total ? 'Every row: '
        : `Row${uniq.length === 1 ? '' : 's'} ${uniq.slice(0, 8).join(', ')}${uniq.length > 8 ? ` and ${uniq.length - 8} more` : ''}: `;
    }
    lines.push(`${where}${message}`);
  }
  const more = lines.length - limit;
  return more > 0 ? [...lines.slice(0, limit), `…and ${more} more problem${more === 1 ? '' : 's'}`] : lines;
}

/**
 * Show what preflight found. Resolves true when printing may go ahead: no
 * problems, or only soft ones and the user chose "Print anyway".
 */
export async function confirmIssues(report, total) {
  if (!report.hard.length && !report.soft.length) return true;
  const blocked = report.hard.length > 0;
  const list = (items) => h('ul.issue-list', issueLines(items, total).map((line) => h('li', line)));
  const body = h('div.issues',
    h('p.dialog-message', blocked
      ? (total > 1 ? 'Nothing was sent. Some labels would print wrong:' : 'Nothing was sent. This label would print wrong:')
      : (total > 1 ? 'Nothing has been sent yet. Some labels may not come out as intended:' : 'Nothing has been sent yet. This label may not come out as intended:')),
    blocked ? list(report.hard) : null,
    report.soft.length ? h('div', blocked ? h('p.field-hint', 'Also:') : null, list(report.soft)) : null,
    blocked ? h('p.field-hint', total > 1 ? 'Fix the data or the template, then print again.' : 'Fix the template or the values, then print again.') : null);
  let dlg;
  const footer = blocked
    ? [h('button.btn.primary', { type: 'button', onclick: () => dlg.close(false) }, 'OK')]
    : [h('button.btn', { type: 'button', onclick: () => dlg.close(false) }, 'Cancel'),
      h('button.btn.primary', { type: 'button', onclick: () => dlg.close(true) }, 'Print anyway')];
  dlg = openDialog({ title: blocked ? 'Not printed' : 'Check before printing', body, footer, className: 'dialog-medium' });
  dlg.el.setAttribute('role', 'alertdialog');
  footer[0].focus();
  return (await dlg.closed) === true;
}

class App extends EventTarget {
  constructor() {
    super();
    this.printers = [];
    this.canAddPrinter = true;
    this.printersLoaded = false;
    this.printerId = lsGet(LS.printer);
    this.stock = [];
    this.templates = [];
    this.doc = { slug: null, savedJson: null, readOnly: false, validation: null };
    this.copies = Math.max(1, Number(lsGet(LS.copies, 1)) || 1);
    this.editor = null;
    this.geo = null;
    this.warnings = [];
    this.setupDismissed = Boolean(lsGet(LS.setupDismissed, false));
  }

  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  on(types, fn) {
    for (const t of types.split(' ')) this.addEventListener(t, fn);
  }

  // -- state -------------------------------------------------------------

  get template() { return this.editor.template; }

  get printer() {
    return this.printers.find((p) => p.id === this.printerId) ?? null;
  }

  get dirty() {
    return this.template != null && serializeTemplate(this.template) !== this.doc.savedJson;
  }

  get canEdit() { return !this.doc.readOnly; }

  /** Variables the print form asks for, and whether the label uses {{n}}. */
  variableUse(template = this.template) {
    const check = checkVariables(template);
    return { ...check, usesSerial: check.builtins.includes('n'), hasFields: (template.variables ?? []).length > 0 };
  }

  rememberedValues(template = this.template, slug = this.doc.slug) {
    const all = lsGet(LS.values, {}) ?? {};
    const stored = all[slug ?? `name:${template.name}`] ?? {};
    const out = {};
    for (const v of template.variables ?? []) {
      if (typeof stored[v.key] === 'string') out[v.key] = stored[v.key];
    }
    return out;
  }

  rememberValues(values, template = this.template, slug = this.doc.slug) {
    const all = lsGet(LS.values, {}) ?? {};
    all[slug ?? `name:${template.name}`] = values;
    lsSet(LS.values, all);
    this.updateEnvironment();
  }

  // -- environment -------------------------------------------------------

  /** Recompute the geometry and hand the editor what it renders with. */
  updateEnvironment() {
    const t = this.template;
    if (!t) return;
    this.geo = computeGeometry(t, this.printer);
    // In the design view a variable with no default shows as its own
    // {{key}}, so the object stays visible and editable.
    const vars = {};
    for (const v of t.variables ?? []) if (!v.default) vars[v.key] = `{{${v.key}}}`;
    this.editor.setEnvironment({
      labelW: this.geo.labelW, labelH: this.geo.labelH, margins: this.geo.margins, dpi: this.geo.dpi,
      widthPx: this.geo.widthPx, heightPx: this.geo.heightPx, vars, exactVars: this.rememberedValues(), n: 1,
    });
    this.emit('environment');
  }

  // -- printers ----------------------------------------------------------

  async loadPrinters({ quiet = false } = {}) {
    try {
      const res = await api.printers();
      this.printers = res.printers;
      this.canAddPrinter = res.can_add_printer !== false;
      this.serverDown = false;
    } catch (e) {
      if (!this.serverDown && !quiet) toast(e.message, { kind: 'error' });
      this.serverDown = true;
      this.emit('printers');
      return;
    }
    this.printersLoaded = true;
    if (!this.printer) {
      this.printerId = this.printers[0]?.id ?? null;
      lsSet(LS.printer, this.printerId);
    }
    const key = JSON.stringify(this.printers.map((p) => [p.id, p.state, p.error, p.settings, p.resolved, p.capabilities?.media?.length, p.capabilities?.dpi]));
    if (key !== this.printersKey) {
      this.printersKey = key;
      if (this.template) this.updateEnvironment();
      this.emit('printers');
    }
  }

  selectPrinter(id) {
    this.printerId = id;
    lsSet(LS.printer, id);
    this.printersKey = null;
    this.updateEnvironment();
    this.emit('printers');
  }

  /** Replace one printer's data after a settings change or refresh. */
  patchPrinter(printer) {
    const i = this.printers.findIndex((p) => p.id === printer.id);
    if (i >= 0) this.printers[i] = printer;
    else this.printers.push(printer);
    this.printersKey = null;
    this.updateEnvironment();
    this.emit('printers');
  }

  /** Label sizes to offer: the printer's own, or the stock catalog without one. */
  mediaChoices() {
    const caps = this.printer?.capabilities;
    if (caps) {
      return caps.media.filter((m) => m.height_mm <= 1000).map((m) => ({
        id: m.keyword, name: m.name, stock: m.stock, width_mm: m.width_mm, height_mm: m.height_mm, catalog: Boolean(m.stock),
      }));
    }
    return this.stock.filter((s) => s.length === 'fixed' && s.height_mm).map((s) => ({
      id: s.id, name: s.label, stock: s.id, width_mm: s.width_mm, height_mm: s.height_mm, catalog: true,
    }));
  }

  /** The choice from mediaChoices() the open template is on, if any. */
  currentMediaChoice() {
    if (this.geo?.media) return this.geo.media.keyword;
    if (this.printer?.capabilities) return null;
    const m = matchMedia(this.template.media, this.stock.filter((s) => s.length === 'fixed' && s.height_mm).map((s) => ({ ...s, stock: s.id })));
    return m ? m.id : null;
  }

  /** Put the template on a label size (page-orientation mm), keeping its orientation. */
  setMedia(choice) {
    const long = Math.max(choice.width_mm, choice.height_mm);
    const short = Math.min(choice.width_mm, choice.height_mm);
    const portrait = this.template.orientation === 'portrait';
    this.editor.edit((t) => {
      t.media = { ...t.media, width_mm: portrait ? short : long, height_mm: portrait ? long : short, stock: choice.stock ?? null };
      t.orientation = orientationOf(t.media.width_mm, t.media.height_mm);
      if (portrait && long !== short) t.orientation = 'portrait';
    });
  }

  setOrientation(orientation) {
    this.editor.edit((t) => {
      const { width_mm: w, height_mm: h } = t.media;
      if (orientationOf(w, h) !== orientation && w !== h) t.media = { ...t.media, width_mm: h, height_mm: w };
      t.orientation = orientation;
    });
  }

  // -- documents ---------------------------------------------------------

  async refreshTemplates() {
    try {
      this.templates = await api.templates();
      this.emit('templates');
    } catch (e) {
      toast(`Templates could not be listed: ${e.message}`, { kind: 'error' });
    }
  }

  /** Make `template` the open document. */
  setDocument(template, { slug = null, saved = false, pristine = false } = {}) {
    const validation = validateTemplate(template);
    this.doc = {
      slug, validation,
      readOnly: validation.readOnly || !validation.ok,
      // A fresh blank label counts as unchanged until something is put on it.
      savedJson: saved || pristine ? serializeTemplate(template) : null,
    };
    this.editor.setTemplate(template, { readOnly: this.doc.readOnly });
    if (this.started) lsSet(LS.lastTemplate, slug);
    this.updateEnvironment();
    this.emit('document');
  }

  /** Ask before throwing away unsaved work. Resolves true when it is safe to go on. */
  async confirmDiscard() {
    if (!this.dirty || this.doc.readOnly) return true;
    const answer = await confirmDialog({
      title: 'Unsaved changes',
      message: `“${this.template.name}” has changes that are not saved.`,
      confirmLabel: 'Save', cancelLabel: 'Cancel', extra: { label: 'Discard changes', value: 'discard' },
    });
    if (answer === 'discard') return true;
    if (answer === true) return this.save();
    return false;
  }

  async newDocument() {
    if (!(await this.confirmDiscard())) return;
    this.setDocument(this.blankTemplate(), { pristine: true });
  }

  blankTemplate() {
    // Start on the printer's default label when there is one.
    const caps = this.printer?.capabilities;
    const item = caps?.media.find((m) => m.keyword === this.printer.resolved?.media);
    const taken = new Set(this.templates.map((t) => t.name));
    let name = 'Untitled label';
    for (let i = 2; taken.has(name); i++) name = `Untitled label ${i}`;
    if (!item) return newTemplate({ name });
    return newTemplate({
      name, stock: item.stock,
      width_mm: Math.max(item.width_mm, item.height_mm), height_mm: Math.min(item.width_mm, item.height_mm),
    });
  }

  async openTemplate(slug) {
    if (!(await this.confirmDiscard())) return false;
    try {
      const { template, etag } = await api.templateWithEtag(slug);
      this.setDocument(template, { slug, saved: true });
      // Remembered so a save can tell whether someone else saved in between.
      this.doc.etag = etag ?? this.templates.find((t) => t.slug === slug)?.etag ?? null;
      return true;
    } catch (e) {
      toast(`“${slug}” could not be opened: ${e.message}`, { kind: 'error' });
      return false;
    }
  }

  uniqueSlug(name, keep = null) {
    const taken = new Set(this.templates.map((t) => t.slug));
    const base = slugify(name);
    if (base === keep || !taken.has(base)) return base;
    for (let i = 2; ; i++) {
      const s = `${base.slice(0, 56)}-${i}`;
      if (s === keep || !taken.has(s)) return s;
    }
  }

  /** Save the open template. Resolves true on success. */
  async save() {
    const t = this.template;
    if (!t) return false;
    if (this.doc.readOnly) {
      toast('This template is read-only and cannot be saved from this version of PeelPrint.', { kind: 'error' });
      return false;
    }
    const check = validateTemplate(t);
    if (!check.ok) {
      toast(`Not saved: ${check.errors[0].message}`, { kind: 'error' });
      return false;
    }
    const missing = t.objects.find((o) => o.type === 'image' && !/^[0-9a-f]{64}$/.test(o.asset ?? ''));
    if (missing) {
      this.editor.select([missing.id]);
      toast('Not saved: choose a picture for the selected image first.', { kind: 'error' });
      return false;
    }
    try {
      const saved = this.doc.slug ? await this.saveExisting(t) : await this.createTemplate(t, t.name);
      if (!saved) return false;
      this.doc.slug = saved.slug;
      this.doc.etag = saved.etag ?? null;
      this.doc.savedJson = serializeTemplate(this.template);
      lsSet(LS.lastTemplate, saved.slug);
      await this.refreshTemplates();
      this.emit('document');
      toast(`Saved “${this.template.name}”`, { kind: 'success', timeout: 2500 });
      return true;
    } catch (e) {
      toast(`Not saved: ${e.message}`, { kind: 'error' });
      return false;
    }
  }

  /**
   * Store `template` under a slug nobody uses yet. The server refuses to
   * replace an existing one (If-None-Match: *), so when another browser took
   * the slug a moment ago the next free one is tried instead.
   */
  async createTemplate(template, name) {
    for (let attempt = 0; ; attempt++) {
      this.templates = await api.templates();
      this.emit('templates');
      const slug = this.uniqueSlug(name);
      try {
        return await api.putTemplate(slug, template, { create: true });
      } catch (e) {
        if (e.status !== 412 || attempt >= 4) throw e;
      }
    }
  }

  /**
   * Save over the opened template, but only if it is still the version that
   * was opened (If-Match). When someone else saved in between, ask: overwrite
   * theirs, keep both by saving a copy, or cancel. Resolves to the summary,
   * or null when cancelled.
   */
  async saveExisting(t) {
    const slug = this.doc.slug;
    try {
      return await api.putTemplate(slug, t, { ifMatch: this.doc.etag });
    } catch (e) {
      if (e.status !== 412) throw e;
    }
    const choice = await confirmDialog({
      title: 'Changed somewhere else',
      message: `“${t.name}” was saved from another window or device after you opened it. Saving now would replace that version.`,
      confirmLabel: 'Overwrite', cancelLabel: 'Cancel', danger: true,
      extra: { label: 'Save as copy', value: 'copy' },
    });
    if (choice === true) return api.putTemplate(slug, t);
    if (choice === 'copy') {
      const taken = new Set((await api.templates()).map((x) => x.name));
      let name = `${t.name} copy`;
      for (let i = 2; taken.has(name); i++) name = `${t.name} copy ${i}`;
      this.editor.edit((doc) => { doc.name = name; });
      return this.createTemplate(this.template, name);
    }
    return null;
  }

  rename(name) {
    const clean = name.trim();
    if (!clean || clean === this.template.name) return;
    this.editor.edit((t) => { t.name = clean; }, { coalesce: 'name' });
  }

  async duplicateTemplate(slug) {
    try {
      const template = await api.template(slug);
      // Pick the copy's name and slug from the server's current list, not a stale one.
      this.templates = await api.templates();
      this.emit('templates');
      const taken = new Set(this.templates.map((t) => t.name));
      let name = `${template.name} copy`;
      for (let i = 2; taken.has(name); i++) name = `${template.name} copy ${i}`;
      template.name = name;
      const { slug: copySlug } = await this.createTemplate(template, name);
      await this.refreshTemplates();
      toast(`Duplicated as “${name}”`, { kind: 'success', timeout: 2500 });
      return copySlug;
    } catch (e) {
      toast(`Not duplicated: ${e.message}`, { kind: 'error' });
      return null;
    }
  }

  async deleteTemplate(slug) {
    const entry = this.templates.find((t) => t.slug === slug);
    const ok = await confirmDialog({
      title: 'Delete template', message: `Delete “${entry?.name ?? slug}”? This cannot be undone.`,
      confirmLabel: 'Delete', danger: true,
    });
    if (!ok) return;
    try {
      await api.deleteTemplate(slug);
      if (this.doc.slug === slug) {
        // The open label stays on screen as an unsaved document.
        this.doc.slug = null;
        this.doc.savedJson = null;
        lsSet(LS.lastTemplate, null);
        this.emit('document');
      }
      await this.refreshTemplates();
      toast('Template deleted', { kind: 'success', timeout: 2500 });
    } catch (e) {
      toast(`Not deleted: ${e.message}`, { kind: 'error' });
    }
  }

  async exportTemplate(slug = null) {
    try {
      const template = slug && slug !== this.doc.slug ? await api.template(slug) : this.template;
      downloadText(`${slugify(template.name)}.peelprint.json`, serializeTemplate(template));
    } catch (e) {
      toast(`Not exported: ${e.message}`, { kind: 'error' });
    }
  }

  async importTemplate() {
    const file = await pickFile('.json,application/json');
    if (!file) return;
    const loaded = loadTemplate(await file.text());
    if (!loaded.template || typeof loaded.template !== 'object' || !loaded.template.media || !Array.isArray(loaded.template.objects)) {
      toast(`“${file.name}” is not a PeelPrint template${loaded.errors[0] ? `: ${loaded.errors[0].message}` : '.'}`, { kind: 'error' });
      return;
    }
    if (!(await this.confirmDiscard())) return;
    this.setDocument(loaded.template);
    if (loaded.readOnly || !loaded.ok) {
      toast('Imported read-only. See the notice above the label.', { kind: 'info' });
    } else toast(`Imported “${loaded.template.name}”. Save to keep it.`, { kind: 'success' });
  }

  // -- inserting ---------------------------------------------------------

  async insert(type) {
    const ed = this.editor;
    if (!ed.canEdit) {
      if (this.doc.readOnly) toast('This template is read-only.', { kind: 'info', timeout: 2500 });
      return;
    }
    if (type === 'image') {
      await this.insertImage();
      return;
    }
    const overrides = type === 'text' ? { size_pt: 14, valign: 'middle', fit: 'shrink' } : {};
    const obj = ed.insert(type, overrides);
    if (obj && type === 'text') {
      // Let the canvas draw once, then drop straight into typing.
      requestAnimationFrame(() => ed.startTextEdit(obj.id));
    }
  }

  /** Upload a picture and return { hash, width, height }, or null. */
  async uploadImage() {
    const picked = await pickFile('image/png,image/jpeg,image/gif,image/webp,image/svg+xml,.svg');
    if (!picked) return null;
    const busy = toast(`Uploading ${picked.name}…`, { kind: 'busy' });
    try {
      // SVG is rasterised here; the server never serves SVG back (§5).
      const file = await prepareAssetUpload(picked);
      if (file.size > 5 * 1024 * 1024) throw new ApiError('Pictures may be at most 5 MB.');
      const { hash } = await api.uploadAsset(file);
      const img = await loadImage(file);
      imageCache.set(hash, img);
      busy.close();
      return { hash, width: img.width, height: img.height };
    } catch (e) {
      busy.update(`The picture could not be added: ${e.message}`, { kind: 'error' });
      return null;
    }
  }

  // The image object is only inserted once its upload has succeeded, so a
  // template never holds an image without an asset.
  async insertImage() {
    const up = await this.uploadImage();
    if (!up) return;
    const { labelW, labelH } = this.geo;
    const box = Math.min(labelH * 0.8, labelW * 0.5, 40);
    const k = Math.min(box / up.width, box / up.height);
    const w = Math.max(2, Math.round(up.width * k * 10) / 10);
    const h = Math.max(2, Math.round(up.height * k * 10) / 10);
    this.editor.insert('image', { asset: up.hash, w, h, x: Math.round(((labelW - w) / 2) * 10) / 10, y: Math.round(((labelH - h) / 2) * 10) / 10 });
  }

  async replaceImage(id) {
    const up = await this.uploadImage();
    if (up) this.editor.update({ asset: up.hash }, { ids: [id] });
  }

  // -- printing ----------------------------------------------------------

  /** Why printing is not possible right now, or null. */
  printBlocker(geo = this.geo, printer = this.printer) {
    if (!printer) return 'Set up a printer first.';
    if (geo.problem) return geo.problem;
    if (printer.resolved?.format_error) return printer.resolved.format_error;
    return null;
  }

  /**
   * Render one label exactly as it will print.
   * Returns renderDetailed()'s result (bitmap in design orientation).
   */
  async renderLabel(template, vars, n, geo) {
    const resources = await prepareResources(template);
    const result = renderDetailed(template, vars, {
      dpi: geo.dpi, widthPx: geo.widthPx, heightPx: geo.heightPx, images: imageCache, n, imageData: false,
    });
    result.issues = labelIssues(template, result, resources);
    return result;
  }

  /**
   * Render every label without sending anything and collect what is wrong.
   * Resolves to { hard: [{ row, code, message }], soft: [...], checked,
   * stopped }; `row` counts from 1. Yields to the browser between rows so a
   * long batch keeps the page alive; onProgress(done, total) reports it and
   * shouldStop() ends it early.
   */
  async preflight(template, items, geo, { onProgress = null, shouldStop = null } = {}) {
    const hard = [];
    const soft = [];
    let last = performance.now();
    let checked = 0;
    for (let i = 0; i < items.length; i++) {
      if (shouldStop && shouldStop()) return { hard, soft, checked, stopped: true };
      let issues;
      try {
        issues = (await this.renderLabel(template, items[i].vars, items[i].n, geo)).issues;
      } catch (e) {
        issues = [{ hard: true, code: 'object-error', message: `This label cannot be drawn: ${e.message}` }];
      }
      for (const issue of issues) (issue.hard ? hard : soft).push({ row: i + 1, ...issue });
      checked = i + 1;
      if (performance.now() - last > 30 || i === items.length - 1) {
        if (onProgress) onProgress(checked, items.length);
        await breathe();
        last = performance.now();
      }
    }
    return { hard, soft, checked, stopped: false };
  }

  /**
   * Check every label first, then print. Nothing is sent when any label has
   * a blocking problem; soft problems ask "Print anyway". Resolves to the
   * print results ([] when nothing was sent).
   */
  async checkedPrint(items, opts = {}) {
    const template = opts.template ?? clone(this.template);
    const printer = opts.printer ?? this.printer;
    const geo = opts.geo ?? computeGeometry(template, printer);
    const blocker = this.printBlocker(geo, printer);
    if (blocker) {
      toast(`Not printed: ${blocker}`, { kind: 'error' });
      return [];
    }
    let stop = false;
    const busy = items.length > 20 ? toast(`Checking ${items.length} labels…`, { kind: 'busy', actions: [{ label: 'Stop', onSelect: () => { stop = true; } }] }) : null;
    const report = await this.preflight(template, items, geo, {
      shouldStop: () => stop,
      onProgress: (done, total) => busy?.update(`Checking ${total} labels…`, { kind: 'busy', detail: `${done} of ${total}`, actions: [{ label: 'Stop', onSelect: () => { stop = true; } }] }),
    });
    busy?.close();
    if (report.stopped) return [];
    if (!(await confirmIssues(report, items.length))) return [];
    return this.printLabels(items, { ...opts, template, printer, geo, allowSoft: true });
  }

  /** Render and submit one label. Resolves to the server's print result. */
  async sendLabel({ template, slug, printer, geo, vars, n, copies, recordSerial, format, allowSoft = false }) {
    const result = await this.renderLabel(template, vars, n, geo);
    // Last line of defence: a label with a placeholder on it is never uploaded.
    const blocking = result.issues.filter((i) => i.hard || !allowSoft);
    if (blocking.length) throw new LabelProblem(blocking);
    const upload = prepareUpload(result.bitmap, { feedRotation: geo.rotation, encoding: '1bit' });
    const body = {
      media: geo.media.keyword,
      width_px: upload.width_px,
      height_px: upload.height_px,
      bitmap_b64: upload.bitmap_b64,
      encoding: upload.encoding,
      copies,
      job_name: template.name,
      vars: recordSerial ? { ...vars, n } : { ...vars },
    };
    if (slug) body.template = slug;
    if (geo.dpiParam) body.dpi = geo.dpiParam;
    if (format) body.format = format;
    return withRetry(() => api.print(printer.id, body));
  }

  /**
   * Print a list of labels: items = [{ vars, n }]. Shows progress, then
   * follows the jobs to completion. opts: { copies, template?, slug?,
   * printer? } default to the open document and selected printer.
   * Resolves to the print results.
   */
  async printLabels(items, opts = {}) {
    const template = opts.template ?? clone(this.template);
    const slug = opts.slug !== undefined ? opts.slug : (this.dirty ? null : this.doc.slug);
    const printer = opts.printer ?? this.printer;
    const geo = opts.geo ?? computeGeometry(template, printer);
    const blocker = this.printBlocker(geo, printer);
    if (blocker) {
      toast(`Not printed: ${blocker}`, { kind: 'error' });
      return [];
    }
    const copies = Math.max(1, opts.copies ?? 1);
    const recordSerial = checkVariables(template).builtins.includes('n');
    const total = items.length;
    let stopped = false;
    const first = opts.rowOffset ?? 0; // rows already sent by an earlier attempt
    const grand = first + total;
    const status = toast(total > 1 ? `Printing ${total} labels…` : `Sending “${template.name}” to ${printer.name}…`, {
      kind: 'busy', actions: total > 1 ? [{ label: 'Stop', onSelect: () => { stopped = true; } }] : [],
    });
    const results = [];
    try {
      for (let i = 0; i < total && !stopped; i++) {
        if (opts.shouldStop && opts.shouldStop()) { stopped = true; break; }
        const { vars, n } = items[i];
        const res = await this.sendLabel({ template, slug, printer, geo, vars, n, copies, recordSerial, format: opts.format, allowSoft: opts.allowSoft });
        results.push(res);
        if (opts.onProgress) opts.onProgress(results.length, total, res);
        if (grand > 1) {
          status.update(`Printing ${grand} labels…`, {
            kind: 'busy', detail: `${first + i + 1} of ${grand} sent (job ${res.job_id})`,
            actions: [{ label: 'Stop', onSelect: () => { stopped = true; } }],
          });
        }
      }
    } catch (e) {
      const done = first + results.length;
      status.update(grand > 1 ? `Stopped after ${done} of ${grand} labels: ${e.message}` : `Not printed: ${e.message}`, { kind: 'error', timeout: 0 });
      this.emit('printed');
      this.loadPrinters({ quiet: true });
      results.error = e;
      return results;
    }
    this.emit('printed');
    this.loadPrinters({ quiet: true });
    results.stopped = stopped;
    if (results.length) this.followJobs(printer, results.map((r) => r.job_id), status, { stoppedAt: stopped ? first + results.length : null, total: grand });
    else status.close();
    return results;
  }

  /** Poll the printer's jobs until the given ones finish, keeping the toast current. */
  async followJobs(printer, jobIds, status, { stoppedAt = null, total = jobIds.length } = {}) {
    const label = jobIds.length === 1 ? `Job ${jobIds[0]}` : `Jobs ${jobIds[0]}–${jobIds[jobIds.length - 1]}`;
    const prefix = stoppedAt != null ? `Stopped: ${stoppedAt} of ${total} labels sent. ` : '';
    let cancelled = false;
    const cancel = async () => {
      cancelled = true;
      for (const id of jobIds) {
        try {
          await api.cancelJob(printer.id, id);
        } catch { /* already finished */ }
      }
      this.emit('jobs');
    };
    const actions = [{ label: jobIds.length === 1 ? 'Cancel job' : 'Cancel jobs', onSelect: cancel }];
    status.update(`${prefix}${label} sent to ${printer.name}`, { kind: 'busy', detail: 'Waiting for the printer…', actions });
    const started = Date.now();
    for (;;) {
      await new Promise((r) => setTimeout(r, 1000));
      let jobs;
      try {
        jobs = await api.jobs(printer.id, 'all');
      } catch (e) {
        status.update(`${label}: the printer stopped answering (${e.message})`, { kind: 'error' });
        return;
      }
      const mine = jobIds.map((id) => jobs.find((j) => j.id === id)).filter(Boolean);
      const active = mine.filter((j) => j.active);
      if (mine.length && !active.length) {
        const bad = mine.filter((j) => j.state !== 'completed');
        this.emit('jobs');
        this.loadPrinters({ quiet: true });
        if (!bad.length) status.update(`${prefix}${label} printed`, { kind: 'success', detail: `${printer.name}` });
        else if (bad.every((j) => j.state === 'canceled')) status.update(`${label} cancelled`, { kind: 'info', detail: cancelled ? null : 'Cancelled at the printer' });
        else status.update(`${label} failed (${bad[0].state})`, { kind: 'error', detail: bad[0].state_reasons?.join(', ') });
        return;
      }
      if (!mine.length && Date.now() - started > 8000) {
        // The printer does not list the job at all; nothing more to follow.
        status.update(`${prefix}${label} sent to ${printer.name}`, { kind: 'success' });
        return;
      }
      if (Date.now() - started > 180000) {
        status.update(`${label} is still in the queue`, { kind: 'info', detail: 'Open Jobs to follow or cancel it.' });
        return;
      }
      const states = [...new Set(active.map((j) => j.state))].join(', ');
      status.update(`${prefix}${label} sent to ${printer.name}`, {
        kind: 'busy', actions,
        detail: active.length > 1 ? `${mine.length - active.length} of ${mine.length} done` : (states === 'processing' ? 'Printing…' : `Job is ${states || 'queued'}`),
      });
    }
  }

  /** The Print button (§6): straight to the printer, or the form when there are variables. */
  async print() {
    if (!this.template) return;
    const blocker = this.printBlocker();
    if (blocker) {
      toast(`Cannot print: ${blocker}`, { kind: 'error' });
      return;
    }
    const use = this.variableUse();
    if (use.hasFields || use.usesSerial) openPrintDialog(this);
    else await this.checkedPrint([{ vars: {}, n: 1 }], { copies: this.copies });
  }

  setCopies(n) {
    this.copies = Math.max(1, Math.min(this.printer?.capabilities?.copies_max ?? 100, Math.round(n) || 1));
    lsSet(LS.copies, this.copies);
    this.emit('copies');
  }

  /** Print a history entry again by re-rendering its template with its values. */
  async reprint(entry) {
    if (!entry.template) {
      toast('That label was printed from an unsaved template, so it cannot be reprinted.', { kind: 'error' });
      return;
    }
    const printer = this.printers.find((p) => p.id === entry.printer);
    if (!printer) {
      toast(`The printer “${entry.printer}” is no longer set up.`, { kind: 'error' });
      return;
    }
    let template;
    try {
      template = await api.template(entry.template);
    } catch (e) {
      toast(`Cannot reprint: the template “${entry.template}” ${e.status === 404 ? 'no longer exists' : `could not be loaded (${e.message})`}.`, { kind: 'error' });
      return;
    }
    const { n = 1, ...vars } = entry.vars ?? {};
    await this.checkedPrint([{ vars, n: Number(n) || 1 }], { template, slug: entry.template, printer, copies: entry.copies ?? 1 });
  }

  // -- start -------------------------------------------------------------

  async start() {
    this.editor = new Editor(document.getElementById('canvas'), document.getElementById('canvas-host'));
    this.editor.template = null;
    mountTopbar(this);
    mountRail(this);
    mountPanel(this);
    mountStage(this);

    this.editor.addEventListener('change', () => {
      // A media or orientation edit (and undoing one) changes the geometry.
      const t = this.template;
      const key = `${t.media.width_mm}x${t.media.height_mm}:${t.media.stock}:${JSON.stringify(t.variables)}`;
      if (key !== this.envKey) {
        this.envKey = key;
        this.updateEnvironment();
      }
      this.emit('change');
    });
    this.editor.addEventListener('render', (e) => {
      const declared = new Set((this.template.variables ?? []).map((v) => v.key));
      this.warnings = e.detail.warnings.filter((w) => !(w.code === 'undefined-variable' && w.objectId == null && declared.has(w.key)));
      const ed = this.editor;
      const alone = (obj) => {
        const { dpi, widthPx, heightPx, vars, exactVars, n } = ed.env;
        return renderDetailed({ ...this.template, objects: [obj] }, ed.exact ? exactVars : vars, { dpi, widthPx, heightPx, images: imageCache, n, imageData: false, clip: true }).bitmap;
      };
      this.warnings.push(...marginWarnings(this.template, e.detail.bitmap, this.geo, alone));
      this.emit('warnings');
    });

    document.addEventListener('keydown', (e) => this.onKeyDown(e));
    document.addEventListener('keyup', (e) => this.editor.handleKeyUp(e));
    window.addEventListener('beforeunload', (e) => {
      if (this.dirty && !this.doc.readOnly) {
        e.preventDefault();
        e.returnValue = '';
      }
    });

    this.setDocument(newTemplate({ name: 'Untitled label' }), { pristine: true });
    const [, , stock] = await Promise.all([
      this.loadPrinters(),
      this.refreshTemplates(),
      api.stock().catch(() => []),
    ]);
    this.stock = stock;
    const last = lsGet(LS.lastTemplate);
    this.started = true;
    let opened = false;
    if (last && this.templates.some((t) => t.slug === last)) opened = await this.openTemplate(last);
    if (!opened) this.setDocument(this.blankTemplate(), { pristine: true });
    this.emit('printers');
    this.emit('ready');
    document.documentElement.dataset.ready = 'true';

    // Keep printer state fresh; the server re-queries anything older than 15 s.
    setInterval(() => {
      if (!document.hidden) this.loadPrinters({ quiet: true });
    }, 8000);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) this.loadPrinters({ quiet: true });
    });
  }

  dismissSetup() {
    this.setupDismissed = true;
    lsSet(LS.setupDismissed, true);
    this.emit('printers');
  }

  onKeyDown(e) {
    if (e.defaultPrevented || !this.template) return;
    const mod = e.metaKey || e.ctrlKey;
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    const inDialog = Boolean(document.querySelector('dialog[open]'));
    if (mod && key === 's') {
      e.preventDefault();
      if (!inDialog) this.save();
      return;
    }
    if (mod && key === 'p') {
      e.preventDefault();
      if (!inDialog) this.print();
      return;
    }
    if (inDialog) return;
    const target = e.target instanceof Element ? e.target : document.body;
    // Typing in a field, or steering a menu or list, is never a canvas shortcut.
    if (target.closest('input, textarea, select, [contenteditable], [role="menu"], [role="listbox"], .popover')) return;
    if (!mod && !e.altKey && key.length === 1) {
      const tool = { t: 'text', b: 'barcode', q: 'qr', i: 'image', r: 'rect', l: 'line', e: 'ellipse' }[key];
      if (tool && OBJECT_TYPES.includes(tool)) {
        e.preventDefault();
        this.insert(tool);
        return;
      }
      if (key === '?') {
        e.preventDefault();
        openShortcuts();
        return;
      }
    }
    // Space and Enter on a focused button must keep activating the button.
    if ((e.key === ' ' || e.key === 'Enter') && target.closest('button, a, summary')) return;
    if (this.editor.handleKey(e)) e.preventDefault();
  }
}

export const app = new App();
app.openActivity = (tab) => openActivity(app, tab);
app.openPrinterSettings = (id) => openPrinterSettings(app, id ?? app.printerId);
app.openAddPrinter = () => openAddPrinter(app);
app.openShortcuts = openShortcuts;

app.start().catch((e) => {
  console.error(e);
  toast(`PeelPrint could not start: ${e.message}`, { kind: 'error', timeout: 0 });
});
