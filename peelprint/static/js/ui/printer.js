// Printers: the first-run setup card, adding a printer by IPP URI, the
// calibration print with its four-way arrow picker (D6), per-printer settings
// (feed_rotation, format, default media, lead-in page, driver options) and the
// pixel-exactness test pattern (D5).

import { api } from '../api.js';
import {
  h, clear, icon, iconButton, field, select, segmented, checkbox, openDialog, confirmDialog, toast, shortcut, isMac,
} from './dom.js';
import { stateDot, printerStateText } from './topbar.js';

const CONFIG_SAMPLE = `[[printer]]
id = "dymo"
name = "DYMO LabelWriter 450"
uri = "ipp://localhost:631/printers/DYMO_LW450T"`;

// ------------------------------------------------------------- adding ---

function addPrinterForm(app, { onAdded, compact = false }) {
  const uri = h('input.input.mono', {
    type: 'text', placeholder: 'ipp://cups-host:631/printers/QUEUE', autocomplete: 'off', spellcheck: 'false',
    autocapitalize: 'off', required: true, inputmode: 'url',
  });
  const name = h('input.input', { type: 'text', placeholder: 'For example: Kitchen DYMO', autocomplete: 'off', maxlength: '120' });
  const error = h('p.form-error', { role: 'alert', hidden: true });
  const submit = h('button.btn.primary', { type: 'submit' }, 'Add printer');
  const form = h('form.add-printer', {
    novalidate: true,
    onsubmit: async (e) => {
      e.preventDefault();
      error.hidden = true;
      const value = uri.value.trim();
      if (!/^(ipps?|https?):\/\/\S+$/i.test(value)) {
        error.textContent = 'Enter the printer’s address, starting with ipp:// or ipps://.';
        error.hidden = false;
        uri.focus();
        return;
      }
      submit.disabled = true;
      submit.textContent = 'Contacting the printer…';
      try {
        const body = { uri: value };
        if (name.value.trim()) body.name = name.value.trim();
        const printer = await api.addPrinter(body);
        app.patchPrinter(printer);
        app.selectPrinter(printer.id);
        onAdded(printer);
      } catch (err) {
        // The server's own words, unchanged. When it refuses to take printers
        // from the browser at all, say where they are set up instead.
        clear(error);
        error.append(err.message);
        if (err.status === 403) {
          if (!/config\.toml/.test(err.message)) error.append(h('span.form-error-more', ' Printers for this PeelPrint are set up in its config.toml on the server, as a [[printer]] entry, not from the browser.'));
          submit.hidden = true;
        }
        error.hidden = false;
      } finally {
        submit.disabled = false;
        submit.textContent = 'Add printer';
      }
    },
  },
  field('Printer address (IPP URI)', uri, { hint: compact ? null : 'A CUPS queue looks like ipp://host:631/printers/NAME. An IPP Everywhere printer is usually ipp://host/ipp/print.' }),
  field('Name (optional)', name),
  error,
  h('div.form-actions', submit));
  form.uri = uri;
  return form;
}

function afterAdd(app, printer) {
  if (printer.error || !printer.capabilities) {
    toast(`${printer.name} was added but is not answering.`, { kind: 'error', detail: printer.error });
    return;
  }
  toast(`${printer.name} added`, { kind: 'success', timeout: 3000 });
  if (!app.dirty && !app.doc.slug) app.setDocument(app.blankTemplate(), { pristine: true });
  openCalibration(app, printer.id, { firstRun: true });
}

export function openAddPrinter(app) {
  const dlg = openDialog({ title: 'Add a printer', className: 'dialog-medium' });
  const form = addPrinterForm(app, {
    onAdded: (printer) => {
      dlg.close();
      afterAdd(app, printer);
    },
  });
  dlg.body.append(form);
  form.uri.focus();
}

/** The first-run card (§6): add a printer here, or learn how config.toml does it. */
export function buildSetupCard(app) {
  const form = addPrinterForm(app, { onAdded: (printer) => afterAdd(app, printer), compact: true });
  return h('div.setup-card', { role: 'region', 'aria-labelledby': 'setup-title' },
    h('h2', { id: 'setup-title' }, 'Connect your label printer'),
    h('p', 'PeelPrint prints through CUPS or straight to an IPP printer. Give it the printer’s address and it reads the label sizes and resolution from the printer itself.'),
    form,
    h('details.setup-alt',
      h('summary', 'Or set it up in config.toml'),
      h('p', 'Add the printer to the server’s config.toml and restart PeelPrint. To list the queues on a CUPS server as ready-made entries, run ', h('code', 'peelprint discover cups-host'), '.'),
      h('pre', { tabindex: '0', 'aria-label': 'Example config.toml' }, h('code', CONFIG_SAMPLE))),
    h('p.setup-skip', h('button.btn.link', { type: 'button', onclick: () => app.dismissSetup() }, 'Design without a printer for now')));
}

