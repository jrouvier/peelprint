// End-to-end smoke tests (DESIGN.md §9, §10): the real server and the real
// UI in Chromium, printing to the fake IPP printer (tests/fakeipp.py), whose
// saved documents are checked byte for byte against what the app rendered.
//
// Tests share one server, so they run one at a time, and each one first puts
// the server into the state it needs through the HTTP API.

import { test, expect } from '../lib/test.mjs';
import {
  DYMO_URI, ensureDymo, putTemplate, getJSON, uploadAsset, lastJobId, waitForJobs, jobFile,
  readPdf, openApp, appUploadPBM, toast, logoPng,
} from '../lib/app.mjs';
import { parsePBM } from '../lib/pbm.mjs';
import { decodeAll } from '../lib/zxing.mjs';
import { startFirstRunServer } from '../lib/firstrun.mjs';
import { shelfTag, pantryJar } from '../fixtures/smoke-templates.mjs';

// DYMO 30252 at 300 dpi: 1050 x 329 px in design orientation, sent turned a
// quarter (feed_rotation 270, as calibrated on the real printer).
const KEYWORD = 'custom_27.86x88.9mm_27.86x88.9mm';
const PAGE_W = 329;
const PAGE_H = 1050;

async function deleteTemplates(request) {
  const { templates } = await getJSON(request, '/api/templates');
  for (const t of templates) await request.delete(`/api/templates/${t.slug}`);
}

/** Store the two smoke templates and the printer; returns nothing. */
async function standardSetup(request, settings = {}) {
  await ensureDymo(request, settings);
  await deleteTemplates(request);
  const { hash } = await uploadAsset(request, logoPng());
  await putTemplate(request, 'shelf-tag', shelfTag(hash));
  await putTemplate(request, 'pantry-jar', pantryJar());
}

async function openTemplate(page, name) {
  await page.getByTitle(`Open ${name}`).click();
  await expect(page.getByRole('textbox', { name: 'Template name' })).toHaveValue(name);
}

const topbarPrint = (page) => page.locator('#topbar').getByRole('button', { name: 'Print', exact: true });

test('first run: add a printer by its IPP URI, then calibrate', async ({ page, playwright }) => {
  // A server of its own, with no printers configured.
  const server = await startFirstRunServer();
  const request = await playwright.request.newContext({ baseURL: server.baseURL });
  try {
    await openApp(page, `${server.baseURL}/`);

    const card = page.getByRole('region', { name: 'Connect your label printer' });
    await expect(card).toBeVisible();
    await expect(page.getByRole('button', { name: 'Printer: none set up' })).toBeVisible();

    await card.getByLabel('Printer address (IPP URI)').fill('localhost');
    await card.getByRole('button', { name: 'Add printer' }).click();
    await expect(card.getByRole('alert')).toContainText('starting with ipp://');

    await card.getByLabel('Printer address (IPP URI)').fill(DYMO_URI);
    await card.getByLabel('Name (optional)').fill('DYMO LabelWriter 450 Turbo');
    await card.getByRole('button', { name: 'Add printer' }).click();

    const dlg = page.getByRole('dialog', { name: 'Calibrate DYMO LabelWriter 450 Turbo' });
    await expect(dlg).toBeVisible();
    await expect(card).toBeHidden();
    const { printers } = await getJSON(request, '/api/printers');
    expect(printers.map((p) => p.uri)).toEqual([DYMO_URI]);
    const id = printers[0].id;
    expect(printers[0].settings.feed_rotation).toBe(90); // the default, until calibrated

    // The arrow buttons wait for the calibration label.
    await expect(dlg.getByRole('button', { name: 'The arrow points right' })).toBeDisabled();
    const since = lastJobId();
    await dlg.getByRole('button', { name: 'Print calibration label' }).click();
    await expect(dlg.getByText(/^Calibration label sent \(job \d+\)/)).toBeVisible();
    const [job] = await waitForJobs(since, 1);
    expect(job.document_format).toBe('application/pdf');
    expect(job.attributes['print-scaling']).toEqual(['none']);
    const pdf = readPdf(jobFile(job, 'pdf'));
    expect(pdf.imageMask).toBe(true);
    expect(pdf.width * 72 / 300).toBeCloseTo(pdf.mediaBox[2], 2);

    // The reference DYMO's arrow points right: feed_rotation 270 (DESIGN.md D6).
    await dlg.getByRole('button', { name: 'The arrow points right' }).click();
    await expect(dlg).toBeHidden();
    await expect(toast(page, 'Feed direction saved')).toBeVisible();
    const settings = await getJSON(request, `/api/printers/${id}/settings`);
    expect(settings.feed_rotation).toBe(270);
    await expect(page.getByRole('button', { name: /^Printer: DYMO LabelWriter 450 Turbo/ })).toBeVisible();
  } finally {
    await request.dispose();
    await server.stop();
  }
});

