// PeelPrint application controller: the open document, printers and media,
// saving, and the print pipeline. The UI modules in ui/ render from this
// object and call back into it; the canvas itself is editor.js.

import { api, ApiError, withRetry } from './api.js';
import { Editor, imageCache, prepareResources } from './editor.js';
import {
  newTemplate, loadTemplate, serializeTemplate, validateTemplate, clone, orientationOf, OBJECT_TYPES, addFonts,
  isContinuous, continuousLength, syncContinuousSize, EMPTY_CONTINUOUS_MM,
} from './model.js';
import { renderDetailed } from './render.js';
import { checkVariables } from './vars.js';
import { computeGeometry, matchMedia, marginWarnings, printBlocker } from './geometry.js';
import { labelIssues, LabelProblem, issueLines, runPreflight, geometryIssue, jobPage, JobBatcher, groupByMedia } from './preflight.js';
import { prepareAssetUpload, loadImage } from './assets.js';
import { h, toast, confirmDialog, openDialog, pickFile, downloadText } from './ui/dom.js';
import { mountTopbar } from './ui/topbar.js';
import { mountRail } from './ui/rail.js';
import { mountPanel } from './ui/panel.js';
import { mountStage } from './ui/stage.js';
import { openPrintDialog } from './ui/print.js';
import { openActivity } from './ui/activity.js';
import { pickIcon } from './ui/icons.js';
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

// Geometry (geometry.js) and preflight (preflight.js) are shared with the
// MCP server; they are re-exported here for older callers.
export { matchMedia, pageRotation, designMargins, computeGeometry, marginWarnings, MARGIN_CLEARANCE_MM } from './geometry.js';
export { HARD_CODES, SOFT_CODES, labelIssues, LabelProblem, issueLines } from './preflight.js';

/**
 * Show what preflight found. Resolves true when printing may go ahead: no
 * problems, or only soft ones and the user chose "Print anyway".
 */
