// End-to-end tests for the MCP server: the real PeelPrint server (Python) and
// the fake IPP printer (tests/fakeipp.py) are started for the run, and the
// MCP server is driven through the official MCP client over stdio and over
// Streamable HTTP. Nothing reaches a real printer.
//
// Needs Python with PeelPrint installed: $PEELPRINT_PYTHON, else
// ../.venv/bin/python, else python3. Ports come from $PEELPRINT_MCP_TEST_PORTS
// (default 8860-8879).

import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { loadImage, createCanvas } from '@napi-rs/canvas';
import { PeelPrintClient } from '../src/peelprint.js';
import { AssetCache, bitmapToPng, loadCore, renderLabel } from '../src/renderer.js';
import { serveHttp } from '../src/cli.js';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../..');
const python = process.env.PEELPRINT_PYTHON
  ?? (existsSync(join(repo, '.venv/bin/python')) ? join(repo, '.venv/bin/python') : 'python3');

function portFree(port) {
  return new Promise((done) => {
    const srv = createServer();
    srv.once('error', () => done(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => done(true)));
  });
}

async function freePorts(count) {
  const [lo, hi] = (process.env.PEELPRINT_MCP_TEST_PORTS ?? '8860-8879').split('-').map(Number);
  const found = [];
  for (let p = lo; p <= hi && found.length < count; p++) if (await portFree(p)) found.push(p);
  if (found.length < count) throw new Error(`need ${count} free ports in ${lo}-${hi}`);
  return found;
}

async function waitFor(url, ms = 20000) {
  const end = Date.now() + ms;
  for (;;) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch { /* not up yet */ }
    if (Date.now() > end) throw new Error(`${url} did not come up after ${ms} ms; server output:\n${serverLog.slice(-4000)}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

const procs = [];
let serverLog = '';
let work;
let jobsDir;
let baseUrl;
let mcpPort;

before(async () => {
  const [ippPort, appPort, httpPort] = await freePorts(3);
  mcpPort = httpPort;
  work = mkdtempSync(join(tmpdir(), 'peelprint-mcp-'));
  jobsDir = join(work, 'jobs');
  mkdirSync(jobsDir);
  mkdirSync(join(work, 'data'));
  // A font installed on the server (docs/fonts.md): a bundled face under another family name.
  mkdirSync(join(work, 'data', 'fonts', 'Test Face'), { recursive: true });
  copyFileSync(join(repo, 'peelprint/static/fonts/b612/B612-Bold.woff2'), join(work, 'data', 'fonts', 'Test Face', 'TestFace-Bold.woff2'));
  writeFileSync(join(work, 'config.toml'), [
    `listen = "127.0.0.1:${appPort}"`,
    `data_dir = "${join(work, 'data')}"`,
    'print_rate_limit = 0',
    '',
    '[[printer]]',
    'id = "dymo"',
    'name = "DYMO LabelWriter 450 Turbo"',
    `uri = "ipp://127.0.0.1:${ippPort}/printers/DYMO_LW450T"`,
    'feed_rotation = 270',
    '',
    // A tape label maker, for labels on a continuous roll (DESIGN.md D14).
    '[[printer]]',
    'id = "tape"',
    'name = "Tape label maker"',
    `uri = "ipp://127.0.0.1:${ippPort}/printers/TAPE"`,
    '',
  ].join('\n'));
  const run = (args) => {
    const p = spawn(python, args, { cwd: repo, stdio: ['ignore', 'ignore', 'pipe'] });
    p.stderr.setEncoding('utf8');
    p.stderr.on('data', (chunk) => { serverLog += chunk; });
    p.on('exit', (code) => { serverLog += `[${args.slice(0, 2).join(' ')} exited with ${code}]\n`; });
    procs.push(p);
  };
  run(['-m', 'tests.fakeipp', '--host', '127.0.0.1', '--port', String(ippPort), '--save-dir', jobsDir, '--job-seconds', '0']);
  run(['-m', 'peelprint', 'serve', '--config', join(work, 'config.toml')]);
  baseUrl = `http://127.0.0.1:${appPort}`;
  await waitFor(`${baseUrl}/healthz`);
  // The printer answers once the fake is up.
  for (let i = 0; i < 50; i++) {
    const { printers } = await (await fetch(`${baseUrl}/api/printers`)).json();
    if (printers[0]?.capabilities) break;
    await fetch(`${baseUrl}/api/printers/dymo/refresh`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    await new Promise((r) => setTimeout(r, 200));
  }
});

after(() => {
  for (const p of procs) p.kill('SIGTERM');
  if (work) rmSync(work, { recursive: true, force: true });
});

async function stdioClient(extraEnv = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(here, '../src/cli.js')],
    env: { ...process.env, PEELPRINT_URL: baseUrl, PEELPRINT_MCP_ALLOW_PRINT: '', ...extraEnv },
    stderr: 'ignore',
  });
  const client = new Client({ name: 'peelprint-test', version: '1.0.0' });
  await client.connect(transport);
  return client;
}