test('calibration from printer settings: the arrow answer sets feed_rotation', async ({ page, request }) => {
  await ensureDymo(request, { feed_rotation: 270 });
  await openApp(page);
  await page.getByRole('button', { name: /^Printer: DYMO/ }).click();
  await page.getByRole('menuitem', { name: /Printer settings/ }).click();
  const settings = page.getByRole('dialog', { name: 'Printer settings' });
  await expect(settings.getByRole('radio', { name: '270°' })).toBeChecked();
  await settings.getByRole('button', { name: 'Calibrate…' }).click();

  const dlg = page.getByRole('dialog', { name: /^Calibrate / });
  await dlg.getByRole('button', { name: 'Print calibration label' }).click();
  await expect(dlg.getByText(/^Calibration label sent \(job \d+\)/)).toBeVisible();
  await dlg.getByRole('button', { name: 'The arrow points left' }).click();
  await expect(dlg).toBeHidden();
  await expect.poll(async () => (await getJSON(request, '/api/printers/dymo/settings')).feed_rotation).toBe(90);

  // The editor follows: at 90 the design is turned the other way.
  const rotation = await page.evaluate(async () => (await import('/js/main.js')).app.geo.rotation);
  expect(rotation).toBe(90);
});

test('create a template with one of each object type, save, reload, reopen', async ({ page, request }) => {
  await ensureDymo(request);
  await deleteTemplates(request);
  await openApp(page);

  // Label size from the printer's list, found by catalog number.
  await page.getByRole('button', { name: /^Label: / }).click();
  await page.getByRole('combobox', { name: 'Search label sizes' }).fill('30252');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: /^Label: DYMO 30252/ })).toBeVisible();

  const insert = page.getByRole('toolbar', { name: 'Insert' });
  await insert.getByTitle('Insert text (T)').click();
  const inplace = page.getByRole('textbox', { name: 'Text of the selected object' });
  await expect(inplace).toBeFocused();
  await inplace.fill('Spice rack');
  await page.keyboard.press('Escape');
  await expect(inplace).toBeHidden();
  for (const tool of ['barcode (B)', 'qR code (Q)', 'box (R)', 'line (L)', 'ellipse (E)']) {
    await insert.getByTitle(`Insert ${tool.toLowerCase()}`).click();
  }
  const chooser = page.waitForEvent('filechooser');
  await insert.getByTitle('Insert image (I)').click();
  await (await chooser).setFiles({ name: 'jar.png', mimeType: 'image/png', buffer: logoPng() });

  const layers = page.getByRole('list', { name: 'Objects on the label, top first' }).getByRole('button');
  await expect(layers).toHaveCount(7);

  const name = page.getByRole('textbox', { name: 'Template name' });
  await name.fill('Every object');
  await name.press('Enter');
  await page.keyboard.press('ControlOrMeta+s');
  await expect(toast(page, 'Saved “Every object”')).toBeVisible();

  const saved = await getJSON(request, '/api/templates/every-object');
  expect(saved.objects.map((o) => o.type).sort()).toEqual(['barcode', 'ellipse', 'image', 'line', 'qr', 'rect', 'text']);
  expect(saved.objects.find((o) => o.type === 'text').text).toBe('Spice rack');
  expect(saved.objects.find((o) => o.type === 'image').asset).toMatch(/^[0-9a-f]{64}$/);
  expect(saved.media).toMatchObject({ stock: 'dymo-30252' });

  // A reload reopens the last template, unchanged.
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-ready', 'true');
  await expect(name).toHaveValue('Every object');
  await expect(layers).toHaveCount(7);
  await expect(page.getByRole('button', { name: 'Save (no changes)' })).toBeVisible();

  // A new label, then the saved one again from the template browser.
  await page.getByRole('button', { name: 'New template' }).click();
  await expect(name).toHaveValue(/^Untitled label/);
  await expect(layers).toHaveCount(0);
  await openTemplate(page, 'Every object');
  await expect(layers).toHaveCount(7);
  expect(await page.evaluate(async () => (await import('/js/main.js')).app.dirty)).toBe(false);
});

