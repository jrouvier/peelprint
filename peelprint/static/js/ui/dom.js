// Small DOM toolkit shared by the UI modules: element builder, icons, menus,
// dialogs, toasts and form controls. No framework, no inline script (CSP §8).

/**
 * h('button.btn.primary', { type: 'button', onclick }, 'Save', child, ...)
 * Attributes starting with `on` become listeners; `class`, `dataset`, `style`
 * (object) and boolean attributes are handled; null/false children are skipped.
 */
export function h(spec, attrs, ...children) {
  if (attrs != null && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) {
    children.unshift(attrs);
    attrs = null;
  }
  const [tag, ...classes] = spec.split('.');
  const el = document.createElement(tag || 'div');
  if (classes.length) el.className = classes.join(' ');
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value == null || value === false) continue;
    if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2), value);
    else if (key === 'class') el.className += ` ${value}`;
    else if (key === 'dataset') Object.assign(el.dataset, value);
    else if (key === 'style' && typeof value === 'object') Object.assign(el.style, value);
    else if (key === 'value' || key === 'checked' || key === 'disabled' || key === 'selected' || key === 'indeterminate') el[key] = value;
    else el.setAttribute(key, value === true ? '' : String(value));
  }
  append(el, children);
  return el;
}

export function append(el, children) {
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

export function clear(el) {
  el.textContent = '';
  return el;
}

// ---------------------------------------------------------------- icons ---

const P = (d, extra = '') => `<path d="${d}" ${extra}/>`;
const ICONS = {
  text: P('M3.5 4V3h9v1M8 3v10M6 13h4'),
  barcode: P('M2.5 3v10M5 3v10M7 3v7M9.5 3v10M11.5 3v7M13.5 3v10'),
  qr: P('M2.5 2.5h4v4h-4zM9.5 2.5h4v4h-4zM2.5 9.5h4v4h-4zM9.5 9.5h1.5v1.5M13.5 9.5v1.5M11 13.5H9.5M13.5 13.5H12.5v-1.5'),
  image: P('M2.5 3.5h11v9h-11zM2.5 10.5l3-3 2.5 2.5 2-2 3.5 3.5') + '<circle cx="10.5" cy="6" r="1"/>',
  icon: P('M8 2.3l1.75 3.6 3.95.55-2.85 2.75.7 3.9L8 11.2l-3.55 1.9.7-3.9L2.3 6.45l3.95-.55z'),
  rect: P('M2.5 4h11v8h-11z'),
  line: P('M3 12.5L13 3.5'),
  ellipse: '<ellipse cx="8" cy="8" rx="5.5" ry="4.5"/>',
  save: P('M3 2.5h8l2 2v9H3zM5.5 2.5v3.5h4.5V2.5M5 13.5V9.5h6v4'),
  print: P('M4.5 6V2.5h7V6M4.5 11.5h-2V6h11v5.5h-2M4.5 9.5h7v4h-7z'),
  undo: P('M5.5 3L2.5 6l3 3M2.5 6h7a3.5 3.5 0 010 7H6'),
  redo: P('M10.5 3l3 3-3 3M13.5 6h-7a3.5 3.5 0 000 7H10'),
  plus: P('M8 3v10M3 8h10'),
  star: P('M8 2.3l1.75 3.6 3.95.55-2.85 2.75.7 3.9L8 11.2l-3.55 1.9.7-3.9L2.3 6.45l3.95-.55z'),
  'star-fill': P('M8 2.3l1.75 3.6 3.95.55-2.85 2.75.7 3.9L8 11.2l-3.55 1.9.7-3.9L2.3 6.45l3.95-.55z', 'fill="currentColor"'),
  'file-plus': P('M4 2.5h5l3 3v8H4zM9 2.5v3h3M8 7.5v4M6 9.5h4'),
  minus: P('M3 8h10'),
  trash: P('M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.5 9h6l.5-9M6.8 7v4M9.2 7v4'),
  copy: P('M5.5 5.5h8v8h-8zM10.5 5.5v-3h-8v8h3'),
  download: P('M8 2.5v8M5 7.5l3 3 3-3M3 13.5h10'),
  upload: P('M8 10.5v-8M5 5.5l3-3 3 3M3 13.5h10'),
  more: '<circle cx="3.5" cy="8" r="1" fill="currentColor" stroke="none"/><circle cx="8" cy="8" r="1" fill="currentColor" stroke="none"/><circle cx="12.5" cy="8" r="1" fill="currentColor" stroke="none"/>',
  check: P('M3 8.5l3.2 3L13 4.5'),
  chevron: P('M4 6l4 4 4-4'),
  close: P('M3.5 3.5l9 9M12.5 3.5l-9 9'),
  gear: '<circle cx="8" cy="8" r="2.2"/>' + P('M8 1.8v2M8 12.2v2M1.8 8h2M12.2 8h2M3.6 3.6l1.4 1.4M11 11l1.4 1.4M3.6 12.4L5 11M11 5l1.4-1.4'),
  refresh: P('M13 8a5 5 0 11-1.5-3.6M13 2.5v3h-3'),
  search: '<circle cx="7" cy="7" r="4"/>' + P('M10 10l3.5 3.5'),
  warn: P('M8 2.5l6 10.5H2zM8 6.5v3.2M8 11.4v.2'),
  clock: '<circle cx="8" cy="8" r="5.5"/>' + P('M8 5v3.2l2.2 1.3'),
  lock: P('M4 7.5h8v6H4zM5.5 7.5v-2a2.5 2.5 0 015 0v2'),
  braces: P('M6 2.5c-1.5 0-2 .6-2 2v2c0 .9-.5 1.5-1.5 1.5C3.5 8 4 8.600 4 9.500v2c0 1.400.5 2 2 2M10 2.500c1.500 0 2 .6 2 2v2c0 .9.5 1.500 1.500 1.500-1 0-1.500.6-1.500 1.500v2c0 1.400-.5 2-2 2'),
  'align-left': P('M2.5 2.5v11M5 5h8v2.500H5zM5 9h5v2.500H5z'),
  'align-center': P('M8 2.500v11M3.500 5h9v2.500h-9zM5 9h6v2.500H5z'),
  'align-right': P('M13.500 2.500v11M3 5h8v2.500H3zM6 9h5v2.500H6z'),
  'align-top': P('M2.500 2.500h11M5 5v8h2.500V5zM9 5v5h2.500V5z'),
  'align-middle': P('M2.500 8h11M5 3.500v9h2.500v-9zM9 5v6h2.500V5z'),
  'align-bottom': P('M2.500 13.500h11M5 3v8h2.500V3zM9 6v5h2.500V6z'),
  'text-left': P('M2.500 4h11M2.500 8h7M2.500 12h9'),
  'text-center': P('M2.500 4h11M4.500 8h7M3.500 12h9'),
  'text-right': P('M2.500 4h11M6.500 8h7M4.500 12h9'),
  'to-front': P('M5.500 5.500h8v8h-8z', 'fill="currentColor" fill-opacity=".25"') + P('M2.500 10.500v-8h8'),
  'to-back': P('M2.500 2.500h8v8h-8z', 'fill="currentColor" fill-opacity=".25"') + P('M13.500 5.500v8h-8'),
  fit: P('M2.500 6V2.500H6M10 2.500h3.500V6M13.500 10v3.500H10M6 13.500H2.500V10'),
  eye: P('M1.500 8S4 3.500 8 3.500 14.500 8 14.500 8 12 12.500 8 12.500 1.500 8 1.500 8z') + '<circle cx="8" cy="8" r="2"/>',
  menu: P('M2.500 4h11M2.500 8h11M2.500 12h11'),
  sliders: P('M2.500 5h6M11.500 5h2M2.500 11h2M7.500 11h6') + '<circle cx="10" cy="5" r="1.500"/><circle cx="6" cy="11" r="1.500"/>',
  layers: P('M8 2.500l5.500 3L8 8.500l-5.500-3zM2.500 8.500L8 11.500l5.500-3M2.500 11L8 14l5.500-3'),
  'arrow-up': P('M8 13V3M3.500 7.500L8 3l4.500 4.500'),
  'arrow-down': P('M8 3v10M3.500 8.500L8 13l4.500-4.500'),
  'arrow-left': P('M13 8H3M7.500 3.500L3 8l4.500 4.500'),
  'arrow-right': P('M3 8h10M8.500 3.500L13 8l-4.500 4.500'),
  file: P('M4 2.500h5l3 3v8H4zM9 2.500v3h3'),
  rotate: P('M12.500 8a4.500 4.500 0 11-1.300-3.200M12.500 2.500v2.800H9.700'),
  queue: P('M2.500 3.500h11M2.500 7h11M2.500 10.500h5.500M11.500 8.500v5M9 11h5'),
  help: '<circle cx="8" cy="8" r="5.500"/>' + P('M6.300 6.300a1.800 1.800 0 113 1.300c-.7.6-1.300 1-1.300 1.900M8 11.400v.2'),
};

/** An inline SVG icon (16 px, stroked with currentColor, hidden from assistive tech). */
export function icon(name, size = 16) {
  const span = document.createElement('span');
  span.className = 'icon';
  span.setAttribute('aria-hidden', 'true');
  span.innerHTML = `<svg viewBox="0 0 16 16" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.300" stroke-linecap="round" stroke-linejoin="round">${ICONS[name] ?? ''}</svg>`;
  return span;
}

/** An icon-only button with an accessible name and tooltip. */
export function iconButton(name, label, onclick, attrs = {}) {
  return h('button.btn.icon-btn', { type: 'button', 'aria-label': label, title: label, onclick, ...attrs }, icon(name));
}

// ------------------------------------------------------------- popovers ---

let openPopover = null;

function placeBelow(pop, anchor, align = 'start') {
  const r = anchor.getBoundingClientRect();
  pop.style.visibility = 'hidden';
  document.body.append(pop);
  const pw = pop.offsetWidth;
  const ph = pop.offsetHeight;
  let left = align === 'end' ? r.right - pw : r.left;
  left = Math.max(8, Math.min(left, window.innerWidth - pw - 8));
  let top = r.bottom + 4;
  if (top + ph > window.innerHeight - 8) top = Math.max(8, r.top - ph - 4);
  pop.style.left = `${left}px`;
  pop.style.top = `${top}px`;
  pop.style.visibility = '';
}

/**
 * Show `content` as a popover anchored to `anchor`. Closes on Escape, on a
 * click outside, and when another popover opens. Returns { el, close }.
 */
export function popover(anchor, content, { align = 'start', className = '', onClose } = {}) {
  if (openPopover) openPopover.close();
  const el = h(`div.popover ${className}`.trim().replace(/ /g, '.'), content);
  const close = (refocus = false) => {
    if (openPopover !== handle) return;
    openPopover = null;
    el.remove();
    document.removeEventListener('pointerdown', onDown, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('resize', onResize);
    anchor.setAttribute('aria-expanded', 'false');
    if (refocus) anchor.focus();
    if (onClose) onClose();
  };
  const onDown = (e) => {
    if (!el.contains(e.target) && !anchor.contains(e.target)) close();
  };
  const onKey = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close(true);
    } else if (e.key === 'Tab' && !el.contains(e.target)) close();
  };
  const onResize = () => close();
  const handle = { el, close };
  openPopover = handle;
  placeBelow(el, anchor, align);
  anchor.setAttribute('aria-expanded', 'true');
  document.addEventListener('pointerdown', onDown, true);
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('resize', onResize);
  return handle;
}