// --------------------------------------------------------- calibration ---

function mediaSelect(printer, value, onchange, extra = []) {
  const media = printer.capabilities?.media ?? [];
  const named = media.filter((m) => m.stock);
  const other = media.filter((m) => !m.stock);
  return select([...extra, ...named.map((m) => [m.keyword, m.name]), ...other.map((m) => [m.keyword, m.name])], value ?? '', onchange);
}

/**
 * The calibration flow (D6): print the arrow label, then ask which way the
 * arrow points with the label held the way it will be read.
 */
export function openCalibration(app, printerId, { firstRun = false } = {}) {
  const printer = app.printers.find((p) => p.id === printerId);
  if (!printer) return;
  const dlg = openDialog({ title: `Calibrate ${printer.name}`, className: 'dialog-medium' });
  let media = printer.resolved?.media ?? null;
  let mapping = { up: 0, left: 90, down: 180, right: 270 };
  const status = h('p.calib-status', { role: 'status' });

  const answer = async (direction) => {
    try {
      await api.putSettings(printer.id, { feed_rotation: mapping[direction] });
      await app.loadPrinters();
      dlg.close();
      toast(`Feed direction saved for ${printer.name}`, { kind: 'success', detail: `Labels are turned ${mapping[direction]}° before printing.` });
    } catch (e) {
      status.textContent = `Not saved: ${e.message}`;
    }
  };
  const arrowButton = (direction, label) => h(`button.btn.arrow-choice.arrow-${direction}`, {
    type: 'button', 'aria-label': `The arrow points ${label}`, onclick: () => answer(direction),
  }, icon(`arrow-${direction}`, 28), h('span', label));
  const picker = h('fieldset.arrow-picker', { disabled: true },
    h('legend', 'Which way does the arrow point?'),
    h('p.field-hint', 'Hold the printed label the way you will read your labels (for most rolls: wider than tall).'),
    h('div.arrow-grid',
      arrowButton('up', 'Up'), arrowButton('left', 'Left'),
      h('div.arrow-label', { 'aria-hidden': 'true' }, h('span')),
      arrowButton('right', 'Right'), arrowButton('down', 'Down')));

  const printBtn = h('button.btn.primary', {
    type: 'button',
    onclick: async () => {
      printBtn.disabled = true;
      status.textContent = 'Sending the calibration label…';
      try {
        const res = await app.calibrate(printer, media ? { pattern: 'arrow', media } : { pattern: 'arrow' });
        if (res.arrow_to_feed_rotation) mapping = res.arrow_to_feed_rotation;
        status.textContent = `Calibration label sent (job ${res.job_id}). When it is out, answer below.`;
        picker.disabled = false;
        picker.querySelector('button').focus();
        app.emit('printed');
      } catch (e) {
        status.textContent = `The calibration label was not printed: ${e.message}`;
      } finally {
        printBtn.disabled = false;
      }
    },
  }, icon('print'), 'Print calibration label');

  dlg.body.append(
    h('p', firstRun ? 'One more step: label printers feed in different directions, so PeelPrint needs to see which way your printer turns a label. ' : '',
      'This prints one label with a large arrow on it.'),
    field('Label in the printer', mediaSelect(printer, media, (v) => { media = v; })),
    h('div.form-actions.form-actions-start', printBtn,
      h('button.btn.link', { type: 'button', onclick: () => { picker.disabled = false; picker.querySelector('button').focus(); } }, 'I already have one')),
    status, picker);
  dlg.footer?.remove();
  dlg.el.append(h('div.dialog-footer', h('button.btn', { type: 'button', onclick: () => dlg.close() }, firstRun ? 'Skip for now' : 'Close')));
  printBtn.focus();
}

// ------------------------------------------------------------ settings ---

function parseOptionValue(text) {
  const t = text.trim();
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (/^-?\d{1,9}$/.test(t)) return Number(t);
  return t;
}

