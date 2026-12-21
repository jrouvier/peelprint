// End-to-end smoke tests (DESIGN.md §9, §10): the real server and the real
// UI in Chromium, printing to the fake IPP printer (tests/fakeipp.py), whose
// saved documents are checked byte for byte against what the app rendered.
//
// Tests share one server, so they run one at a time, and each one first puts
// the server into the state it needs through the HTTP API.

import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '../lib/test.mjs';
import {
  DYMO_URI, ensureDymo, putTemplate, getJSON, uploadAsset, lastJobId, waitForJobs, jobFile, jobPageFile,
  readPdf, openApp, appUploadPBM, toast, logoPng, forgetLoadedMedia,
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

test('printer settings: the queue’s driver options and the lead-in page (D13)', async ({ page, request }) => {
  await ensureDymo(request, { options: null, lead_in_page: null });
  try {
    await openApp(page);
    await page.getByRole('button', { name: /^Printer: DYMO/ }).click();
    await page.getByRole('menuitem', { name: /Printer settings/ }).click();
    const settings = page.getByRole('dialog', { name: 'Printer settings' });

    // From the fake queue's PPD: 0/1 choices read Off/On, and the queue's default is named.
    const paper = settings.getByRole('combobox', { name: 'Continuous Paper' });
    await expect(paper).toHaveValue('');
    await expect(paper.locator('option').first()).toHaveText('Queue default (On)');
    await paper.selectOption({ label: 'Off' });
    await expect.poll(async () => (await getJSON(request, '/api/printers/dymo/settings')).options)
      .toMatchObject({ DymoContinuousPaper: '0' });
    // A choice from the PPD is not repeated as a Name = Value row.
    await expect(settings.getByRole('textbox', { name: 'Option name' })).toHaveCount(0);

    await settings.getByRole('checkbox', { name: 'Start each job with a blank label' }).check();
    await expect.poll(async () => (await getJSON(request, '/api/printers/dymo/settings')).lead_in_page).toBe(true);
    await settings.getByRole('combobox', { name: 'Continuous Paper' }).selectOption({ label: 'Queue default (On)' });
    await expect.poll(async () => (await getJSON(request, '/api/printers/dymo/settings')).options)
      .not.toHaveProperty('DymoContinuousPaper');
  } finally {
    await ensureDymo(request, { options: null, lead_in_page: null });
  }
});

test('a tape roll: the label is as long as its objects or a fixed length, and test prints are short (D14)', async ({ page, request }) => {
  forgetLoadedMedia();
  await request.put('/api/printers/tape/settings', { data: { format: 'pdf', feed_rotation: 90 } });
  await openApp(page);
  await page.getByRole('button', { name: /^Printer: DYMO/ }).click();
  await page.getByRole('menuitemradio', { name: /Tape label maker/ }).click();
  await expect(page.getByRole('button', { name: /^Printer: Tape/ })).toBeVisible();

  // The printer's default "size" is the whole 1.4 m roll: a new label on it
  // is an automatic-length label, 40 mm while it is empty.
  await page.getByRole('button', { name: 'New label' }).click();
  await expect(page.getByRole('button', { name: /^Label: 12\.1 mm continuous/ })).toBeVisible();
  const panel = page.getByRole('complementary', { name: 'Properties' });
  await expect(panel.getByRole('radio', { name: 'Automatic' })).toBeChecked();
  const length = panel.getByRole('textbox', { name: 'Label length in millimetres' });
  await expect(length).toBeDisabled();
  await expect(length).toHaveValue('40');
  await expect(panel.getByRole('radio', { name: 'Along the roll' })).toBeChecked();

  // One box from 2 to 22 mm: the label ends 2 mm after it.
  await page.evaluate(async () => {
    const { app } = await import('/js/main.js');
    app.editor.edit((t) => { t.objects.push({ id: 'b1', type: 'rect', x: 2, y: 3.5, w: 20, h: 5, fill: true }); });
  });
  await expect(length).toHaveValue('24');
  await expect(panel.getByText('24 × 12.1 mm')).toBeVisible();

  // Printed as a custom size of that length (170 dots at 180 dpi), not the roll.
  let since = lastJobId();
  await topbarPrint(page).click();
  let [job] = await waitForJobs(since, 1);
  expect(job.attributes.media).toEqual(['custom_12.14x23.99mm_12.14x23.99mm']);
  let pdf = readPdf(jobFile(job, 'pdf'));
  expect([pdf.width, pdf.height]).toEqual([86, 170]);

  // A fixed length, whatever is on the label.
  await panel.getByRole('radio', { name: 'Fixed' }).check();
  await expect(length).toBeEnabled();
  await length.fill('30');
  await length.press('Enter');
  await expect(panel.getByText('30 × 12.1 mm')).toBeVisible();
  since = lastJobId();
  await topbarPrint(page).click();
  [job] = await waitForJobs(since, 1);
  expect(job.attributes.media).toEqual(['custom_12.14x30.06mm_12.14x30.06mm']);
  pdf = readPdf(jobFile(job, 'pdf'));
  expect([pdf.width, pdf.height]).toEqual([86, 213]);

  // Back to automatic, across the roll: the box's 3.5 to 8.5 mm now counts.
  await panel.getByRole('radio', { name: 'Automatic' }).check();
  await panel.getByRole('radio', { name: 'Across the roll' }).check();
  await expect(length).toHaveValue('12');
  await expect(panel.getByText('12.1 × 12 mm')).toBeVisible();

  // A test print on the roll is a short label, not 1.4 m of tape.
  since = lastJobId();
  await page.getByRole('button', { name: /^Printer: Tape/ }).click();
  await page.getByRole('menuitem', { name: /Printer settings/ }).click();
  const settings = page.getByRole('dialog', { name: 'Printer settings' });
  await settings.getByRole('button', { name: 'Print pixel test' }).click();
  [job] = await waitForJobs(since, 1);
  expect(job.attributes.media).toEqual(['custom_12.14x39.93mm_12.14x39.93mm']);
  pdf = readPdf(jobFile(job, 'pdf'));
  expect([pdf.width, pdf.height]).toEqual([86, 283]);
});

test('an SVG is only ever a picture: nothing in it runs or loads (DESIGN.md §8)', async ({ page, request }) => {
  await ensureDymo(request);
  await openApp(page);
  const probes = [];
  page.on('request', (r) => { if (r.url().includes('svg-probe')) probes.push(r.url()); });
  const result = await page.evaluate(async () => {
    const { rasterizeSvg, loadImage } = await import(new URL('js/assets.js', document.baseURI).href);
    const hit = (how) => `window.__svgRan = parent.__svgRan = top.__svgRan = '${how}'`;
    const svg = `<?xml version="1.0"?>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="40" height="20" onload="${hit('onload')}">
  <script>${hit('script')}</script>
  <script href="/svg-probe.js"/>
  <style>@import url("/svg-probe.css"); rect { background: url("/svg-probe-bg.png") }</style>
  <rect width="20" height="20" fill="#000" onclick="${hit('onclick')}"/>
  <image href="/svg-probe.png" width="5" height="5" onerror="${hit('image')}"/>
  <a xlink:href="javascript:${hit('link')}"><rect x="20" width="20" height="20" fill="#fff"/></a>
  <animate attributeName="x" begin="0s" dur="1s" onbegin="${hit('animate')}"/>
  FOREIGN
</svg>`;
    const foreign = `<foreignObject width="1" height="1"><body xmlns="http://www.w3.org/1999/xhtml">
      <img src="/svg-probe-html.png" onerror="${hit('foreign img')}"/><iframe src="javascript:${hit('iframe')}"></iframe>
      <script>${hit('foreign script')}</` + `script></body></foreignObject>`;
    const plain = svg.replace('FOREIGN', '');
    const { blob, width, height } = await rasterizeSvg(plain, { maxPx: 40, background: '#fff' });
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(await createImageBitmap(blob), 0, 0);
    const pixel = (x, y) => Array.from(ctx.getImageData(x, y, 1, 1).data);
    // As a stored asset comes back: bytes the server does not call an image.
    const loaded = await loadImage(new Blob([plain], { type: 'application/octet-stream' }));
    // HTML inside the SVG: drawn or refused, as the browser decides, but never run.
    const withHtml = await rasterizeSvg(svg.replace('FOREIGN', foreign), { maxPx: 40 }).then(() => 'drawn', (e) => e.name);
    await new Promise((resolve) => setTimeout(resolve, 500));
    return {
      type: blob.type, size: [width, height], left: pixel(5, 10), right: pixel(30, 10),
      loaded: [loaded.width, loaded.height], withHtml, ran: window.__svgRan ?? null,
    };
  });
  expect(result.ran).toBeNull();
  expect(probes).toEqual([]);
  expect(result).toMatchObject({
    type: 'image/png', size: [40, 20], left: [0, 0, 0, 255], right: [255, 255, 255, 255], loaded: [1800, 900],
  });
  expect(['drawn', 'SecurityError']).toContain(result.withHtml);
  // The listener does see a request when the page makes one.
  await page.evaluate(() => fetch('/api/printers?svg-probe-control'));
  expect(probes).toHaveLength(1);
});

test('padding: a picture is scaled and cut to the box less its padding', async ({ page, request }) => {
  await ensureDymo(request);
  await openApp(page);
  // A solid black picture shows exactly where an image object draws. At
  // 254 dpi 1 mm is 10 dots: a 5 mm box at 1 mm is dots 10 to 60.
  const bounds = await page.evaluate(async () => {
    const { renderDetailed } = await import('/js/render.js');
    const picture = new OffscreenCanvas(40, 20);
    const g = picture.getContext('2d');
    g.fillStyle = '#000';
    g.fillRect(0, 0, 40, 20);
    const draw = (extra) => {
      const { bitmap } = renderDetailed({
        peelprint: 1, name: 't', media: { width_mm: 10, height_mm: 10 }, shape: 'rect', variables: [],
        objects: [{ id: 'i', type: 'image', x: 1, y: 1, w: 5, h: 5, asset: 'p', dither: 'threshold', ...extra }],
      }, {}, { dpi: 254, images: { p: picture } });
      let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
      for (let y = 0; y < bitmap.height; y++) for (let x = 0; x < bitmap.width; x++) {
        if (!bitmap.data[y * bitmap.width + x]) continue;
        x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x + 1); y1 = Math.max(y1, y + 1);
      }
      return [x0, y0, x1, y1];
    };
    return {
      stretch: draw({ fit: 'stretch' }),
      stretchPadded: draw({ fit: 'stretch', padding_mm: 1 }),
      coverPadded: draw({ fit: 'cover', padding_mm: 1 }),
      containPadded: draw({ fit: 'contain', padding_mm: 1 }),
      turnedPadded: draw({ fit: 'contain', padding_mm: 1, rotate: 90 }),
    };
  });
  expect(bounds).toEqual({
    stretch: [10, 10, 60, 60],
    stretchPadded: [20, 20, 50, 50],
    coverPadded: [20, 20, 50, 50],
    // Twice as wide as high: 30 x 15 dots in the middle of the 30-dot frame
    // (the odd dot left over goes above it, and to the right when turned).
    containPadded: [20, 28, 50, 43],
    turnedPadded: [27, 20, 42, 50],
  });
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

  // An icon is chosen from the bundled library: Enter takes the best match.
  await insert.getByTitle('Insert icon (C)').click();
  const picker = page.getByRole('dialog', { name: 'Choose an icon' });
  await expect(picker.getByRole('status')).toContainText(/7,\d{3} icons/);
  await picker.getByRole('searchbox', { name: 'Search icons' }).fill('zzzz');
  await expect(picker.getByRole('status')).toHaveText('No icon matches. Try another word.');
  await picker.getByRole('searchbox', { name: 'Search icons' }).fill('alert');
  await expect(picker.getByRole('button', { name: 'alert', exact: true })).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(picker).toBeHidden();
  const panel = page.locator('#panel');
  await expect(panel.locator('.icon-name')).toHaveText('alert');
  // Change it: the current icon is marked, and a click picks another.
  await panel.getByRole('button', { name: 'Change…' }).click();
  const changer = page.getByRole('dialog', { name: 'Change the icon' });
  await changer.getByRole('combobox', { name: 'Category' }).selectOption({ label: 'Food / Drink' });
  await changer.getByRole('searchbox', { name: 'Search icons' }).fill('fork knife');
  await changer.getByRole('button', { name: 'silverware fork knife', exact: true }).click();
  await expect(panel.locator('.icon-name')).toHaveText('silverware fork knife');
  await expect(panel.locator('.panel-info')).toContainText(/Drawn [\d.]+ mm \(\d+ dots\) across/);

  // Padding is none to begin with; 1 mm of it (12 dots at 300 dpi) on every
  // side draws the icon 24 dots smaller in the same box.
  const dots = async () => Number(/\((\d+) dots\)/.exec(await panel.locator('.panel-info').textContent())?.[1]);
  const unpadded = await dots();
  const padding = panel.getByRole('textbox', { name: 'Padding' });
  await expect(padding).toHaveValue('0');
  await padding.fill('1');
  await padding.press('Tab');
  await expect.poll(dots).toBe(unpadded - 24);

  const layers = page.getByRole('list', { name: 'Objects on the label, top first' }).getByRole('button');
  await expect(layers).toHaveCount(8);
  await expect(layers.first()).toHaveText('Icon silverware fork knife');

  const name = page.getByRole('textbox', { name: 'Template name' });
  await name.fill('Every object');
  await name.press('Enter');
  await page.keyboard.press('ControlOrMeta+s');
  await expect(toast(page, 'Saved “Every object”')).toBeVisible();

  const saved = await getJSON(request, '/api/templates/every-object');
  expect(saved.objects.map((o) => o.type).sort()).toEqual(['barcode', 'ellipse', 'icon', 'image', 'line', 'qr', 'rect', 'text']);
  const savedIcon = saved.objects.find((o) => o.type === 'icon');
  expect(savedIcon.icon).toBe('mdi:silverware-fork-knife');
  expect(savedIcon.path).toMatch(/^M[\d.]/);
  expect(savedIcon.w).toBe(savedIcon.h);
  expect(savedIcon.padding_mm).toBe(1);
  expect(saved.objects.find((o) => o.type === 'text').padding_mm).toBe(0);
  expect(saved.objects.find((o) => o.type === 'text').text).toBe('Spice rack');
  expect(saved.objects.find((o) => o.type === 'image').asset).toMatch(/^[0-9a-f]{64}$/);
  expect(saved.media).toMatchObject({ stock: 'dymo-30252' });

  // A reload reopens the last template, unchanged.
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-ready', 'true');
  await expect(name).toHaveValue('Every object');
  await expect(layers).toHaveCount(8);
  await expect(page.getByRole('button', { name: 'Save (no changes)' })).toBeVisible();

  // A new label, then the saved one again from the template browser.
  await page.getByRole('button', { name: 'New template' }).click();
  await expect(name).toHaveValue(/^Untitled label/);
  await expect(layers).toHaveCount(0);
  await openTemplate(page, 'Every object');
  await expect(layers).toHaveCount(8);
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

  // \n typed in a value is a line break, the same as a real one.
  const typed = await appUploadPBM(page, { item: 'Basmati\\nrice' }, 1);
  expect(typed.equals(await appUploadPBM(page, { item: 'Basmati\nrice' }, 1)), 'backslash-n breaks the line').toBe(true);
  expect(typed.equals(await appUploadPBM(page, { item: 'Basmati rice' }, 1))).toBe(false);
  const { history } = await getJSON(request, '/api/history?limit=1');
  expect(history[0]).toMatchObject({ template: 'pantry-jar', vars: { item: 'Basmati rice', n: 1 } });

  // The value is remembered for the next print.
  await topbarPrint(page).click();
  await expect(dlg.getByLabel('Item')).toHaveValue('Basmati rice');
  await expect(dlg.getByText('in a value to start a new line.')).toBeVisible();
  await dlg.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dlg).toBeHidden();
});

