// The icon picker: search the bundled icon library (DESIGN.md D11) and choose
// one. The library is a 2.7 MB file, so it is fetched the first time the
// picker opens and kept for the rest of the session.

import { h, clear, openDialog, select, toast } from './dom.js';
import { iconLibrary, searchIcons, iconName } from '../icons.js';
import { setIconLibrary } from '../render.js';

const LIBRARY_URL = '/vendor/mdi/icons.json';
const PAGE = 240;
const SVG_NS = 'http://www.w3.org/2000/svg';

let libraryPromise = null;
let loaded = null;

/** The icon library if it has been loaded, else null. */
export const loadedIconLibrary = () => loaded;

/**
 * The icon library, loaded once and handed to the renderer, which needs it
 * for icons named by a variable. A failed load is retried on the next call.
 */
export function loadIconLibrary() {
  if (!libraryPromise) {
    libraryPromise = fetch(LIBRARY_URL)
      .then((r) => {
        if (!r.ok) throw new Error(`the server answered ${r.status}`);
        return r.json();
      })
      .then((data) => {
        loaded = iconLibrary(data);
        setIconLibrary(loaded);
        return loaded;
      })
      .catch((e) => {
        libraryPromise = null;
        throw e;
      });
  }
  return libraryPromise;
}

/** An icon's outline as a small inline SVG (decorative; name it on its parent). */
export function iconSvg(path, size = 24) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('glyph');
  const p = document.createElementNS(SVG_NS, 'path');
  p.setAttribute('d', path);
  p.setAttribute('fill', 'currentColor');
  svg.append(p);
  return svg;
}

/** "mdi:alert-circle" as "alert circle"; a "{{variable}}" stays as written. */
export function iconLabel(name) {
  if (String(name ?? '').includes('{{')) return String(name);
  return String(name ?? '').replace(/^[a-z0-9]+:/, '').replace(/-/g, ' ');
}

/**
 * Ask for an icon. Resolves to { icon: "mdi:name", path } or null when the
 * dialog was closed. `current` (an icon name) is marked in the results.
 */
export async function pickIcon({ current = '', title = 'Choose an icon' } = {}) {
  const busy = toast('Loading the icons…', { kind: 'busy' });
  let library;
  try {
    library = await loadIconLibrary();
    busy.close();
  } catch (e) {
    busy.update(`The icons could not be loaded: ${e.message}`, { kind: 'error' });
    return null;
  }

  let dlg;
  let shown = PAGE;
  let tag = null;
  let timer = 0;
  const search = h('input.input.icon-search', {
    type: 'search', placeholder: 'Search, for example “warning” or “arrow left”', 'aria-label': 'Search icons', autocomplete: 'off', spellcheck: false,
  });
  const tags = library.tags.map((t, i) => [String(i), t]).sort((a, b) => a[1].localeCompare(b[1]));
  const category = select([['', 'All categories'], ...tags], '', (v) => {
    tag = v === '' ? null : Number(v);
    shown = PAGE;
    fill();
  }, { 'aria-label': 'Category', class: 'icon-category' });
  const status = h('p.icon-status', { role: 'status' });
  const grid = h('div.icon-grid');
  const more = h('button.btn.icon-more', { type: 'button', onclick: () => { shown += PAGE * 2; fill({ keepScroll: true }); } }, 'Show more');
  let results = [];

  const choose = (icon) => dlg.close({ icon: iconName(library.set, icon.name), path: icon.path });
  function fill({ keepScroll = false } = {}) {
    results = searchIcons(library, search.value, { tag });
    const top = grid.scrollTop;
    clear(grid);
    for (const icon of results.slice(0, shown)) {
      const name = iconName(library.set, icon.name);
      grid.append(h('button.icon-choice', {
        type: 'button', title: icon.name, 'aria-label': iconLabel(icon.name),
        'aria-current': name === current ? 'true' : null,
        onclick: () => choose(icon),
      }, iconSvg(icon.path, 28)));
    }
    if (results.length > shown) grid.append(more);
    if (keepScroll) grid.scrollTop = top;
    else grid.scrollTop = 0;
    const n = results.length;
    status.textContent = n === 0 ? 'No icon matches. Try another word.'
      : `${n.toLocaleString()} icon${n === 1 ? '' : 's'}${n > shown ? `, showing the first ${shown.toLocaleString()}` : ''}`;
  }
  search.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => { shown = PAGE; fill(); }, 90);
  });
  search.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    clearTimeout(timer);
    fill();
    if (results.length) choose(results[0]);
  });

  dlg = openDialog({
    title, className: 'dialog-icons',
    body: [h('div.icon-controls', search, category), status, grid],
    footer: h('span.icon-credit', `${library.title} ${library.version}, by Pictogrammers`),
    onClose: () => clearTimeout(timer),
  });
  fill();
  search.focus();
  return (await dlg.closed) ?? null;
}
