// Server-side rendering for the MCP server: the web app's own pure core
// (render.js, barcode.js, model.js, vars.js, bitmap.js, dither.js, plus the
// shared geometry.js and preflight.js) on a native Skia canvas
// (@napi-rs/canvas) instead of a browser's.
//
// The bundled WOFF2 fonts, and the fonts installed on the PeelPrint server
// (ServerFonts), are registered with the canvas directly (Skia reads WOFF2). @napi-rs/canvas does not pick the right face when one family has
// several weights and styles (it draws every request with the same face), so
// each face is registered under its own name ("PeelPrint Inter 700 italic")
// and the context the renderer draws on rewrites `ctx.font` to that name.
// render.js always asks for a face it has already resolved to a bundled file
// (model.resolveFace), so the mapping is exact. Text rasterises through a different engine than Chromium's, so
// glyph edges may differ by a dot here and there from the editor; barcodes,
// shapes and layout are the same code. The PNG returned by preview is exactly
// the bitmap that print_label/print_queue would send from here.

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createCanvas, GlobalFonts, loadImage } from '@napi-rs/canvas';

const here = dirname(fileURLToPath(import.meta.url));

/** The PeelPrint frontend directory: $PEELPRINT_STATIC_DIR or ../../peelprint/static. */
export function staticDir() {
  const dir = process.env.PEELPRINT_STATIC_DIR ?? resolve(here, '../../peelprint/static');
  if (!existsSync(join(dir, 'js', 'render.js'))) {
    throw new Error(`PeelPrint's frontend was not found in ${dir}; set PEELPRINT_STATIC_DIR to the peelprint/static directory`);
  }
  return dir;
}

let corePromise = null;

/** Load the pure frontend modules once: { model, render, vars, bitmap, geometry, preflight, icons, iconLibrary() }. */
export function loadCore() {
  if (!corePromise) {
    const dir = staticDir();
    const mod = (name) => import(pathToFileURL(join(dir, 'js', name)).href);
    corePromise = Promise.all(['model.js', 'render.js', 'vars.js', 'bitmap.js', 'geometry.js', 'preflight.js', 'icons.js'].map(mod))
      .then(([model, render, vars, bitmap, geometry, preflight, icons]) => {
        let library = null;
        // The bundled icon library (vendor/mdi/icons.json), read on first use.
        const iconLibrary = () => {
          library ??= readFile(join(dir, 'vendor', 'mdi', 'icons.json'), 'utf8').then((s) => icons.iconLibrary(JSON.parse(s)));
          return library;
        };
        const { failed: failedFonts, aliases } = registerFonts(model, dir);
        render.setCanvasFactory((w, h) => fontMappingCanvas(createCanvas(w, h), aliases));
        return { model, render, vars, bitmap, geometry, preflight, icons, iconLibrary, failedFonts, aliases };
      });
  }
  return corePromise;
}

const faceKey = (family, weight, italic) => `${family}|${weight}|${italic ? 'i' : 'n'}`;

function registerFonts(model, dir) {
  const failed = [];
  const aliases = new Map();
  for (const family of model.FONTS) {
    for (const face of family.faces) {
      const alias = `PeelPrint ${family.family} ${face.weight}${face.italic ? ' italic' : ''}`;
      let ok = false;
      try {
        ok = Boolean(GlobalFonts.registerFromPath(join(dir, 'fonts', face.file), alias));
      } catch {
        ok = false;
      }
      if (ok) aliases.set(faceKey(family.family, face.weight, face.italic), alias);
      else failed.push({ family: family.family, weight: face.weight, italic: face.italic, file: face.file });
    }
  }
  return { failed, aliases };
}

const FONT_RE = /^(italic )?(\d+) ([\d.e+-]+px) "([^"]+)"$/;