test('print as PDF and as PWG raster: the fake printer gets the exact bitmap', async ({ page, request }) => {
  await standardSetup(request, { format: 'pdf' });
  await openApp(page);
  await openTemplate(page, 'Shelf tag');
  const expected = await appUploadPBM(page);
  expect(parsePBM(expected)).toMatchObject({ width: PAGE_W, height: PAGE_H });

  // PDF (forced in the settings): page size, print-scaling and pixels.
  let since = lastJobId();
  await topbarPrint(page).click();
  let [job] = await waitForJobs(since, 1);
  await expect(toast(page, `Job ${job.job_id} sent`)).toBeVisible();
  expect(job.document_format).toBe('application/pdf');
  expect(job.job_name).toBe('Shelf tag');
  expect(job.attributes.media).toEqual([KEYWORD]);
  expect(job.attributes['print-scaling']).toEqual(['none']);
  expect(job.attributes.copies).toEqual([1]);
  const pdf = readPdf(jobFile(job, 'pdf'));
  expect([pdf.width, pdf.height]).toEqual([PAGE_W, PAGE_H]);
  expect(pdf.imageMask).toBe(true);
  expect(pdf.mediaBox[0]).toBe(0);
  expect(pdf.mediaBox[1]).toBe(0);
  expect(pdf.mediaBox[2]).toBeCloseTo((PAGE_W * 72) / 300, 3);
  expect(pdf.mediaBox[3]).toBeCloseTo((PAGE_H * 72) / 300, 3);
  expect(pdf.pbm.equals(expected), 'PDF image is the rendered bitmap').toBe(true);
  await expect(toast(page, `Job ${job.job_id} printed`)).toBeVisible({ timeout: 15_000 });

  // PWG raster, chosen in the printer settings dialog.
  await page.getByRole('button', { name: /^Printer: DYMO/ }).click();
  await page.getByRole('menuitem', { name: /Printer settings/ }).click();
  const settings = page.getByRole('dialog', { name: 'Printer settings' });
  await settings.getByRole('radio', { name: 'PWG raster' }).check();
  await expect(settings.getByText(/Labels are sent as PWG raster \(black_1\)/)).toBeVisible();
  await settings.getByRole('button', { name: 'Close' }).click();
  await expect(settings).toBeHidden();

  since = lastJobId();
  await topbarPrint(page).click();
  [job] = await waitForJobs(since, 1);
  expect(job.document_format).toBe('image/pwg-raster');
  expect(job.attributes.media).toEqual([KEYWORD]);
  expect(job.attributes['print-scaling']).toEqual(['none']);
  expect(job.pwg_header).toMatchObject({ width: PAGE_W, height: PAGE_H, bits_per_pixel: 1, resolution: [300, 300] });
  expect(jobFile(job, 'pbm').equals(expected), 'PWG raster is the rendered bitmap').toBe(true);

  // What reached the printer scans.
  const codes = await decodeAll(parsePBM(jobFile(job, 'pbm')), ['Code128', 'QRCode']);
  expect(codes.map((c) => c.text).sort()).toEqual(['RACK-07', 'https://example.com/rack/7']);
});

