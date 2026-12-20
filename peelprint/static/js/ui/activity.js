// Queue, jobs and history (§6): the shared print queue with Print all, the
// printer's own job list with cancel, and past prints with "Reprint last".

import { api } from '../api.js';
import { h, clear, icon, openDialog, toast, timeAgo, fmtSize } from './dom.js';
import { computeGeometry } from '../geometry.js';
import { labelSize } from '../model.js';
import { bitmapToRGBA } from '../bitmap.js';

const SOURCE_TEXT = { ui: 'from the editor', mcp: 'from an AI assistant (MCP)', api: 'from the API' };
/** Thumbnails rendered so far, by queue item id (items never change once queued). */
const thumbs = new Map();
const MAX_THUMBS = 60;

function draw(canvas, bitmap) {
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(bitmap.width, bitmap.height);
  bitmapToRGBA(bitmap, img.data);
  ctx.putImageData(img, 0, 0);
}

/** The item's label as it prints on the selected printer: a promise of its bitmap, or of null. */
function labelBitmap(app, item) {
  if (!thumbs.has(item.id)) {
    if (thumbs.size > 400) thumbs.clear();
    const geo = computeGeometry(item.template, app.printer);
    const sized = geo.media ? geo : { ...geo, widthPx: null, heightPx: null };
    thumbs.set(item.id, app.renderLabel(item.template, item.vars ?? {}, item.n ?? 1, sized).then((r) => r.bitmap).catch(() => null));
  }
  return thumbs.get(item.id);
}

/** A thumbnail that opens the full-size preview; past MAX_THUMBS it renders only when clicked. */
function thumbnail(app, item, render) {
  const canvas = h('canvas.queue-thumb', { 'aria-hidden': 'true' });
  if (render) labelBitmap(app, item).then((bitmap) => { if (bitmap) draw(canvas, bitmap); });
  return h('button.queue-thumb-btn', {
    type: 'button', 'aria-label': `Show ${item.name} full size`, title: 'Show full size',
    onclick: () => openPreview(app, item),
  }, canvas);
}

/** The queued label large enough to read, as the printer will burn it. */
async function openPreview(app, item) {
  const canvas = h('canvas.queue-preview', { role: 'img', 'aria-label': `${item.name} as it will print` });
  const vars = summariseVars(item.n > 1 ? { ...item.vars, n: item.n } : item.vars);
  const media = item.template?.media ? labelSize(item.template) : null;
  const meta = h('p.queue-preview-meta');
  const dlg = openDialog({ title: item.name, body: [canvas, meta], className: 'dialog-preview' });
  const bitmap = await labelBitmap(app, item);
  if (!bitmap) {
    canvas.replaceWith(h('p.form-error', 'This label cannot be rendered.'));
    return;
  }
  draw(canvas, bitmap);
  // Fit the window; small labels are enlarged in whole steps so every dot stays square.
  const fit = () => {
    const room = Math.min((window.innerWidth - 80) / bitmap.width, (window.innerHeight - 200) / bitmap.height);
    const scale = room >= 1 ? Math.min(4, Math.floor(room)) : Math.max(room, 0.05);
    canvas.style.width = `${Math.round(bitmap.width * scale)}px`;
    canvas.style.height = `${Math.round(bitmap.height * scale)}px`;
  };
  fit();
  window.addEventListener('resize', fit);
  dlg.closed.then(() => window.removeEventListener('resize', fit));
  const geo = computeGeometry(item.template, app.printer);
  meta.textContent = [
    vars,
    item.copies > 1 ? `${item.copies} copies` : null,
    media ? fmtSize(media.width_mm, media.height_mm) : null,
    `${bitmap.width} × ${bitmap.height} dots${geo.dpi ? ` at ${geo.dpi} dpi` : ''}`,
  ].filter(Boolean).join(' · ');
}

const JOB_STATE = {
  pending: 'Waiting', held: 'Held', processing: 'Printing', stopped: 'Stopped',
  canceled: 'Cancelled', aborted: 'Failed', completed: 'Printed', unknown: 'Unknown',
};