test('an icon chosen when printing: a variable names it, the print form has the chooser', async ({ page, request }) => {
  await standardSetup(request, { format: 'pwg-raster' });
  await openApp(page);
  await page.getByRole('button', { name: 'New label' }).click();

  await page.getByRole('toolbar', { name: 'Insert' }).getByTitle('Insert icon (C)').click();
  const picker = page.getByRole('dialog', { name: 'Choose an icon' });
  await picker.getByRole('searchbox', { name: 'Search icons' }).fill('alert');
  await picker.getByRole('button', { name: 'alert', exact: true }).click();

  // Hand the choice to a new variable: the icon on screen becomes its default.
  const panel = page.locator('#panel');
  await panel.getByLabel('Which icon').selectOption({ label: 'Chosen when printing (new variable)…' });
  await expect(panel.locator('.icon-name')).toHaveText('{{icon}}');
  await expect(panel.locator('.panel-info')).toContainText('Showing “mdi:alert”');
  await expect(panel.getByLabel('Which icon')).toHaveValue('var:icon');

  const name = page.getByRole('textbox', { name: 'Template name' });
  await name.fill('Hazard');
  await name.press('Enter');
  await page.keyboard.press('ControlOrMeta+s');
  await expect(toast(page, 'Saved “Hazard”')).toBeVisible();
  const saved = await getJSON(request, '/api/templates/hazard');
  expect(saved.variables).toEqual([{ key: 'icon', label: 'Icon', default: 'mdi:alert' }]);
  expect(saved.objects[0].icon).toBe('{{icon}}');
  expect(saved.objects[0].path).toBeUndefined();
  const withAlert = await appUploadPBM(page, {}, 1);

  // The print form offers the chooser for that variable.
  await topbarPrint(page).click();
  const dlg = page.getByRole('dialog', { name: 'Print “Hazard”' });
  const field = dlg.getByLabel('Icon', { exact: true });
  await expect(field).toHaveValue('mdi:alert');
  await dlg.getByRole('button', { name: 'Choose an icon for Icon' }).click();
  const chooser = page.getByRole('dialog', { name: 'Choose an icon' });
  await chooser.getByRole('searchbox', { name: 'Search icons' }).fill('recycle');
  await chooser.getByRole('button', { name: 'recycle', exact: true }).click();
  await expect(field).toHaveValue('mdi:recycle');
  await expect(dlg.locator('.icon-value-glyph svg')).toBeVisible();

  const since = lastJobId();
  await dlg.getByRole('button', { name: 'Print', exact: true }).click();
  await expect(dlg).toBeHidden();
  const [job] = await waitForJobs(since, 1);
  const expected = await appUploadPBM(page, { icon: 'mdi:recycle' }, 1);
  expect(expected.equals(withAlert)).toBe(false);
  expect(jobFile(job, 'pbm').equals(expected), 'the chosen icon is what printed').toBe(true);

  // A name that is not an icon never reaches the printer.
  await topbarPrint(page).click();
  await field.fill('no such icon');
  await expect(dlg.locator('.icon-value-glyph.unknown')).toBeVisible();
  await dlg.getByRole('button', { name: 'Print', exact: true }).click();
  const blocked = page.getByRole('alertdialog', { name: 'Not printed' });
  await expect(blocked).toContainText('There is no icon named "no such icon"');
  expect(lastJobId()).toBe(since + 1);
});

