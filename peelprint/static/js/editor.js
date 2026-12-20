// The canvas editor (DESIGN.md §6): the label at its true aspect ratio with
// rulers, hatched non-printable margins, selection, drag, resize handles,
// snapping with alignment guides, in-place text editing, zoom and undo.
//
// The picture of the label is always the real renderer's 1-bit output at the
// printer's resolution (render.js), scaled to the screen. In the normal view
// it is smoothed and overlaid with the editing chrome; "Exact preview" shows
// the same bitmap one printer dot per sample, unsmoothed, with nothing on top.
//
// The editor owns the template while it is open. Every change goes through
// edit(), which records an undo step (100 levels) and fires `change`.
//
// Events (EventTarget): change, selection, render, view, textedit.

import {
  clone, newObject, nextObjectId, objectBounds, rotateObject, resolveFace, shapeCornerRadiusMm,
} from './model.js';
import { renderDetailed } from './render.js';
import { ensureFonts, fontsReady } from './fonts.js';
import { loadTemplateImages } from './assets.js';
import { hasVariableIcons } from './icons.js';
import { loadIconLibrary, loadedIconLibrary } from './ui/icons.js';

export const UNDO_LEVELS = 100;
const RULER = 22; // px, width of the rulers
const MIN_SIZE = 0.5; // mm, smallest box a resize can make
const SNAP_PX = 6; // snapping distance on screen
const MM_PER_CSS_PX = 25.4 / 96;
const CLIPBOARD_KEY = 'peelprint.clipboard';

/** Decoded images shared by the editor and the print flow: asset hash -> image. */
export const imageCache = new Map();

/**
 * Load everything a template needs before it can be rendered synchronously:
 * its fonts and its images. Resolves to { images, failedFonts, failedImages }.
 */
export async function prepareResources(template) {
  const [fonts, imgs] = await Promise.all([
    ensureFonts(template),
    loadTemplateImages(template, { cache: imageCache }),
    // Icons named by a variable are looked up in the library when drawn. If
    // it cannot be loaded the renderer reports each such icon as missing.
    hasVariableIcons(template) ? loadIconLibrary().catch(() => null) : null,
  ]);
  return { images: imgs.images, failedFonts: fonts.failed, failedImages: imgs.failed };
}

const round2 = (v) => Math.round(v * 100) / 100;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function unionBounds(objects) {
  let x0 = Infinity; let y0 = Infinity; let x1 = -Infinity; let y1 = -Infinity;
  for (const o of objects) {
    const b = objectBounds(o);
    x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y);
    x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h);
  }
  return objects.length ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
}

function distToSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax; const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : clamp(((px - ax) * dx + (py - ay) * dy) / len2, 0, 1);
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

const HANDLES = [
  [-1, -1, 'nwse-resize'], [0, -1, 'ns-resize'], [1, -1, 'nesw-resize'], [1, 0, 'ew-resize'],
  [1, 1, 'nwse-resize'], [0, 1, 'ns-resize'], [-1, 1, 'nesw-resize'], [-1, 0, 'ew-resize'],
];

export class Editor extends EventTarget {
  /**
   * canvas: the <canvas> to draw on. host: its positioned parent, which
   * receives the in-place text editor.
   */
  constructor(canvas, host) {
    super();
    this.canvas = canvas;
    this.host = host;
    this.ctx = canvas.getContext('2d');
    this.template = null;
    this.readOnly = false;
    this.exact = false;
    this.env = { labelW: 88.9, labelH: 28.6, margins: null, dpi: 300, widthPx: null, heightPx: null, vars: {}, exactVars: {}, n: 1 };
    this.selection = new Set();
    this.undoStack = [];
    this.redoStack = [];
    this.view = { scale: 6, ox: RULER + 20, oy: RULER + 20 };
    this.fitted = true;
    this.lastRender = null;
    this.bitmapCanvas = null;
    this.guides = [];
    this.marquee = null;
    this.hoverId = null;
    this.drag = null;
    this.pointers = new Map();
    this.pinch = null;
    this.cursorMm = null;
    this.editing = null; // { id, textarea }
    this.spaceDown = false;
    this.pasteCount = 0;
    this.needRender = true;
    this.frame = 0;
    this.colors = null;
    this.hatch = null;
    this.pending = 0;
    this.failedAssets = new Set();

    const ro = new ResizeObserver(() => this.resize());
    ro.observe(host);
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    mq.addEventListener('change', () => {
      this.colors = null;
      this.invalidate(true);
    });
    canvas.addEventListener('pointerdown', (e) => this.onPointerDown(e));
    canvas.addEventListener('pointermove', (e) => this.onPointerMove(e));
    canvas.addEventListener('pointerup', (e) => this.onPointerUp(e));
    canvas.addEventListener('pointercancel', (e) => this.onPointerUp(e, true));
    canvas.addEventListener('pointerleave', () => {
      this.cursorMm = null;
      if (this.hoverId) {
        this.hoverId = null;
      }
      this.invalidate(false);
    });
    canvas.addEventListener('dblclick', (e) => this.onDoubleClick(e));
    canvas.addEventListener('wheel', (e) => this.onWheel(e), { passive: false });
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    // Safari reports trackpad pinches as gesture events, not ctrl-wheel.
    canvas.addEventListener('gesturestart', (e) => {
      e.preventDefault();
      this.gestureScale = this.view.scale;
    });
    canvas.addEventListener('gesturechange', (e) => {
      e.preventDefault();
      const r = canvas.getBoundingClientRect();
      this.zoomTo(this.gestureScale * e.scale, e.clientX - r.left, e.clientY - r.top);
    });
    this.resize();
  }

  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  // ------------------------------------------------------------ document ---

  /** Open a template. The editor takes ownership of the object. */
  setTemplate(template, { readOnly = false } = {}) {
    this.stopTextEdit();
    this.template = template;
    this.readOnly = readOnly;
    this.selection.clear();
    this.undoStack = [];
    this.redoStack = [];
    this.coalesce = null;
    this.fitted = true;
    this.lastRender = null;
    this.emit('selection');
    this.afterChange(false);
  }

  /**
   * What the label is rendered with: { labelW, labelH (mm, design
   * orientation), margins: { top, right, bottom, left } | null, dpi,
   * widthPx, heightPx, vars, exactVars, n }.
   */
  setEnvironment(env) {
    const sizeChanged = env.labelW !== this.env.labelW || env.labelH !== this.env.labelH;
    this.env = { ...this.env, ...env };
    if (sizeChanged && this.fitted) this.zoomToFit();
    this.invalidate(true);
  }

  setExact(on) {
    this.exact = Boolean(on);
    if (this.exact) this.stopTextEdit();
    this.guides = [];
    this.invalidate(true);
    this.emit('view');
  }

  get objects() {
    return this.template?.objects ?? [];
  }

  object(id) {
    return this.objects.find((o) => o.id === id) ?? null;
  }

  selected() {
    return this.objects.filter((o) => this.selection.has(o.id));
  }