export function openPrinterSettings(app, printerId) {
  if (!app.printers.some((p) => p.id === printerId)) return;
  const dlg = openDialog({ title: 'Printer settings', className: 'dialog-wide' });
  let busy = false;

  const put = async (patch, done) => {
    try {
      await api.putSettings(printerId, patch);
      await app.loadPrinters();
      if (done) toast(done, { kind: 'success', timeout: 2500 });
    } catch (e) {
      toast(`Setting not saved: ${e.message}`, { kind: 'error' });
    }
    render();
  };

  const render = () => {
    const p = app.printers.find((x) => x.id === printerId);
    if (!p) {
      dlg.close();
      return;
    }
    const focusKey = dlg.body.contains(document.activeElement) ? document.activeElement.dataset.fkey : null;
    const s = p.settings;
    const caps = p.capabilities;
    clear(dlg.body);

    const refresh = h('button.btn', {
      type: 'button', dataset: { fkey: 'refresh' },
      onclick: async () => {
        if (busy) return;
        busy = true;
        refresh.disabled = true;
        try {
          app.patchPrinter(await api.refreshPrinter(printerId));
        } catch (e) {
          toast(e.message, { kind: 'error' });
        }
        busy = false;
        render();
      },
    }, icon('refresh'), 'Ask the printer again');
    const facts = h('dl.facts');
    const fact = (k, v) => { if (v) facts.append(h('dt', k), h('dd', v)); };
    fact('Address', h('code', p.uri));
    fact('Model', caps?.make_and_model);
    fact('Resolution', caps ? caps.resolutions.map((r) => (r.x === r.y ? `${r.x} dpi` : `${r.x}×${r.y} dpi`)).join(', ') : null);
    fact('Accepts', caps ? ['application/pdf', 'image/pwg-raster'].filter((f) => caps.formats.includes(f)).map((f) => (f === 'application/pdf' ? 'PDF' : 'PWG raster')).join(', ') || 'neither PDF nor PWG raster' : null);
    fact('Label sizes', caps ? String(caps.media.length) : null);
    dlg.body.append(...[h('section.settings-head',
      h('div.settings-title', stateDot(p.state), h('div', h('h3', p.name), h('p.settings-state', printerStateText(p)))),
      refresh),
    p.error ? h('div.banner.banner-warn', { role: 'alert' }, icon('warn'), h('div.banner-text', p.error)) : null,
    facts].filter(Boolean));

    // Feed direction.
    const feed = segmented([0, 90, 180, 270].map((r) => ({ value: r, label: `${r}°` })), s.feed_rotation, (v) => put({ feed_rotation: Number(v) }, 'Feed direction saved'), { label: 'Feed rotation' });
    feed.querySelectorAll('input').forEach((i) => { i.dataset.fkey = `feed${i.value}`; });
    dlg.body.append(h('section.settings-section',
      h('h3', 'Feed direction'),
      h('p.field-hint', 'How far a label is turned clockwise before it is sent, so it comes out the way you designed it. The calibration print works this out for you.'),
      h('div.field-row', feed,
        h('button.btn', { type: 'button', disabled: !caps, dataset: { fkey: 'calibrate' }, onclick: () => { dlg.close(); openCalibration(app, printerId); } }, 'Calibrate…'))));

    // Document format (D5).
    const format = segmented([{ value: 'auto', label: 'Automatic' }, { value: 'pdf', label: 'PDF' }, { value: 'pwg-raster', label: 'PWG raster' }], s.format, (v) => put({ format: v }, 'Format saved'), { label: 'Document format' });
    format.querySelectorAll('input').forEach((i) => { i.dataset.fkey = `format-${i.value}`; });
    const resolved = p.resolved?.format_error
      ? h('p.form-error', { role: 'alert' }, p.resolved.format_error)
      : p.resolved?.format ? h('p.field-hint', `Labels are sent as ${p.resolved.format === 'pdf' ? 'PDF, which CUPS rasterises again' : `PWG raster (${p.resolved.raster_type}), dot for dot`}.`) : null;
    dlg.body.append(h('section.settings-section', h('h3', 'Document format'), format, resolved));

    // Default media.
    if (caps) {
      const def = mediaSelect(p, s.default_media && caps.media.some((m) => m.keyword === s.default_media) ? s.default_media : (s.default_media ? p.resolved.media : ''),
        (v) => put({ default_media: v || null }, 'Default label saved'), [['', `Printer’s own default`]]);
      def.dataset.fkey = 'default-media';
      dlg.body.append(h('section.settings-section', h('h3', 'Default label'),
        field('New templates start on', def)));
    }

    // Lead-in page (D13).
    const leadIn = checkbox('Start each job with a blank label', !!s.lead_in_page,
      (v) => put({ lead_in_page: v || null }, v ? 'Lead-in page on' : 'Lead-in page off'), { dataset: { fkey: 'lead-in' } });
    dlg.body.append(h('section.settings-section', h('h3', 'Lead-in page'), leadIn,
      h('p.field-hint', 'For tape printers that feed blank tape before a job’s first label, such as the DYMO LabelManager: the blank label gets a cut mark of its own, which shows where your first label starts. Leave it off on die-cut labels, where it wastes a label.')));

    // Driver options: the queue's own (from its PPD) as choices, then any
    // others as Name = Value rows (D5). Both are stored in settings.options.
    const driverOptions = caps?.driver_options ?? [];
    const known = new Set(driverOptions.map((o) => o.keyword));
    const options = Object.entries(s.options ?? {}).filter(([n]) => !known.has(n));
    const choiceLabel = (c) => (c.label !== c.value ? c.label : ({ 0: 'Off', 1: 'On', False: 'Off', True: 'On' })[c.value] ?? c.label);
    const driverFields = driverOptions.map((o) => {
      const current = s.options?.[o.keyword];
      const fallback = o.choices.find((c) => c.value === o.default);
      const sel = select([
        ['', fallback ? `Queue default (${choiceLabel(fallback)})` : 'Queue default'],
        ...o.choices.map((c) => [c.value, choiceLabel(c)]),
      ], current === undefined ? '' : String(current), (v) => {
        const next = { ...(s.options ?? {}) };
        if (v) next[o.keyword] = v;
        else delete next[o.keyword];
        put({ options: next }, `${o.label} saved`);
      });
      sel.dataset.fkey = `drv-${o.keyword}`;
      return field(o.label, sel);
    });
    const rows = h('div.option-rows');
    const collect = () => {
      const out = Object.fromEntries(Object.entries(s.options ?? {}).filter(([n]) => known.has(n)));
      for (const row of rows.querySelectorAll('.option-row')) {
        const [n, v] = row.querySelectorAll('input');
        if (n.value.trim() && v.value.trim()) out[n.value.trim()] = parseOptionValue(v.value);
      }
      return out;
    };
    const saveOptions = () => {
      const next = collect();
      if (JSON.stringify(next) !== JSON.stringify(s.options ?? {})) put({ options: next }, 'Options saved');
    };
    const optionRow = (name, value, i) => h('div.option-row',
      h('input.input.mono', { type: 'text', value: name, placeholder: 'Option', 'aria-label': 'Option name', spellcheck: 'false', autocomplete: 'off', dataset: { fkey: `opt${i}n` }, onchange: saveOptions }),
      h('span', { 'aria-hidden': 'true' }, '='),
      h('input.input.mono', { type: 'text', value: String(value), placeholder: 'Value', 'aria-label': 'Option value', spellcheck: 'false', autocomplete: 'off', dataset: { fkey: `opt${i}v` }, onchange: saveOptions }),
      iconButton('trash', `Remove option ${name || ''}`, (e) => { e.currentTarget.closest('.option-row').remove(); saveOptions(); }));
    options.forEach(([n, v], i) => rows.append(optionRow(n, v, i)));
    const mode = select([['keyword', 'By name (media keyword)'], ['media-col', 'By dimensions (media-col)']], s.media_mode, (v) => put({ media_mode: v }, 'Saved'));
    mode.dataset.fkey = 'media-mode';
    dlg.body.append(h('section.settings-section', h('h3', 'Driver options'),
      driverFields.length ? h('p.field-hint', 'The print queue’s own settings. A choice here is sent with every job and wins over the queue’s default.') : null,
      ...driverFields,
      h('p.field-hint', driverFields.length ? 'Other options, sent with every job like lp -o Name=Value:' : 'Sent with every job, like lp -o Name=Value. For a DYMO: DymoPrintQuality=Text, DymoHalftoning=NLL.'),
      rows,
      h('button.btn', { type: 'button', dataset: { fkey: 'addopt' }, onclick: () => { const r = optionRow('', '', rows.childElementCount); rows.append(r); r.querySelector('input').focus(); } }, icon('plus'), 'Add an option'),
      field('Tell the printer the label size', mode, { hint: 'Switch to dimensions if labels come out on the wrong size.' })));

    // Test prints.
    if (caps) {
      let testFormat = '';
      let testMedia = p.resolved?.media ?? '';
      const has = (mime) => caps.formats.includes(mime);
      const fmtSel = select([['', 'This printer’s format'], has('application/pdf') ? ['pdf', 'PDF'] : null, has('image/pwg-raster') ? ['pwg-raster', 'PWG raster'] : null].filter(Boolean), '', (v) => { testFormat = v; });
      fmtSel.dataset.fkey = 'test-format';
      const mediaSel = mediaSelect(p, testMedia, (v) => { testMedia = v; });
      mediaSel.dataset.fkey = 'test-media';
      const run = async (pattern, btn) => {
        btn.disabled = true;
        try {
          const body = { pattern };
          if (testMedia) body.media = testMedia;
          if (testFormat) body.format = testFormat;
          const res = await app.calibrate(p, body);
          app.emit('printed');
          toast(`${pattern === 'pixels' ? 'Pixel test' : 'Calibration label'} sent as ${res.format === 'pdf' ? 'PDF' : 'PWG raster'} (job ${res.job_id})`, {
            kind: 'success', detail: `${res.width_px} × ${res.height_px} dots at ${res.dpi.x} dpi`,
          });
        } catch (e) {
          toast(`Test not printed: ${e.message}`, { kind: 'error' });
        }
        btn.disabled = false;
      };
      const pixelBtn = h('button.btn', { type: 'button', dataset: { fkey: 'test-pixels' }, onclick: () => run('pixels', pixelBtn) }, icon('print'), 'Print pixel test');
      dlg.body.append(h('section.settings-section', h('h3', 'Test prints'),
        h('p.field-hint', 'The pixel test prints one-dot lines and a checkerboard. If they come out sharp and even, the format reproduces the preview dot for dot. Try it in both formats to choose between them.'),
        h('div.grid2', field('Label', mediaSel), field('Format', fmtSel)),
        h('div.form-actions.form-actions-start', pixelBtn)));
    }

    dlg.body.append(h('section.settings-section',
      p.source === 'settings'
        ? h('button.btn.danger', {
          type: 'button', dataset: { fkey: 'remove' },
          onclick: async () => {
            const ok = await confirmDialog({ title: 'Remove printer', message: `Remove ${p.name} from PeelPrint? Its settings are forgotten. Templates are kept.`, confirmLabel: 'Remove', danger: true });
            if (!ok) return;
            try {
              await api.removePrinter(printerId);
              dlg.close();
              app.printers = app.printers.filter((x) => x.id !== printerId);
              if (app.printerId === printerId) app.printerId = null;
              await app.loadPrinters();
              app.selectPrinter(app.printerId);
              toast(`${p.name} removed`, { kind: 'success', timeout: 2500 });
            } catch (e) {
              toast(`Not removed: ${e.message}`, { kind: 'error' });
            }
          },
        }, icon('trash'), 'Remove this printer')
        : h('p.field-hint', 'This printer is defined in config.toml. Settings changed here are stored in settings.json and take precedence; to remove the printer, edit config.toml.')));

    if (focusKey) dlg.body.querySelector(`[data-fkey="${CSS.escape(focusKey)}"]`)?.focus();
  };
  render();
}

