// Top bar (§6): printer picker with state dot, searchable media picker,
// template name and save, undo/redo, jobs, and Print with copies.

import { h, clear, icon, iconButton, openMenu, popover, shortcut, fmtSize, numberInput } from './dom.js';

const STATE_TEXT = {
  idle: 'Ready', printing: 'Printing', stopped: 'Stopped', offline: 'Offline', unknown: 'Not checked yet',
};

export function stateDot(state) {
  return h(`span.dot.dot-${state ?? 'unknown'}`, { 'aria-hidden': 'true' });
}

export function printerStateText(p) {
  if (!p) return '';
  if (p.state === 'offline') return 'Offline';
  if (p.state === 'stopped' && p.state_message) return `Stopped: ${p.state_message}`;
  if (p.accepting_jobs === false) return 'Not accepting jobs';
  return STATE_TEXT[p.state] ?? p.state;
}

function openMediaPicker(app, anchor) {
  const choices = app.mediaChoices();
  const current = app.currentMediaChoice();
  const named = choices.filter((c) => c.catalog).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const plain = choices.filter((c) => !c.catalog).sort((a, b) => a.width_mm - b.width_mm || a.height_mm - b.height_mm);
  const list = h('div.media-list', { role: 'listbox', id: 'media-listbox', 'aria-label': 'Label sizes' });
  const search = h('input.input.media-search', {
    type: 'search', placeholder: 'Search label stock or size', 'aria-label': 'Search label sizes', autocomplete: 'off',
    role: 'combobox', 'aria-expanded': 'true', 'aria-controls': 'media-listbox', 'aria-autocomplete': 'list',
  });
  let active = -1;
  let options = [];
  let pop;
  const choose = (c) => {
    pop.close(true);
    app.setMedia(c);
  };
  const setActive = (i) => {
    options.forEach((o, k) => o.el.classList.toggle('active', k === i));
    active = i;
    if (options[i]) {
      search.setAttribute('aria-activedescendant', options[i].el.id);
      options[i].el.scrollIntoView({ block: 'nearest' });
    } else search.removeAttribute('aria-activedescendant');
  };
  const canStar = Boolean(app.printer?.capabilities);
  const hint = h('div.media-note', 'Star the sizes you have to keep them at the top.');
  const star = (c) => {
    const on = app.isFavoriteMedia(c);
    return h('button.media-star', {
      type: 'button', 'aria-pressed': String(on), title: on ? 'Remove from your labels' : 'Keep at the top of this list',
      'aria-label': on ? `Remove ${c.name} from your labels` : `Add ${c.name} to your labels`,
      onclick: async (e) => {
        e.stopPropagation();
        const top = list.scrollTop;
        if (await app.toggleFavoriteMedia(c)) {
          fill();
          list.scrollTop = top;
        }
      },
    }, icon(on ? 'star-fill' : 'star', 14));
  };
  let shownRecent = '';
  const fill = () => {
    shownRecent = app.recentMedia().join('\n');
    const q = search.value.trim().toLowerCase().replace(/[×*]/g, 'x').replace(/\s+/g, ' ');
    const match = (c) => {
      if (!q) return true;
      const hay = `${c.name} ${c.stock ?? ''} ${c.width_mm}x${c.height_mm} ${c.width_mm} x ${c.height_mm} ${fmtSize(c.width_mm, c.height_mm).replace('×', 'x')}`.toLowerCase();
      return q.split(' ').every((word) => hay.includes(word));
    };
    clear(list);
    options = [];
    const group = (title, items) => {
      const shown = items.filter(match);
      if (!shown.length) return;
      list.append(h('div.media-group', { role: 'presentation' }, title));
      for (const c of shown) {
        const el = h('div.media-option', {
          role: 'option', id: `media-opt-${options.length}`, 'aria-selected': String(c.id === current),
          onclick: () => choose(c),
          onpointermove: () => { if (options[active]?.c !== c) setActive(options.findIndex((o) => o.c === c)); },
        },
        h('span.media-check', c.id === current ? icon('check', 14) : null),
        h('span.media-name', c.name),
        c.catalog ? h('span.media-size', fmtSize(c.width_mm, c.height_mm)) : null,
        canStar ? star(c) : null);
        options.push({ el, c });
        list.append(el);
      }
    };
    // The few sizes a person actually has come first: the ones they starred,
    // then the ones last printed on this printer.
    const isFav = (c) => app.isFavoriteMedia(c);
    const recent = app.recentMedia();
    const byRecency = (a, b) => recent.indexOf(a.id) - recent.indexOf(b.id);
    const all = [...named, ...plain];
    const favs = all.filter(isFav);
    const recents = all.filter((c) => !isFav(c) && recent.includes(c.id)).sort(byRecency);
    const rest = (c) => !isFav(c) && !recent.includes(c.id);
    group('Your labels', favs);
    group('Recently printed', recents);
    group('Label stock', named.filter(rest));
    group(named.length ? 'Other sizes' : 'Sizes', plain.filter(rest));
    hint.hidden = !canStar || favs.length > 0 || Boolean(q);
    if (!options.length) list.append(h('div.media-empty', 'No label size matches.'));
    setActive(q ? 0 : Math.max(0, options.findIndex((o) => o.c.id === current)));
  };
  search.addEventListener('input', fill);
  search.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive(Math.min(options.length - 1, active + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(Math.max(0, active - 1)); }
    else if (e.key === 'Enter') { e.preventDefault(); if (options[active]) choose(options[active].c); }
  });
  const note = app.printer?.capabilities ? null
    : h('div.media-note', app.printer ? 'The printer is offline. Showing the label stock catalog.' : 'No printer yet. Showing the label stock catalog.');
  // The list of prints arrives a moment after a print is sent: a list opened
  // in between is drawn again when its "Recently printed" group has changed.
  const onPrinted = () => { if (app.recentMedia().join('\n') !== shownRecent) fill(); };
  app.addEventListener('printedmedia', onPrinted);
  pop = popover(anchor, h('div.media-picker', search, note, hint, list), {
    className: 'media-popover', onClose: () => app.removeEventListener('printedmedia', onPrinted),
  });
  fill();
  search.focus();
}

