// Icons (DESIGN.md D11): an `icon` object carries the outline of its picture
// as SVG path data on a 24 x 24 grid, so a template is complete on its own.
// This module reads that path data and plays it into a 2D canvas context.
//
// Pure module: no DOM, no network. The path grammar is parsed here rather
// than handed to Path2D, so the same code draws in a browser and on the MCP
// server's canvas, and a path is checked the same way everywhere.

/** Icons are drawn on a square grid this many units wide and high. */
export const ICON_GRID = 24;
/** Longest path data an icon object may hold (the longest bundled icon is under 3,000). */
export const MAX_ICON_PATH = 20000;
/** Below this many device pixels a 2-unit stroke is under 1.5 pixels wide. */
export const MIN_ICON_PX = 18;

const ARGS = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7, Z: 0 };
const isDigit = (c) => c >= 48 && c <= 57;
const isSpace = (c) => c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 44;

// One elliptical arc as cubic Béziers (SVG 1.1 appendix F.6), appended to `ops`.
function arc(ops, x0, y0, rxIn, ryIn, rotation, large, sweep, x, y) {
  let rx = Math.abs(rxIn);
  let ry = Math.abs(ryIn);
  if (rx === 0 || ry === 0) {
    ops.push(['L', x, y]);
    return;
  }
  const phi = (rotation * Math.PI) / 180;
  const cos = Math.cos(phi);
  const sin = Math.sin(phi);
  const dx = (x0 - x) / 2;
  const dy = (y0 - y) / 2;
  const x1 = cos * dx + sin * dy;
  const y1 = -sin * dx + cos * dy;
  const lambda = (x1 * x1) / (rx * rx) + (y1 * y1) / (ry * ry);
  if (lambda > 1) {
    rx *= Math.sqrt(lambda);
    ry *= Math.sqrt(lambda);
  }
  const num = rx * rx * ry * ry - rx * rx * y1 * y1 - ry * ry * x1 * x1;
  const den = rx * rx * y1 * y1 + ry * ry * x1 * x1;
  const k = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, num / den));
  const cx1 = (k * rx * y1) / ry;
  const cy1 = (-k * ry * x1) / rx;
  const cx = cos * cx1 - sin * cy1 + (x0 + x) / 2;
  const cy = sin * cx1 + cos * cy1 + (y0 + y) / 2;
  const start = Math.atan2((y1 - cy1) / ry, (x1 - cx1) / rx);
  let delta = Math.atan2((-y1 - cy1) / ry, (-x1 - cx1) / rx) - start;
  if (sweep && delta < 0) delta += Math.PI * 2;
  else if (!sweep && delta > 0) delta -= Math.PI * 2;
  const pieces = Math.max(1, Math.ceil(Math.abs(delta) / (Math.PI / 2) - 1e-9));
  const step = delta / pieces;
  const t = (4 / 3) * Math.tan(step / 4);
  const point = (a) => {
    const ex = rx * Math.cos(a);
    const ey = ry * Math.sin(a);
    return [cos * ex - sin * ey + cx, sin * ex + cos * ey + cy, -cos * rx * Math.sin(a) - sin * ry * Math.cos(a), -sin * rx * Math.sin(a) + cos * ry * Math.cos(a)];
  };
  let [px, py, pdx, pdy] = point(start);
  for (let i = 1; i <= pieces; i++) {
    const [qx, qy, qdx, qdy] = point(start + step * i);
    // The last piece ends exactly on the given end point, so nothing drifts.
    const ex = i === pieces ? x : qx;
    const ey = i === pieces ? y : qy;
    ops.push(['C', px + t * pdx, py + t * pdy, qx - t * qdx, qy - t * qdy, ex, ey]);
    [px, py, pdx, pdy] = [qx, qy, qdx, qdy];
  }
}

/**
 * Parse SVG path data into absolute drawing steps:
 *   ['M', x, y]  ['L', x, y]  ['C', x1, y1, x2, y2, x, y]  ['Q', x1, y1, x, y]  ['Z']
 * H, V, S, T, arcs and relative commands are converted. Throws an Error that
 * says what is wrong when the text is not path data.
 */