test('CSV batch: three rows, one job of three pages, serial {{n}} counts up', async ({ page, request }) => {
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
  const [job] = await waitForJobs(since, 1);
  expect(job.pwg_pages).toBe(3);
  await expect(toast(page, `Job ${job.job_id} sent`)).toBeVisible();

  const rows = ['Basmati rice', 'Sugar, brown', 'Rolled oats'];
  for (let i = 0; i < rows.length; i++) {
    const pbm = jobPageFile(job, i + 1);
    const expected = await appUploadPBM(page, { item: rows[i] }, i + 1);
    expect(pbm.equals(expected), `row ${i + 1} bitmap`).toBe(true);
    const codes = await decodeAll(parsePBM(pbm), ['Code128']);
    expect(codes.map((c) => c.text)).toEqual([`SN${String(i + 1).padStart(4, '0')}`]);
  }
  const { history } = await getJSON(request, '/api/history?limit=3');
  expect(history.map((h) => [h.vars.item, h.vars.n]).reverse()).toEqual(rows.map((r, i) => [r, i + 1]));
  expect(history.every((h) => h.job_id === job.job_id)).toBe(true);
  await expect(toast(page, `Job ${job.job_id} printed`)).toBeVisible({ timeout: 20_000 });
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
  // One job: the printer feeds both labels without stopping in between.
  const [job] = await waitForJobs(since, 1);
  expect(job.pwg_pages).toBe(2);
  await expect(panel.getByText('The queue is empty.', { exact: false })).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('#topbar').getByRole('button', { name: /^Print queue/ })).toBeHidden();

  const rows = ['Basmati rice', 'Rolled oats'];
  for (let i = 0; i < rows.length; i++) {
    const expected = await appUploadPBM(page, { item: rows[i] }, i + 1);
    expect(jobPageFile(job, i + 1).equals(expected), `queued row ${i + 1} prints its own values`).toBe(true);
  }
  const { history } = await getJSON(request, '/api/history?limit=2');
  expect(history.every((h) => h.queue_id && h.queue_source === 'ui')).toBe(true);
});