export function mountTopbar(app) {
  const bar = document.getElementById('topbar');
  const ed = app.editor;

  const railToggle = iconButton('menu', 'Insert tools and templates', () => document.body.classList.toggle('show-rail'), { class: 'narrow-only' });
  const panelToggle = iconButton('sliders', 'Properties', () => document.body.classList.toggle('show-panel'), { class: 'narrow-only' });

  const printerBtn = h('button.btn.picker.printer-picker', {
    type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': 'false',
    onclick: () => {
      const items = app.printers.map((p) => ({
        label: p.name, sub: printerStateText(p), checked: p.id === app.printerId, onSelect: () => app.selectPrinter(p.id),
      }));
      if (items.length) items.push('separator');
      if (app.printer) items.push({ label: 'Printer settings…', icon: 'gear', onSelect: () => app.openPrinterSettings() });
      if (app.canAddPrinter) items.push({ label: 'Add a printer…', icon: 'plus', onSelect: () => app.openAddPrinter() });
      openMenu(printerBtn, items, { label: 'Printer' });
    },
  });

  const mediaBtn = h('button.btn.picker.media-picker', {
    type: 'button', 'aria-haspopup': 'listbox', 'aria-expanded': 'false', onclick: () => openMediaPicker(app, mediaBtn),
  });

  const nameInput = h('input.input.name-input', {
    type: 'text', 'aria-label': 'Template name', maxlength: '200', autocomplete: 'off', spellcheck: 'false',
    onchange: () => {
      app.rename(nameInput.value);
      nameInput.value = app.template.name;
    },
    onkeydown: (e) => { if (e.key === 'Enter') nameInput.blur(); },
  });
  const newBtn = h('button.btn.new-btn', { type: 'button', 'aria-label': 'New label', onclick: () => app.newDocument(), title: 'Start a new, empty label' }, icon('file-plus'), h('span.btn-label', 'New'));
  const saveBtn = h('button.btn.save-btn', { type: 'button', onclick: () => app.save(), title: `Save (${shortcut('S')})` }, icon('save'), h('span.btn-label', 'Save'));
  const undoBtn = iconButton('undo', `Undo (${shortcut('Z')})`, () => ed.undo());
  const redoBtn = iconButton('redo', `Redo (${shortcut('Z', { shift: true })})`, () => ed.redo());
  const jobsBtn = h('button.btn', { type: 'button', onclick: () => app.openActivity(), title: 'Print queue, jobs and history' }, icon('clock'), h('span.btn-label', 'Jobs'));
  const helpBtn = iconButton('help', 'Keyboard shortcuts', () => app.openShortcuts(), { class: 'wide-only' });

  const copies = numberInput(app.copies, (v) => app.setCopies(v), { min: 1, max: 100, step: 1, decimals: 0, label: 'Copies' });
  copies.classList.add('copies');
  const queueBtn = h('button.btn.queue-btn', { type: 'button', 'aria-label': 'Add to queue', onclick: () => app.queueCurrent(), title: 'Add this label to the print queue, to print later with others' }, icon('queue'), h('span.btn-label', 'Queue'));
  const queueCount = h('span.badge', { 'aria-hidden': 'true' });
  const queueOpen = h('button.btn.queue-open', { type: 'button', hidden: true, onclick: () => app.openActivity('queue') }, queueCount);
  const printBtn = h('button.btn.primary.print-btn', { type: 'button', onclick: () => app.print(), title: `Print (${shortcut('P')})` }, icon('print'), h('span', 'Print'));

  bar.append(
    railToggle,
    h('div.brand', { 'aria-hidden': 'true' }, h('span.brand-mark'), h('span.brand-name', 'PeelPrint')),
    h('h1.sr-only', 'PeelPrint label designer'),
    h('div.bar-group', { role: 'group', 'aria-label': 'Printer and label' }, printerBtn, mediaBtn),
    h('div.bar-group.bar-doc', { role: 'group', 'aria-label': 'Template' }, newBtn, nameInput, saveBtn, undoBtn, redoBtn),
    h('div.bar-group.bar-end', { role: 'group', 'aria-label': 'Print' }, jobsBtn, helpBtn,
      h('label.copies-label', h('span.sr-only', 'Copies'), h('span.copies-x', { 'aria-hidden': 'true' }, '×'), copies),
      h('div.queue-group', queueBtn, queueOpen),
      printBtn),
    panelToggle,
  );

  document.getElementById('scrim').addEventListener('click', () => document.body.classList.remove('show-rail', 'show-panel'));

  const renderPrinter = () => {
    const p = app.printer;
    clear(printerBtn);
    if (!p) {
      printerBtn.append(stateDot('unknown'), h('span.picker-text', h('span.picker-main', app.printersLoaded ? 'No printer' : 'Loading…')), icon('chevron', 12));
      printerBtn.setAttribute('aria-label', 'Printer: none set up');
    } else {
      printerBtn.append(stateDot(p.state), h('span.picker-text', h('span.picker-main', p.name), h('span.picker-sub', printerStateText(p))), icon('chevron', 12));
      printerBtn.setAttribute('aria-label', `Printer: ${p.name}, ${printerStateText(p)}`);
      printerBtn.title = p.error ?? p.uri;
    }
  };
  const renderMedia = () => {
    if (!app.template || !app.geo) return;
    clear(mediaBtn);
    const m = app.geo.media;
    const tm = app.template.media;
    let name = m ? m.name : null;
    if (!name) {
      const s = app.stock.find((x) => x.id === tm.stock);
      name = s ? s.label : fmtSize(tm.width_mm, tm.height_mm);
    }
    const unmatched = Boolean(app.printer?.capabilities) && !m;
    mediaBtn.classList.toggle('picker-warn', unmatched);
    mediaBtn.append(
      unmatched ? icon('warn') : h('span.media-glyph', { 'aria-hidden': 'true' }),
      h('span.picker-text', h('span.picker-main', name),
        h('span.picker-sub', unmatched ? 'Not available on this printer' : name === fmtSize(app.geo.labelW, app.geo.labelH) ? 'Label size' : fmtSize(app.geo.labelW, app.geo.labelH))),
      icon('chevron', 12));
    mediaBtn.setAttribute('aria-label', `Label: ${name}${unmatched ? ', not available on this printer' : ''}`);
  };
  const renderDoc = () => {
    if (!app.template) return;
    if (document.activeElement !== nameInput) nameInput.value = app.template.name;
    nameInput.disabled = !app.canEdit;
    const dirty = app.dirty;
    saveBtn.disabled = !app.canEdit || (!dirty && Boolean(app.doc.slug));
    saveBtn.classList.toggle('attention', dirty && app.canEdit);
    saveBtn.setAttribute('aria-label', dirty ? 'Save (unsaved changes)' : 'Save (no changes)');
    undoBtn.disabled = !ed.canUndo;
    redoBtn.disabled = !ed.canRedo;
    document.title = `${dirty && app.canEdit ? '• ' : ''}${app.template.name} · PeelPrint`;
  };
  const renderPrint = () => {
    const blocked = app.template ? app.printBlocker() : 'Loading';
    printBtn.classList.toggle('blocked', Boolean(blocked));
    printBtn.title = blocked ? `Cannot print: ${blocked}` : `Print (${shortcut('P')})`;
    copies.set(app.copies);
  };

  app.on('printers', () => { renderPrinter(); renderMedia(); renderPrint(); });
  app.on('environment', () => { renderMedia(); renderPrint(); });
  app.on('document change', renderDoc);
  app.on('copies', renderPrint);
  app.on('queue', () => {
    const n = app.queue.length;
    queueOpen.hidden = n === 0;
    queueCount.textContent = n > 999 ? '999+' : String(n);
    const text = `Print queue: ${n} label${n === 1 ? '' : 's'} waiting`;
    queueOpen.setAttribute('aria-label', text);
    queueOpen.title = text;
  });
}