test('print with variables: the form fills {{item}}', async ({ page, request }) => {
  await standardSetup(request, { format: 'pwg-raster' });
  await openApp(page);
  await openTemplate(page, 'Pantry jar');

  await topbarPrint(page).click();
  const dlg = page.getByRole('dialog', { name: 'Print “Pantry jar”' });
  await expect(dlg).toBeVisible();
  await dlg.getByLabel('Item').fill('Basmati rice');
  await expect(dlg.getByRole('img', { name: 'Label 1 as it will print' })).toBeVisible();
  const since = lastJobId();
  await dlg.getByRole('button', { name: 'Print', exact: true }).click();
  await expect(dlg).toBeHidden();
  const [job] = await waitForJobs(since, 1);
  expect(job.job_name).toBe('Pantry jar');

  const expected = await appUploadPBM(page, { item: 'Basmati rice' }, 1);
  expect(jobFile(job, 'pbm').equals(expected), 'printed bitmap carries the value typed').toBe(true);
  const { history } = await getJSON(request, '/api/history?limit=1');
  expect(history[0]).toMatchObject({ template: 'pantry-jar', vars: { item: 'Basmati rice', n: 1 } });

  // The value is remembered for the next print.
  await topbarPrint(page).click();
  await expect(dlg.getByLabel('Item')).toHaveValue('Basmati rice');
  await dlg.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dlg).toBeHidden();
});