test('queue of two label sizes: the loaded roll first, then a pause to change it', async ({ page, request, consoleGuard }) => {
  // The server answers 409 media_change when the roll is to be changed; the app asks.
  consoleGuard.allow(/status of 409/);
  await standardSetup(request, { format: 'pwg-raster' });
  await request.delete('/api/queue');
  const { printers } = await getJSON(request, '/api/printers');
  const dymo = printers.find((p) => p.id === 'dymo');
  // A second DYMO size, in design (landscape) orientation.
  const small = dymo.capabilities.media.find((m) => /DYMO/.test(m.name) && !/30252/.test(m.name) && m.width_mm < m.height_mm && m.height_mm < 60);
  const smallTag = {
    ...pantryJar(), name: 'Small tag', media: { width_mm: small.height_mm, height_mm: small.width_mm, stock: null },
    objects: [{ id: 'o1', type: 'text', x: 8, y: 6, w: 20, h: 8, rotate: 0, text: '{{item}}', font: 'Inter', size_pt: 10, weight: 400, italic: false, align: 'left', valign: 'middle', fit: 'shrink', line_height: 1.1, invert: false }],
  };
  await openApp(page);

  // A shelf tag puts the 30252 roll on record.
  await openTemplate(page, 'Shelf tag');
  let since = lastJobId();
  await topbarPrint(page).click();
  await waitForJobs(since, 1);

  const items = [
    { template: smallTag, vars: { item: 'A' } },
    { template: pantryJar(), vars: { item: 'B' } },
    { template: smallTag, vars: { item: 'C' } },
  ];
  expect((await request.post('/api/queue', { data: { items } })).status()).toBe(201);
  await page.locator('#topbar').getByRole('button', { name: /^Print queue: 3 labels/ }).click({ timeout: 10_000 });
  const panel = page.getByRole('dialog', { name: 'Queue, jobs and history' });
  since = lastJobId();
  await panel.getByRole('button', { name: 'Print all 3' }).click();

  // The label for the loaded roll goes first; then the roll change is asked for.
  const ask = page.getByRole('dialog', { name: 'Change the label roll' });
  await expect(ask).toContainText(`Load a roll of ${small.name} labels`);
  await expect(ask).toContainText('for the next 2 labels');
  const [first] = await waitForJobs(since, 1);
  expect(first.pwg_pages).toBe(1);
  await ask.getByRole('button', { name: 'Roll changed, print' }).click();
  const [, second] = await waitForJobs(since, 2);
  expect(second.pwg_pages).toBe(2);
  expect(second.pwg_header.page_size_name).toBe(small.keyword);
  await expect(panel.getByText('The queue is empty.', { exact: false })).toBeVisible({ timeout: 10_000 });
  expect((await getJSON(request, '/api/printers')).printers.find((p) => p.id === 'dymo').loaded_media.media).toBe(small.keyword);

  // Back to 30252: the Print button asks too, and Stop sends nothing.
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  since = lastJobId();
  await topbarPrint(page).click();
  const again = page.getByRole('dialog', { name: 'Change the label roll' });
  await expect(again).toContainText(`last printed on ${small.name} labels`);
  await again.getByRole('button', { name: 'Stop' }).click();
  await expect(toast(page, 'Not printed: waiting for a roll of')).toBeVisible();
  expect(lastJobId()).toBe(since);
});