const call = async (client, name, args = {}) => {
  const res = await client.callTool({ name, arguments: args });
  const first = res.content.find((c) => c.type === 'text');
  let data = null;
  try { data = JSON.parse(first.text); } catch { data = first?.text; }
  return { res, data, isError: Boolean(res.isError) };
};

const fromScratch = () => ({
  peelprint: 1,
  name: 'Shelf tag',
  media: { width_mm: 88.9, height_mm: 28.6, stock: 'dymo-30252' },
  orientation: 'landscape',
  shape: 'rect',
  variables: [{ key: 'item', label: 'Item', default: '' }],
  objects: [
    { id: 'o1', type: 'text', x: 3, y: 3, w: 70, h: 12, text: '{{item}}', font: 'Inter', size_pt: 20, weight: 700, fit: 'shrink', valign: 'middle' },
    { id: 'o2', type: 'barcode', x: 3, y: 17, w: 50, h: 8, symbology: 'code128', data: 'SKU-{{item}}' },
  ],
});

describe('stdio, queue only (the default)', () => {
  let client;
  before(async () => { client = await stdioClient(); });
  after(async () => { await client.close(); });

  test('print tools are not registered', async () => {
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      'get_format_guide', 'get_template', 'list_printers', 'list_queue', 'list_templates',
      'preview_label', 'queue_labels', 'remove_from_queue', 'save_template', 'search_icons',
    ]);
    assert.match(client.getInstructions() ?? '', /get_format_guide/);
  });

  test('the format guide is generated from the model', async () => {
    const { data } = await call(client, 'get_format_guide');
    for (const needle of ['`size_pt`', 'Archivo Black', '`datamatrix`', '\\{{', '`fit`', 'rotate', '"peelprint": 1', '## Layout', 'Do not draw a border']) {
      assert.ok(data.includes(needle), `guide mentions ${needle}`);
    }
  });

  test('list_printers gives sizes in design orientation with margins', async () => {
    const { data } = await call(client, 'list_printers');
    const dymo = data.find((p) => p.id === 'dymo');
    assert.equal(dymo.dpi, 300);
    const address = dymo.media.find((m) => m.stock === 'dymo-30252');
    assert.ok(address.landscape.width_mm > address.landscape.height_mm);
    assert.ok(address.landscape.printable_margins_mm.right > 5, 'the DYMO loses its leading edge');
    assert.ok(address.portrait.height_mm > address.portrait.width_mm);
  });

  test('preview_label returns the exact bitmap and its warnings', async () => {
    const { res, data } = await call(client, 'preview_label', { template: fromScratch(), vars: {} });
    const images = res.content.filter((c) => c.type === 'image');
    assert.equal(images.length, 1);
    assert.equal(data.bitmap.width_px, 1050);
    assert.equal(data.bitmap.height_px, 329);
    assert.equal(data.can_print_here, true);
    assert.ok(data.warnings.some((w) => w.code === 'empty-variable' && w.key === 'item'));
    const img = await loadImage(Buffer.from(images[0].data, 'base64'));
    assert.deepEqual([img.width, img.height], [1050, 329]);
  });

  test('a continuous roll: listed with its lengths, and a label as long as its objects', async () => {
    const { data } = await call(client, 'list_printers');
    const tape = data.find((p) => p.id === 'tape');
    const roll = tape.media.find((m) => m.default);
    assert.equal(roll.name, '12.1 mm continuous');
    assert.deepEqual(
      [roll.continuous.roll_width_mm, roll.continuous.min_length_mm, roll.continuous.max_length_mm],
      [12.14, 5.64, 1411.11],
    );
    assert.deepEqual(roll.continuous.printable_margins_mm_along_width, { top: 3.25, right: 0, bottom: 3.25, left: 0 });
    assert.equal(roll.landscape, undefined);
    assert.match((await call(client, 'get_format_guide')).data, /media\.continuous/);

    const template = {
      peelprint: 1, name: 'Tape', objects: [{ id: 'o1', type: 'rect', x: 2, y: 3.5, w: 20, h: 5, fill: true }],
      media: { width_mm: 999, height_mm: 12.14, continuous: { along: 'width', length: 'auto' } },
    };
    const preview = await call(client, 'preview_label', { template, vars: {}, printer: 'tape' });
    assert.deepEqual([preview.data.bitmap.width_px, preview.data.bitmap.height_px], [170, 86]);
    assert.equal(preview.data.can_print_here, true);
    // Saved with the size it has, not the one that was given.
    const saved = await call(client, 'save_template', { template, slug: 'tape-auto' });
    assert.equal(saved.res.isError, undefined, JSON.stringify(saved.data));
    const back = await call(client, 'get_template', { slug: 'tape-auto' });
    assert.equal(back.data.template.media.width_mm, 24);
  });

  test('fonts installed on the server are listed and drawn', async () => {
    const guide = (await call(client, 'get_format_guide')).data;
    assert.match(guide, /\*\*Test Face\*\* \(Added on this server\): 700/);
    const withFont = (font) => {
      const t = fromScratch();
      t.objects = [{ id: 't', type: 'text', x: 3, y: 3, w: 80, h: 20, text: 'Hamburgefonts', font, size_pt: 24, weight: 700 }];
      return t;
    };
    const installed = await call(client, 'preview_label', { template: withFont('Test Face'), vars: { item: 'x' } });
    assert.doesNotMatch(JSON.stringify(installed.data), /font-substituted|font-failed|cannot be loaded/);
    const missing = await call(client, 'preview_label', { template: withFont('No Such Font'), vars: { item: 'x' } });
    assert.match(JSON.stringify(missing.data), /No Such Font/);
    const inter = await call(client, 'preview_label', { template: withFont('Inter'), vars: { item: 'x' } });
    const png = (r) => r.res.content.find((c) => c.type === 'image').data;
    assert.notEqual(png(installed), png(inter), 'drawn with the installed face, not the default');
  });

  test('icons are found by name, drawn from the library and saved with their outline', async () => {
    const found = (await call(client, 'search_icons', { query: 'alert', limit: 5 })).data;
    assert.match(found.library, /^Material Design Icons \d/);
    assert.equal(found.icons[0], 'mdi:alert');
    assert.equal(found.icons.length, 5);
    assert.ok(found.total > 50);
    const none = (await call(client, 'search_icons', { query: 'zzzznothing' })).data;
    assert.deepEqual(none.icons, []);
    assert.ok(none.categories.includes('Food / Drink'));
    const food = (await call(client, 'search_icons', { category: 'food / drink', limit: 200 })).data;
    assert.ok(food.total > 100 && food.icons.includes('mdi:silverware-fork-knife'));
    assert.equal((await call(client, 'search_icons', { category: 'Nope' })).isError, true);

    const withIcon = (extra) => ({
      ...fromScratch(), name: 'Hazard tag',
      objects: [...fromScratch().objects, { id: 'o3', type: 'icon', x: 60, y: 14, w: 12, h: 12, ...extra }],
    });
    // The model names the icon; the outline is filled in here.
    const { res, data } = await call(client, 'preview_label', { template: withIcon({ icon: 'mdi:alert' }), vars: { item: 'Acid' } });
    assert.equal(res.isError ?? false, false, JSON.stringify(data));
    assert.deepEqual(data.hard_issues, []);
    const box = data.objects.find((o) => o.id === 'o3').box_px;
    const img = await loadImage(Buffer.from(res.content.find((c) => c.type === 'image').data, 'base64'));
    const ctx = createCanvas(img.width, img.height).getContext('2d');
    ctx.drawImage(img, 0, 0);
    const px = ctx.getImageData(box.x, box.y, box.w, box.h).data;
    const dark = (x, y) => px[(y * box.w + x) * 4] === 0;
    let ink = 0;
    for (let y = 0; y < box.h; y++) for (let x = 0; x < box.w; x++) ink += dark(x, y) ? 1 : 0;
    assert.ok(ink > box.w * box.h * 0.25 && ink < box.w * box.h * 0.6, `a triangle fills about half its box (${ink} of ${box.w * box.h})`);
    assert.ok(!dark(2, 2) && !dark(box.w - 3, 2), 'the top corners are empty');
    assert.ok(dark(Math.round(box.w / 2), Math.round(box.h * 0.3)), 'the body of the triangle is black');
    assert.ok(!dark(Math.round(box.w / 2), Math.round(box.h * 0.5)), 'the exclamation mark is knocked out');

    const wrong = await call(client, 'preview_label', { template: withIcon({ icon: 'mdi:allert' }) });
    assert.equal(wrong.isError, true);
    assert.match(wrong.data.error, /No icon named "mdi:allert"/);
    const bad = await call(client, 'preview_label', { template: withIcon({ icon: 'mdi:alert', path: 'M0 0 nope' }) });
    assert.equal(bad.isError, true);
    assert.ok(bad.data.errors.some((e) => e.code === 'path'));
    const tiny = (await call(client, 'preview_label', { template: withIcon({ icon: 'mdi:alert', w: 1, h: 1 }) })).data;
    assert.ok(tiny.warnings.some((w) => w.code === 'icon-too-small' && w.object === 'o3'));

    const saved = await call(client, 'save_template', { template: withIcon({ icon: 'alert' }) });
    assert.equal(saved.isError, false, JSON.stringify(saved.data));
    const stored = await (await fetch(`${baseUrl}/api/templates/${saved.data.slug}`)).json();
    const icon = stored.objects.find((o) => o.type === 'icon');
    assert.equal(icon.icon, 'mdi:alert');
    assert.match(icon.path, /^M13 14H11V9H13/);
    const guide = (await call(client, 'get_format_guide')).data;
    assert.ok(guide.includes('### `icon`') && guide.includes('search_icons'));

    // An icon chosen per label: the name is a variable, looked up when drawn.
    const perLabel = {
      ...withIcon({ icon: '{{symbol}}' }), name: 'Hazard by row',
      variables: [{ key: 'item', label: 'Item', default: '' }, { key: 'symbol', label: 'Symbol', default: 'mdi:alert' }],
    };
    const inkOf = async (vars) => {
      const r = await call(client, 'preview_label', { template: perLabel, vars });
      assert.equal(r.isError, false, JSON.stringify(r.data));
      const b = r.data.objects.find((o) => o.id === 'o3').box_px;
      const pic = await loadImage(Buffer.from(r.res.content.find((c) => c.type === 'image').data, 'base64'));
      const c2 = createCanvas(pic.width, pic.height).getContext('2d');
      c2.drawImage(pic, 0, 0);
      const d = c2.getImageData(b.x, b.y, b.w, b.h).data;
      let n = 0;
      for (let i = 0; i < d.length; i += 4) n += d[i] === 0 ? 1 : 0;
      return { n, data: r.data };
    };
    const byDefault = await inkOf({ item: 'Acid' });
    assert.equal(byDefault.n, ink, 'the default names the same triangle');
    const flame = await inkOf({ item: 'Petrol', symbol: 'Fire' });
    assert.ok(flame.n > 0 && flame.n !== ink, 'another value draws another icon');
    assert.deepEqual(flame.data.hard_issues, []);
    const blank = await inkOf({ item: 'Water', symbol: '' });
    assert.equal(blank.n, 0);
    assert.equal(blank.data.can_print_here, true);
    const typo = await inkOf({ item: 'Bleach', symbol: 'mdi:allert' });
    assert.equal(typo.n, 0);
    assert.equal(typo.data.hard_issues[0].code, 'icon-missing');
    assert.equal(typo.data.can_print_here, false);

    const stored2 = await call(client, 'save_template', { template: perLabel });
    assert.equal(stored2.isError, false, JSON.stringify(stored2.data));
    const kept = (await (await fetch(`${baseUrl}/api/templates/${stored2.data.slug}`)).json()).objects.find((o) => o.type === 'icon');
    assert.deepEqual([kept.icon, kept.path], ['{{symbol}}', undefined]);
    const perRow = await call(client, 'queue_labels', { items: [
      { slug: stored2.data.slug, vars: { item: 'Petrol', symbol: 'fire' } },
      { slug: stored2.data.slug, vars: { item: 'Bleach', symbol: 'nope' } },
    ] });
    assert.equal(perRow.data.queued, 1);
    assert.equal(perRow.data.results[1].hard_issues[0].code, 'icon-missing');
  });

  test('a from-scratch template is saved and queued', async () => {
    const saved = await call(client, 'save_template', { template: fromScratch() });
    assert.equal(saved.isError, false, JSON.stringify(saved.data));
    assert.equal(saved.data.slug, 'shelf-tag');
    assert.equal(saved.data.created, true);
    // Saving the same name again makes a new slug rather than overwrite.
    const again = await call(client, 'save_template', { template: fromScratch() });
    assert.equal(again.data.slug, 'shelf-tag-2');
    const clash = await call(client, 'save_template', { template: fromScratch(), slug: 'shelf-tag' });
    assert.equal(clash.isError, true);
    assert.match(clash.data, /already exists/);

    const queued = await call(client, 'queue_labels', { items: [{ slug: 'shelf-tag', vars: { item: 'Rice' }, copies: 2 }] });
    assert.equal(queued.data.queued, 1, JSON.stringify(queued.data));
    const q = (await call(client, 'list_queue')).data;
    const entry = q.items.find((i) => i.id === queued.data.results[0].id);
    assert.equal(entry.source, 'mcp');
    assert.equal(entry.slug, 'shelf-tag');
    assert.deepEqual(entry.vars, { item: 'Rice' });
    assert.equal(entry.copies, 2);
  });

  test('a template with variables is queued as a snapshot, and updates need the etag', async () => {
    const got = await call(client, 'get_template', { slug: 'shelf-tag' });
    assert.deepEqual(got.data.variables.map((v) => v.key), ['item']);
    const queued = await call(client, 'queue_labels', {
      items: [{ slug: 'shelf-tag', vars: { item: 'Oats' } }, { slug: 'shelf-tag', vars: { item: 'Flour' }, n: 2 }],
    });
    assert.equal(queued.data.queued, 2);
    const changed = { ...got.data.template, name: 'Shelf tag v2' };
    const updated = await call(client, 'save_template', { template: changed, slug: 'shelf-tag', etag: got.data.etag });
    assert.equal(updated.isError, false, JSON.stringify(updated.data));
    const stale = await call(client, 'save_template', { template: changed, slug: 'shelf-tag', etag: got.data.etag });
    assert.equal(stale.isError, true);
    assert.match(stale.data.error, /changed/);
    // What was queued is what prints: the snapshot keeps the old name.
    const raw = await (await fetch(`${baseUrl}/api/queue`)).json();
    const oats = raw.items.find((i) => i.vars.item === 'Oats');
    assert.equal(oats.template.name, 'Shelf tag');
    assert.equal(oats.source, 'mcp');
  });

  test('labels with hard issues are refused with the reason', async () => {
    const bad = fromScratch();
    bad.objects[1] = { id: 'o2', type: 'barcode', x: 3, y: 17, w: 50, h: 8, symbology: 'ean13', data: 'not digits' };
    const odd = { ...fromScratch(), media: { width_mm: 50, height_mm: 30, stock: null } };
    const before_ = (await call(client, 'list_queue')).data.count;
    const res = await call(client, 'queue_labels', { items: [{ template: bad }, { template: odd }, { template: fromScratch(), vars: { item: 'ok' } }] });
    assert.equal(res.data.queued, 1);
    assert.equal(res.data.results[0].status, 'refused');
    assert.equal(res.data.results[0].hard_issues[0].code, 'barcode-error');
    assert.equal(res.data.results[1].status, 'refused');
    assert.equal(res.data.results[1].hard_issues[0].code, 'media-unavailable');
    assert.equal((await call(client, 'list_queue')).data.count, before_ + 1);

    const invalid = await call(client, 'save_template', { template: { ...fromScratch(), objects: [{ id: 'x', type: 'text', x: 0, y: 0, w: 0, h: 5, text: 'a' }], colour: 'red' } });
    assert.equal(invalid.isError, true);
    assert.ok(invalid.data.errors.some((e) => e.code === 'unknown-key'));
    assert.ok(invalid.data.errors.some((e) => /objects/.test(e.path)));
  });
});

