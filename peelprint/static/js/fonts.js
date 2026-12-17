// Font loading for the browser (DESIGN.md D2). This module uses `document`;
// render.js does not, which is why the two are separate.
//
// The rule: await ensureFonts(template) before every render(). It resolves
// only once every face the template draws with is loaded and usable, so a
// label is never rasterised in a fallback font.
//
// Faces are declared by static/fonts/fonts.css. If that stylesheet is not on
// the page, ensureFonts() registers the faces it needs itself through the
// FontFace API, using URLs relative to this module, so rendering never depends
// on the page's markup.

import { FONTS, resolveFace } from './model.js';

/** URL of the stylesheet with every bundled @font-face, for <link rel="stylesheet">. */
export const FONTS_CSS_URL = new URL('../fonts/fonts.css', import.meta.url).href;

/**
 * Absolute URL of a font file named in model.FONTS: bundled files are
 * relative to static/fonts/, fonts added on the server are URL paths
 * ("/api/fonts/<id>.ttf").
 */
export function fontFileUrl(file) {
  if (file.startsWith('/')) return new URL(file, globalThis.location?.href ?? import.meta.url).href;
  return new URL(`../fonts/${file}`, import.meta.url).href;
}

const FORMATS = { woff2: 'woff2', woff: 'woff', ttf: 'truetype', otf: 'opentype' };

/** The CSS format() hint for a font file name. */
export function fontFormat(file) {
  return FORMATS[/\.([a-z0-9]+)$/i.exec(file)?.[1].toLowerCase()] ?? 'woff2';
}

function cssFont(face, sizePx = 16) {
  return `${face.italic ? 'italic ' : ''}${face.weight} ${sizePx}px "${face.family}"`;
}

/**
 * The distinct bundled faces a template's text objects will be drawn with:
 * [{ family, weight, italic, file }]. Unknown families and missing weights are
 * already mapped to the face that will really be used (model.resolveFace).
 */
export function facesForTemplate(template) {
  const seen = new Map();
  for (const obj of template?.objects ?? []) {
    if (!obj || obj.type !== 'text') continue;
    const face = resolveFace(obj.font, obj.weight ?? 400, obj.italic ?? false);
    seen.set(face.file, { family: face.family, weight: face.weight, italic: face.italic, file: face.file });
  }
  return [...seen.values()];
}

/** Every bundled face, e.g. to warm the font picker. */
export function allFaces() {
  return FONTS.flatMap((f) => f.faces.map((face) => ({ family: f.family, ...face })));
}

// document.fonts.check() answers "true" when NO face matches the family at all
// (nothing would need loading), so it cannot prove a bundled font is usable.
// Look for the actual FontFace instead.
function weightMatches(declared, weight) {
  const parts = String(declared).trim().split(/\s+/).map((p) => (p === 'normal' ? 400 : p === 'bold' ? 700 : Number(p)));
  if (parts.length === 2) return weight >= parts[0] && weight <= parts[1];
  return parts[0] === weight;
}

/**
 * True when the font set holds a LOADED FontFace for exactly this bundled
 * face ({ family, weight, italic }). opts: { fontSet = document.fonts }
 */
export function isFaceLoaded(face, opts = {}) {
  const fontSet = opts.fontSet ?? document.fonts;
  for (const f of fontSet) {
    if (f.status !== 'loaded') continue;
    if (f.family.replace(/^["']|["']$/g, '') !== face.family) continue;
    if ((f.style === 'italic' || f.style.startsWith('oblique')) !== Boolean(face.italic)) continue;
    if (weightMatches(f.weight, face.weight)) return true;
  }
  return false;
}

const registered = new Map(); // file -> Promise<FontFace>

function registerFace(face, fontSet) {
  if (!registered.has(face.file)) {
    const ff = new FontFace(face.family, `url("${fontFileUrl(face.file)}") format("${fontFormat(face.file)}")`, {
      weight: String(face.weight),
      style: face.italic ? 'italic' : 'normal',
      display: 'block',
    });
    fontSet.add(ff);
    registered.set(face.file, ff.load());
  }
  return registered.get(face.file);
}

/**
 * Make sure fonts are ready for a render.
 *
 * `what` is a template, or an array of faces ({ family, weight, italic }), or
 * omitted to load every bundled face.
 * opts: { fontSet = document.fonts }
 *
 * For each face: asks the browser to load it (document.fonts.load), registers
 * it directly if no stylesheet declared it, and confirms that a loaded
 * FontFace for it now exists. Finally awaits document.fonts.ready.
 *
 * Resolves to { loaded: face[], failed: [{ ...face, error }] }. It does not
 * reject when a font fails: check `failed` and warn, because rendering would
 * silently use a fallback font for those faces.
 */
export async function ensureFonts(what, opts = {}) {
  const fontSet = opts.fontSet ?? document.fonts;
  let faces;
  if (what == null) faces = allFaces();
  else if (Array.isArray(what)) {
    faces = what.map((f) => {
      const r = resolveFace(f.family, f.weight ?? 400, f.italic ?? false);
      return { family: r.family, weight: r.weight, italic: r.italic, file: r.file };
    });
  } else faces = facesForTemplate(what);

  const loaded = [];
  const failed = [];
  await Promise.all(faces.map(async (face) => {
    const font = cssFont(face);
    try {
      await fontSet.load(font);
      if (!isFaceLoaded(face, { fontSet })) {
        // No @font-face for it on this page: register the bundled file ourselves.
        await registerFace(face, fontSet);
        await fontSet.load(font);
      }
      if (!isFaceLoaded(face, { fontSet })) throw new Error('font did not become available');
      loaded.push(face);
    } catch (error) {
      failed.push({ ...face, error });
    }
  }));
  await fontSet.ready;
  return { loaded, failed };
}

/**
 * True when every face the template uses is already loaded, so render() can
 * be called synchronously right now. opts: { fontSet = document.fonts }
 */
export function fontsReady(template, opts = {}) {
  const fontSet = opts.fontSet ?? document.fonts;
  return facesForTemplate(template).every((face) => isFaceLoaded(face, { fontSet }));
}