export function parsePath(d) {
  if (typeof d !== 'string') throw new Error('the path must be a string');
  if (d.length > MAX_ICON_PATH) throw new Error(`the path is longer than ${MAX_ICON_PATH} characters`);
  const ops = [];
  let i = 0;
  const n = d.length;
  const skip = () => { while (i < n && isSpace(d.charCodeAt(i))) i++; };
  const bad = (what) => new Error(`${what} at character ${i + 1} of the path`);
  const number = () => {
    skip();
    const from = i;
    let c = d.charCodeAt(i);
    if (c === 43 || c === 45) c = d.charCodeAt(++i);
    let digits = 0;
    while (isDigit(c)) { c = d.charCodeAt(++i); digits++; }
    if (c === 46) {
      c = d.charCodeAt(++i);
      while (isDigit(c)) { c = d.charCodeAt(++i); digits++; }
    }
    if (digits === 0) {
      i = from;
      throw bad('a number is missing');
    }
    if (c === 101 || c === 69) {
      const mark = i;
      c = d.charCodeAt(++i);
      if (c === 43 || c === 45) c = d.charCodeAt(++i);
      if (isDigit(c)) while (isDigit(d.charCodeAt(i))) i++;
      else i = mark;
    }
    const value = Number(d.slice(from, i));
    if (!Number.isFinite(value)) {
      i = from;
      throw bad('a number is out of range');
    }
    return value;
  };
  // Arc flags are single digits and may be written without separators.
  const flag = () => {
    skip();
    const c = d.charCodeAt(i);
    if (c !== 48 && c !== 49) throw bad('an arc flag must be 0 or 1');
    i++;
    return c === 49;
  };
  const more = () => {
    skip();
    if (i >= n) return false;
    const c = d.charCodeAt(i);
    return isDigit(c) || c === 43 || c === 45 || c === 46;
  };

  let x = 0; let y = 0; // current point
  let sx = 0; let sy = 0; // start of the subpath
  let cx = 0; let cy = 0; // last control point, for S and T
  let prev = '';
  skip();
  while (i < n) {
    const ch = d[i];
    const cmd = ch.toUpperCase();
    if (!(cmd in ARGS) || !/[A-Za-z]/.test(ch)) throw bad(`"${ch}" is not a path command`);
    if (ops.length === 0 && cmd !== 'M') throw bad('the path must start with M');
    const rel = ch !== cmd;
    i++;
    if (cmd === 'Z') {
      ops.push(['Z']);
      x = sx; y = sy;
      prev = 'Z';
      skip();
      continue;
    }
    let first = true;
    do {
      const ox = rel ? x : 0;
      const oy = rel ? y : 0;
      switch (cmd) {
        case 'M': {
          x = number() + ox; y = number() + oy;
          // Further pairs after a moveto are linetos.
          if (first) { ops.push(['M', x, y]); sx = x; sy = y; } else ops.push(['L', x, y]);
          break;
        }
        case 'L': x = number() + ox; y = number() + oy; ops.push(['L', x, y]); break;
        case 'H': x = number() + ox; ops.push(['L', x, y]); break;
        case 'V': y = number() + oy; ops.push(['L', x, y]); break;
        case 'C': {
          const x1 = number() + ox; const y1 = number() + oy;
          cx = number() + ox; cy = number() + oy;
          x = number() + ox; y = number() + oy;
          ops.push(['C', x1, y1, cx, cy, x, y]);
          break;
        }
        case 'S': {
          const x1 = prev === 'C' ? 2 * x - cx : x;
          const y1 = prev === 'C' ? 2 * y - cy : y;
          cx = number() + ox; cy = number() + oy;
          x = number() + ox; y = number() + oy;
          ops.push(['C', x1, y1, cx, cy, x, y]);
          break;
        }
        case 'Q': {
          cx = number() + ox; cy = number() + oy;
          x = number() + ox; y = number() + oy;
          ops.push(['Q', cx, cy, x, y]);
          break;
        }
        case 'T': {
          cx = prev === 'Q' ? 2 * x - cx : x;
          cy = prev === 'Q' ? 2 * y - cy : y;
          x = number() + ox; y = number() + oy;
          ops.push(['Q', cx, cy, x, y]);
          break;
        }
        default: { // A
          const rx = number(); const ry = number(); const rot = number();
          const large = flag(); const sweep = flag();
          const ex = number() + ox; const ey = number() + oy;
          arc(ops, x, y, rx, ry, rot, large, sweep, ex, ey);
          x = ex; y = ey;
        }
      }
      prev = cmd === 'S' ? 'C' : cmd === 'T' ? 'Q' : cmd;
      first = false;
    } while (more());
    skip();
  }
  if (ops.length === 0) throw new Error('the path is empty');
  return ops;
}

/** What is wrong with `d` as icon path data, or null when it can be drawn. */
export function pathProblem(d) {
  try {
    parsePath(d);
    return null;
  } catch (e) {
    return e.message;
  }
}

const parsed = new Map();

/** parsePath() with a small cache: a label draws the same few icons over and over. */
export function iconSteps(d) {
  let ops = parsed.get(d);
  if (!ops) {
    ops = parsePath(d);
    if (parsed.size >= 256) parsed.delete(parsed.keys().next().value);
    parsed.set(d, ops);
  }
  return ops;
}

/**
 * Add the steps to the context's current path, scaled by `scale` and moved by
 * (dx, dy). The caller calls beginPath() before and fill() after.
 */