export function closePopover() {
  if (openPopover) openPopover.close();
}

/**
 * A menu. items: [{ label, icon?, hint?, checked?, danger?, disabled?, onSelect }
 * | 'separator' | { heading }]. Arrow keys move, Enter/Space activate.
 */
export function openMenu(anchor, items, opts = {}) {
  const list = h('div.menu', { role: 'menu', 'aria-label': opts.label ?? anchor.getAttribute('aria-label') ?? 'Menu' });
  let handle;
  for (const item of items) {
    if (!item) continue;
    if (item === 'separator') {
      list.append(h('div.menu-sep', { role: 'separator' }));
      continue;
    }
    if (item.heading) {
      list.append(h('div.menu-heading', item.heading));
      continue;
    }
    const role = item.checked === undefined ? 'menuitem' : 'menuitemradio';
    list.append(h('button.menu-item', {
      type: 'button', role, tabindex: '-1', disabled: item.disabled,
      'aria-checked': item.checked === undefined ? null : String(Boolean(item.checked)),
      class: item.danger ? 'danger' : '',
      onclick: () => {
        handle.close(true);
        item.onSelect();
      },
    },
    item.checked !== undefined ? h('span.menu-check', item.checked ? icon('check', 14) : null) : (item.icon ? icon(item.icon) : null),
    h('span.menu-label', item.label, item.sub ? h('span.menu-sub', item.sub) : null),
    item.hint ? h('kbd.menu-hint', item.hint) : null));
  }
  list.addEventListener('keydown', (e) => {
    const buttons = [...list.querySelectorAll('.menu-item:not(:disabled)')];
    const i = buttons.indexOf(document.activeElement);
    let next = null;
    if (e.key === 'ArrowDown') next = buttons[(i + 1) % buttons.length];
    else if (e.key === 'ArrowUp') next = buttons[(i - 1 + buttons.length) % buttons.length];
    else if (e.key === 'Home') next = buttons[0];
    else if (e.key === 'End') next = buttons[buttons.length - 1];
    if (next) {
      e.preventDefault();
      next.focus();
    }
  });
  handle = popover(anchor, list, opts);
  const first = list.querySelector('.menu-item[aria-checked="true"]') ?? list.querySelector('.menu-item:not(:disabled)');
  if (first) first.focus();
  return handle;
}