test('label sizes: starred and recently printed sizes lead the list; New starts an empty label', async ({ page, request }) => {
  await standardSetup(request, { favorite_media: [] });
  await openApp(page);
  await openTemplate(page, 'Pantry jar');

  // Print once, so this size is the most recently printed one. The list of
  // prints reaches the page a moment after the label reaches the printer, and
  // here it is held back so the size list is certainly open before it does:
  // an open list has to take the new order up.
  await page.route('**/api/history*', async (route) => {
    await new Promise((done) => setTimeout(done, 700));
    await route.continue();
  });
  const since = lastJobId();
  await topbarPrint(page).click();
  const form = page.getByRole('dialog', { name: 'Print “Pantry jar”' });
  await form.getByRole('button', { name: 'Print', exact: true }).click();
  await expect(form).toBeHidden();
  await waitForJobs(since, 1);

  const mediaBtn = page.getByRole('button', { name: /^Label: / });
  await mediaBtn.click();
  const list = page.getByRole('listbox', { name: 'Label sizes' });
  const groups = list.locator('.media-group');
  await expect(groups.first()).toHaveText('Recently printed');
  await expect(list.getByRole('option').first()).toContainText('30252');
  await expect(page.getByText('Star the sizes you have to keep them at the top.')).toBeVisible();

  // Star a size from further down: it moves to the top and is stored on the server.
  const target = list.locator('.media-group', { hasText: 'Label stock' }).locator('xpath=following-sibling::*[1]');
  const targetName = await target.locator('.media-name').textContent();
  await target.getByRole('button', { name: `Add ${targetName} to your labels` }).click();
  await expect(groups.first()).toHaveText('Your labels');
  await expect(list.getByRole('option').first()).toContainText(targetName);
  await expect(page.getByText('Star the sizes you have to keep them at the top.')).toBeHidden();
  const { printers } = await getJSON(request, '/api/printers');
  expect(printers.find((p) => p.id === 'dymo').settings.favorite_media).toHaveLength(1);

  // It is still there after a reload, and choosing it changes the label.
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-ready', 'true');
  await mediaBtn.click();
  await expect(groups.first()).toHaveText('Your labels');
  await list.getByRole('option').first().click();
  await expect(page.getByRole('button', { name: `Label: ${targetName}`, exact: false })).toBeVisible();

  // Unstar it again.
  await mediaBtn.click();
  await list.getByRole('button', { name: `Remove ${targetName} from your labels` }).click();
  await expect(groups.first()).toHaveText('Recently printed');
  await page.keyboard.press('Escape');

  // New: an empty label, after asking about the unsaved size change.
  await page.getByRole('button', { name: 'New label' }).click();
  await page.getByRole('button', { name: 'Discard changes' }).click();
  const name = page.getByRole('textbox', { name: 'Template name' });
  await expect(name).toHaveValue(/^Untitled label/);
  await expect(page.getByRole('list', { name: 'Objects on the label, top first' }).getByRole('button')).toHaveCount(0);
  // A reload does not bring the old label back.
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-ready', 'true');
  await expect(name).toHaveValue(/^Untitled label/);
});

