// README screenshots of the running app against the fake printer. Skipped
// unless asked for, because they overwrite files in docs/:
//
//   PEELPRINT_SCREENSHOTS=1 npx playwright test --project=screenshots
//
// Writes docs/screenshot-editor-light.png, docs/screenshot-editor-dark.png
// and docs/screenshot-print-batch.png at 1280 x 800.

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '../lib/test.mjs';
import { ensureDymo, getJSON, putTemplate, uploadAsset, openApp, logoPng } from '../lib/app.mjs';

const DOCS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'docs');

test.skip(!process.env.PEELPRINT_SCREENSHOTS, 'set PEELPRINT_SCREENSHOTS=1 to regenerate the README screenshots');
test.use({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });

function pantryLabel(asset) {
  const text = (id, x, y, w, h, str, extra) => ({
    id, type: 'text', x, y, w, h, rotate: 0, text: str, font: 'Inter', size_pt: 10, weight: 400, italic: false,
    align: 'left', valign: 'middle', fit: 'shrink', line_height: 1.1, invert: false, ...extra,
  });
  return {
    peelprint: 1,
    name: 'Pantry jar',
    media: { width_mm: 88.9, height_mm: 27.86, stock: 'dymo-30252' },
    orientation: 'landscape',
    shape: 'rect',
    variables: [
      { key: 'item', label: 'Item', default: 'Basmati rice' },
      { key: 'origin', label: 'Origin', default: 'Punjab, India' },
      { key: 'best_before', label: 'Best before', default: 'Jun 2027' },
    ],
    objects: [
      // Everything stays inside the fake DYMO's printable area (no warnings).
      { id: 'o1', type: 'rect', x: 2.1, y: 2.1, w: 80.3, h: 24.1, rotate: 0, stroke_mm: 0.5, fill: false, radius_mm: 2 },
      { id: 'o2', type: 'image', x: 4, y: 4.5, w: 11, h: 11, rotate: 0, asset, dither: 'atkinson', threshold: 128, invert: false, fit: 'contain' },
      text('o3', 17, 3.4, 45, 8.4, '{{item}}', { font: 'Archivo Black', size_pt: 20 }),
      text('o4', 17, 11.6, 45, 4.4, '{{origin}} · packed {{today:%d %b %Y}}', { font: 'Atkinson Hyperlegible', size_pt: 8 }),
      { id: 'o5', type: 'line', x: 4, y: 17, x2: 62, y2: 17, stroke_mm: 0.3 },
      text('o6', 4, 18.3, 21, 6.6, 'BEST BEFORE\n{{best_before}}', { font: 'Roboto Condensed', size_pt: 8, weight: 700, line_height: 1.05, invert: true, align: 'center' }),
      { id: 'o7', type: 'barcode', x: 28, y: 18.3, w: 34, h: 6.6, rotate: 0, symbology: 'code128', data: 'PJ-{{n:04}}', show_text: false },
      { id: 'o8', type: 'qr', x: 65, y: 4, w: 15, h: 15, rotate: 0, data: 'https://example.com/pantry/{{n}}', ecc: 'M' },
      text('o9', 64, 19.8, 17, 5, 'No. {{n:04}}', { font: 'JetBrains Mono', size_pt: 7, weight: 700, align: 'center' }),
    ],
  };
}

async function setUp(page, request) {
  await ensureDymo(request, { feed_rotation: 270, format: 'auto' });
  const { templates } = await getJSON(request, '/api/templates');
  for (const t of templates) await request.delete(`/api/templates/${t.slug}`);
  const { hash } = await uploadAsset(request, logoPng());
  await putTemplate(request, 'pantry-jar', pantryLabel(hash));
  await putTemplate(request, 'spice-rack', { ...pantryLabel(hash), name: 'Spice rack' });
  await putTemplate(request, 'freezer-bag', { ...pantryLabel(hash), name: 'Freezer bag', media: { width_mm: 54, height_mm: 25.4, stock: 'dymo-11352' }, objects: [] });
  await page.clock.setFixedTime(new Date('2026-12-15T10:00:00Z'));
  await openApp(page);
  await page.getByTitle('Open Pantry jar').click();
  await expect(page.getByRole('textbox', { name: 'Template name' })).toHaveValue('Pantry jar');
  // Select the item text, so the properties panel shows something.
  await page.getByRole('list', { name: 'Objects on the label, top first' }).getByRole('button', { name: /\{\{item\}\}/ }).click();
  await page.mouse.move(0, 0);
  await page.waitForTimeout(400);
  const warnings = await page.evaluate(async () => (await import('/js/main.js')).app.warnings);
  expect(warnings, 'the screenshot label has no warnings').toEqual([]);
}

test('editor, light theme', async ({ page, request }) => {
  await setUp(page, request);
  await page.screenshot({ path: join(DOCS, 'screenshot-editor-light.png') });
});

test.describe('dark', () => {
  test.use({ colorScheme: 'dark' });
  test('editor, dark theme', async ({ page, request }) => {
    await setUp(page, request);
    await page.screenshot({ path: join(DOCS, 'screenshot-editor-dark.png') });
  });
});

test('print dialog with a CSV batch preview', async ({ page, request }) => {
  await setUp(page, request);
  await page.locator('#topbar').getByRole('button', { name: 'Print', exact: true }).click();
  const dlg = page.getByRole('dialog', { name: 'Print “Pantry jar”' });
  await dlg.getByRole('tab', { name: 'Batch' }).click();
  await dlg.getByLabel(/^Rows \(CSV/).fill([
    'Item,Origin,Best before',
    'Basmati rice,"Punjab, India",Jun 2027',
    'Red lentils,Turkey,Mar 2027',
    'Rolled oats,Scotland,Sep 2027',
    'Black beans,Mexico,Jan 2028',
    'Arborio rice,Italy,Aug 2027',
  ].join('\n'));
  await expect(dlg.getByRole('img', { name: /as it will print/ })).toHaveCount(3);
  await expect(dlg.getByRole('button', { name: 'Print 5 labels' })).toBeEnabled();
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(DOCS, 'screenshot-print-batch.png') });
});