test('CSV batch: three rows, one job each, serial {{n}} counts up', async ({ page, request }) => {
  await standardSetup(request, { format: 'pwg-raster' });
  await openApp(page);
  await openTemplate(page, 'Pantry jar');

  await topbarPrint(page).click();
  const dlg = page.getByRole('dialog', { name: 'Print “Pantry jar”' });
  await dlg.getByRole('tab', { name: 'Batch' }).click();
  await dlg.getByLabel(/^Rows \(CSV/).fill('Item,Shelf\nBasmati rice,A1\n"Sugar, brown",A2\nRolled oats,B7\n');
  await expect(dlg.locator('#csv-summary')).toContainText('3 rows filling {{item}}');
  await expect(dlg.locator('#csv-summary')).toContainText('Ignored column: Shelf');
  await expect(dlg.getByRole('img', { name: /as it will print/ })).toHaveCount(3);
  const printBtn = dlg.getByRole('button', { name: 'Print 3 labels' });
  const since = lastJobId();
  await printBtn.click();
  const jobs = await waitForJobs(since, 3);
  await expect(toast(page, `Jobs ${jobs[0].job_id}–${jobs[2].job_id} sent`)).toBeVisible();

  const rows = ['Basmati rice', 'Sugar, brown', 'Rolled oats'];
  for (const [i, job] of jobs.entries()) {
    const pbm = jobFile(job, 'pbm');
    const expected = await appUploadPBM(page, { item: rows[i] }, i + 1);
    expect(pbm.equals(expected), `row ${i + 1} bitmap`).toBe(true);
    const codes = await decodeAll(parsePBM(pbm), ['Code128']);
    expect(codes.map((c) => c.text)).toEqual([`SN${String(i + 1).padStart(4, '0')}`]);
  }
  const { history } = await getJSON(request, '/api/history?limit=3');
  expect(history.map((h) => [h.vars.item, h.vars.n]).reverse()).toEqual(rows.map((r, i) => [r, i + 1]));
  await expect(toast(page, `Jobs ${jobs[0].job_id}–${jobs[2].job_id} printed`)).toBeVisible({ timeout: 20_000 });
});

test('cancel a job from its notification', async ({ page, request }) => {
  await standardSetup(request);
  await openApp(page);
  await openTemplate(page, 'Shelf tag');

  const since = lastJobId();
  await topbarPrint(page).click();
  const [job] = await waitForJobs(since, 1);
  const note = toast(page, `Job ${job.job_id} sent`);
  await note.getByRole('button', { name: 'Cancel job' }).click();
  await expect(toast(page, `Job ${job.job_id} cancelled`)).toBeVisible({ timeout: 10_000 });
  const { jobs } = await getJSON(request, '/api/printers/dymo/jobs');
  expect(jobs.find((j) => j.id === job.job_id)).toMatchObject({ state: 'canceled', active: false });

  // The jobs panel lists it as cancelled.
  await page.locator('#topbar').getByRole('button', { name: 'Jobs' }).click();
  await expect(page.getByRole('dialog').getByText(/cancel/i).first()).toBeVisible();
});

test('a template with unknown keys opens read-only, with a banner', async ({ page, request }) => {
  await ensureDymo(request);
  await deleteTemplates(request);
  const future = { ...pantryJar(), name: 'From the future', hologram: { shimmer: true } };
  future.objects[0] = { ...future.objects[0], sparkle: 3 };
  await putTemplate(request, 'from-the-future', future);
  // The server keeps what it does not understand.
  expect((await getJSON(request, '/api/templates/from-the-future')).hologram).toEqual({ shimmer: true });

  await openApp(page);
  await openTemplate(page, 'From the future');
  const banner = page.locator('#banners').getByRole('alert');
  await expect(banner).toContainText('Read-only.');
  await expect(banner).toContainText('does not understand');
  await expect(page.getByRole('button', { name: /^Save/ })).toBeDisabled();
  await expect(page.getByRole('toolbar', { name: 'Insert' }).getByRole('button').first()).toBeDisabled();

  // Shortcuts do not change it either.
  const layers = page.getByRole('list', { name: 'Objects on the label, top first' }).getByRole('button');
  await expect(layers).toHaveCount(4);
  await page.locator('#canvas').focus();
  await page.keyboard.press('t');
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Delete');
  await expect(layers).toHaveCount(4);
  expect((await getJSON(request, '/api/templates/from-the-future')).objects).toHaveLength(4);
});

test('queue: add a batch and an MCP label, print all, printed labels leave the queue', async ({ page, request }) => {
  await standardSetup(request, { format: 'pwg-raster' });
  await request.delete('/api/queue');
  await openApp(page);
  await openTemplate(page, 'Pantry jar');

  // Two CSV rows from the print form go into the queue as two items.
  await topbarPrint(page).click();
  const dlg = page.getByRole('dialog', { name: 'Print “Pantry jar”' });
  await dlg.getByRole('tab', { name: 'Batch' }).click();
  await dlg.getByLabel(/^Rows \(CSV/).fill('Item\nBasmati rice\nRolled oats\n');
  await dlg.getByRole('button', { name: 'Add 2 to queue' }).click();
  await expect(dlg).toBeHidden();
  const badge = page.locator('#topbar').getByRole('button', { name: /^Print queue: 2 labels/ });
  await expect(badge).toBeVisible();

  // Another client (an MCP server) adds to the same queue: it shows up without a reload.
  const odd = { ...pantryJar(), name: 'Odd size', media: { width_mm: 50, height_mm: 30, stock: null } };
  const added = await request.post('/api/queue', { data: { items: [{ template: odd, vars: { item: 'Tea' }, source: 'mcp' }] } });
  expect(added.status()).toBe(201);
  await expect(page.locator('#topbar').getByRole('button', { name: /^Print queue: 3 labels/ })).toBeVisible({ timeout: 10_000 });

  await page.locator('#topbar').getByRole('button', { name: /^Print queue/ }).click();
  const panel = page.getByRole('dialog', { name: 'Queue, jobs and history' });
  await expect(panel.getByRole('tab', { name: 'Queue' })).toHaveAttribute('aria-selected', 'true');
  await expect(panel.locator('.queue-item')).toHaveCount(3);
  await expect(panel.getByText('from an AI assistant (MCP)')).toBeVisible();

  // The odd-sized label cannot print on the DYMO: Print all is blocked and names it.
  const since = lastJobId();
  await panel.getByRole('button', { name: 'Print all 3' }).click();
  const blocked = page.getByRole('alertdialog', { name: 'Not printed' });
  await expect(blocked).toContainText('Item 3 (“Odd size”)');
  await blocked.getByRole('button', { name: 'OK' }).click();
  expect(lastJobId()).toBe(since);

  await panel.getByRole('button', { name: 'Remove Odd size from the queue' }).click();
  await expect(panel.locator('.queue-item')).toHaveCount(2);
  await panel.getByRole('button', { name: 'Print all 2' }).click();
  const jobs = await waitForJobs(since, 2);
  await expect(panel.getByText('The queue is empty.', { exact: false })).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('#topbar').getByRole('button', { name: /^Print queue/ })).toBeHidden();

  const rows = ['Basmati rice', 'Rolled oats'];
  for (const [i, job] of jobs.entries()) {
    const expected = await appUploadPBM(page, { item: rows[i] }, i + 1);
    expect(jobFile(job, 'pbm').equals(expected), `queued row ${i + 1} prints its own values`).toBe(true);
  }
  const { history } = await getJSON(request, '/api/history?limit=2');
  expect(history.every((h) => h.queue_id && h.queue_source === 'ui')).toBe(true);
});
