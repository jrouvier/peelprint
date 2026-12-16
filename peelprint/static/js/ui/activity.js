// Jobs and history (§6): the printer's queue with cancel, and the list of
// past prints with "Reprint last".

import { api } from '../api.js';
import { h, clear, icon, openDialog, toast, timeAgo } from './dom.js';

const JOB_STATE = {
  pending: 'Waiting', held: 'Held', processing: 'Printing', stopped: 'Stopped',
  canceled: 'Cancelled', aborted: 'Failed', completed: 'Printed', unknown: 'Unknown',
};

function summariseVars(vars) {
  const parts = Object.entries(vars ?? {}).map(([k, v]) => `${k}: ${String(v).replace(/\s+/g, ' ')}`);
  const text = parts.join(', ');
  return text.length > 90 ? `${text.slice(0, 89)}…` : text;
}

export function openActivity(app, initialTab = 'jobs') {
  let tab = initialTab;
  let timer = 0;
  let open = true;
  let lastJobs = '';
  const dlg = openDialog({
    title: 'Jobs and history', className: 'dialog-sheet',
    onClose: () => {
      open = false;
      clearTimeout(timer);
      app.removeEventListener('printed', refresh);
      app.removeEventListener('jobs', refresh);
    },
  });

  const jobsPane = h('div.activity-pane', { role: 'tabpanel', id: 'act-pane-jobs', 'aria-labelledby': 'act-tab-jobs' });
  const historyPane = h('div.activity-pane', { role: 'tabpanel', id: 'act-pane-history', 'aria-labelledby': 'act-tab-history' });
  const tabButton = (id, label) => h('button.tab', {
    type: 'button', role: 'tab', id: `act-tab-${id}`, 'aria-controls': `act-pane-${id}`, onclick: () => setTab(id),
  }, label);
  const tabs = h('div.tabs', { role: 'tablist', 'aria-label': 'Jobs or history' }, tabButton('jobs', 'Jobs'), tabButton('history', 'History'));
  tabs.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    setTab(tab === 'jobs' ? 'history' : 'jobs');
    tabs.querySelector('[aria-selected="true"]').focus();
  });
  function setTab(id) {
    tab = id;
    for (const b of tabs.children) {
      const on = b.id === `act-tab-${id}`;
      b.setAttribute('aria-selected', String(on));
      b.tabIndex = on ? 0 : -1;
    }
    jobsPane.hidden = id !== 'jobs';
    historyPane.hidden = id !== 'history';
    refresh();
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
          h('span.job-meta', `${timeAgo(e.time)}, job ${e.job_id} on ${printers.get(e.printer) ?? e.printer}, ${e.format === 'pdf' ? 'PDF' : 'PWG raster'}`)),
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
    } else loadHistory();
  }

  app.addEventListener('printed', refresh);
  app.addEventListener('jobs', refresh);
  dlg.body.append(tabs, jobsPane, historyPane);
  setTab(tab);
  tabs.querySelector('[aria-selected="true"]').focus();
}