  select(ids, { add = false } = {}) {
    if (!add) this.selection.clear();
    for (const id of ids) if (this.object(id)) this.selection.add(id);
    if (this.editing && !this.selection.has(this.editing.id)) this.stopTextEdit();
    this.emit('selection');
    this.invalidate(false);
  }

  get canEdit() {
    return Boolean(this.template) && !this.readOnly && !this.exact;
  }

  /**
   * Change the template. `fn(template)` mutates it in place. One undo step is
   * recorded unless nothing changed. `coalesce` (a string) merges rapid
   * successive edits with the same key (typing, sliders) into one step.
   */
  edit(fn, { coalesce = null } = {}) {
    if (!this.template || this.readOnly) return false;
    const before = JSON.stringify(this.template);
    fn(this.template);
    if (JSON.stringify(this.template) === before) return false;
    this.pushUndo(before, coalesce);
    this.afterChange(true);
    return true;
  }

  pushUndo(before, coalesce = null) {
    const now = performance.now();
    const merge = coalesce && this.coalesce && this.coalesce.key === coalesce && now - this.coalesce.time < 1000;
    if (!merge) {
      this.undoStack.push(before);
      if (this.undoStack.length > UNDO_LEVELS) this.undoStack.shift();
    }
    this.coalesce = coalesce ? { key: coalesce, time: now } : null;
    this.redoStack = [];
  }

  get canUndo() { return this.undoStack.length > 0 && !this.readOnly; }

  get canRedo() { return this.redoStack.length > 0 && !this.readOnly; }

  undo() { this.timeTravel(this.undoStack, this.redoStack); }

  redo() { this.timeTravel(this.redoStack, this.undoStack); }

  timeTravel(from, to) {
    if (!from.length || this.readOnly) return;
    this.stopTextEdit();
    to.push(JSON.stringify(this.template));
    this.template = JSON.parse(from.pop());
    this.coalesce = null;
    for (const id of [...this.selection]) if (!this.object(id)) this.selection.delete(id);
    this.emit('selection');
    this.afterChange(true);
  }

  afterChange(user) {
    // The owner may keep derived parts of the template in step with an edit
    // (an automatic-length label's stored size); a loaded one is left as it is.
    if (user && this.template) this.normalize?.(this.template);
    this.invalidate(true);
    this.loadResources();
    this.emit('change', { user });
  }

  // Fonts and images load asynchronously; render again when they arrive.
  loadResources() {
    const t = this.template;
    if (!t) return;
    const needImages = t.objects.some((o) => {
      if (!o || o.type !== 'image' || !o.asset || this.failedAssets.has(o.asset)) return false;
      const img = imageCache.get(o.asset);
      return !img || img instanceof Promise;
    });
    const needIcons = hasVariableIcons(t) && !loadedIconLibrary() && !this.iconsFailed;
    if (fontsReady(t) && !needImages && !needIcons) return;
    const ticket = ++this.pending;
    prepareResources(t).then((r) => {
      for (const f of r.failedImages) this.failedAssets.add(f.asset);
      if (needIcons && !loadedIconLibrary()) this.iconsFailed = true;
      if (ticket === this.pending) this.invalidate(true);
    });
  }

  // ------------------------------------------------------------- editing ---

  /** Patch the selected (or given) objects: patch is an object or (obj) => patch. */
  update(patch, { ids = null, coalesce = null } = {}) {
    const set = ids ? new Set(ids) : this.selection;
    return this.edit((t) => {
      t.objects = t.objects.map((o) => {
        if (!set.has(o.id)) return o;
        const p = typeof patch === 'function' ? patch(o) : patch;
        return p ? { ...o, ...p } : o;
      });
    }, { coalesce });
  }

  /** Add a new object of `type` and select it. Returns it. */
  insert(type, overrides = {}) {
    if (!this.canEdit) return null;
    const t = this.template;
    const sized = { ...t, media: { ...t.media, width_mm: this.env.labelW, height_mm: this.env.labelH } };
    const obj = newObject(type, overrides, sized);
    // Do not stack new objects exactly on top of one another.
    let guard = 0;
    while (guard++ < 20 && t.objects.some((o) => o.type === obj.type && Math.abs(o.x - obj.x) < 0.01 && Math.abs(o.y - obj.y) < 0.01)) {
      obj.x = round2(obj.x + 2); obj.y = round2(obj.y + 2);
      if (obj.type === 'line') { obj.x2 = round2(obj.x2 + 2); obj.y2 = round2(obj.y2 + 2); }
    }
    this.edit((tt) => tt.objects.push(obj));
    this.select([obj.id]);
    return obj;
  }

  deleteSelection() {
    if (!this.canEdit || !this.selection.size) return;
    this.stopTextEdit(false);
    const ids = new Set(this.selection);
    this.edit((t) => { t.objects = t.objects.filter((o) => !ids.has(o.id)); });
    this.select([]);
  }

  addCopies(objects, dx, dy) {
    const ids = [];
    this.edit((t) => {
      for (const src of objects) {
        const o = clone(src);
        o.id = nextObjectId(t);
        o.x = round2(o.x + dx); o.y = round2(o.y + dy);
        if (o.type === 'line') { o.x2 = round2(o.x2 + dx); o.y2 = round2(o.y2 + dy); }
        t.objects.push(o);
        ids.push(o.id);
      }
    });
    this.select(ids);
  }

  duplicateSelection() {
    if (this.canEdit && this.selection.size) this.addCopies(this.selected(), 2, 2);
  }

  copy() {
    const objects = this.selected();
    if (!objects.length) return false;
    try {
      localStorage.setItem(CLIPBOARD_KEY, JSON.stringify({ peelprint: 1, objects }));
    } catch { /* storage unavailable: copy is simply not kept */ }
    this.pasteCount = 0;
    return true;
  }

  cut() {
    if (this.copy()) this.deleteSelection();
  }

  /** Paste objects copied in this or another template (or browser tab). */
  paste() {
    if (!this.canEdit) return 0;
    let data = null;
    try {
      data = JSON.parse(localStorage.getItem(CLIPBOARD_KEY) ?? 'null');
    } catch { data = null; }
    if (!data || !Array.isArray(data.objects) || !data.objects.length) return 0;
    this.pasteCount++;
    const b = unionBounds(data.objects);
    let d = 2 * this.pasteCount;
    // Keep the pasted objects on the label when they come from a larger one.
    if (b.x + d > this.env.labelW - 1 || b.y + d > this.env.labelH - 1) d = 0;
    const shiftX = b.x + b.w > this.env.labelW + 0.01 ? Math.max(0, this.env.labelW - b.w) - b.x : d;
    const shiftY = b.y + b.h > this.env.labelH + 0.01 ? Math.max(0, this.env.labelH - b.h) - b.y : d;
    this.addCopies(data.objects, shiftX, shiftY);
    return data.objects.length;
  }