// ----------------------------------------------------------- shortcuts ---

export function openShortcuts() {
  const mod = isMac ? '⌘' : 'Ctrl';
  const rows = [
    ['Insert', [['T', 'Text'], ['B', 'Barcode'], ['Q', 'QR code'], ['I', 'Image'], ['C', 'Icon'], ['R', 'Box'], ['L', 'Line'], ['E', 'Ellipse']]],
    ['Edit', [
      ['Arrows', 'Nudge 0.25 mm'], ['Shift Arrows', 'Nudge 2.5 mm'], ['Delete', 'Delete'], [`${mod} D`, 'Duplicate'],
      [`${mod} C / X / V`, 'Copy, cut, paste (also between templates)'], [`${mod} A`, 'Select everything'],
      ['Enter', 'Edit the selected text'], ['Double-click', 'Edit text in place'], ['Esc', 'Deselect, or finish typing'],
      ['[ and ]', 'Send backward, bring forward'], [shortcut('Z'), 'Undo'], [shortcut('Z', { shift: true }), 'Redo'],
    ]],
    ['While dragging', [['Shift', 'Keep to one axis, or keep proportions'], ['Alt', 'Do not snap']]],
    ['View and file', [
      [`${mod} wheel, pinch`, 'Zoom'], ['Space drag', 'Pan'], [shortcut('0'), 'Zoom to fit'],
      [shortcut('S'), 'Save'], [shortcut('P'), 'Print'], ['?', 'This list'],
    ]],
  ];
  openDialog({
    title: 'Keyboard shortcuts', className: 'dialog-medium',
    body: h('div.shortcuts', rows.map(([title, list]) => h('section', h('h3', title),
      h('dl', list.map(([k, v]) => [h('dt', h('kbd', k)), h('dd', v)]))))),
  });
}