test('the PNG preview is exactly the bitmap that would print', async () => {
  const core = await loadCore();
  const client = new PeelPrintClient({ url: baseUrl });
  const printer = (await client.printers())[0];
  const r = await renderLabel(core, new AssetCache(client), fromScratch(), { vars: { item: 'Tea' }, printer });
  const img = await loadImage(bitmapToPng(core, r.bitmap));
  const ctx = createCanvas(img.width, img.height).getContext('2d');
  ctx.drawImage(img, 0, 0);
  const px = ctx.getImageData(0, 0, img.width, img.height).data;
  let black = 0;
  for (let i = 0; i < r.bitmap.data.length; i++) {
    const v = px[i * 4];
    assert.ok(v === 0 || v === 255);
    assert.equal(v === 0 ? 1 : 0, r.bitmap.data[i]);
    black += r.bitmap.data[i];
  }
  assert.ok(black > 1000, 'the label has ink');
});

test('padding_mm: text and icons are laid out inside it, and an inverted box keeps its size', async () => {
  const core = await loadCore();
  const client = new PeelPrintClient({ url: baseUrl });
  const printer = (await client.printers())[0];
  const draw = async (...objects) => {
    const r = await renderLabel(core, new AssetCache(client), { ...fromScratch(), variables: [], objects }, { printer });
    assert.deepEqual(r.issues, []);
    return r;
  };
  // 300 dpi: 1 mm is 11.811 dots, so 2 mm of padding is 24 dots.
  assert.equal((await draw()).geo.dpi, 300);
  const P = 24;
  const at = (bmp, x, y) => bmp.data[y * bmp.width + x];
  // Bounding box [x0, y0, x1, y1) of the pixels equal to `value` inside `area`.
  const bounds = (bmp, value, area = [0, 0, bmp.width, bmp.height]) => {
    let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
    for (let y = area[1]; y < area[3]; y++) {
      for (let x = area[0]; x < area[2]; x++) {
        if (at(bmp, x, y) !== value) continue;
        x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x + 1); y1 = Math.max(y1, y + 1);
      }
    }
    return [x0, y0, x1, y1];
  };
  const text = (extra) => ({ id: 't', type: 'text', x: 10, y: 5, w: 40, h: 12, text: 'Hxg', font: 'Inter', size_pt: 12, weight: 700, ...extra });
  const BOX = [118, 59, 591, 201]; // the text box in dots

  // Absent and zero are the same label.
  const plain = await draw(text({}));
  assert.deepEqual((await draw(text({ padding_mm: 0 }))).bitmap.data, plain.bitmap.data);

  // The same glyphs, moved inwards from whichever corner they are aligned to.
  const moved = (a, b) => b.map((v, i) => v - a[i]);
  const corners = [
    [{}, [P, P, P, P]],
    [{ align: 'right', valign: 'bottom' }, [-P, -P, -P, -P]],
    [{ rotate: 90 }, [-P, P, -P, P]],
    [{ rotate: 180 }, [-P, -P, -P, -P]],
    [{ rotate: 270 }, [P, -P, P, -P]],
  ];
  for (const [extra, shift] of corners) {
    const a = bounds((await draw(text(extra))).bitmap, 1);
    const b = bounds((await draw(text({ ...extra, padding_mm: 2 }))).bitmap, 1);
    assert.deepEqual(moved(a, b), shift, JSON.stringify(extra));
  }

  // White on black: the box is black to its edge, the text stays out of the
  // padding, and text that grows to fit grows to the smaller frame.
  const grow = { invert: true, fit: 'grow', align: 'center', valign: 'middle', text: 'MMMM' };
  const full = await draw(text(grow));
  const padded = await draw(text({ ...grow, padding_mm: 2 }));
  assert.deepEqual(bounds(padded.bitmap, 1), BOX);
  assert.deepEqual(bounds(full.bitmap, 1), BOX);
  const white = bounds(padded.bitmap, 0, BOX);
  assert.ok(white[0] >= BOX[0] + P && white[1] >= BOX[1] + P && white[2] <= BOX[2] - P && white[3] <= BOX[3] - P, `white text at ${white}`);
  assert.ok(white[2] - white[0] > 200, 'the text is there');
  assert.ok(padded.result.objects[0].fontSizePt < full.result.objects[0].fontSizePt);
  assert.equal(padded.result.objects[0].fits, true);
  // Padding wider than the margin read back around small text: still one
  // black box with the text inside the padding.
  const tiny = await draw(text({ invert: true, size_pt: 6, padding_mm: 4 }));
  assert.deepEqual(bounds(tiny.bitmap, 1), BOX);
  const tinyWhite = bounds(tiny.bitmap, 0, BOX);
  assert.ok(tinyWhite[0] >= BOX[0] + 47 && tinyWhite[1] >= BOX[1] + 47 && tinyWhite[2] < BOX[0] + 200 && tinyWhite[3] < BOX[3] - 47, `small white text at ${tinyWhite}`);
  // The object is still reported with its whole footprint.
  assert.deepEqual(padded.result.objects[0].box, { x: 118, y: 59, w: 473, h: 142 });

  // An icon that is one solid square shows exactly where the content goes:
  // a 142-dot box less 24 dots a side is 94 dots.
  const icon = (extra) => ({ id: 'i', type: 'icon', x: 5, y: 5, w: 12, h: 12, icon: 'test:square', path: 'M0 0H24V24H0Z', ...extra });
  const ICON = [59, 59, 201, 201];
  const INNER = [59 + P, 59 + P, 201 - P, 201 - P];
  assert.deepEqual(bounds((await draw(icon({}))).bitmap, 1), ICON);
  const small = await draw(icon({ padding_mm: 2 }));
  assert.deepEqual(bounds(small.bitmap, 1), INNER);
  assert.equal(small.result.objects[0].sizePx, 94);
  const inverted = await draw(icon({ padding_mm: 2, invert: true }));
  assert.deepEqual(bounds(inverted.bitmap, 1), ICON);
  assert.deepEqual(bounds(inverted.bitmap, 0, ICON), INNER);
  let whiteDots = 0;
  for (let y = INNER[1]; y < INNER[3]; y++) for (let x = INNER[0]; x < INNER[2]; x++) whiteDots += 1 - at(inverted.bitmap, x, y);
  assert.equal(whiteDots, 94 * 94);

  // More padding than the box has room for leaves one dot of content: the
  // black box is whole, and nothing is drawn outside it.
  for (const obj of [icon({ padding_mm: 50, invert: true }), text({ ...grow, padding_mm: 50 })]) {
    const r = await draw(obj);
    assert.deepEqual(r.result.warnings.filter((w) => w.code === 'object-error'), []);
    assert.deepEqual(bounds(r.bitmap, 1), obj.type === 'icon' ? ICON : BOX);
  }
});