// -------------------------------------------------------------- dialogs ---

/**
 * A modal dialog built on <dialog>, which gives focus trapping, Escape and
 * the inert background for free.
 * opts: { title, body, footer?, className?, onClose?, wide? }
 * Returns { el, body, footer, close(result) , closed: Promise<result> }.
 */
export function openDialog({ title, body, footer, className = '', onClose } = {}) {
  closePopover();
  const titleId = `dlg-${Math.random().toString(36).slice(2, 8)}`;
  const bodyEl = h('div.dialog-body', body);
  const footerEl = footer ? h('div.dialog-footer', footer) : null;
  const el = h('dialog.dialog', { 'aria-labelledby': titleId, class: className },
    h('header.dialog-head',
      h('h2', { id: titleId }, title),
      iconButton('close', 'Close', () => api.close(undefined))),
    bodyEl, footerEl);
  let resolve;
  const closed = new Promise((r) => { resolve = r; });
  let result;
  const api = {
    el, body: bodyEl, footer: footerEl, closed,
    close(value) {
      result = value;
      if (el.open) el.close();
    },
  };
  el.addEventListener('close', () => {
    if (toastRegion && el.contains(toastRegion)) document.body.append(toastRegion);
    el.remove();
    placeToasts();
    if (onClose) onClose(result);
    resolve(result);
  });
  // A click on the backdrop (the dialog element itself) closes it.
  el.addEventListener('pointerdown', (e) => {
    if (e.target === el) api.close(undefined);
  });
  document.body.append(el);
  el.showModal();
  placeToasts();
  return api;
}