  /** Move the selection in the stacking order: 'front' | 'back' | 'forward' | 'backward'. */
  reorder(how) {
    if (!this.canEdit || !this.selection.size) return;
    this.edit((t) => {
      const sel = t.objects.filter((o) => this.selection.has(o.id));
      const rest = t.objects.filter((o) => !this.selection.has(o.id));
      if (how === 'front') t.objects = [...rest, ...sel];
      else if (how === 'back') t.objects = [...sel, ...rest];
      else {
        const list = t.objects.slice();
        const order = how === 'forward' ? list.map((_, i) => list.length - 1 - i) : list.map((_, i) => i);
        for (const i of order) {
          const j = how === 'forward' ? i + 1 : i - 1;
          if (j < 0 || j >= list.length) continue;
          if (this.selection.has(list[i].id) && !this.selection.has(list[j].id)) [list[i], list[j]] = [list[j], list[i]];
        }
        t.objects = list;
      }
    });
  }

  nudge(dx, dy) {
    if (!this.canEdit || !this.selection.size) return;
    this.update((o) => (o.type === 'line'
      ? { x: round2(o.x + dx), y: round2(o.y + dy), x2: round2(o.x2 + dx), y2: round2(o.y2 + dy) }
      : { x: round2(o.x + dx), y: round2(o.y + dy) }), { coalesce: 'nudge' });
  }

  /**
   * Align the selection: 'left' | 'center' | 'right' | 'top' | 'middle' |
   * 'bottom'. One object aligns to the label; several align to each other.
   */
  align(mode) {
    const sel = this.selected();
    if (!this.canEdit || !sel.length) return;
    const frame = sel.length > 1 ? unionBounds(sel) : { x: 0, y: 0, w: this.env.labelW, h: this.env.labelH };
    this.update((o) => {
      const b = objectBounds(o);
      let dx = 0; let dy = 0;
      if (mode === 'left') dx = frame.x - b.x;
      else if (mode === 'center') dx = frame.x + frame.w / 2 - (b.x + b.w / 2);
      else if (mode === 'right') dx = frame.x + frame.w - (b.x + b.w);
      else if (mode === 'top') dy = frame.y - b.y;
      else if (mode === 'middle') dy = frame.y + frame.h / 2 - (b.y + b.h / 2);
      else if (mode === 'bottom') dy = frame.y + frame.h - (b.y + b.h);
      return o.type === 'line'
        ? { x: round2(o.x + dx), y: round2(o.y + dy), x2: round2(o.x2 + dx), y2: round2(o.y2 + dy) }
        : { x: round2(o.x + dx), y: round2(o.y + dy) };
    });
  }

  rotateSelection(delta = 90) {
    if (!this.canEdit) return;
    this.update((o) => {
      const r = rotateObject(o, delta);
      const { id: _id, type: _type, ...rest } = r;
      return rest;
    });
  }

  /**
   * Keyboard shortcuts that act on the canvas (§6). Returns true when the
   * key was used. Insert-tool letters and ⌘S/⌘P are handled by the app.
   */
  handleKey(e) {
    if (!this.template) return false;
    const mod = e.metaKey || e.ctrlKey;
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (e.key === ' ' && !mod) {
      this.spaceDown = true;
      this.canvas.style.cursor = 'grab';
      return true;
    }
    if (mod && key === 'z') { if (e.shiftKey) this.redo(); else this.undo(); return true; }
    if (mod && key === 'y') { this.redo(); return true; }
    if (mod && key === '0') { this.zoomToFit(); return true; }
    if (mod && (key === '=' || key === '+')) { this.zoomBy(1.25); return true; }
    if (mod && key === '-') { this.zoomBy(0.8); return true; }
    if (mod && key === 'a') { this.select(this.objects.map((o) => o.id)); return true; }
    if (mod && key === 'c') return this.copy();
    if (mod && key === 'x') { this.cut(); return true; }
    if (mod && key === 'v') { this.paste(); return true; }
    if (mod && key === 'd') { this.duplicateSelection(); return true; }
    if (mod || e.altKey) return false;
    const step = e.shiftKey ? 2.5 : 0.25;
    switch (e.key) {
      case 'ArrowLeft': this.nudge(-step, 0); return this.selection.size > 0;
      case 'ArrowRight': this.nudge(step, 0); return this.selection.size > 0;
      case 'ArrowUp': this.nudge(0, -step); return this.selection.size > 0;
      case 'ArrowDown': this.nudge(0, step); return this.selection.size > 0;
      case 'Delete':
      case 'Backspace': this.deleteSelection(); return true;
      case 'Escape':
        if (this.selection.size) { this.select([]); return true; }
        return false;
      case 'Enter': {
        const [only] = this.selected();
        if (this.selection.size === 1 && only.type === 'text') { this.startTextEdit(only.id); return true; }
        return false;
      }
      case ']': this.reorder(e.shiftKey ? 'front' : 'forward'); return true;
      case '[': this.reorder(e.shiftKey ? 'back' : 'backward'); return true;
      case '}': this.reorder('front'); return true;
      case '{': this.reorder('back'); return true;
      default: return false;
    }
  }

  handleKeyUp(e) {
    if (e.key === ' ') {
      this.spaceDown = false;
      this.canvas.style.cursor = '';
    }
  }

  // ---------------------------------------------------------------- view ---

  resize() {
    const r = this.host.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    this.cssW = Math.max(50, Math.floor(r.width));
    this.cssH = Math.max(50, Math.floor(r.height));
    this.canvas.width = Math.round(this.cssW * dpr);
    this.canvas.height = Math.round(this.cssH * dpr);
    this.canvas.style.width = `${this.cssW}px`;
    this.canvas.style.height = `${this.cssH}px`;
    if (this.fitted) this.zoomToFit();
    else this.invalidate(false);
  }

  zoomToFit() {
    const pad = Math.min(48, this.cssW * 0.06);
    const aw = this.cssW - RULER - pad * 2;
    const ah = this.cssH - RULER - pad * 2;
    const { labelW: W, labelH: H } = this.env;
    const scale = clamp(Math.min(aw / W, ah / H), 0.5, 24);
    this.view.scale = scale;
    this.view.ox = Math.round(RULER + pad + (aw - W * scale) / 2);
    this.view.oy = Math.round(RULER + pad + (ah - H * scale) / 2);
    this.fitted = true;
    this.invalidate(false);
    this.layoutTextEditor();
    this.emit('view');
  }

  /** Set the zoom (px per mm) keeping the point (cx, cy) of the canvas fixed. */
  zoomTo(scale, cx = this.cssW / 2, cy = this.cssH / 2) {
    const s = clamp(scale, 0.5, 80);
    const k = s / this.view.scale;
    this.view.ox = cx - (cx - this.view.ox) * k;
    this.view.oy = cy - (cy - this.view.oy) * k;
    this.view.scale = s;
    this.fitted = false;
    this.invalidate(false);
    this.layoutTextEditor();
    this.emit('view');
  }

  zoomBy(factor, cx, cy) {
    this.zoomTo(this.view.scale * factor, cx, cy);
  }

  /** Zoom as a percentage of real size on a 96 dpi screen. */
  get zoomPercent() {
    return Math.round(this.view.scale * MM_PER_CSS_PX * 100);
  }