export async function confirmIssues(report, total, { noun = 'Row' } = {}) {
  if (!report.hard.length && !report.soft.length) return true;
  const blocked = report.hard.length > 0;
  const list = (items) => h('ul.issue-list', issueLines(items, total, 12, { noun }).map((line) => h('li', line)));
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

/**
 * Ask for the label roll to be changed before printing on another size.
 * opts: { printer, from, to, count, inRun }: `from` and `to` are label size
 * names, `count` the labels about to print on `to`, `inRun` true when this
 * run has just printed the `from` labels. Resolves true once confirmed.
 */
export async function confirmRollChange({ printer, from, to, count, inRun = false }) {
  const labels = `${count} label${count === 1 ? '' : 's'}`;
  const message = inRun
    ? `The ${from} labels are done. Load a roll of ${to} labels in ${printer.name} for the next ${labels}.`
    : `${printer.name} last printed on ${from} labels. Load a roll of ${to} labels before printing ${count === 1 ? 'this label' : `these ${labels}`}.`;
  return (await confirmDialog({ title: 'Change the label roll', message, confirmLabel: 'Roll changed, print', cancelLabel: 'Stop' })) === true;
}

/** The person chose not to change the label roll: nothing more is printed. */
class RollNotChanged extends Error {
  constructor(to) {
    super(`waiting for a roll of ${to} labels`);
    this.code = 'media_change_declined';
  }
}

/** One queue item as POST/PUT /api/queue take it: item = { vars, n }. */
function queueBody({ vars, n }, { template, slug, copies }) {
  const recordSerial = checkVariables(template).builtins.includes('n');
  return { template, slug: slug ?? null, name: template.name, vars: { ...vars }, n: recordSerial ? n : 1, copies, source: 'ui' };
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
    this.queue = [];
    this.queueMax = 500;
    this.queueEtag = null;
    /** The queued label open in the editor, while one is: { id, name, vars, n, copies, slug }. */
    this.queueEdit = null;
    /** Printer and label size of recent prints, newest first: [{ printer, media }]. */
    this.printedMedia = [];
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
      widthPx: this.geo.widthPx, heightPx: this.geo.heightPx, vars,
      exactVars: this.queueEdit ? { ...this.queueEdit.vars } : this.rememberedValues(), n: this.queueEdit?.n ?? 1,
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
      // A size over a metre that is not a roll cannot be cut to length: not offered.
      return caps.media.filter((m) => m.continuous || m.height_mm <= 1000).map((m) => ({
        id: m.keyword, name: m.name, stock: m.stock, width_mm: m.width_mm, height_mm: m.height_mm, catalog: Boolean(m.stock),
        continuous: Boolean(m.continuous),
      }));
    }
    return this.stock.filter((s) => s.length === 'fixed' && s.height_mm).map((s) => ({
      id: s.id, name: s.label, stock: s.id, width_mm: s.width_mm, height_mm: s.height_mm, catalog: true,
    }));
  }

  /** Label sizes marked as favourites on the selected printer (media keywords or stock ids). */
  favoriteMedia() {
    return this.printer?.settings?.favorite_media ?? [];
  }

  isFavoriteMedia(choice) {
    const favs = this.favoriteMedia();
    return favs.includes(choice.id) || Boolean(choice.stock && favs.includes(choice.stock));
  }

  /** Mark or unmark a label size as a favourite of the selected printer. Resolves true when saved. */
  async toggleFavoriteMedia(choice) {
    const printer = this.printer;
    if (!printer) return false;
    const favs = this.favoriteMedia();
    const next = this.isFavoriteMedia(choice)
      ? favs.filter((f) => f !== choice.id && f !== choice.stock)
      // A stock id names the product whatever keyword a printer gives it.
      : [...favs, choice.stock ?? choice.id];
    try {
      const settings = await api.putSettings(printer.id, { favorite_media: next });
      printer.settings = { ...printer.settings, ...settings };
      this.emit('printers');
      return true;
    } catch (e) {
      toast(`Not saved: ${e.message}`, { kind: 'error' });
      return false;
    }
  }

  /** Keywords of the label sizes last printed on the selected printer, newest first. */
  recentMedia(limit = 5) {
    const out = [];
    for (const e of this.printedMedia) {
      if (e.printer === this.printerId && !out.includes(e.media)) out.push(e.media);
      if (out.length >= limit) break;
    }
    return out;
  }

  async loadPrintedMedia() {
    try {
      this.printedMedia = (await api.history(200)).filter((e) => e.media).map((e) => ({ printer: e.printer, media: e.media }));
      // An open size list shows the new order (topbar.js).
      this.emit('printedmedia');
    } catch { /* the size list just has no "recently printed" group */ }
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
    if (choice.continuous) {
      // A roll: the label keeps its length (and how it is set) if it had
      // one, and is otherwise as long as its objects need (D14).
      this.editor.edit((t) => {
        const was = isContinuous(t) ? t.media.continuous : null;
        const along = was ? was.along : t.orientation === 'portrait' ? 'height' : 'width';
        const length = was ? continuousLength(t) : EMPTY_CONTINUOUS_MM;
        t.media = {
          width_mm: along === 'width' ? length : choice.width_mm, height_mm: along === 'width' ? choice.width_mm : length,
          stock: choice.stock ?? null, continuous: { along, length: was?.length ?? 'auto' },
        };
        t.orientation = along === 'width' ? 'landscape' : 'portrait';
      });
      return;
    }
    const long = Math.max(choice.width_mm, choice.height_mm);
    const short = Math.min(choice.width_mm, choice.height_mm);
    const portrait = this.template.orientation === 'portrait';
    this.editor.edit((t) => {
      const media = { ...t.media };
      delete media.continuous;
      t.media = { ...media, width_mm: portrait ? short : long, height_mm: portrait ? long : short, stock: choice.stock ?? null };
      t.orientation = orientationOf(t.media.width_mm, t.media.height_mm);
      if (portrait && long !== short) t.orientation = 'portrait';
    });
  }

  setOrientation(orientation) {
    this.editor.edit((t) => {
      const { width_mm: w, height_mm: h } = t.media;
      if (isContinuous(t)) {
        // On a roll, landscape runs along it and portrait across it.
        const along = orientation === 'portrait' ? 'height' : 'width';
        if (along !== t.media.continuous.along) {
          t.media = { ...t.media, width_mm: h, height_mm: w, continuous: { ...t.media.continuous, along } };
        }
      } else if (orientationOf(w, h) !== orientation && w !== h) t.media = { ...t.media, width_mm: h, height_mm: w };
      t.orientation = orientation;
    });
  }

  /** Set how a roll label's length is decided: 'auto', or 'fixed' at `mm` (default: its length now). */
  setContinuousLength(mode, mm = null) {
    this.editor.edit((t) => {
      if (!isContinuous(t)) return;
      const along = t.media.continuous.along;
      const length = mm ?? this.geo?.continuous?.lengthMm ?? continuousLength(t);
      t.media = {
        ...t.media, continuous: { ...t.media.continuous, length: mode },
        ...(mode === 'fixed' ? { [along === 'width' ? 'width_mm' : 'height_mm']: length } : {}),
      };
    }, { coalesce: mm === null ? null : 'continuous-length' });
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
  setDocument(template, { slug = null, saved = false, pristine = false, queueEdit = null } = {}) {
    this.queueEdit = queueEdit;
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
    if (item.continuous) {
      // A roll: an automatic-length label along it.
      const t = newTemplate({ name, stock: item.stock, width_mm: EMPTY_CONTINUOUS_MM, height_mm: item.width_mm });
      t.media.continuous = { along: 'width', length: 'auto' };
      t.orientation = 'landscape';
      return t;
    }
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
    if (type === 'icon') {
      await this.insertIcon();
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

  // An icon object is only inserted once an icon has been chosen.
  async insertIcon() {
    const picked = await pickIcon();
    if (!picked || !this.editor.canEdit) return;
    const { labelW, labelH } = this.geo;
    const side = Math.max(2, Math.round(Math.min(12, labelH * 0.8, labelW * 0.8) * 10) / 10);
    this.editor.insert('icon', {
      ...picked, w: side, h: side,
      x: Math.round(((labelW - side) / 2) * 10) / 10, y: Math.round(((labelH - side) / 2) * 10) / 10,
    });
  }

  async replaceIcon(id) {
    const now = this.editor.object(id);
    const picked = await pickIcon({ current: now?.icon ?? '', title: 'Change the icon' });
    if (picked && this.editor.canEdit) this.editor.update(picked, { ids: [id] });
    return Boolean(picked);
  }

  async replaceImage(id) {
    const up = await this.uploadImage();
    if (up) this.editor.update({ asset: up.hash }, { ids: [id] });
  }

  // -- printing ----------------------------------------------------------

  /** Why printing is not possible right now, or null. */
  printBlocker(geo = this.geo, printer = this.printer) {
    return printBlocker(geo, printer);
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
    return runPreflight(items, async (item) => (await this.renderLabel(template, item.vars, item.n, geo)).issues, { onProgress, shouldStop });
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

  /**
   * Render one label for a print job (a jobPage()). Throws LabelProblem when
   * it has a problem it may not print with: the last line of defence, so a
   * label with a placeholder on it is never uploaded.
   */
  async renderPage({ template, slug, geo, vars, n, copies, recordSerial, allowSoft = false, queueId = null }) {
    const result = await this.renderLabel(template, vars, n, geo);
    const blocking = result.issues.filter((i) => i.hard || !allowSoft);
    if (blocking.length) throw new LabelProblem(blocking);
    return jobPage(result.bitmap, geo, {
      copies, vars: recordSerial ? { ...vars, n } : vars, slug, queueId, name: template.name,
    });
  }

  /**
   * Run send(extra), a print request with extra body fields. When the
   * server says the printer last printed on another label size (409
   * media_change), ask the person to change the roll, then send again with
   * confirm_media. roll: { count, inRun } for the question, and the
   * job's { media, mediaName } when the caller knows them (the server's
   * reply fills in the rest). Throws RollNotChanged when they say no.
   */
  async withRollConfirm(printer, send, { count = 1, inRun = false, media, mediaName } = {}) {
    try {
      return await send({});
    } catch (e) {
      if (e.code !== 'media_change') throw e;
      const keyword = media ?? e.body?.media;
      if (!keyword) throw e;
      const to = mediaName ?? e.body?.media_name ?? keyword;
      const ok = await confirmRollChange({ printer, from: e.body?.loaded_media_name ?? 'other', to, count, inRun });
      if (!ok) throw new RollNotChanged(to);
      return send({ confirm_media: keyword });
    }
  }

  /**
   * Send one job from a JobBatcher, confirming a label roll change first
   * when needed (withRollConfirm). opts.roll: { count, inRun } for that
   * question. Resolves to the server's print result.
   */
  async sendJob(printer, job, { roll = {} } = {}) {
    const res = await this.withRollConfirm(
      printer,
      (extra) => withRetry(() => api.print(printer.id, { ...job.body, ...extra })),
      { count: roll.count ?? job.labels.length, inRun: roll.inRun ?? false, media: job.media, mediaName: job.mediaName },
    );
    printer.loaded_media = { media: job.media, name: job.mediaName };
    return res;
  }

  /**
   * Print a list of labels: items = [{ vars, n }]. They go to the printer as
   * one job of several pages (or a few, for a long batch), so it feeds them
   * without stopping. Shows progress, then follows the jobs to completion.
   * opts: { copies, template?, slug?, printer? } default to the open
   * document and selected printer. Resolves to the print results, one per
   * label sent.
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
    const stopAction = { label: 'Stop', onSelect: () => { stopped = true; } };
    const status = toast(total > 1 ? `Printing ${total} labels…` : `Sending “${template.name}” to ${printer.name}…`, {
      kind: 'busy', actions: total > 1 ? [stopAction] : [],
    });
    const results = [];
    const jobIds = [];
    const batcher = new JobBatcher({ jobName: template.name, format: opts.format });
    const send = async (job) => {
      const res = await this.sendJob(printer, job, { roll: { count: total - results.length } });
      jobIds.push(res.job_id);
      for (let k = 0; k < job.labels.length; k++) results.push(res);
      if (opts.onProgress) opts.onProgress(results.length, total, res);
      if (grand > 1) {
        status.update(`Printing ${grand} labels…`, {
          kind: 'busy', detail: `${first + results.length} of ${grand} sent (job ${res.job_id})`, actions: [stopAction],
        });
      }
    };
    try {
      for (let i = 0; i < total && !stopped; i++) {
        if (opts.shouldStop && opts.shouldStop()) { stopped = true; break; }
        const { vars, n } = items[i];
        const label = await this.renderPage({ template, slug, geo, vars, n, copies, recordSerial, allowSoft: opts.allowSoft });
        for (const job of batcher.add(label)) await send(job);
        if (grand > 1 && i % 10 === 9) {
          status.update(`Printing ${grand} labels…`, { kind: 'busy', detail: `${first + i + 1} of ${grand} prepared`, actions: [stopAction] });
        }
      }
      // Labels prepared but not yet sent are dropped when stopped.
      const last = stopped ? null : batcher.flush();
      if (last) await send(last);
    } catch (e) {
      const done = first + results.length;
      if (e.code === 'media_change_declined' && !jobIds.length) {
        status.update(`Not printed: ${e.message}`, { kind: 'info' });
        results.error = e;
        return results;
      }
      status.update(grand > 1 ? `Stopped after ${done} of ${grand} labels: ${e.message}` : `Not printed: ${e.message}`, { kind: 'error', timeout: 0 });
      this.emit('printed');
      this.loadPrinters({ quiet: true });
      results.error = e;
      return results;
    }
    this.emit('printed');
    this.loadPrinters({ quiet: true });
    results.stopped = stopped;
    if (jobIds.length) this.followJobs(printer, jobIds, status, { stoppedAt: stopped ? first + results.length : null, total: grand });
    else status.close();
    return results;
  }

  /**
   * Print a calibration or test label (POST .../calibrate). Like any label it
   * feeds from the roll in the printer, so a new label size asks first.
   */
  calibrate(printer, body) {
    return this.withRollConfirm(printer, (extra) => api.calibrate(printer.id, { ...body, ...extra }));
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

  // -- queue -------------------------------------------------------------
  //
  // The shared print queue (DESIGN.md D9) lives on the server. Each item is a
  // snapshot of its template, so what was queued is what prints.

  /** Fetch the queue; emits 'queue' when it changed. */
  async loadQueue() {
    try {
      const res = await api.queue(this.queueEtag);
      if (!res) return;
      this.queue = res.items;
      this.queueMax = res.max_items;
      this.queueEtag = res.etag;
      this.emit('queue');
    } catch { /* the printer poll reports an unreachable server */ }
  }

  /**
   * Add labels of `template` to the queue: items = [{ vars, n }].
   * Resolves to the created queue items, or null when nothing was added.
   */
  async addToQueue(items, { template = clone(this.template), slug = this.dirty ? null : this.doc.slug, copies = this.copies } = {}) {
    if (!items.length) return null;
    const body = items.map((item) => queueBody(item, { template, slug, copies }));
    try {
      const res = await api.addToQueue(body);
      this.queueEtag = null;
      await this.loadQueue();
      const count = res.items.length;
      toast(count === 1 ? `Added “${template.name}” to the queue` : `Added ${count} labels to the queue`, {
        kind: 'success', detail: `${res.count} label${res.count === 1 ? '' : 's'} waiting`,
        actions: [{ label: 'Open queue', onSelect: (t) => { t.close(); this.openActivity('queue'); } }],
      });
      return res.items;
    } catch (e) {
      toast(`Not added to the queue: ${e.message}`, { kind: 'error' });
      return null;
    }
  }

  /**
   * Open a queued label in the editor to change its design or values. It
   * stays queued as it was until it is put back with updateQueueItem().
   */
  async editQueueItem(item) {
    if (!(await this.confirmDiscard())) return false;
    this.setDocument(clone(item.template), {
      pristine: true,
      queueEdit: { id: item.id, name: item.name, vars: { ...(item.vars ?? {}) }, n: item.n ?? 1, copies: item.copies ?? 1, slug: item.slug ?? null },
    });
    return true;
  }

  /** Leave queue-edit mode; the queued label stays as it was. */
  stopQueueEdit() {
    if (!this.queueEdit) return;
    this.queueEdit = null;
    this.updateEnvironment();
    this.emit('document');
  }

  /**
   * Put the label being edited back in the queue, in its old place:
   * item = { vars, n }. Resolves true when the queue was updated.
   */
  async updateQueueItem(item, { template = clone(this.template), copies = 1 } = {}) {
    const edit = this.queueEdit;
    if (!edit) return false;
    // The snapshot's slug still names its template only while the design is unchanged.
    const slug = this.dirty ? null : edit.slug;
    const body = queueBody(item, { template, slug, copies });
    try {
      await api.replaceQueueItem(edit.id, body);
    } catch (e) {
      if (e.code !== 'queue_item_not_found') {
        toast(`The queue was not updated: ${e.message}`, { kind: 'error' });
        return false;
      }
      // Printed or removed meanwhile: offer to queue the edited label anew.
      const again = await confirmDialog({
        title: 'No longer in the queue',
        message: `“${edit.name}” left the queue while you edited it (it was printed or removed). Add the edited label to the queue as a new item?`,
        confirmLabel: 'Add to queue',
      });
      if (!again) return false;
      const added = await this.addToQueue([item], { template, slug, copies });
      if (added) this.stopQueueEdit();
      return Boolean(added);
    }
    this.stopQueueEdit();
    this.queueEtag = null;
    await this.loadQueue();
    toast(`Updated “${template.name}” in the queue`, {
      kind: 'success',
      actions: [{ label: 'Open queue', onSelect: (t) => { t.close(); this.openActivity('queue'); } }],
    });
    return true;
  }

  /** The Queue button: the open label with its last-used values and the copies. */
  async queueCurrent() {
    if (!this.template) return;
    if (this.queueEdit) {
      openPrintDialog(this, { queueEdit: this.queueEdit });
      return;
    }
    const values = {};
    const remembered = this.rememberedValues();
    for (const v of this.template.variables ?? []) values[v.key] = remembered[v.key] ?? v.default ?? '';
    await this.addToQueue([{ vars: values, n: 1 }]);
  }

  async removeFromQueue(id) {
    try {
      await api.removeFromQueue(id);
    } catch (e) {
      if (e.status !== 404) toast(`Not removed: ${e.message}`, { kind: 'error' });
    }
    this.queueEtag = null;
    await this.loadQueue();
  }

  async clearQueue() {
    const n = this.queue.length;
    const ok = await confirmDialog({
      title: 'Clear the queue', message: `Remove all ${n} label${n === 1 ? '' : 's'} from the queue? Nothing is printed.`,
      confirmLabel: 'Clear queue', danger: true,
    });
    if (!ok) return;
    try {
      await api.clearQueue();
    } catch (e) {
      toast(`The queue was not cleared: ${e.message}`, { kind: 'error' });
    }
    this.queueEtag = null;
    await this.loadQueue();
  }

  /** Render one queued item for `printer`: { geo, result } or { geo, issues } when it cannot go there. */
  async renderQueueItem(item, printer = this.printer) {
    const geo = computeGeometry(item.template, printer);
    const blocked = geometryIssue(printBlocker(geo, printer));
    if (blocked) return { geo, issues: [blocked] };
    const result = await this.renderLabel(item.template, item.vars ?? {}, item.n ?? 1, geo);
    return { geo, result, issues: result.issues };
  }

  /**
   * Print queued items (Print all). Every item is rendered and checked
   * first, as a batch is: hard problems block and name the items, soft ones
   * ask. Labels of one size go out together as multi-page jobs: first the
   * size of the roll in the printer, then each other size in queue order,
   * with a pause to change the roll before each. Each label is sent with its
   * queue_id, so the server drops it from the queue once printed and a
   * stopped run resumes with what is left. opts: { printer, onProgress(done, total), onCheck(done, total),
   * shouldStop() }. Resolves to { sent, total, stopped, error, checked }.
   */
  async printQueue(items, opts = {}) {
    const printer = opts.printer ?? this.printer;
    const total = items.length;
    const out = { sent: 0, total, stopped: false, error: null, checked: false };
    if (!printer) {
      toast('Not printed: set up a printer first.', { kind: 'error' });
      return out;
    }
    const label = (item, i) => `${i + 1} (“${item.name}”)`;
    const report = await runPreflight(items, async (item) => (await this.renderQueueItem(item, printer)).issues, {
      rowOf: label, shouldStop: opts.shouldStop, onProgress: opts.onCheck,
    });
    if (report.stopped) {
      out.stopped = true;
      return out;
    }
    if (!(await confirmIssues(report, total, { noun: 'Item' }))) return out;
    out.checked = true;
    const stopAction = { label: 'Stop', onSelect: () => { out.stopped = true; } };
    const status = toast(`Printing ${total} queued label${total === 1 ? '' : 's'}…`, { kind: 'busy', actions: [stopAction] });
    const jobs = [];
    // The labels for the roll in the printer first, then one label size
    // after another, asking for the roll to be changed in between.
    const geoOf = new Map(items.map((item) => [item.id, computeGeometry(item.template, printer)]));
    const groups = groupByMedia(items, (item) => geoOf.get(item.id).media?.keyword ?? '', printer.loaded_media?.media ?? null);
    const left = new Map(groups.map((g) => [g.media, g.items.length]));
    let printedSize = false; // whether this run has printed a size already
    const batcher = new JobBatcher();
    const send = async (job) => {
      let res;
      try {
        res = await this.sendJob(printer, job, { roll: { count: left.get(job.media), inRun: printedSize } });
      } catch (e) {
        // Printed from somewhere else meanwhile: nothing to do for those.
        if (e.code === 'queue_item_not_found') return;
        throw e;
      }
      printedSize = true;
      left.set(job.media, left.get(job.media) - job.labels.length);
      jobs.push(res.job_id);
      out.sent += job.labels.length - (res.queue_skipped?.length ?? 0);
      if (opts.onProgress) opts.onProgress(out.sent, total);
      status.update(`Printing ${total} queued labels…`, { kind: 'busy', detail: `${out.sent} of ${total} sent`, actions: [stopAction] });
    };
    try {
      for (const item of groups.flatMap((g) => g.items)) {
        if (out.stopped || (opts.shouldStop && opts.shouldStop())) {
          out.stopped = true;
          break;
        }
        const label = await this.renderPage({
          template: item.template, slug: item.slug, geo: geoOf.get(item.id), vars: item.vars ?? {}, n: item.n ?? 1,
          copies: item.copies ?? 1, recordSerial: checkVariables(item.template).builtins.includes('n'),
          allowSoft: true, queueId: item.id,
        });
        for (const job of batcher.add(label)) await send(job);
      }
      const last = out.stopped ? null : batcher.flush();
      if (last) await send(last);
    } catch (e) {
      if (e.code === 'media_change_declined') out.stopped = true;
      out.error = e;
    }
    this.queueEtag = null;
    this.loadQueue();
    this.emit('printed');
    this.loadPrinters({ quiet: true });
    if (out.error && out.error.code !== 'media_change_declined') {
      status.update(`Stopped after ${out.sent} of ${total} queued labels: ${out.error.message}`, { kind: 'error', timeout: 0 });
    } else if (jobs.length) {
      this.followJobs(printer, jobs, status, { stoppedAt: out.stopped ? out.sent : null, total });
    } else status.close();
    return out;
  }

  /**
   * Add the fonts installed on the server (docs/fonts.md) to the font list.
   * Problems with the fonts folder go to the console: they are for whoever
   * looks after the server.
   */
  async loadServerFonts() {
    try {
      const { families, problems } = await api.fonts();
      addFonts(families);
      for (const p of problems ?? []) console.warn(`PeelPrint fonts folder: ${p}`);
    } catch { /* an older server has no /api/fonts */ }
  }

  // -- start -------------------------------------------------------------

  async start() {
    this.editor = new Editor(document.getElementById('canvas'), document.getElementById('canvas-host'));
    this.editor.template = null;
    mountTopbar(this);
    mountRail(this);
    mountPanel(this);
    mountStage(this);

    // An automatic-length label's stored size follows its objects, so what
    // is saved (and listed) is the size it last had.
    this.editor.normalize = syncContinuousSize;
    this.editor.addEventListener('change', (e) => {
      // A media or orientation edit (and undoing one) changes the geometry.
      // So does moving an object on an automatic-length label; the label
      // takes its new length when the drag ends, not under the pointer.
      const t = this.template;
      const roll = isContinuous(t);
      if (roll && e.detail?.live) {
        this.emit('change');
        return;
      }
      const size = roll ? `${JSON.stringify(t.media.continuous)}:${continuousLength(t)}:` : '';
      const key = `${size}${t.media.width_mm}x${t.media.height_mm}:${t.media.stock}:${JSON.stringify(t.variables)}`;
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
      this.loadServerFonts(),
      this.loadPrintedMedia(),
    ]);
    this.on('printed', () => this.loadPrintedMedia());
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
    // The queue is shared (an MCP client may add to it), so it is polled too;
    // the ETag keeps an unchanged queue cheap.
    this.loadQueue();
    setInterval(() => {
      if (!document.hidden) this.loadQueue();
    }, 4000);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        this.loadPrinters({ quiet: true });
        this.loadQueue();
      }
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
      const tool = { t: 'text', b: 'barcode', q: 'qr', i: 'image', c: 'icon', r: 'rect', l: 'line', e: 'ellipse' }[key];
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