/** Ask a yes/no question. Resolves true when confirmed. */
export function confirmDialog({ title, message, confirmLabel = 'OK', cancelLabel = 'Cancel', danger = false, extra = null }) {
  let dlg;
  const ok = h('button.btn', { type: 'button', class: danger ? 'danger-solid' : 'primary', onclick: () => dlg.close(true) }, confirmLabel);
  const buttons = [h('button.btn', { type: 'button', onclick: () => dlg.close(false) }, cancelLabel)];
  if (extra) buttons.push(h('button.btn', { type: 'button', onclick: () => dlg.close(extra.value) }, extra.label));
  buttons.push(ok);
  dlg = openDialog({ title, body: h('p.dialog-message', message), footer: buttons, className: 'dialog-small' });
  ok.focus();
  return dlg.closed.then((v) => v ?? false);
}

// --------------------------------------------------------------- toasts ---

let toastRegion = null;

/**
 * A modal dialog makes the rest of the page inert, so the toasts live inside
 * the topmost open dialog while there is one: they stay visible and their
 * buttons (Cancel job) stay usable.
 */
function placeToasts() {
  if (!toastRegion) return;
  const dialogs = document.querySelectorAll('dialog[open]');
  const host = dialogs.length ? dialogs[dialogs.length - 1] : document.body;
  if (toastRegion.parentNode !== host) host.append(toastRegion);
}

