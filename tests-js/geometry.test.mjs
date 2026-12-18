// geometry.js and preflight.js: the layout and print checks shared by the web
// app and the MCP server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  matchMedia, pageRotation, designMargins, computeGeometry, marginWarnings, printBlocker, fmtSize,
} from '../peelprint/static/js/geometry.js';
import {
  labelIssues, runPreflight, issueLines, geometryIssue, jobPage, JobBatcher, groupByMedia, LabelProblem,
} from '../peelprint/static/js/preflight.js';
import { createBitmap, unpack1bit, base64ToBytes } from '../peelprint/static/js/bitmap.js';

// The DYMO 30252 as the fake CUPS queue advertises it: page orientation.
const ADDRESS = {
  keyword: 'custom_27.86x88.9mm_27.86x88.9mm', name: 'DYMO 30252 Address', stock: 'dymo-30252',
  width_mm: 27.86, height_mm: 88.9, width_px: 329, height_px: 1050,
  margins_mm: { top: 5.84, right: 1.02, bottom: 1.52, left: 1.52 },
};
const SQUARE = { keyword: 'sq', name: 'Square', width_mm: 25, height_mm: 25, margins_mm: null };
const printer = (feed = 270, extra = {}) => ({
  id: 'dymo', name: 'DYMO',
  capabilities: { resolution_default: { x: 300, y: 300 }, resolutions: [{ x: 300, y: 300 }], media: [ADDRESS, SQUARE] },
  settings: { feed_rotation: feed }, resolved: {}, ...extra,
});
const template = (w = 88.9, h = 28.6, objects = []) => ({
  peelprint: 1, name: 'T', media: { width_mm: w, height_mm: h, stock: 'dymo-30252' }, variables: [], objects,
});

test('matchMedia finds a size either way round, and by stock with more slack', () => {
  assert.equal(matchMedia({ width_mm: 88.9, height_mm: 27.9 }, [ADDRESS]), ADDRESS);
  assert.equal(matchMedia({ width_mm: 28.0, height_mm: 88.9 }, [ADDRESS]), ADDRESS);
  assert.equal(matchMedia({ width_mm: 89.9, height_mm: 28.6 }, [ADDRESS]), null);
  assert.equal(matchMedia({ width_mm: 89.9, height_mm: 28.6, stock: 'dymo-30252' }, [ADDRESS]), ADDRESS);
  assert.equal(matchMedia(null, [ADDRESS]), null);
});

test('pageRotation keeps feed_rotation for a landscape design on a portrait page', () => {
  const tm = { width_mm: 88.9, height_mm: 28.6 };
  assert.equal(pageRotation(tm, ADDRESS, 270), 270);
  assert.equal(pageRotation(tm, ADDRESS, 90), 90);
  // Designed portrait on the same media: a quarter turn less.
  assert.equal(pageRotation({ width_mm: 28.6, height_mm: 88.9 }, ADDRESS, 270), 180);
  assert.equal(pageRotation({ width_mm: 28.6, height_mm: 88.9 }, ADDRESS, 90), 0);
  assert.equal(pageRotation({ width_mm: 25, height_mm: 25 }, SQUARE, -90), 270);
});

test('designMargins turns page margins into design orientation', () => {
  const m = { top: 1, right: 2, bottom: 3, left: 4 };
  assert.deepEqual(designMargins(m, 0), m);
  assert.deepEqual(designMargins(m, 90), { top: 2, right: 3, bottom: 4, left: 1 });
  assert.deepEqual(designMargins(m, 270), { top: 4, right: 1, bottom: 2, left: 3 });
  assert.equal(designMargins(null, 90), null);
});

test('computeGeometry lays a template out on the printer media', () => {
  const geo = computeGeometry(template(), printer());
  assert.equal(geo.media, ADDRESS);
  assert.equal(geo.problem, null);
  assert.equal(geo.rotation, 270);
  assert.deepEqual([geo.widthPx, geo.heightPx, geo.dpi, geo.dpiParam], [1050, 329, 300, null]);
  assert.deepEqual([geo.labelW, geo.labelH], [88.9, 27.86]);
  assert.deepEqual(geo.margins, { top: 1.52, right: 5.84, bottom: 1.02, left: 1.52 });
  assert.equal(printBlocker(geo, printer()), null);

  const missing = computeGeometry(template(50, 30), printer());
  assert.equal(missing.media, null);
  assert.match(missing.problem, /has no 50 × 30 mm label/);
  assert.match(computeGeometry(template(), null).problem, /No printer/);
  assert.match(computeGeometry(template(), { name: 'P', capabilities: null, error: 'down' }).problem, /offline: down/);
  assert.equal(printBlocker(geo, printer(270, { resolved: { format_error: 'no PDF' } })), 'no PDF');
  assert.equal(fmtSize(88.94, 28.6), '88.9 × 28.6 mm');
});