  toMm(px, py) {
    return { x: (px - this.view.ox) / this.view.scale, y: (py - this.view.oy) / this.view.scale };
  }

  eventPoint(e) {
    const r = this.canvas.getBoundingClientRect();
    return { px: e.clientX - r.left, py: e.clientY - r.top };
  }

  // ----------------------------------------------------------- rendering ---

  invalidate(render) {
    if (render) this.needRender = true;
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      if (this.needRender) {
        this.needRender = false;
        this.renderBitmap();
      }
      this.draw();
    });
  }

  readColors() {
    const cs = getComputedStyle(this.canvas);
    const v = (name) => cs.getPropertyValue(name).trim();
    this.colors = {
      desk: v('--desk'), paper: v('--paper'), ink: v('--print-ink'), accent: v('--overlay'),
      ruler: v('--ruler'), rulerText: v('--ruler-text'), rulerLine: v('--ruler-line'), hatch: v('--hatch'),
      edge: v('--label-edge'), shadow: v('--label-shadow'),
    };
    this.hatch = null;
    this.inkRgb = null;
  }

  renderBitmap() {
    const t = this.template;
    if (!t) return;
    const { dpi, widthPx, heightPx, vars, exactVars, n } = this.env;
    const opts = { dpi, widthPx, heightPx, images: imageCache, n, imageData: false, clip: true };
    let result;
    try {
      result = renderDetailed(t, this.exact ? exactVars : vars, opts);
      let shown = result;
      if (this.editing && !this.exact) {
        // The object being typed into is drawn by the text field, not the bitmap.
        shown = renderDetailed({ ...t, objects: t.objects.filter((o) => o.id !== this.editing.id) }, vars, opts);
      }
      if (!this.colors) this.readColors();
      const { width, height, data } = shown.bitmap;
      if (!this.bitmapCanvas || this.bitmapCanvas.width !== width || this.bitmapCanvas.height !== height) {
        this.bitmapCanvas = new OffscreenCanvas(width, height);
      }
      const bctx = this.bitmapCanvas.getContext('2d');
      const img = bctx.createImageData(width, height);
      const px = new Uint32Array(img.data.buffer);
      const ink = this.inkColor();
      for (let i = 0; i < data.length; i++) px[i] = data[i] ? ink : 0;
      bctx.putImageData(img, 0, 0);
    } catch (e) {
      result = { warnings: [{ code: 'object-error', objectId: null, message: `The label could not be rendered: ${e.message}` }], objects: [], undefined: [], widthPx: 0, heightPx: 0 };
      this.bitmapCanvas = null;
    }
    this.lastRender = result;
    this.emit('render', result);
    this.layoutTextEditor();
  }

  // The print ink colour as a little-endian RGBA word for ImageData.
  inkColor() {
    if (this.inkRgb == null) {
      const c = new OffscreenCanvas(1, 1).getContext('2d');
      c.fillStyle = this.colors.ink || '#000';
      c.fillRect(0, 0, 1, 1);
      const [r, g, b] = c.getImageData(0, 0, 1, 1).data;
      this.inkRgb = (0xff << 24 | b << 16 | g << 8 | r) >>> 0;
    }
    return this.inkRgb;
  }

  /** Info the renderer reported for one object in the last render. */
  renderInfo(id) {
    return this.lastRender?.objects.find((o) => o.id === id) ?? null;
  }

  labelPath(ctx, x, y, w, h) {
    const shape = this.template?.shape ?? 'rect';
    ctx.beginPath();
    if (shape === 'ellipse') ctx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
    else if (shape === 'rounded') {
      const r = Math.min(shapeCornerRadiusMm({ media: { width_mm: this.env.labelW, height_mm: this.env.labelH } }) * this.view.scale, w / 2, h / 2);
      ctx.roundRect(x, y, w, h, r);
    } else ctx.rect(x, y, w, h);
  }

  draw() {
    const ctx = this.ctx;
    const dpr = window.devicePixelRatio || 1;
    if (!this.colors) this.readColors();
    const c = this.colors;
    const { scale, ox, oy } = this.view;
    const { labelW: W, labelH: H, margins } = this.env;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = c.desk;
    ctx.fillRect(0, 0, this.cssW, this.cssH);
    if (!this.template) return;

    const x0 = Math.round(ox); const y0 = Math.round(oy);
    const lw = Math.round(W * scale); const lh = Math.round(H * scale);

    // The label: paper with a soft shadow, as if lying on the liner.
    ctx.save();
    ctx.shadowColor = c.shadow;
    ctx.shadowBlur = 18;
    ctx.shadowOffsetY = 4;
    ctx.fillStyle = c.paper;
    this.labelPath(ctx, x0, y0, lw, lh);
    ctx.fill();
    ctx.restore();

    ctx.save();
    this.labelPath(ctx, x0, y0, lw, lh);
    ctx.clip();
    if (this.bitmapCanvas) {
      ctx.imageSmoothingEnabled = !this.exact;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(this.bitmapCanvas, x0, y0, lw, lh);
    }
    if (margins && !this.exact) {
      if (!this.hatch) this.hatch = this.makeHatch(c.hatch);
      ctx.fillStyle = this.hatch;
      const m = margins;
      const mt = m.top * scale; const mr = m.right * scale; const mb = m.bottom * scale; const ml = m.left * scale;
      if (mt > 0) ctx.fillRect(x0, y0, lw, mt);
      if (mb > 0) ctx.fillRect(x0, y0 + lh - mb, lw, mb);
      if (ml > 0) ctx.fillRect(x0, y0 + mt, ml, lh - mt - mb);
      if (mr > 0) ctx.fillRect(x0 + lw - mr, y0 + mt, mr, lh - mt - mb);
    }
    ctx.restore();
    ctx.strokeStyle = c.edge;
    ctx.lineWidth = 1;
    this.labelPath(ctx, x0 - 0.5, y0 - 0.5, lw + 1, lh + 1);
    ctx.stroke();

    if (!this.exact) this.drawOverlay(ctx, c);
    this.drawRulers(ctx, c);
  }

  makeHatch(color) {
    const size = 7;
    const p = new OffscreenCanvas(size, size);
    const g = p.getContext('2d');
    g.strokeStyle = color;
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(-1, size + 1); g.lineTo(size + 1, -1);
    g.moveTo(-1, 1); g.lineTo(1, -1);
    g.moveTo(size - 1, size + 1); g.lineTo(size + 1, size - 1);
    g.stroke();
    return this.ctx.createPattern(p, 'repeat');
  }

  boxPx(b) {
    const { scale, ox, oy } = this.view;
    return { x: Math.round(ox) + b.x * scale, y: Math.round(oy) + b.y * scale, w: b.w * scale, h: b.h * scale };
  }

  handlePoints() {
    const sel = this.selected();
    if (!sel.length || !this.canEdit) return [];
    if (sel.length === 1 && sel[0].type === 'line') {
      const o = sel[0];
      const a = this.boxPx({ x: o.x, y: o.y, w: 0, h: 0 });
      const b = this.boxPx({ x: o.x2, y: o.y2, w: 0, h: 0 });
      return [{ x: a.x, y: a.y, end: 1, cursor: 'crosshair' }, { x: b.x, y: b.y, end: 2, cursor: 'crosshair' }];
    }
    const r = this.boxPx(unionBounds(sel));
    return HANDLES
      .filter(([hx, hy]) => (hx === 0 ? r.w > 28 : true) && (hy === 0 ? r.h > 28 : true))
      .map(([hx, hy, cursor]) => ({ x: r.x + (r.w * (hx + 1)) / 2, y: r.y + (r.h * (hy + 1)) / 2, hx, hy, cursor }));
  }

  drawOverlay(ctx, c) {
    ctx.save();
    ctx.lineWidth = 1;
    const outline = (o, dash) => {
      ctx.setLineDash(dash);
      if (o.type === 'line') {
        const a = this.boxPx({ x: o.x, y: o.y, w: 0, h: 0 });
        const b = this.boxPx({ x: o.x2, y: o.y2, w: 0, h: 0 });
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
      } else {
        const r = this.boxPx(o);
        ctx.strokeRect(Math.round(r.x) + 0.5, Math.round(r.y) + 0.5, Math.round(r.w) - 1, Math.round(r.h) - 1);
      }
    };
    ctx.strokeStyle = c.accent;
    const hover = this.hoverId && !this.selection.has(this.hoverId) && !this.drag ? this.object(this.hoverId) : null;
    if (hover) {
      ctx.globalAlpha = 0.55;
      outline(hover, [3, 3]);
      ctx.globalAlpha = 1;
    }
    const sel = this.selected();
    for (const o of sel) outline(o, []);
    if (sel.length > 1) {
      const r = this.boxPx(unionBounds(sel));
      ctx.setLineDash([4, 3]);
      ctx.strokeRect(Math.round(r.x) - 0.5, Math.round(r.y) - 0.5, Math.round(r.w) + 1, Math.round(r.h) + 1);
    }
    ctx.setLineDash([]);
    if (!this.editing) {
      for (const p of this.handlePoints()) {
        ctx.fillStyle = c.paper;
        ctx.strokeStyle = c.accent;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        if (p.end) ctx.arc(p.x, p.y, 4.5, 0, Math.PI * 2);
        else ctx.rect(Math.round(p.x) - 4, Math.round(p.y) - 4, 8, 8);
        ctx.fill();
        ctx.stroke();
      }
    }
    // Alignment guides, drawn across the whole label.
    if (this.guides.length) {
      const lab = this.boxPx({ x: 0, y: 0, w: this.env.labelW, h: this.env.labelH });
      ctx.strokeStyle = c.accent;
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (const g of this.guides) {
        if (g.axis === 'x') {
          const x = Math.round(lab.x + g.pos * this.view.scale) + 0.5;
          ctx.moveTo(x, lab.y - 10); ctx.lineTo(x, lab.y + lab.h + 10);
        } else {
          const y = Math.round(lab.y + g.pos * this.view.scale) + 0.5;
          ctx.moveTo(lab.x - 10, y); ctx.lineTo(lab.x + lab.w + 10, y);
        }
      }
      ctx.stroke();
    }
    if (this.marquee) {
      const m = this.boxPx(this.marquee);
      ctx.fillStyle = c.accent;
      ctx.globalAlpha = 0.08;
      ctx.fillRect(m.x, m.y, m.w, m.h);
      ctx.globalAlpha = 1;
      ctx.strokeStyle = c.accent;
      ctx.strokeRect(Math.round(m.x) + 0.5, Math.round(m.y) + 0.5, Math.round(m.w), Math.round(m.h));
    }
    ctx.restore();
  }

  drawRulers(ctx, c) {
    const { scale } = this.view;
    const ox = Math.round(this.view.ox); const oy = Math.round(this.view.oy);
    const W = this.cssW; const H = this.cssH;
    ctx.save();
    ctx.fillStyle = c.ruler;
    ctx.fillRect(0, 0, W, RULER);
    ctx.fillRect(0, 0, RULER, H);
    // The selection's extent, marked on both rulers.
    const sel = this.exact ? null : unionBounds(this.selected());
    if (sel) {
      ctx.fillStyle = c.accent;
      ctx.globalAlpha = 0.18;
      ctx.fillRect(ox + sel.x * scale, 0, Math.max(1, sel.w * scale), RULER);
      ctx.fillRect(0, oy + sel.y * scale, RULER, Math.max(1, sel.h * scale));
      ctx.globalAlpha = 1;
    }
    const steps = [1, 2, 5, 10, 20, 50, 100, 200];
    const major = steps.find((s) => s * scale >= 44) ?? 500;
    const minor = major >= 10 ? major / 10 : major / (major === 2 ? 2 : major === 5 ? 5 : 1);
    const showMinor = minor * scale >= 4 && minor !== major;
    ctx.strokeStyle = c.rulerLine;
    ctx.fillStyle = c.rulerText;
    ctx.font = '10px "JetBrains Mono", ui-monospace, monospace';
    ctx.textBaseline = 'top';
    ctx.lineWidth = 1;
    const tick = (horizontal, mm, len, label) => {
      const p = Math.round((horizontal ? ox : oy) + mm * scale) + 0.5;
      if (p < RULER || p > (horizontal ? W : H)) return;
      ctx.beginPath();
      if (horizontal) { ctx.moveTo(p, RULER - len); ctx.lineTo(p, RULER); } else { ctx.moveTo(RULER - len, p); ctx.lineTo(RULER, p); }
      ctx.stroke();
      if (label == null) return;
      if (horizontal) ctx.fillText(String(label), p + 3, 3);
      else {
        ctx.save();
        ctx.translate(3, p - 3);
        ctx.rotate(-Math.PI / 2);
        ctx.fillText(String(label), 0, 0);
        ctx.restore();
      }
    };
    for (const horizontal of [true, false]) {
      const origin = horizontal ? ox : oy;
      const extent = horizontal ? W : H;
      const from = Math.floor((RULER - origin) / scale / major) * major;
      const to = (extent - origin) / scale;
      for (let mm = from; mm <= to; mm += major) {
        tick(horizontal, mm, RULER, mm);
        if (showMinor) {
          for (let k = 1; k * minor < major - 1e-9; k++) {
            const half = major >= 10 && k === 5;
            tick(horizontal, mm + k * minor, half ? 9 : 5, null);
          }
        }
      }
    }
    if (this.cursorMm) {
      ctx.strokeStyle = c.accent;
      const cx = Math.round(ox + this.cursorMm.x * scale) + 0.5;
      const cy = Math.round(oy + this.cursorMm.y * scale) + 0.5;
      ctx.beginPath();
      if (cx > RULER) { ctx.moveTo(cx, 0); ctx.lineTo(cx, RULER); }
      if (cy > RULER) { ctx.moveTo(0, cy); ctx.lineTo(RULER, cy); }
      ctx.stroke();
    }
    ctx.fillStyle = c.ruler;
    ctx.fillRect(0, 0, RULER, RULER);
    ctx.strokeStyle = c.rulerLine;
    ctx.beginPath();
    ctx.moveTo(0, RULER + 0.5); ctx.lineTo(W, RULER + 0.5);
    ctx.moveTo(RULER + 0.5, 0); ctx.lineTo(RULER + 0.5, H);
    ctx.stroke();
    ctx.fillStyle = c.rulerText;
    ctx.fillText('mm', 4, 6);
    ctx.restore();
  }

  // ---------------------------------------------------------- hit testing ---

  hitHandle(px, py, coarse) {
    const reach = coarse ? 18 : 8;
    let best = null;
    for (const p of this.handlePoints()) {
      const d = Math.max(Math.abs(px - p.x), Math.abs(py - p.y));
      if (d <= reach && (!best || d < best.d)) best = { ...p, d };
    }
    return best;
  }

  /** The topmost object at a point (mm). Hollow shapes are hit on their outline first. */
  hitObject(x, y, coarse = false) {
    const tol = (coarse ? 12 : 4) / this.view.scale;
    const list = this.objects;
    let interior = null;
    for (let i = list.length - 1; i >= 0; i--) {
      const o = list[i];
      if (!o || typeof o.x !== 'number') continue;
      if (o.type === 'line') {
        if (distToSegment(x, y, o.x, o.y, o.x2, o.y2) <= Math.max(tol, (o.stroke_mm ?? 0.3) / 2)) return o;
        continue;
      }
      if (typeof o.w !== 'number') continue;
      const inside = x >= o.x - tol && x <= o.x + o.w + tol && y >= o.y - tol && y <= o.y + o.h + tol;
      if (!inside) continue;
      const hollow = (o.type === 'rect' || o.type === 'ellipse') && !o.fill;
      if (!hollow) return o;
      const band = Math.max(tol, o.stroke_mm ?? 0.3);
      const deep = x > o.x + band && x < o.x + o.w - band && y > o.y + band && y < o.y + o.h - band;
      if (!deep) return o;
      interior = interior ?? o;
    }
    return interior;
  }

  /** A selected object whose footprint contains the point, if any. */
  selectedAt(x, y, coarse = false) {
    const tol = (coarse ? 12 : 4) / this.view.scale;
    return this.selected().find((o) => {
      if (o.type === 'line') return distToSegment(x, y, o.x, o.y, o.x2, o.y2) <= Math.max(tol, (o.stroke_mm ?? 0.3) / 2);
      return x >= o.x - tol && x <= o.x + o.w + tol && y >= o.y - tol && y <= o.y + o.h + tol;
    }) ?? null;
  }

  // ------------------------------------------------------------- snapping ---

  snapTargets(excludeIds) {
    const { labelW: W, labelH: H, margins: m } = this.env;
    const xs = [0, W / 2, W];
    const ys = [0, H / 2, H];
    if (m) {
      if (m.left > 0) xs.push(m.left);
      if (m.right > 0) xs.push(W - m.right);
      if (m.top > 0) ys.push(m.top);
      if (m.bottom > 0) ys.push(H - m.bottom);
    }
    for (const o of this.objects) {
      if (excludeIds.has(o.id)) continue;
      const b = objectBounds(o);
      xs.push(b.x, b.x + b.w / 2, b.x + b.w);
      ys.push(b.y, b.y + b.h / 2, b.y + b.h);
    }
    return { xs, ys };
  }

  // The smallest correction that puts one of `points` on one of `targets`.
  snapAxis(points, targets) {
    const thr = SNAP_PX / this.view.scale;
    let best = null;
    for (const p of points) {
      for (const t of targets) {
        const d = t - p;
        if (Math.abs(d) <= thr && (!best || Math.abs(d) < Math.abs(best.d))) best = { d, pos: t };
      }
    }
    return best;
  }

  // --------------------------------------------------------------- pointer ---

  onPointerDown(e) {
    if (!this.template) return;
    this.canvas.focus({ preventScroll: true });
    const { px, py } = this.eventPoint(e);
    this.pointers.set(e.pointerId, { px, py });
    try { this.canvas.setPointerCapture(e.pointerId); } catch { /* synthetic events have no capture */ }
    if (this.pointers.size === 2) {
      this.cancelDrag();
      const [a, b] = [...this.pointers.values()];
      this.pinch = { dist: Math.hypot(a.px - b.px, a.py - b.py), cx: (a.px + b.px) / 2, cy: (a.py + b.py) / 2 };
      return;
    }
    if (this.pointers.size > 2) return;
    const coarse = e.pointerType === 'touch';
    const mm = this.toMm(px, py);
    if (e.button === 1 || this.spaceDown || (e.button === 0 && this.exact)) {
      this.drag = { kind: 'pan', px, py, ox: this.view.ox, oy: this.view.oy };
      this.canvas.style.cursor = 'grabbing';
      return;
    }
    if (e.button !== 0) return;
    if (this.editing) this.stopTextEdit();
    const handle = this.hitHandle(px, py, coarse);
    if (handle && this.canEdit) {
      this.drag = {
        kind: handle.end ? 'endpoint' : 'resize', handle, start: mm, before: JSON.stringify(this.template),
        originals: new Map(this.selected().map((o) => [o.id, clone(o)])), box: unionBounds(this.selected()), moved: false,
      };
      return;
    }
    let hit = this.hitObject(mm.x, mm.y, coarse);
    // Pressing inside something already selected drags the selection, even
    // when another object lies on top; a plain click still picks the top one.
    const held = !e.shiftKey && this.selectedAt(mm.x, mm.y, coarse);
    let clickSelects = null;
    // Remember what the first press of a double-click was on.
    const now = performance.now();
    if (!this.lastDown || now - this.lastDown.time > 450) this.lastDown = { time: now, id: held ? held.id : hit ? hit.id : null };
    if (held && (!hit || !this.selection.has(hit.id))) {
      clickSelects = hit ? hit.id : null;
      hit = held;
    }
    if (hit) {
      if (e.shiftKey) {
        if (this.selection.has(hit.id)) {
          this.selection.delete(hit.id);
          this.emit('selection');
          this.invalidate(false);
          return;
        }
        this.select([hit.id], { add: true });
      } else if (!this.selection.has(hit.id)) this.select([hit.id]);
      this.drag = {
        kind: 'move', start: mm, px, py, before: JSON.stringify(this.template), hitId: clickSelects ?? hit.id, narrow: Boolean(clickSelects),
        originals: new Map(this.selected().map((o) => [o.id, clone(o)])), box: unionBounds(this.selected()), moved: false,
      };
      return;
    }
    this.drag = { kind: 'marquee', start: mm, px, py, add: e.shiftKey, base: new Set(this.selection), moved: false };
  }

  onPointerMove(e) {
    const { px, py } = this.eventPoint(e);
    const mm = this.toMm(px, py);
    if (this.pointers.has(e.pointerId)) this.pointers.set(e.pointerId, { px, py });
    if (this.pinch && this.pointers.size >= 2) {
      const [a, b] = [...this.pointers.values()];
      const dist = Math.hypot(a.px - b.px, a.py - b.py);
      const cx = (a.px + b.px) / 2; const cy = (a.py + b.py) / 2;
      this.view.ox += cx - this.pinch.cx;
      this.view.oy += cy - this.pinch.cy;
      if (this.pinch.dist > 0) this.zoomTo(this.view.scale * (dist / this.pinch.dist), cx, cy);
      this.pinch = { dist, cx, cy };
      return;
    }
    this.cursorMm = mm;
    const d = this.drag;
    if (!d) {
      const coarse = e.pointerType === 'touch';
      const handle = this.hitHandle(px, py, coarse);
      const hit = handle ? null : this.hitObject(mm.x, mm.y, coarse);
      this.hoverId = hit ? hit.id : null;
      if (!this.spaceDown) {
        this.canvas.style.cursor = this.exact ? 'grab' : handle ? handle.cursor : hit && this.canEdit ? 'move' : '';
      }
      this.invalidate(false);
      this.emit('cursor');
      return;
    }
    this.emit('cursor');
    if (d.kind === 'pan') {
      this.view.ox = d.ox + (px - d.px);
      this.view.oy = d.oy + (py - d.py);
      this.fitted = false;
      this.invalidate(false);
      return;
    }
    if (d.kind === 'marquee') {
      if (!d.moved && Math.hypot(px - d.px, py - d.py) < 4) return;
      d.moved = true;
      const m = { x: Math.min(d.start.x, mm.x), y: Math.min(d.start.y, mm.y), w: Math.abs(mm.x - d.start.x), h: Math.abs(mm.y - d.start.y) };
      this.marquee = m;
      const ids = this.objects.filter((o) => {
        const b = objectBounds(o);
        return b.x < m.x + m.w && b.x + b.w > m.x && b.y < m.y + m.h && b.y + b.h > m.y;
      }).map((o) => o.id);
      this.selection = new Set(d.add ? [...d.base, ...ids] : ids);
      this.emit('selection');
      this.invalidate(false);
      return;
    }
    if (!this.canEdit) return;
    const snap = !(e.altKey || e.metaKey || e.ctrlKey);
    if (d.kind === 'move') {
      if (!d.moved && Math.hypot(px - d.px, py - d.py) < 4) return;
      d.moved = true;
      this.dragMove(d, mm, snap, e.shiftKey);
    } else if (d.kind === 'resize') {
      d.moved = true;
      this.dragResize(d, mm, snap, e.shiftKey);
    } else if (d.kind === 'endpoint') {
      d.moved = true;
      this.dragEndpoint(d, mm, snap, e.shiftKey);
    }
    this.invalidate(true);
    this.emit('change', { user: true, live: true });
  }

  dragMove(d, mm, snap, constrain) {
    let dx = mm.x - d.start.x;
    let dy = mm.y - d.start.y;
    if (constrain) {
      if (Math.abs(dx) > Math.abs(dy)) dy = 0; else dx = 0;
    }
    this.guides = [];
    if (snap) {
      const t = this.snapTargets(this.selection);
      const b = d.box;
      const sx = this.snapAxis([b.x + dx, b.x + b.w / 2 + dx, b.x + b.w + dx], t.xs);
      const sy = this.snapAxis([b.y + dy, b.y + b.h / 2 + dy, b.y + b.h + dy], t.ys);
      if (sx && !(constrain && dx === 0)) { dx += sx.d; this.guides.push({ axis: 'x', pos: sx.pos }); }
      if (sy && !(constrain && dy === 0)) { dy += sy.d; this.guides.push({ axis: 'y', pos: sy.pos }); }
    }
    this.template.objects = this.template.objects.map((o) => {
      const src = d.originals.get(o.id);
      if (!src) return o;
      const moved = { ...o, x: round2(src.x + dx), y: round2(src.y + dy) };
      if (o.type === 'line') { moved.x2 = round2(src.x2 + dx); moved.y2 = round2(src.y2 + dy); }
      return moved;
    });
  }

  dragResize(d, mm, snap, keepAspect) {
    const { hx, hy } = d.handle;
    const b = d.box;
    let x0 = b.x; let y0 = b.y; let x1 = b.x + b.w; let y1 = b.y + b.h;
    const dx = mm.x - d.start.x; const dy = mm.y - d.start.y;
    if (hx < 0) x0 = Math.min(b.x + dx, x1 - MIN_SIZE);
    if (hx > 0) x1 = Math.max(b.x + b.w + dx, x0 + MIN_SIZE);
    if (hy < 0) y0 = Math.min(b.y + dy, y1 - MIN_SIZE);
    if (hy > 0) y1 = Math.max(b.y + b.h + dy, y0 + MIN_SIZE);
    this.guides = [];
    if (snap) {
      const t = this.snapTargets(this.selection);
      if (hx) {
        const s = this.snapAxis([hx < 0 ? x0 : x1], t.xs);
        if (s) { if (hx < 0) x0 += s.d; else x1 += s.d; this.guides.push({ axis: 'x', pos: s.pos }); }
      }
      if (hy) {
        const s = this.snapAxis([hy < 0 ? y0 : y1], t.ys);
        if (s) { if (hy < 0) y0 += s.d; else y1 += s.d; this.guides.push({ axis: 'y', pos: s.pos }); }
      }
    }
    if (keepAspect && hx && hy && b.w > 0 && b.h > 0) {
      const k = Math.max((x1 - x0) / b.w, (y1 - y0) / b.h);
      if (hx < 0) x0 = x1 - b.w * k; else x1 = x0 + b.w * k;
      if (hy < 0) y0 = y1 - b.h * k; else y1 = y0 + b.h * k;
      this.guides = [];
    }
    const kx = b.w > 0 ? (x1 - x0) / b.w : 1;
    const ky = b.h > 0 ? (y1 - y0) / b.h : 1;
    const mapX = (v) => round2(x0 + (v - b.x) * kx);
    const mapY = (v) => round2(y0 + (v - b.y) * ky);
    this.template.objects = this.template.objects.map((o) => {
      const src = d.originals.get(o.id);
      if (!src) return o;
      if (o.type === 'line') return { ...o, x: mapX(src.x), y: mapY(src.y), x2: mapX(src.x2), y2: mapY(src.y2) };
      const nx = mapX(src.x); const ny = mapY(src.y);
      return { ...o, x: nx, y: ny, w: Math.max(MIN_SIZE, round2(mapX(src.x + src.w) - nx)), h: Math.max(MIN_SIZE, round2(mapY(src.y + src.h) - ny)) };
    });
  }

  dragEndpoint(d, mm, snap, constrain) {
    const [src] = [...d.originals.values()];
    const first = d.handle.end === 1;
    const fixed = first ? { x: src.x2, y: src.y2 } : { x: src.x, y: src.y };
    let { x, y } = mm;
    this.guides = [];
    if (constrain) {
      // Lock to multiples of 45 degrees from the other end.
      const ang = Math.round(Math.atan2(y - fixed.y, x - fixed.x) / (Math.PI / 4)) * (Math.PI / 4);
      const len = Math.hypot(x - fixed.x, y - fixed.y);
      x = fixed.x + Math.cos(ang) * len; y = fixed.y + Math.sin(ang) * len;
    } else if (snap) {
      const t = this.snapTargets(this.selection);
      const sx = this.snapAxis([x], [...t.xs, fixed.x]);
      const sy = this.snapAxis([y], [...t.ys, fixed.y]);
      if (sx) { x += sx.d; this.guides.push({ axis: 'x', pos: sx.pos }); }
      if (sy) { y += sy.d; this.guides.push({ axis: 'y', pos: sy.pos }); }
    }
    this.template.objects = this.template.objects.map((o) => {
      if (o.id !== src.id) return o;
      return first ? { ...o, x: round2(x), y: round2(y) } : { ...o, x2: round2(x), y2: round2(y) };
    });
  }

  cancelDrag() {
    const d = this.drag;
    if (d && d.before && d.moved) {
      this.template = JSON.parse(d.before);
      this.invalidate(true);
      this.emit('change', { user: true });
    }
    this.drag = null;
    this.guides = [];
    this.marquee = null;
  }

  onPointerUp(e, cancelled = false) {
    this.pointers.delete(e.pointerId);
    try { this.canvas.releasePointerCapture(e.pointerId); } catch { /* not captured */ }
    if (this.pinch) {
      if (this.pointers.size < 2) this.pinch = null;
      return;
    }
    const d = this.drag;
    this.drag = null;
    if (!d) return;
    if (cancelled) {
      this.drag = d;
      this.cancelDrag();
      return;
    }
    if (d.kind === 'pan') {
      this.canvas.style.cursor = this.spaceDown || this.exact ? 'grab' : '';
      this.emit('view');
    } else if (d.kind === 'marquee') {
      this.marquee = null;
      if (!d.moved && !d.add) this.select([]);
    } else if (d.moved) {
      if (JSON.stringify(this.template) !== d.before) {
        this.pushUndo(d.before);
        this.afterChange(true);
      }
    } else if (d.kind === 'move' && !e.shiftKey && (this.selection.size > 1 || d.narrow)) {
      // A plain click on one object of a multi-selection narrows to it.
      this.select([d.hitId]);
    }
    this.guides = [];
    this.invalidate(false);
  }

  onDoubleClick(e) {
    if (!this.canEdit) return;
    const { px, py } = this.eventPoint(e);
    const mm = this.toMm(px, py);
    const first = this.lastDown ? this.object(this.lastDown.id) : null;
    const hit = first && first.type === 'text' ? first : this.hitObject(mm.x, mm.y);
    if (hit && hit.type === 'text') {
      this.select([hit.id]);
      this.startTextEdit(hit.id);
    } else if (hit) this.emit('activate', { id: hit.id });
  }

  onWheel(e) {
    e.preventDefault();
    const { px, py } = this.eventPoint(e);
    if (e.ctrlKey || e.metaKey) {
      // One notch of a mouse wheel is about 100; keep a notch to a gentle step.
      const dy = Math.max(-40, Math.min(40, e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY));
      this.zoomBy(Math.exp(-dy * 0.01), px, py);
    } else {
      this.view.ox -= e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX;
      this.view.oy -= e.shiftKey && !e.deltaX ? 0 : e.deltaY;
      this.fitted = false;
      this.invalidate(false);
      this.layoutTextEditor();
    }
  }

  // ------------------------------------------------ in-place text editing ---

  /** Edit a text object where it stands. The field holds the raw text, `{{…}}` included. */
  startTextEdit(id) {
    const obj = this.object(id);
    if (!obj || obj.type !== 'text' || !this.canEdit) return;
    this.stopTextEdit();
    const textarea = document.createElement('textarea');
    textarea.className = 'inplace-text';
    textarea.value = obj.text;
    textarea.spellcheck = false;
    textarea.setAttribute('aria-label', 'Text of the selected object');
    textarea.addEventListener('input', () => {
      this.update({ text: textarea.value }, { ids: [id], coalesce: `text:${id}` });
    });
    textarea.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape' || (e.key === 'Enter' && (e.metaKey || e.ctrlKey))) {
        e.preventDefault();
        this.stopTextEdit();
        this.canvas.focus();
      }
    });
    textarea.addEventListener('blur', () => {
      // Leave the field open while the window itself loses focus.
      if (document.hasFocus()) this.stopTextEdit();
    });
    this.host.append(textarea);
    this.editing = { id, textarea };
    this.invalidate(true);
    this.layoutTextEditor();
    textarea.focus();
    textarea.select();
    this.emit('textedit', { id });
  }

  stopTextEdit() {
    if (!this.editing) return;
    const { textarea } = this.editing;
    this.editing = null;
    textarea.remove();
    this.coalesce = null;
    this.invalidate(true);
    this.emit('textedit', { id: null });
  }

  layoutTextEditor() {
    if (!this.editing) return;
    const obj = this.object(this.editing.id);
    if (!obj) {
      this.stopTextEdit();
      return;
    }
    const ta = this.editing.textarea;
    const r = this.boxPx(obj);
    // The text is laid out inside the padding (render.js contentBox).
    const pad = Math.max(0, Math.min((obj.padding_mm > 0 ? obj.padding_mm : 0) * this.view.scale, (Math.min(r.w, r.h) - 1) / 2));
    r.x += pad;
    r.y += pad;
    r.w -= 2 * pad;
    r.h -= 2 * pad;
    const rot = obj.rotate ?? 0;
    const quarter = rot === 90 || rot === 270;
    const w = quarter ? r.h : r.w;
    const h = quarter ? r.w : r.h;
    const info = this.renderInfo(obj.id);
    const sizePt = info?.fontSizePt ?? obj.size_pt ?? 12;
    const sizePx = (sizePt / 72) * 25.4 * this.view.scale;
    const lineHeight = obj.line_height > 0 ? obj.line_height : 1.2;
    const lines = info?.lines ?? 1;
    const block = lines * sizePx * lineHeight;
    const valign = obj.valign ?? 'top';
    const padTop = valign === 'middle' ? (h - block) / 2 : valign === 'bottom' ? h - block : 0;
    const face = resolveFace(obj.font, obj.weight ?? 400, obj.italic ?? false);
    Object.assign(ta.style, {
      left: `${r.x + r.w / 2 - w / 2}px`,
      top: `${r.y + r.h / 2 - h / 2}px`,
      width: `${w}px`,
      height: `${h}px`,
      transform: rot ? `rotate(${rot}deg)` : '',
      fontFamily: `"${face.family}"`,
      fontWeight: String(face.weight),
      fontStyle: face.italic ? 'italic' : 'normal',
      fontSize: `${sizePx}px`,
      lineHeight: String(lineHeight),
      textAlign: obj.align ?? 'left',
      paddingTop: `${Math.max(0, padTop)}px`,
    });
  }
}