/**
 * Show a toast. opts: { kind: 'info'|'success'|'error'|'busy', actions:
 * [{ label, onSelect }], timeout (ms; 0 = stays), detail }.
 * Returns { update(message, opts), close() } so a toast can follow a job.
 */
export function toast(message, opts = {}) {
  if (!toastRegion) {
    toastRegion = h('div.toasts', { role: 'region', 'aria-label': 'Notifications' });
    document.body.append(toastRegion);
    placeToasts();
  }
  const el = h('div.toast');
  let timer = null;
  const handle = {
    el,
    update(msg, o = {}) {
      const kind = o.kind ?? 'info';
      el.className = `toast toast-${kind}`;
      el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
      clear(el);
      el.append(
        h('span.toast-mark', kind === 'busy' ? h('span.spinner') : icon(kind === 'error' ? 'warn' : kind === 'success' ? 'check' : 'print')),
        h('div.toast-text', h('div.toast-msg', msg), o.detail ? h('div.toast-detail', o.detail) : null),
        ...(o.actions ?? []).map((a) => h('button.btn.toast-action', { type: 'button', onclick: () => a.onSelect(handle) }, a.label)),
        iconButton('close', 'Dismiss', () => handle.close()),
      );
      clearTimeout(timer);
      const timeout = o.timeout ?? (kind === 'busy' ? 0 : kind === 'error' ? 9000 : 5000);
      if (timeout > 0) timer = setTimeout(() => handle.close(), timeout);
      return handle;
    },
    close() {
      clearTimeout(timer);
      el.remove();
    },
  };
  handle.update(message, opts);
  toastRegion.append(el);
  // Keep the stack short: the oldest finished toasts make room.
  const done = [...toastRegion.children].filter((t) => !t.classList.contains('toast-busy') && t !== el);
  while (toastRegion.children.length > 3 && done.length) done.shift().remove();
  return handle;
}

// -------------------------------------------------------- form controls ---

let fieldSeq = 0;

/** A labelled control: label above (or beside with `inline`), optional hint. */
export function field(label, control, { hint = null, inline = false, className = '' } = {}) {
  const id = control.id || `f${++fieldSeq}`;
  const group = control.getAttribute?.('role') === 'radiogroup';
  const target = group ? null : control.matches?.('input,select,textarea,button') ? control : control.querySelector?.('input,select,textarea');
  if (target && !target.id) target.id = id;
  const lab = target
    ? h('label.field-label', { for: target.id }, label)
    : h('span.field-label', { id: `${id}-l` }, label);
  if (!target) {
    control.setAttribute('aria-labelledby', `${id}-l`);
    control.removeAttribute('aria-label');
  }
  return h(`div.field${inline ? '.field-inline' : ''}`, { class: className }, lab, control, hint ? h('div.field-hint', hint) : null);
}