test('computeGeometry picks a square resolution when the default is not', () => {
  const p = printer();
  p.capabilities.resolution_default = { x: 300, y: 600 };
  p.capabilities.resolutions = [{ x: 300, y: 600 }, { x: 203, y: 203 }];
  const geo = computeGeometry(template(), p);
  assert.equal(geo.dpi, 203);
  assert.equal(geo.dpiParam, 203);
  assert.equal(geo.widthPx, Math.round((88.9 / 25.4) * 203));
});

test('marginWarnings blames ink in or near the unprintable edge', () => {
  const geo = { labelW: 10, labelH: 10, margins: { top: 1, right: 1, bottom: 1, left: 1 } };
  const bitmap = createBitmap(100, 100); // 10 px per mm
  const t = template(10, 10, [
    { id: 'in', type: 'rect', x: 3, y: 3, w: 4, h: 4 },
    { id: 'near', type: 'rect', x: 1.2, y: 5, w: 1, h: 1 },
    { id: 'out', type: 'rect', x: 0, y: 8, w: 1, h: 1 },
  ]);
  const ink = (x, y) => { bitmap.data[y * 100 + x] = 1; };
  ink(50, 50); ink(13, 55); ink(5, 85);
  const warnings = marginWarnings(t, bitmap, geo);
  assert.deepEqual(warnings.map((w) => [w.objectId, w.code]), [['near', 'near-printable-edge'], ['out', 'outside-printable']]);
  assert.deepEqual(marginWarnings(t, bitmap, { ...geo, margins: null }), []);
});

test('labelIssues sorts render warnings into hard and soft', () => {
  const t = template(10, 10, [{ id: 'b', type: 'barcode' }, { id: 'x', type: 'text' }]);
  const result = {
    warnings: [
      { code: 'barcode-error', objectId: 'b', message: 'bad data' },
      { code: 'font-substituted', objectId: 'x', message: 'Drawn with Inter' },
      { code: 'text-overflow', objectId: 'x', message: 'does not fit' },
      { code: 'undefined-variable', objectId: 'x', message: '{{a}}' },
    ],
  };
  const issues = labelIssues(t, result, { failedFonts: [{ family: 'Inter', weight: 700, italic: false }] });
  assert.deepEqual(issues.map((i) => [i.hard, i.code, i.message]), [
    [true, 'font-failed', 'The font Inter 700 could not be loaded, so text would print in the wrong typeface.'],
    [true, 'barcode-error', 'Barcode: bad data'],
    [false, 'font-substituted', 'Text: Drawn with Inter'],
  ]);
  assert.deepEqual(geometryIssue('No such label'), { hard: true, code: 'media-unavailable', message: 'No such label' });
  assert.equal(geometryIssue(null), null);
  assert.equal(new LabelProblem(issues).message, issues[0].message);
});

test('runPreflight collects issues per row, survives throws and stops on request', async () => {
  const items = ['ok', 'soft', 'hard', 'throw'];
  const check = async (item) => {
    if (item === 'throw') throw new Error('boom');
    if (item === 'soft') return [{ hard: false, code: 'font-substituted', message: 's' }];
    if (item === 'hard') return [{ hard: true, code: 'barcode-error', message: 'h' }];
    return [];
  };
  const progress = [];
  const report = await runPreflight(items, check, { onProgress: (d, t) => progress.push([d, t]) });
  assert.equal(report.checked, 4);
  assert.equal(report.stopped, false);
  assert.deepEqual(report.soft.map((i) => i.row), [2]);
  assert.deepEqual(report.hard.map((i) => [i.row, i.code]), [[3, 'barcode-error'], [4, 'object-error']]);
  assert.match(report.hard[1].message, /boom/);
  assert.deepEqual(progress.at(-1), [4, 4]);

  const named = await runPreflight(items, check, { rowOf: (item) => `“${item}”` });
  assert.deepEqual(named.hard.map((i) => i.row), ['“hard”', '“throw”']);
  let calls = 0;
  const stopped = await runPreflight(items, check, { shouldStop: () => calls++ >= 2 });
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.checked, 2);
});