describe('Streamable HTTP, printing enabled', () => {
  let http;
  let client;
  before(async () => {
    http = await serveHttp({ url: baseUrl, allowPrint: true, host: '127.0.0.1', port: mcpPort, allowedHosts: [], token: 'sekrit' });
    client = new Client({ name: 'peelprint-test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${mcpPort}/mcp`), {
      requestInit: { headers: { Authorization: 'Bearer sekrit' } },
    }));
  });
  after(async () => {
    await client.close();
    await new Promise((r) => http.close(r));
  });

  test('refuses requests without the token or from another site', async () => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
    assert.equal((await fetch(`http://127.0.0.1:${mcpPort}/mcp`, { method: 'POST', headers, body })).status, 401);
    const cross = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, { method: 'POST', headers: { ...headers, Authorization: 'Bearer sekrit', Origin: 'http://evil.example' }, body });
    assert.equal(cross.status, 403);
  });

  test('print tools are registered and print through the fake printer', async () => {
    const names = (await client.listTools()).tools.map((t) => t.name);
    assert.ok(names.includes('print_label') && names.includes('print_queue'));

    const one = await call(client, 'print_label', { template: fromScratch(), vars: { item: 'Salt' } });
    assert.equal(one.isError, false, JSON.stringify(one.data));
    assert.equal(one.data.printed, true);

    const queued = await call(client, 'queue_labels', { items: [{ template: fromScratch(), vars: { item: 'Pepper' } }] });
    assert.equal(queued.data.queued, 1);
    const ids = (await call(client, 'list_queue')).data.items.map((i) => i.id);
    const printed = await call(client, 'print_queue', {});
    assert.equal(printed.isError, false, JSON.stringify(printed.data));
    assert.equal(printed.data.printed, ids.length);
    assert.equal((await call(client, 'list_queue')).data.count, 0);
    const history = (await (await fetch(`${baseUrl}/api/history`)).json()).history;
    assert.equal(history.filter((h) => h.queue_id).length, ids.length);
    // print_label's job, then every queued label (one size) in one job.
    assert.ok(ids.length > 1);
    assert.equal(printed.data.jobs, 1);
    assert.equal(readdirSync(jobsDir).filter((f) => f.endsWith('.json')).length, 2);

    const empty = await call(client, 'print_queue', {});
    assert.equal(empty.isError, true);
  });

  test('labels of another size wait for the roll to be changed', async () => {
    const printers = (await (await fetch(`${baseUrl}/api/printers`)).json()).printers;
    const dymo = printers.find((p) => p.id === 'dymo') ?? printers[0];
    assert.match(dymo.loaded_media.name, /30252/);
    // Another DYMO size, in design (landscape) orientation.
    const other = dymo.capabilities.media.find((m) => /DYMO/.test(m.name) && !/30252/.test(m.name) && m.width_mm < m.height_mm);
    const otherTemplate = () => ({
      ...fromScratch(), name: 'Small tag',
      media: { width_mm: other.height_mm, height_mm: other.width_mm, stock: null },
      objects: [{ id: 'o1', type: 'text', x: 3, y: 3, w: 20, h: 6, text: '{{item}}', font: 'Inter', size_pt: 10 }],
    });
    const jobsBefore = readdirSync(jobsDir).filter((f) => f.endsWith('.json')).length;

    const refused = await call(client, 'print_label', { template: otherTemplate(), vars: { item: 'A' } });
    assert.equal(refused.isError, true);
    assert.match(JSON.stringify(refused.data), /label_roll_confirmed: true/);

    // A queue of two sizes: the loaded size prints as one job, the other waits.
    await call(client, 'queue_labels', { items: [
      { template: otherTemplate(), vars: { item: 'B' } },
      { template: fromScratch(), vars: { item: 'C' } },
      { template: fromScratch(), vars: { item: 'D' }, copies: 2 },
    ] });
    const first = await call(client, 'print_queue', {});
    assert.equal(first.isError, false, JSON.stringify(first.data));
    assert.equal(first.data.printed, 2);
    assert.equal(first.data.jobs, 1);
    assert.equal(first.data.still_queued.length, 1);
    assert.equal(first.data.still_queued[0].count, 1);
    assert.match(first.data.next_step, /label_roll_confirmed: true/);
    assert.equal((await call(client, 'list_queue')).data.count, 1);

    const unconfirmed = await call(client, 'print_queue', {});
    assert.equal(unconfirmed.isError, true);
    assert.equal((await call(client, 'list_queue')).data.count, 1);

    const second = await call(client, 'print_queue', { label_roll_confirmed: true });
    assert.equal(second.isError, false, JSON.stringify(second.data));
    assert.equal(second.data.printed, 1);
    assert.equal(second.data.still_queued, undefined);
    assert.equal((await call(client, 'list_queue')).data.count, 0);
    // Two jobs in all: the two labels of one size together, then the other.
    assert.equal(readdirSync(jobsDir).filter((f) => f.endsWith('.json')).length, jobsBefore + 2);

    // Back to the first size needs confirming too.
    const back = await call(client, 'print_label', { template: fromScratch(), vars: { item: 'E' } });
    assert.equal(back.isError, true);
    const confirmed = await call(client, 'print_label', { template: fromScratch(), vars: { item: 'E' }, label_roll_confirmed: true });
    assert.equal(confirmed.isError, false, JSON.stringify(confirmed.data));
  });
});