export function tracePath(ctx, ops, scale = 1, dx = 0, dy = 0) {
  const X = (v) => v * scale + dx;
  const Y = (v) => v * scale + dy;
  for (const op of ops) {
    switch (op[0]) {
      case 'M': ctx.moveTo(X(op[1]), Y(op[2])); break;
      case 'L': ctx.lineTo(X(op[1]), Y(op[2])); break;
      case 'C': ctx.bezierCurveTo(X(op[1]), Y(op[2]), X(op[3]), Y(op[4]), X(op[5]), Y(op[6])); break;
      case 'Q': ctx.quadraticCurveTo(X(op[1]), Y(op[2]), X(op[3]), Y(op[4])); break;
      default: ctx.closePath();
    }
  }
}

// ------------------------------------------------------------- library ---

/**
 * True when an icon object's picture is chosen at print time: its `icon`
 * holds a `{{variable}}`, which is filled in and looked up in the library.
 * Such an object needs no `path`. (No icon name contains "{{".)
 */
export function isVariableIcon(obj) {
  return Boolean(obj) && obj.type === 'icon' && typeof obj.icon === 'string' && obj.icon.includes('{{');
}

/** True when some icon object of the template is chosen at print time. */
export function hasVariableIcons(template) {
  return Array.isArray(template?.objects) && template.objects.some(isVariableIcon);
}

/** The `icon` name of a library entry: "mdi:alert". */
export const iconName = (set, name) => `${set}:${name}`;

/**
 * Index a library file (vendor/mdi/icons.json): { set, name, version, tags,
 * icons: [[name, path, aliases, tagIndexes]] }.
 * Returns { set, title, version, tags, icons: [{ name, path, aliases, tags }],
 * get(name) } where get() takes "alert", "mdi:alert" or "Alert".
 */
export function iconLibrary(data) {
  const set = String(data.set);
  const icons = data.icons.map(([name, path, aliases, tags]) => ({ name, path, aliases: aliases || '', tags: tags || [] }));
  const byName = new Map(icons.map((i) => [i.name, i]));
  const prefix = `${set}:`;
  return {
    set, title: String(data.name ?? set), version: String(data.version ?? ''), tags: data.tags ?? [], icons,
    // Forgiving about how a person types it: "Alert Circle", "alert_circle"
    // and "mdi:alert-circle" are the same icon.
    get(name) {
      const key = String(name ?? '').trim().toLowerCase().replace(/[\s_]+/g, '-');
      return byName.get(key.startsWith(prefix) ? key.slice(prefix.length) : key) ?? null;
    },
  };
}

/**
 * Icons matching `query` (every word must occur in the name, an alias or a
 * tag), best first: an exact name, then names that start with the query, then
 * names that contain it, then the rest. `tag` (an index into library.tags)
 * narrows the search. An empty query lists everything.
 */
export function searchIcons(library, query = '', { tag = null, limit = Infinity } = {}) {
  const words = String(query).toLowerCase().replace(/^[a-z0-9]+:/, '').split(/[^a-z0-9]+/).filter(Boolean);
  const joined = words.join('-');
  const out = [];
  for (const icon of library.icons) {
    if (tag !== null && !icon.tags.includes(tag)) continue;
    let rank = 0;
    if (words.length) {
      const name = icon.name;
      let hay = null;
      let ok = true;
      for (const w of words) {
        if (name.includes(w)) continue;
        hay ??= `${icon.aliases} ${icon.tags.map((t) => library.tags[t]).join(' ')}`.toLowerCase();
        if (!hay.includes(w)) { ok = false; break; }
      }
      if (!ok) continue;
      rank = name === joined ? 0 : name.startsWith(joined) ? 1 : name.includes(joined) ? 2 : words.every((w) => name.includes(w)) ? 3 : 4;
    }
    out.push({ icon, rank });
  }
  out.sort((a, b) => a.rank - b.rank || a.icon.name.length - b.icon.name.length || (a.icon.name < b.icon.name ? -1 : 1));
  return out.slice(0, limit).map((o) => o.icon);
}

/**
 * Fill in the `path` of every icon object that names an icon of `library` but
 * has no path of its own. Returns { template, unknown } where `template` is a
 * copy (or the same object when nothing changed) and `unknown` lists the
 * names that are not in the library. A path that is already there is kept.
 */
export function fillIconPaths(template, library) {
  const unknown = [];
  if (!template || !Array.isArray(template.objects)) return { template, unknown };
  let changed = false;
  const objects = template.objects.map((o) => {
    if (!o || o.type !== 'icon' || isVariableIcon(o) || (typeof o.path === 'string' && o.path !== '')) return o;
    const found = typeof o.icon === 'string' ? library.get(o.icon) : null;
    if (!found) {
      unknown.push(String(o.icon ?? ''));
      return o;
    }
    changed = true;
    return { ...o, icon: iconName(library.set, found.name), path: found.path };
  });
  return { template: changed ? { ...template, objects } : template, unknown };
}