test('issueLines groups the same problem across rows', () => {
  const list = [{ row: 1, message: 'a' }, { row: 3, message: 'a' }, { row: 2, message: 'b' }];
  assert.deepEqual(issueLines(list, 5), ['Rows 1, 3: a', 'Row 2: b']);
  assert.deepEqual(issueLines(list, 1), ['a', 'b']);
  assert.deepEqual(issueLines([{ row: 1, message: 'a' }, { row: 2, message: 'a' }], 2, 12, { noun: 'Item' }), ['Every item: a']);
});

test('jobPage rotates the bitmap into page orientation', () => {
  const bitmap = createBitmap(4, 2);
  bitmap.data[0] = 1; // top-left in design orientation
  const geo = { rotation: 90, media: { keyword: 'k', name: 'Kay' }, dpiParam: 203 };
  const label = jobPage(bitmap, geo, { copies: 2, vars: { a: '1' }, slug: 's', queueId: 'q', name: 'J' });
  assert.deepEqual(
    { ...label.page, bitmap_b64: undefined },
    { bitmap_b64: undefined, copies: 2, vars: { a: '1' }, template: 's', queue_id: 'q' },
  );
  assert.equal(label.media, 'k');
  assert.equal(label.mediaName, 'Kay');
  assert.deepEqual([label.width_px, label.height_px, label.dpi], [2, 4, 203]);
  const page = unpack1bit(base64ToBytes(label.page.bitmap_b64), 2, 4);
  // A clockwise quarter turn takes the top-left corner to the top-right.
  assert.equal(page.data[1], 1);
});

test('JobBatcher puts labels of one size in one job, within the limits', () => {
  const geoA = { rotation: 0, media: { keyword: 'a', name: 'A' }, dpiParam: null };
  const geoB = { rotation: 0, media: { keyword: 'b', name: 'B' }, dpiParam: null };
  const page = (geo, name, copies = 1) => jobPage(createBitmap(8, 8), geo, { name, copies });
  const batcher = new JobBatcher({ maxPages: 4 });
  const jobs = [];
  for (const label of [page(geoA, 'x'), page(geoA, 'x', 2), page(geoA, 'y', 2), page(geoB, 'z'), page(geoB, 'z')]) {
    jobs.push(...batcher.add(label));
  }
  jobs.push(batcher.flush());
  assert.equal(batcher.flush(), null);
  // 1 + 2 copies fill the first job; 2 more would pass maxPages; then the size changes.
  assert.deepEqual(jobs.map((j) => [j.media, j.body.pages.length, j.body.job_name]), [
    ['a', 2, 'x'], ['a', 1, 'y'], ['b', 2, 'z'],
  ]);
  assert.deepEqual(Object.keys(jobs[0].body).sort(), ['encoding', 'height_px', 'job_name', 'media', 'pages', 'width_px']);
  const mixed = new JobBatcher();
  mixed.add(page(geoA, 'x'));
  mixed.add(page(geoA, 'y'));
  assert.equal(mixed.flush().body.job_name, 'PeelPrint (2 labels)');
  const small = new JobBatcher({ maxChars: 1 });
  assert.equal(small.add(page(geoA, 'x')).length, 0);
  assert.equal(small.add(page(geoA, 'x')).length, 1, 'a full job is closed before the next label');
});

test('groupByMedia puts the loaded roll first and keeps the order otherwise', () => {
  const items = [{ m: 'a', i: 1 }, { m: 'b', i: 2 }, { m: 'a', i: 3 }, { m: 'c', i: 4 }, { m: 'b', i: 5 }];
  const ids = (groups) => groups.map((g) => [g.media, g.items.map((x) => x.i)]);
  assert.deepEqual(ids(groupByMedia(items, (x) => x.m)), [['a', [1, 3]], ['b', [2, 5]], ['c', [4]]]);
  assert.deepEqual(ids(groupByMedia(items, (x) => x.m, 'c')), [['c', [4]], ['a', [1, 3]], ['b', [2, 5]]]);
  assert.deepEqual(ids(groupByMedia(items, (x) => x.m, 'zzz')), [['a', [1, 3]], ['b', [2, 5]], ['c', [4]]]);
});
