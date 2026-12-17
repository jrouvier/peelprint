// The print form (§6): one field per variable with the last-used values, and
// a Batch tab that takes pasted CSV/TSV or an uploaded .csv, shows the row
// count and the first three labels, and prints one job per row with the
// serial counter {{n}}.

import { h, clear, icon, field, numberInput, openDialog, pickFile, fmtSize } from './dom.js';
import { confirmIssues } from '../main.js';
import { computeGeometry, marginWarnings } from '../geometry.js';
import { parseBatch } from '../csv.js';
import { clone } from '../model.js';
import { bitmapToRGBA } from '../bitmap.js';
import { findTokens } from '../vars.js';
import { isVariableIcon } from '../icons.js';
import { pickIcon, loadIconLibrary, iconSvg } from './icons.js';

// Pasted batch data is kept for the session, per template.
const batchText = new Map();

function paint(canvas, bitmap) {
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(bitmap.width, bitmap.height);
  bitmapToRGBA(bitmap, img.data);
  ctx.putImageData(img, 0, 0);
}

/**
 * opts.queueEdit: the queued label open in the editor (app.queueEdit). The
 * form then fills in its values and copies and puts it back in the queue in
 * its old place, instead of printing.
 */
export function openPrintDialog(app, { queueEdit = null } = {}) {
  const template = clone(app.template);
  const slug = app.dirty ? null : app.doc.slug;
  const printer = app.printer;
  const geo = computeGeometry(template, printer);
  const use = app.variableUse(template);
  const variables = template.variables ?? [];
  const memoryKey = app.doc.slug ?? `name:${template.name}`;
  const remembered = queueEdit ? queueEdit.vars : app.rememberedValues();

  const values = {};
  for (const v of variables) values[v.key] = remembered[v.key] ?? v.default ?? '';
  let tab = 'single';
  let serial = queueEdit?.n ?? 1;
  let count = 10;
  let copies = queueEdit?.copies ?? app.copies;
  let batch = null;

  const dlg = openDialog({ title: queueEdit ? `Update “${template.name}” in the queue` : `Print “${template.name}”`, className: 'dialog-print' });

  // -- single ------------------------------------------------------------
  const singlePane = h('div.print-pane', { role: 'tabpanel', id: 'print-pane-single', 'aria-labelledby': 'print-tab-single' });
  // Variables that name an icon get the icon chooser next to their field.
  const iconVars = new Set();
  for (const o of template.objects ?? []) {
    if (isVariableIcon(o)) for (const token of findTokens(o.icon)) iconVars.add(token.name);
  }
  const iconField = (v) => {
    const input = h('input.input', { type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: 'mdi:alert' });
    const glyph = h('span.icon-value-glyph', { 'aria-hidden': 'true' });
    const show = () => {
      loadIconLibrary().then((library) => {
        const found = library.get(input.value);
        clear(glyph);
        if (found) glyph.append(iconSvg(found.path, 22));
        glyph.classList.toggle('unknown', !found && input.value.trim() !== '');
      }).catch(() => {});
    };
    const set = (value) => {
      values[v.key] = value;
      show();
      schedulePreview();
    };
    input.value = values[v.key];
    input.addEventListener('input', () => set(input.value));
    const choose = h('button.btn', {
      type: 'button', 'aria-label': `Choose an icon for ${v.label || v.key}`,
      onclick: async () => {
        const picked = await pickIcon({ current: input.value });
        if (!picked) return;
        input.value = picked.icon;
        set(picked.icon);
      },
    }, icon('search'), 'Choose…');
    show();
    singlePane.append(field(v.label || v.key, h('div.icon-value', glyph, input, choose), {
      hint: 'The name of an icon. Leave it empty for no icon.',
    }));
  };
  for (const v of variables) {
    if (iconVars.has(v.key)) {
      iconField(v);
      continue;
    }
    const multiline = String(values[v.key]).includes('\n');
    const input = multiline
      ? h('textarea.input', { rows: 3 })
      : h('input.input', { type: 'text', autocomplete: 'off' });
    input.value = values[v.key];
    input.addEventListener('input', () => {
      values[v.key] = input.value;
      schedulePreview();
    });
    const usesBuiltin = /\{\{\s*(today|time|n)\b/.test(v.default ?? '');
    singlePane.append(field(v.label || v.key, input, {
      hint: usesBuiltin && input.value === v.default ? 'Filled in when the label prints.' : (v.label ? h('code', `{{${v.key}}}`) : null),
    }));
  }
  if (use.usesSerial) {
    singlePane.append(field('Serial number {{n}}', numberInput(serial, (v) => { serial = v; schedulePreview(); }, { min: 0, max: 999999999, step: 1, decimals: 0 }), { inline: true }));
  }
  if (variables.length) singlePane.append(h('p.field-hint', 'Type ', h('code', '\\n'), ' in a value to start a new line.'));
  if (!variables.length && !use.usesSerial) singlePane.append(h('p.panel-note', 'This label has no variables.'));

  // -- batch -------------------------------------------------------------
  const batchPane = h('div.print-pane', { role: 'tabpanel', id: 'print-pane-batch', 'aria-labelledby': 'print-tab-batch', hidden: true });
  const csv = h('textarea.input.mono.csv-input', {
    rows: 7, spellcheck: 'false', wrap: 'off',
    placeholder: variables.length ? `${variables.map((v) => v.key).join(',')}\n…` : '',
    'aria-describedby': 'csv-summary',
  });
  csv.value = batchText.get(memoryKey) ?? '';
  const summary = h('div.csv-summary', { id: 'csv-summary', role: 'status' });
  const parse = () => {
    batchText.set(memoryKey, csv.value);
    batch = csv.value.trim() ? parseBatch(csv.value, variables) : null;
    clear(summary);
    if (!batch) {
      summary.append(h('p.field-hint', 'The first row names the columns. They are matched to the variables by name or label. Write ', h('code', '\\n'), ' in a value to start a new line.'));
    } else {
      const n = batch.records.length;
      const matched = batch.columns.filter(Boolean);
      summary.append(h('p.csv-count', h('strong', `${n} row${n === 1 ? '' : 's'}`),
        matched.length ? ` filling ${matched.map((k) => `{{${k}}}`).join(', ')}` : ''));
      if (!matched.length) summary.append(h('p.form-error', 'No column matches a variable. The first row must name the columns.'));
      if (batch.unmatchedHeaders.length) summary.append(h('p.field-hint', `Ignored column${batch.unmatchedHeaders.length === 1 ? '' : 's'}: ${batch.unmatchedHeaders.join(', ')}`));
      if (batch.missingVariables.length && matched.length) summary.append(h('p.field-hint', `Not in the data, so the default is used: ${batch.missingVariables.map((k) => `{{${k}}}`).join(', ')}`));
      for (const e of batch.errors.slice(0, 4)) summary.append(h('p.form-error', e.row ? `Row ${e.row}: ${e.message}` : e.message));
    }
    schedulePreview();
  };
  csv.addEventListener('input', parse);
  const upload = h('button.btn', {
    type: 'button',
    onclick: async () => {
      const file = await pickFile('.csv,.tsv,.txt,text/csv,text/tab-separated-values,text/plain');
      if (!file) return;
      csv.value = await file.text();
      parse();
    },
  }, icon('upload'), 'Upload a .csv file');
  if (variables.length) {
    batchPane.append(
      h('div.field', h('div.field-row', h('label.field-label', { for: 'csv-input' }, 'Rows (CSV or tab-separated, pasted from a spreadsheet)'), upload), csv),
      summary);
    csv.id = 'csv-input';
  } else {
    batchPane.append(field('Number of labels', numberInput(count, (v) => { count = v; schedulePreview(); }, { min: 1, max: 5000, step: 1, decimals: 0 }), { inline: true }));
  }
  batchPane.append(h('div.grid2',
    field('{{n}} starts at', numberInput(serial, (v) => { serial = v; schedulePreview(); }, { min: 0, max: 999999999, step: 1, decimals: 0 }), {
      inline: true, hint: use.usesSerial ? null : 'This label does not use {{n}}.',
    })));

  // -- tabs ----------------------------------------------------------------
  const tabButton = (id, label) => h('button.tab', {
    type: 'button', role: 'tab', id: `print-tab-${id}`, 'aria-controls': `print-pane-${id}`,
    'aria-selected': String(tab === id), tabindex: tab === id ? '0' : '-1',
    onclick: () => setTab(id),
  }, label);
  const tabs = h('div.tabs', { role: 'tablist', 'aria-label': 'What to print' }, tabButton('single', 'One label'), tabButton('batch', 'Batch'));
  tabs.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    setTab(tab === 'single' ? 'batch' : 'single');
    tabs.querySelector('[aria-selected="true"]').focus();
  });
  function setTab(id) {
    tab = id;
    for (const b of tabs.children) {
      const on = b.id === `print-tab-${id}`;
      b.setAttribute('aria-selected', String(on));
      b.tabIndex = on ? 0 : -1;
    }
    singlePane.hidden = id !== 'single';
    batchPane.hidden = id !== 'batch';
    if (id === 'batch' && variables.length) parse();
    schedulePreview();
  }

  // -- what will be printed ---------------------------------------------------
  const items = () => {
    // A queued label keeps any values the form does not ask for.
    if (tab === 'single') return [{ vars: { ...(queueEdit?.vars ?? {}), ...values }, n: serial }];
    if (!variables.length) return Array.from({ length: count }, (_, i) => ({ vars: {}, n: serial + i }));
    if (!batch) return [];
    return batch.records.map((record, i) => ({ vars: record, n: serial + i }));
  };

  // -- preview ---------------------------------------------------------------
  const previews = h('div.print-previews', { 'aria-label': 'Preview' });
  const notes = h('div.warnings', { role: 'status' });
  const printBtn = h('button.btn.primary', { type: 'button' });
  let timer = 0;
  let ticket = 0;
  function schedulePreview() {
    clearTimeout(timer);
    timer = setTimeout(renderPreview, 120);
    updateButton();
  }
  function updateButton() {
    const list = items();
    const total = list.length * copies;
    clear(printBtn);
    printBtn.append(icon('print'), tab === 'single' ? (copies > 1 ? `Print ${copies} copies` : 'Print') : `Print ${total} label${total === 1 ? '' : 's'}`);
    printBtn.disabled = busy || !list.length || !geo.media;
    queueBtn.disabled = busy || !list.length;
    queueBtn.lastChild.textContent = queueEdit ? 'Update in queue' : list.length > 1 ? `Add ${list.length} to queue` : 'Add to queue';
  }
  async function renderPreview() {
    const mine = ++ticket;
    const list = items();
    const shown = list.slice(0, tab === 'single' ? 1 : 3);
    const results = [];
    for (const item of shown) {
      try {
        results.push(await app.renderLabel(template, item.vars, item.n, geo));
      } catch (e) {
        results.push({ error: e });
      }
    }
    if (mine !== ticket) return;
    clear(previews);
    clear(notes);
    if (!shown.length) previews.append(h('p.print-empty', 'Paste some rows to see the first three labels.'));
    const seen = new Set();
    results.forEach((r, i) => {
      if (r.error) {
        previews.append(h('p.form-error', `This label cannot be rendered: ${r.error.message}`));
        return;
      }
      const canvas = h('canvas.print-preview', { role: 'img', 'aria-label': `Label ${i + 1} as it will print` });
      paint(canvas, r.bitmap);
      canvas.style.aspectRatio = `${r.bitmap.width} / ${r.bitmap.height}`;
      if (r.bitmap.height > r.bitmap.width) canvas.classList.add('tall');
      previews.append(h('figure.print-figure', canvas, tab === 'batch' ? h('figcaption', `Row ${i + 1}`) : null));
      const edge = marginWarnings(template, r.bitmap, geo);
      const edgeNote = edge.some((w) => w.code === 'outside-printable')
        ? [{ message: 'Something reaches into the edge the printer cannot print and will be cut off.' }]
        : edge.length ? [{ message: 'Something comes very close to the edge of the printable area and may be cut off.' }] : [];
      for (const w of [...r.warnings.filter((x) => x.code !== 'barcode-unverified'), ...(r.issues ?? []).filter((x) => x.code === 'font-failed'), ...edgeNote]) {
        const text = w.code === 'undefined-variable' ? `{{${w.key}}} is not a variable of this template, so it prints as written.` : w.message;
        if (seen.has(text)) continue;
        seen.add(text);
        notes.append(h('div.warning', icon('warn', 14), h('span', text)));
      }
    });
    if (tab === 'batch' && list.length > 3) previews.append(h('p.print-more', `…and ${list.length - 3} more`));
  }

  // -- sending ------------------------------------------------------------
  // Every label is rendered and checked before the first one is sent. A
  // batch then runs with the dialog open, so that when it stops partway the
  // rest can be resumed from here without pasting the rows again.
  const run = h('div.batch-run', { role: 'status', hidden: true });
  let busy = false;
  let stopFlag = false;
  let checking = false;
  let gone = false;
  // Closing the dialog abandons a check in progress; a batch already being sent carries on (its toast has Stop).
  dlg.closed.then(() => { gone = true; if (checking) stopFlag = true; });
  const cancelBtn = h('button.btn', { type: 'button', onclick: () => dlg.close() }, 'Cancel');
  const queueBtn = h('button.btn', {
    type: 'button', title: 'Add these labels to the print queue instead of printing them now',
    onclick: async () => {
      const list = items();
      if (!list.length || busy) return;
      setBusy(true);
      let done;
      if (queueEdit) done = await app.updateQueueItem(list[0], { template, copies });
      else {
        if (tab === 'single') app.rememberValues({ ...values });
        done = await app.addToQueue(list, { template, slug, copies });
      }
      setBusy(false);
      if (done) dlg.close();
    },
  }, icon('queue'), 'Add to queue');
  if (queueEdit) {
    queueBtn.classList.add('primary');
    queueBtn.title = 'Put the changed label back in the queue, in its old place';
  }
  const setBusy = (on) => {
    busy = on;
    for (const el of dlg.body.querySelectorAll('input, textarea, select, .tab, .print-form button')) {
      if (!run.contains(el)) el.disabled = on;
    }
    copiesInput.input.disabled = on;
    cancelBtn.disabled = on;
    queueBtn.disabled = on;
    if (on) printBtn.disabled = true;
    else updateButton();
  };
  const showRun = (text, { done = null, total = null, stoppable = false, stopped = false, actions = [] } = {}) => {
    run.hidden = false;
    run.classList.toggle('stopped', stopped);
    clear(run);
    run.append(h('p', text));
    if (done != null && !stopped) run.append(h('progress', { max: String(total), value: String(done), 'aria-label': text }));
    const buttons = [...actions];
    if (stoppable) buttons.push(h('button.btn.small', { type: 'button', onclick: () => { stopFlag = true; } }, 'Stop'));
    if (buttons.length) run.append(h('div.form-actions', buttons));
  };

  async function send(list, offset) {
    // `list` is the whole batch; rows before `offset` were sent already.
    const todo = list.slice(offset);
    const total = list.length;
    stopFlag = false;
    setBusy(true);
    const results = await app.printLabels(todo, {
      template, slug, printer, geo, copies, allowSoft: true, rowOffset: offset,
      shouldStop: () => stopFlag,
      onProgress: (done) => showRun(`Sending: ${offset + done} of ${total} labels sent`, { done: offset + done, total, stoppable: true }),
    });
    setBusy(false);
    const sent = offset + results.length;
    if (sent >= total) {
      dlg.close();
      return;
    }
    // Stopped partway, by the user or by an error.
    const why = results.error ? results.error.message : 'stopped';
    const resume = h('button.btn.primary', { type: 'button', onclick: () => send(list, sent) }, `Resume from row ${sent + 1}`);
    showRun(`Stopped after ${sent} of ${total} labels: ${why}`, { stopped: true, actions: [resume] });
    printBtn.disabled = true; // Print would start again from row 1; Resume is the way on.
    cancelBtn.textContent = 'Close';
    resume.focus();
  }

  printBtn.addEventListener('click', async () => {
    if (busy) return;
    const list = items();
    if (!list.length) return;
    if (tab === 'single') app.rememberValues({ ...values });
    app.setCopies(copies);
    stopFlag = false;
    // The preview must show what is about to be sent, even if an edit was just made.
    clearTimeout(timer);
    renderPreview();
    setBusy(true);
    if (list.length > 1) showRun(`Checking ${list.length} labels before printing…`, { done: 0, total: list.length, stoppable: true });
    checking = true;
    const report = await app.preflight(template, list, geo, {
      shouldStop: () => stopFlag,
      onProgress: (done, total) => { if (total > 1) showRun(`Checking ${total} labels before printing: ${done} of ${total}`, { done, total, stoppable: true }); },
    });
    checking = false;
    run.hidden = true;
    setBusy(false);
    if (report.stopped || gone) return;
    if (!(await confirmIssues(report, list.length)) || gone) return;
    if (list.length === 1) {
      dlg.close();
      app.printLabels(list, { template, slug, printer, geo, copies, allowSoft: true });
      return;
    }
    showRun(`Sending: 0 of ${list.length} labels sent`, { done: 0, total: list.length, stoppable: true });
    send(list, 0);
  });

  const copiesInput = numberInput(copies, (v) => { copies = v; updateButton(); }, { min: 1, max: printer?.capabilities?.copies_max ?? 100, step: 1, decimals: 0 });
  const copiesField = field(tab === 'batch' ? 'Copies of each' : 'Copies', copiesInput, { inline: true });

  dlg.body.append(
    h('div.print-form',
      queueEdit ? null : tabs, singlePane, queueEdit ? null : batchPane, run),
    h('div.print-side',
      previews, notes,
      h('p.print-target', `${printer.name}, ${geo.media ? geo.media.name : fmtSize(geo.labelW, geo.labelH)}`)));
  dlg.el.append(h('div.dialog-footer',
    copiesField, h('span.status-gap'),
    cancelBtn, queueBtn, queueEdit ? null : printBtn));

  // Enter in a single-line field prints, as a form would.
  singlePane.addEventListener('keydown', (e) => {
    const target = queueEdit ? queueBtn : printBtn;
    if (e.key === 'Enter' && e.target.matches('input') && !target.disabled) {
      e.preventDefault();
      target.click();
    }
  });

  updateButton();
  renderPreview();
  const first = singlePane.querySelector('input, textarea') ?? (queueEdit ? queueBtn : printBtn);
  first.focus();
  if (first.select) first.select();
}