/** A canvas whose 2D context maps render.js's CSS font strings to the registered per-face names. */
function fontMappingCanvas(canvas, aliases) {
  let wrapped = null;
  const mapFont = (css) => {
    const m = FONT_RE.exec(css);
    const alias = m && aliases.get(faceKey(m[4], Number(m[2]), Boolean(m[1])));
    return alias ? `${m[1] ?? ''}${m[2]} ${m[3]} "${alias}"` : css;
  };
  return new Proxy(canvas, {
    get(target, prop) {
      if (prop === 'getContext') {
        return (...args) => {
          if (!wrapped) {
            const ctx = target.getContext(...args);
            wrapped = new Proxy(ctx, {
              get(t, p) {
                const v = Reflect.get(t, p, t);
                return typeof v === 'function' ? v.bind(t) : v;
              },
              set(t, p, v) {
                return Reflect.set(t, p, p === 'font' ? mapFont(v) : v, t);
              },
            });
          }
          return wrapped;
        };
      }
      const v = Reflect.get(target, prop, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
    set(target, prop, value) {
      return Reflect.set(target, prop, value, target);
    },
  });
}

/** The faces a template uses that could not be registered. */
function failedFacesFor(core, template) {
  if (!core.failedFonts.length) return [];
  const used = new Set();
  for (const obj of template.objects ?? []) {
    if (obj?.type !== 'text') continue;
    used.add(core.model.resolveFace(obj.font, obj.weight ?? 400, obj.italic ?? false).file);
  }
  return core.failedFonts.filter((f) => used.has(f.file));
}

let serverFontSerial = 0;

/**
 * Fonts installed on the PeelPrint server (docs/fonts.md): added to
 * model.FONTS and registered with the canvas, each face under its own name
 * as the bundled ones are. The list is read again at most every `maxAgeMs`,
 * so a family dropped into the server's fonts folder turns up within a
 * minute; a file replaced under the same name needs a restart.
 */
export class ServerFonts {
  constructor(client, { maxAgeMs = 30_000 } = {}) {
    this.client = client;
    this.maxAgeMs = maxAgeMs;
    this.checked = -Infinity;
    this.pending = null;
    this.registered = new Map(); // face key -> file
  }

  /** Bring the font list up to date (never throws: a missing font is reported when used). */
  sync(core) {
    if (Date.now() - this.checked < this.maxAgeMs) return Promise.resolve();
    if (!this.pending) {
      this.pending = this.load(core).finally(() => {
        this.pending = null;
        this.checked = Date.now();
      });
    }
    return this.pending;
  }

  async load(core) {
    let list;
    try {
      list = await this.client.fonts();
    } catch {
      return; // an older server has no /api/fonts
    }
    for (const family of core.model.addFonts(list?.families)) {
      for (const face of family.faces) {
        const key = faceKey(family.family, face.weight, face.italic);
        if (this.registered.get(key) === face.file) continue;
        const entry = { family: family.family, weight: face.weight, italic: face.italic, file: face.file };
        let ok = false;
        try {
          const alias = `PeelPrint server ${++serverFontSerial} ${family.family} ${face.weight}${face.italic ? ' italic' : ''}`;
          ok = Boolean(GlobalFonts.register(await this.client.fontFile(face.file), alias));
          if (ok) core.aliases.set(key, alias);
        } catch {
          ok = false;
        }
        const at = core.failedFonts.findIndex((f) => f.file === face.file);
        if (at >= 0) core.failedFonts.splice(at, 1);
        if (ok) this.registered.set(key, face.file);
        else core.failedFonts.push(entry);
      }
    }
  }
}

/** Decoded images by asset hash, and the server's fonts, fetched from the PeelPrint server on demand. */
export class AssetCache {
  constructor(client) {
    this.client = client;
    this.images = new Map();
    this.fonts = new ServerFonts(client);
  }

  async prepare(template, core = null) {
    if (core) await this.fonts.sync(core);
    for (const obj of template.objects ?? []) {
      if (obj?.type !== 'image' || typeof obj.asset !== 'string' || this.images.has(obj.asset)) continue;
      if (!/^[0-9a-f]{64}$/.test(obj.asset)) continue;
      try {
        this.images.set(obj.asset, await loadImage(await this.client.asset(obj.asset)));
      } catch { /* left out: the renderer reports image-missing */ }
    }
    return this.images;
  }
}

/**
 * Render one label for `printer` (an entry of GET /api/printers, or null).
 * Returns {
 *   geo, result (renderDetailed's), bitmap (design orientation),
 *   issues: [{ hard, code, message }]   hard ones block printing
 *   warnings: [{ code, objectId?, message }]   everything else worth fixing
 *   blocker: why this printer cannot print it (no such label size, offline), or null
 * }
 */
export async function renderLabel(core, assets, template, { vars = {}, n = 1, printer = null } = {}) {
  const { geometry, preflight, render } = core;
  const geo = geometry.computeGeometry(template, printer);
  const images = await assets.prepare(template, core);
  // Icons named by a variable are looked up in the bundled library when drawn.
  if (core.icons.hasVariableIcons(template)) render.setIconLibrary(await core.iconLibrary());
  const opts = { dpi: geo.dpi, widthPx: geo.widthPx ?? undefined, heightPx: geo.heightPx ?? undefined, images, n, imageData: false };
  const result = render.renderDetailed(template, vars, opts);
  const issues = preflight.labelIssues(template, result, { failedFonts: failedFacesFor(core, template) });
  const declared = new Set((template.variables ?? []).map((v) => v.key));
  const warnings = result.warnings
    .filter((w) => !preflight.HARD_CODES.has(w.code) && !preflight.SOFT_CODES.has(w.code))
    .filter((w) => !(w.code === 'undefined-variable' && w.objectId == null && declared.has(w.key)));
  const alone = (obj) => render.renderDetailed({ ...template, objects: [obj] }, vars, { ...opts, clip: true }).bitmap;
  warnings.push(...geometry.marginWarnings(template, result.bitmap, geo, alone));
  for (const v of template.variables ?? []) {
    const given = vars[v.key];
    if ((given === undefined || given === '') && !v.default) {
      warnings.push({ code: 'empty-variable', key: v.key, message: `{{${v.key}}} has no value and no default, so it prints empty` });
    }
  }
  return { geo, result, bitmap: result.bitmap, issues, warnings, blocker: geometry.printBlocker(geo, printer) };
}

/** PNG bytes of a 1-bit bitmap, pixel for pixel, optionally scaled up by a whole factor. */
export function bitmapToPng(core, bitmap, scale = 1) {
  const w = bitmap.width * scale;
  const h = bitmap.height * scale;
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(w, h);
  if (scale === 1) core.bitmap.bitmapToRGBA(bitmap, img.data);
  else {
    const d = img.data;
    for (let y = 0; y < h; y++) {
      const row = Math.floor(y / scale) * bitmap.width;
      for (let x = 0; x < w; x++) {
        const v = bitmap.data[row + Math.floor(x / scale)] ? 0 : 255;
        const i = (y * w + x) * 4;
        d[i] = v; d[i + 1] = v; d[i + 2] = v; d[i + 3] = 255;
      }
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas.toBuffer('image/png');
}

/** A whole-number factor that makes a small bitmap easier to read, or 1. */
export function readableScale(bitmap, target = 1200) {
  const long = Math.max(bitmap.width, bitmap.height);
  return long >= 700 ? 1 : Math.max(1, Math.min(8, Math.floor(target / long)));
}