/** <select> from [value, label] pairs (or plain strings). */
export function select(options, value, onchange, attrs = {}) {
  const el = h('select.input', { onchange: () => onchange(el.value), ...attrs },
    options.map((o) => {
      const [v, label] = Array.isArray(o) ? o : [o, o];
      return h('option', { value: String(v), selected: String(v) === String(value) }, label);
    }));
  return el;
}

/**
 * Number input in a fixed unit. Commits on change (Enter or blur) and on the
 * arrow keys; rejects non-numbers by restoring the last good value.
 * opts: { min, max, step = 0.1, decimals = 2, unit, label }
 */
export function numberInput(value, onchange, opts = {}) {
  const { min = -Infinity, max = Infinity, step = 0.1, decimals = 2, unit = '' } = opts;
  const fmt = (v) => (Number.isFinite(v) ? String(Math.round(v * 10 ** decimals) / 10 ** decimals) : '');
  const input = h('input.input.num', {
    type: 'text', inputmode: 'decimal', autocomplete: 'off', spellcheck: 'false', value: fmt(value),
    'aria-label': opts.label,
  });
  let last = value;
  const commit = (v) => {
    const n = Math.min(max, Math.max(min, v));
    if (!Number.isFinite(n)) {
      input.value = fmt(last);
      return;
    }
    input.value = fmt(n);
    if (n !== last) {
      last = n;
      onchange(n);
    }
  };
  input.addEventListener('change', () => commit(parseFloat(input.value.replace(',', '.'))));
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    const cur = parseFloat(input.value.replace(',', '.'));
    const d = (e.key === 'ArrowUp' ? 1 : -1) * step * (e.shiftKey ? 10 : 1);
    commit(Math.round(((Number.isFinite(cur) ? cur : last) + d) * 1000) / 1000);
  });
  input.addEventListener('focus', () => input.select());
  const wrap = h('span.num-wrap', input, unit ? h('span.num-unit', { 'aria-hidden': 'true' }, unit) : null);
  wrap.set = (v) => {
    last = v;
    if (document.activeElement !== input) input.value = fmt(v);
  };
  wrap.input = input;
  return wrap;
}

/** Checkbox with its label. */
export function checkbox(label, checked, onchange, attrs = {}) {
  const input = h('input', { type: 'checkbox', checked, onchange: () => onchange(input.checked), ...attrs });
  return h('label.check', input, h('span', label));
}

/**
 * Segmented choice (radio group). options: [{ value, label, icon? }].
 */
export function segmented(options, value, onchange, { label } = {}) {
  const name = `seg${++fieldSeq}`;
  const el = h('div.segmented', { role: 'radiogroup', 'aria-label': label });
  for (const o of options) {
    const input = h('input', {
      type: 'radio', name, value: String(o.value), checked: String(o.value) === String(value),
      onchange: () => onchange(o.value),
    });
    el.append(h('label.seg', { title: o.icon ? o.label : null }, input,
      o.icon ? [icon(o.icon), h('span.sr-only', o.label)] : h('span', o.label)));
  }
  return el;
}

/** Pick a file; resolves to a File or null. */
export function pickFile(accept) {
  return new Promise((resolve) => {
    const input = h('input', { type: 'file', accept, style: { display: 'none' } });
    input.addEventListener('change', () => {
      resolve(input.files[0] ?? null);
      input.remove();
    });
    input.addEventListener('cancel', () => {
      resolve(null);
      input.remove();
    });
    document.body.append(input);
    input.click();
  });
}

/** Offer `text` as a file download. */
export function downloadText(filename, text, type = 'application/json') {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = h('a', { href: url, download: filename, style: { display: 'none' } });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
/** 'Ctrl+S' or '⌘S' for the current platform. */
export function shortcut(key, { shift = false } = {}) {
  return isMac ? `${shift ? '⇧' : ''}⌘${key}` : `Ctrl+${shift ? 'Shift+' : ''}${key}`;
}

/** mm with at most two decimals, trailing zeros dropped. */
export { fmtMm, fmtSize } from '../geometry.js';

/** "3 min ago" style relative time for an ISO timestamp. */
export function timeAgo(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
