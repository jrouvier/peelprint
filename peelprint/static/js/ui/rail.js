// Left rail (§6): insert tools, the objects on the label, and the template
// browser (open, duplicate, delete, import and export JSON).

import { h, clear, icon, iconButton, openMenu, fmtSize, timeAgo } from './dom.js';
import { SYMBOLOGIES } from '../model.js';
import { iconLabel } from './icons.js';

export const TOOLS = [
  { type: 'text', label: 'Text', key: 'T' },
  { type: 'barcode', label: 'Barcode', key: 'B' },
  { type: 'qr', label: 'QR code', key: 'Q' },
  { type: 'image', label: 'Image', key: 'I' },
  { type: 'icon', label: 'Icon', key: 'C' },
  { type: 'rect', label: 'Box', key: 'R' },
  { type: 'line', label: 'Line', key: 'L' },
  { type: 'ellipse', label: 'Ellipse', key: 'E' },
];

/** A short human description of an object for lists and headings. */
export function describeObject(o) {
  const tool = TOOLS.find((t) => t.type === o.type);
  const clip = (s) => {
    const one = String(s ?? '').replace(/\s+/g, ' ').trim();
    return one.length > 28 ? `${one.slice(0, 27)}…` : one;
  };
  switch (o.type) {
    case 'text': return clip(o.text) || 'Empty text';
    case 'barcode': return `${SYMBOLOGIES[o.symbology]?.label ?? 'Barcode'} ${clip(o.data)}`;
    case 'qr': return `QR ${clip(o.data)}`;
    case 'icon': return o.icon ? `Icon ${clip(iconLabel(o.icon))}` : 'Icon';
    default: return tool ? tool.label : o.type;
  }
}

export function mountRail(app) {
  const rail = document.getElementById('rail');
  const ed = app.editor;

  const tools = h('div.tools', { role: 'toolbar', 'aria-label': 'Insert', 'aria-orientation': 'vertical' },
    TOOLS.map((t) => h('button.tool', {
      type: 'button', title: `Insert ${t.label.toLowerCase()} (${t.key})`, 'aria-keyshortcuts': t.key,
      onclick: () => {
        document.body.classList.remove('show-rail');
        app.insert(t.type);
      },
    }, icon(t.type, 18), h('span.tool-label', t.label), h('kbd', t.key))));

  const layerList = h('ul.layers', { 'aria-label': 'Objects on the label, top first' });
  const templateList = h('ul.templates', { 'aria-label': 'Saved templates' });

  rail.append(
    h('section.rail-section', h('h2', 'Insert'), tools),
    h('section.rail-section.rail-layers', h('h2', 'Objects'), layerList),
    h('section.rail-section.rail-templates',
      h('div.rail-head', h('h2', 'Templates'),
        iconButton('plus', 'New template', () => app.newDocument()),
        iconButton('upload', 'Import a template (JSON)', () => app.importTemplate())),
      templateList),
  );

  const renderTools = () => {
    for (const b of tools.querySelectorAll('button')) b.disabled = !ed.canEdit;
  };

  const renderLayers = () => {
    if (!app.template) return;
    const focusId = layerList.contains(document.activeElement) ? document.activeElement.dataset.id : null;
    clear(layerList);
    const objects = app.template.objects.slice().reverse();
    if (!objects.length) {
      layerList.append(h('li.empty', 'Nothing on the label yet. Press T to add text.'));
      return;
    }
    const flagged = new Set(app.warnings.map((w) => w.objectId));
    for (const o of objects) {
      const selected = ed.selection.has(o.id);
      layerList.append(h('li', h('button.layer', {
        type: 'button', 'aria-pressed': String(selected), dataset: { id: o.id },
        onclick: (e) => {
          if (e.shiftKey || e.metaKey || e.ctrlKey) {
            if (selected) {
              ed.selection.delete(o.id);
              ed.select([...ed.selection]);
            } else ed.select([o.id], { add: true });
          } else ed.select([o.id]);
        },
        ondblclick: () => { if (o.type === 'text') ed.startTextEdit(o.id); },
      }, icon(TOOLS.some((t) => t.type === o.type) ? o.type : 'help'),
      h('span.layer-name', describeObject(o)),
      flagged.has(o.id) ? h('span.layer-warn', { title: 'Has a warning' }, icon('warn', 13), h('span.sr-only', 'has a warning')) : null)));
    }
    if (focusId) layerList.querySelector(`[data-id="${CSS.escape(focusId)}"]`)?.focus();
  };

  const renderTemplates = () => {
    clear(templateList);
    if (!app.templates.length) {
      templateList.append(h('li.empty', 'No saved templates yet. Save this label to start your collection.'));
      return;
    }
    for (const t of app.templates) {
      const current = t.slug === app.doc.slug;
      const more = iconButton('more', `Actions for ${t.name}`, () => openMenu(more, [
        { label: 'Open', icon: 'file', onSelect: () => app.openTemplate(t.slug) },
        { label: 'Duplicate', icon: 'copy', onSelect: () => app.duplicateTemplate(t.slug) },
        { label: 'Export JSON', icon: 'download', onSelect: () => app.exportTemplate(t.slug) },
        'separator',
        { label: 'Delete…', icon: 'trash', danger: true, onSelect: () => app.deleteTemplate(t.slug) },
      ], { align: 'end' }), { 'aria-haspopup': 'menu' });
      const size = t.media && typeof t.media.width_mm === 'number' ? fmtSize(t.media.width_mm, t.media.height_mm) : '';
      templateList.append(h('li.template-row', { class: current ? 'current' : '' },
        h('button.template-open', {
          type: 'button', 'aria-current': current ? 'true' : null, title: `Open ${t.name}`,
          onclick: () => {
            document.body.classList.remove('show-rail');
            if (!current) app.openTemplate(t.slug);
          },
        }, h('span.template-name', t.name), h('span.template-meta', [size, timeAgo(t.updated)].filter(Boolean).join(', '))),
        more));
    }
  };

  app.on('document', () => { renderTools(); renderLayers(); renderTemplates(); });
  app.on('change warnings', renderLayers);
  app.on('templates', renderTemplates);
  ed.addEventListener('selection', renderLayers);
  ed.addEventListener('view', renderTools);
}