test('queue: preview a label full size, edit it and put it back in its place', async ({ page, request }) => {
  await standardSetup(request);
  await request.delete('/api/queue');
  const jar = pantryJar();
  const added = await request.post('/api/queue', {
    data: { items: [{ template: jar, vars: { item: 'Basmati rice' }, source: 'mcp' }, { template: jar, vars: { item: 'Rolled oats' } }] },
  });
  expect(added.status()).toBe(201);
  const [first, second] = (await added.json()).items;
  await openApp(page);

  await page.locator('#topbar').getByRole('button', { name: /^Print queue/ }).click();
  const panel = page.getByRole('dialog', { name: 'Queue, jobs and history' });
  await expect(panel.locator('.queue-item')).toHaveCount(2);

  // A click on the thumbnail shows the label large.
  await panel.getByRole('button', { name: 'Show Pantry jar full size' }).first().click();
  const preview = page.getByRole('dialog', { name: 'Pantry jar' });
  const big = preview.getByRole('img', { name: 'Pantry jar as it will print' });
  await expect(big).toBeVisible();
  await expect(preview).toContainText('item: Basmati rice');
  expect((await big.boundingBox()).width).toBeGreaterThan(300);
  await preview.getByRole('button', { name: 'Close' }).click();
  await expect(preview).toBeHidden();

  // Edit opens it in the editor; the queue keeps it until it is put back.
  await panel.getByRole('button', { name: 'Edit Pantry jar' }).first().click();
  await expect(panel).toBeHidden();
  const banner = page.locator('#banners .banner-queue');
  await expect(banner).toContainText('Editing a queued label.');
  await banner.getByRole('button', { name: 'Update in queue…' }).click();
  const form = page.getByRole('dialog', { name: 'Update “Pantry jar” in the queue' });
  await expect(form.getByRole('tab')).toHaveCount(0);
  await expect(form.getByRole('button', { name: /^Print/ })).toHaveCount(0);
  const field = form.getByRole('textbox').first();
  await expect(field).toHaveValue('Basmati rice');
  await field.fill('Jasmine rice');
  await form.getByRole('button', { name: 'Update in queue' }).click();
  await expect(form).toBeHidden();
  await expect(banner).toBeHidden();

  const { items } = await getJSON(request, '/api/queue');
  expect(items).toHaveLength(2);
  expect(items[0].id).not.toBe(first.id);
  expect(items[0].vars).toEqual({ item: 'Jasmine rice' });
  expect(items[0].added).toBe(first.added);
  expect(items[1].id).toBe(second.id);
});

