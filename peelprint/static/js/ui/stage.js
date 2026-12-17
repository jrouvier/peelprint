// The canvas area around the editor: notices above the label (read-only,
// media problems), the status bar with the Exact preview toggle and zoom
// controls, and the first-run setup card.

import { h, clear, icon, iconButton, fmtMm, fmtSize, shortcut } from './dom.js';
import { buildSetupCard } from './printer.js';

export function mountStage(app) {
  const ed = app.editor;
  const banners = document.getElementById('banners');
  const status = document.getElementById('statusbar');
  const setup = document.getElementById('setup');
  const summary = document.getElementById('canvas-summary');

  // -- notices -----------------------------------------------------------
  const renderBanners = () => {
    if (!app.template) return;
    clear(banners);
    const v = app.doc.validation;
    if (app.doc.readOnly && v) {
      const reasons = [...v.errors, ...v.warnings.filter((w) => ['newer-version', 'unknown-key', 'unknown-object-type'].includes(w.code) || !v.ok)];
      const newer = v.warnings.some((w) => w.code === 'newer-version');
      const lead = !v.ok ? 'This template has errors, so it is open read-only.'
        : newer ? 'This template was saved by a newer PeelPrint. It is open read-only so nothing is lost.'
          : 'This template contains data this version of PeelPrint does not understand. It is open read-only so nothing is lost.';
      banners.append(h('div.banner.banner-lock', { role: 'alert' },
        icon('lock'),
        h('div.banner-text',
          h('strong', 'Read-only. '), lead, ' You can still preview and print it.',
          reasons.length ? h('details', h('summary', `${reasons.length} detail${reasons.length === 1 ? '' : 's'}`),
            h('ul', reasons.slice(0, 30).map((r) => h('li', r.message)))) : null)));
    }
    if (app.queueEdit) {
      banners.append(h('div.banner.banner-queue', { role: 'status' }, icon('queue'),
        h('div.banner-text', h('strong', 'Editing a queued label. '), 'Change the design or its values, then put it back in the queue. Until then the queue keeps it as it was.'),
        h('div.banner-actions',
          h('button.btn.small', { type: 'button', onclick: () => app.stopQueueEdit() }, 'Stop editing'),
          h('button.btn.small.primary', { type: 'button', onclick: () => app.queueCurrent() }, 'Update in queue…'))));
    }
    const geo = app.geo;
    if (geo?.problem && app.printer) {
      banners.append(h('div.banner.banner-warn', { role: 'status' }, icon('warn'), h('div.banner-text', geo.problem)));
    } else if (app.printer?.resolved?.format_error) {
      banners.append(h('div.banner.banner-warn', { role: 'status' }, icon('warn'), h('div.banner-text', app.printer.resolved.format_error)));
    }
    if (ed.exact) {
      banners.append(h('div.banner.banner-exact', { role: 'status' }, icon('eye'),
        h('div.banner-text', h('strong', 'Exact preview. '), `Every dot the printer will burn, at ${geo.dpi} dpi, with the values last used for printing. Editing is paused.`),
        h('button.btn.small', { type: 'button', onclick: () => ed.setExact(false) }, 'Back to editing')));
    }
  };

  // -- status bar ---------------------------------------------------------
  const facts = h('span.status-facts');
  const cursor = h('span.status-cursor', { 'aria-hidden': 'true' });
  const exact = h('input', { type: 'checkbox', role: 'switch', onchange: () => ed.setExact(exact.checked) });
  const zoomLabel = h('button.btn.zoom-level', { type: 'button', title: `Zoom to fit (${shortcut('0')})`, onclick: () => ed.zoomToFit() });
  status.append(
    facts, cursor, h('span.status-gap'),
    h('label.switch', { title: 'Show the true 1-bit bitmap the printer receives' }, exact, h('span.switch-track', { 'aria-hidden': 'true' }), h('span', 'Exact preview')),
    h('div.zoom', { role: 'group', 'aria-label': 'Zoom' },
      iconButton('minus', 'Zoom out', () => ed.zoomBy(0.8)),
      zoomLabel,
      iconButton('plus', 'Zoom in', () => ed.zoomBy(1.25)),
      iconButton('fit', 'Zoom to fit', () => ed.zoomToFit())),
  );

  const renderStatus = () => {
    if (!app.geo) return;
    const g = app.geo;
    const r = ed.lastRender;
    facts.textContent = app.printer?.capabilities
      ? `${fmtSize(g.labelW, g.labelH)} at ${g.dpi} dpi${r?.widthPx ? ` = ${r.widthPx} × ${r.heightPx} dots` : ''}`
      : fmtSize(g.labelW, g.labelH);
    zoomLabel.textContent = `${ed.zoomPercent}%`;
    zoomLabel.setAttribute('aria-label', `Zoom ${ed.zoomPercent} percent. Zoom to fit`);
    exact.checked = ed.exact;
    document.body.classList.toggle('exact', ed.exact);
  };
  const renderCursor = () => {
    const c = ed.cursorMm;
    cursor.textContent = c ? `x ${c.x.toFixed(1)}  y ${c.y.toFixed(1)}` : '';
  };

  // A text alternative for the canvas, for screen readers.
  const renderSummary = () => {
    if (!app.template || !app.geo) return;
    const n = app.template.objects.length;
    const sel = ed.selected();
    summary.textContent = `Label ${app.template.name}, ${fmtSize(app.geo.labelW, app.geo.labelH)}, ${n} object${n === 1 ? '' : 's'}. `
      + (sel.length === 1 && typeof sel[0].x === 'number' ? `Selected: ${sel[0].type} at ${fmtMm(sel[0].x)}, ${fmtMm(sel[0].y)} mm.` : sel.length ? `${sel.length} objects selected.` : 'Nothing selected.');
  };

  // -- first run ------------------------------------------------------------
  let setupShown = false;
  const renderSetup = () => {
    const show = app.printersLoaded && app.printers.length === 0 && !app.setupDismissed;
    if (show === setupShown) return;
    setupShown = show;
    clear(setup);
    setup.hidden = !show;
    if (show) setup.append(buildSetupCard(app));
  };

  app.on('document environment printers', () => { renderBanners(); renderStatus(); renderSetup(); });
  app.on('warnings', renderStatus);
  app.on('change', renderSummary);
  let wasExact = false;
  ed.addEventListener('view', () => {
    if (ed.exact !== wasExact) {
      wasExact = ed.exact;
      renderBanners();
    }
    renderStatus();
  });
  ed.addEventListener('cursor', renderCursor);
  ed.addEventListener('selection', renderSummary);
}