export function summariseVars(vars) {
  const parts = Object.entries(vars ?? {}).map(([k, v]) => `${k}: ${String(v).replace(/\s+/g, ' ')}`);
  const text = parts.join(', ');
  return text.length > 90 ? `${text.slice(0, 89)}…` : text;
}

export function openActivity(app, initialTab = 'jobs') {
  let tab = initialTab;
  let timer = 0;
  let open = true;
  let lastJobs = '';
  let lastQueue = '';
  const dlg = openDialog({
    title: 'Queue, jobs and history', className: 'dialog-sheet',
    onClose: () => {
      open = false;
      clearTimeout(timer);
      app.removeEventListener('printed', refresh);
      app.removeEventListener('jobs', refresh);
      app.removeEventListener('queue', onQueue);
    },
  });
  const TABS = ['queue', 'jobs', 'history'];

  const queuePane = h('div.activity-pane', { role: 'tabpanel', id: 'act-pane-queue', 'aria-labelledby': 'act-tab-queue' });
  const jobsPane = h('div.activity-pane', { role: 'tabpanel', id: 'act-pane-jobs', 'aria-labelledby': 'act-tab-jobs' });
  const historyPane = h('div.activity-pane', { role: 'tabpanel', id: 'act-pane-history', 'aria-labelledby': 'act-tab-history' });
  const tabButton = (id, label) => h('button.tab', {
    type: 'button', role: 'tab', id: `act-tab-${id}`, 'aria-controls': `act-pane-${id}`, onclick: () => setTab(id),
  }, label);
  const tabs = h('div.tabs', { role: 'tablist', 'aria-label': 'Queue, jobs or history' }, tabButton('queue', 'Queue'), tabButton('jobs', 'Jobs'), tabButton('history', 'History'));
  tabs.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const step = e.key === 'ArrowRight' ? 1 : TABS.length - 1;
    setTab(TABS[(TABS.indexOf(tab) + step) % TABS.length]);
    tabs.querySelector('[aria-selected="true"]').focus();
  });
  function setTab(id) {
    tab = id;
    for (const b of tabs.children) {
      const on = b.id === `act-tab-${id}`;
      b.setAttribute('aria-selected', String(on));
      b.tabIndex = on ? 0 : -1;
    }
    queuePane.hidden = id !== 'queue';
    jobsPane.hidden = id !== 'jobs';
    historyPane.hidden = id !== 'history';
    refresh();
  }

  // -- queue ---------------------------------------------------------------
  const run = h('div.batch-run', { role: 'status', hidden: true });
  let running = false;
  let stopFlag = false;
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

  async function printAll(ids) {
    const items = app.queue.filter((i) => ids.includes(i.id));
    if (!items.length || running) return;
    running = true;
    stopFlag = false;
    lastQueue = '';
    renderQueue();
    const total = items.length;
    showRun(`Checking ${total} label${total === 1 ? '' : 's'} before printing…`, { done: 0, total, stoppable: true });
    const out = await app.printQueue(items, {
      shouldStop: () => stopFlag,
      onCheck: (done) => showRun(`Checking ${total} labels before printing: ${done} of ${total}`, { done, total, stoppable: true }),
      onProgress: (done) => showRun(`Sending: ${done} of ${total} labels sent`, { done, total, stoppable: true }),
    });
    running = false;
    lastQueue = '';
    if (!open) return;
    if (!out.checked || (!out.stopped && !out.error)) {
      run.hidden = true;
      renderQueue();
      return;
    }
    // Stopped partway: printed labels have left the queue, so resuming
    // prints what is left of this run.
    const why = out.error ? out.error.message : 'stopped';
    const resume = h('button.btn.primary', { type: 'button', onclick: () => printAll(ids) }, 'Resume');
    showRun(`Stopped after ${out.sent} of ${out.total} labels: ${why}`, { stopped: true, actions: [resume] });
    renderQueue();
    resume.focus();
  }

  function renderQueue() {
    const items = app.queue;
    const key = JSON.stringify([items.map((i) => i.id), running, app.printerId]);
    if (key === lastQueue) return;
    lastQueue = key;
    const focusId = queuePane.contains(document.activeElement) ? document.activeElement.dataset.queue : null;
    clear(queuePane);
    const n = items.length;
    const printAllBtn = h('button.btn.primary', {
      type: 'button', disabled: !n || running || !app.printer, onclick: () => printAll(items.map((i) => i.id)),
      title: app.printer ? `Print every queued label on ${app.printer.name}` : 'Set up a printer first',
    }, icon('print'), n > 1 ? `Print all ${n}` : 'Print all');
    const clearBtn = h('button.btn', { type: 'button', disabled: !n || running, onclick: () => app.clearQueue() }, icon('trash'), 'Clear');
    queuePane.append(h('div.activity-lead.queue-lead',
      printAllBtn, clearBtn,
      h('span', n ? `${n} label${n === 1 ? '' : 's'} waiting${app.printer ? `, for ${app.printer.name}` : ''}` : '')));
    queuePane.append(run);
    if (!n) {
      queuePane.append(h('p.empty', 'The queue is empty. Use Queue next to Print, or Add to queue in the print form, to collect labels and print them together later. An AI assistant connected over MCP can add labels here too.'));
      return;
    }
    const list = h('ul.job-list');
    items.forEach((item, i) => {
      const vars = summariseVars(item.n > 1 ? { ...item.vars, n: item.n } : item.vars);
      const media = item.template?.media ? labelSize(item.template) : null;
      const edit = h('button.btn.small', {
        type: 'button', disabled: running, 'aria-label': `Edit ${item.name}`,
        title: 'Open this label in the editor to change it, then put it back in the queue',
        onclick: async () => {
          dlg.close();
          await app.editQueueItem(item);
        },
      }, 'Edit');
      const remove = h('button.btn.small', {
        type: 'button', disabled: running, dataset: { queue: item.id }, 'aria-label': `Remove ${item.name} from the queue`,
        onclick: () => app.removeFromQueue(item.id),
      }, 'Remove');
      list.append(h('li.job.queue-item',
        thumbnail(app, item, i < MAX_THUMBS),
        h('div.job-main',
          h('span.job-name', item.name, item.copies > 1 ? h('span.job-copies', ` ×${item.copies}`) : null),
          vars ? h('span.job-vars', vars) : null,
          h('span.job-meta', [timeAgo(item.added), SOURCE_TEXT[item.source] ?? `from ${item.source}`, media ? fmtSize(media.width_mm, media.height_mm) : null].filter(Boolean).join(', '))),
        h('div.queue-actions', edit, remove)));
    });
    queuePane.append(list);
    if (focusId) queuePane.querySelector(`[data-queue="${CSS.escape(focusId)}"]`)?.focus();
  }
  function onQueue() {
    if (tab === 'queue') renderQueue();
  }

  async function loadJobs() {
    const printer = app.printer;
    if (!printer) {
      clear(jobsPane).append(h('p.empty', 'Set up a printer to see its jobs.'));
      return;
    }
    let jobs;
    try {
      jobs = await api.jobs(printer.id, 'all');
    } catch (e) {
      if (!open) return;
      lastJobs = '';
      clear(jobsPane).append(h('p.form-error', { role: 'alert' }, `The jobs of ${printer.name} could not be read: ${e.message}`));
      return;
    }
    if (!open) return;
    const key = JSON.stringify(jobs.map((j) => [j.id, j.state]));
    if (key === lastJobs) return;
    lastJobs = key;
    const focusId = jobsPane.contains(document.activeElement) ? document.activeElement.dataset.job : null;
    clear(jobsPane);
    jobsPane.append(h('p.activity-lead', `Queue of ${printer.name}`));
    if (!jobs.length) {
      jobsPane.append(h('p.empty', 'No jobs. Printed labels show up here while the printer works on them.'));
      return;
    }
    const list = h('ul.job-list');
    for (const j of jobs) {
      const cancel = j.active ? h('button.btn.small', {
        type: 'button', dataset: { job: String(j.id) }, 'aria-label': `Cancel job ${j.id}`,
        onclick: async () => {
          cancel.disabled = true;
          try {
            await api.cancelJob(printer.id, j.id);
            toast(`Job ${j.id} cancelled`, { kind: 'info', timeout: 3000 });
          } catch (e) {
            toast(`Job ${j.id} was not cancelled: ${e.message}`, { kind: 'error' });
          }
          lastJobs = '';
          loadJobs();
        },
      }, 'Cancel') : null;
      list.append(h('li.job', { class: j.active ? 'job-active' : '' },
        h(`span.job-state.job-${j.state}`, JOB_STATE[j.state] ?? j.state),
        h('div.job-main', h('span.job-name', j.name || 'Untitled'), h('span.job-meta', `Job ${j.id}${j.created ? `, ${timeAgo(j.created)}` : ''}`)),
        cancel));
    }
    jobsPane.append(list);
    if (focusId) jobsPane.querySelector(`[data-job="${CSS.escape(focusId)}"]`)?.focus();
  }

  async function loadHistory() {
    let entries;
    try {
      entries = await api.history(100);
    } catch (e) {
      if (!open) return;
      clear(historyPane).append(h('p.form-error', { role: 'alert' }, `The history could not be read: ${e.message}`));
      return;
    }
    if (!open) return;
    clear(historyPane);
    if (!entries.length) {
      historyPane.append(h('p.empty', 'Nothing has been printed yet.'));
      return;
    }
    const names = new Map(app.templates.map((t) => [t.slug, t.name]));
    const printers = new Map(app.printers.map((p) => [p.id, p.name]));
    const reprint = (entry) => {
      dlg.close();
      app.reprint(entry);
    };
    const last = entries[0];
    historyPane.append(h('div.activity-lead',
      h('button.btn.primary', { type: 'button', disabled: !last.template, onclick: () => reprint(last) }, icon('print'), 'Reprint last'),
      h('span', `${names.get(last.template) ?? last.job_name}, ${timeAgo(last.time)}`)));
    const list = h('ul.job-list');
    for (const e of entries) {
      const vars = summariseVars(e.vars);
      list.append(h('li.job',
        h('div.job-main',
          h('span.job-name', names.get(e.template) ?? e.job_name ?? 'Label', e.copies > 1 ? h('span.job-copies', ` ×${e.copies}`) : null),
          vars ? h('span.job-vars', vars) : null,
          h('span.job-meta', `${timeAgo(e.time)}, job ${e.job_id} on ${printers.get(e.printer) ?? e.printer}, ${e.format === 'pdf' ? 'PDF' : 'PWG raster'}${e.queue_id ? ', from the queue' : ''}`)),
        h('button.btn.small', {
          type: 'button', disabled: !e.template, 'aria-label': `Reprint ${e.job_name}`,
          title: e.template ? 'Print this label again' : 'Printed from an unsaved template',
          onclick: () => reprint(e),
        }, 'Reprint')));
    }
    historyPane.append(list);
  }

  function refresh() {
    clearTimeout(timer);
    if (!open) return;
    if (tab === 'jobs') {
      loadJobs();
      timer = setTimeout(refresh, 1500);
    } else if (tab === 'queue') {
      renderQueue();
      app.loadQueue();
      timer = setTimeout(refresh, 2000);
    } else loadHistory();
  }

  app.addEventListener('printed', refresh);
  app.addEventListener('jobs', refresh);
  app.addEventListener('queue', onQueue);
  dlg.body.append(tabs, queuePane, jobsPane, historyPane);
  setTab(tab);
  tabs.querySelector('[aria-selected="true"]').focus();
}