test('a font dropped into the fonts folder is offered in the editor and drawn', async ({ page, request }) => {
  await standardSetup(request);
  // docs/fonts.md: one folder per family; the style comes from the file name.
  const dir = join(process.env.PEELPRINT_E2E_DATA, 'fonts', 'Test Face');
  mkdirSync(dir, { recursive: true });
  copyFileSync(fileURLToPath(new URL('../../peelprint/static/fonts/b612/B612-Bold.woff2', import.meta.url)), join(dir, 'TestFace-Bold.woff2'));
  try {
    const listed = await getJSON(request, '/api/fonts');
    expect(listed.families.map((f) => f.family)).toEqual(['Test Face']);
    const jar = { ...pantryJar(), name: 'Font test' };
    jar.objects = jar.objects.map((o) => (o.type === 'text' ? { ...o, font: 'Test Face', weight: 700, italic: false } : o));
    await putTemplate(request, 'font-test', jar);

    await openApp(page);
    await openTemplate(page, 'Font test');
    await expect.poll(() => page.evaluate(() => [...document.fonts]
      .some((f) => f.family.replace(/"/g, '') === 'Test Face' && f.status === 'loaded'))).toBe(true);
    await page.getByRole('list', { name: 'Objects on the label, top first' }).getByRole('button', { name: '{{item}}' }).click();
    const font = page.getByLabel('Font', { exact: true });
    await expect(font).toHaveValue('Test Face');
    await expect(font.locator('option', { hasText: 'not installed' })).toHaveCount(0);
    await expect(page.getByText(/Drawn with Inter/)).toHaveCount(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
