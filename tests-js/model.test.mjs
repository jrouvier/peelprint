import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FORMAT_VERSION, mmToPx, pxToMm, ptToMm, mmToPt, ptToPx, pxToPt, labelPixelSize, newTemplate, newObject,
  objectDefaults, withDefaults, nextObjectId, validateTemplate, loadTemplate, serializeTemplate, resolveFace,
  rotateObject, objectBounds, setOrientation, shapeCornerRadiusMm, OBJECT_TYPES, OBJECT_SCHEMA, FONT_FAMILIES,
  SYMBOLOGIES, clone,
} from '../peelprint/static/js/model.js';

// The example from DESIGN.md §4, as JSON (comments removed, "https://…" kept).
const DESIGN_EXAMPLE = {
  peelprint: 1,
  name: 'Pantry jar',
  media: { width_mm: 88.9, height_mm: 28.6, stock: 'dymo-30252' },
  orientation: 'landscape',
  shape: 'rect',
  variables: [
    { key: 'item', label: 'Item', default: '' },
    { key: 'date', label: 'Date', default: '{{today}}' },
  ],
  objects: [
    { id: 'o1', type: 'text', x: 3, y: 2, w: 82, h: 14, rotate: 0, text: '{{item}}', font: 'Inter', size_pt: 22,
      weight: 700, italic: false, align: 'center', valign: 'middle', fit: 'shrink', line_height: 1.1, invert: false },
    { id: 'o2', type: 'barcode', x: 3, y: 17, w: 30, h: 9, symbology: 'code128', data: '{{sku}}', show_text: false },
    { id: 'o3', type: 'qr', x: 70, y: 10, w: 16, h: 16, data: 'https://…', ecc: 'M' },
    { id: 'o4', type: 'image', x: 0, y: 0, w: 20, h: 20, asset: 'sha256…', dither: 'atkinson', threshold: 128,
      invert: false, fit: 'contain' },
    { id: 'o5', type: 'rect', x: 1, y: 1, w: 86, h: 26, stroke_mm: 0.4, fill: false, radius_mm: 2 },
    { id: 'o6', type: 'line', x: 3, y: 16, x2: 85, y2: 16, stroke_mm: 0.3 },
    { id: 'o7', type: 'ellipse', x: 0, y: 0, w: 10, h: 10, stroke_mm: 0.3, fill: true },
  ],
};

const codes = (list) => list.map((e) => e.code);
const valid = () => clone(DESIGN_EXAMPLE);

test('units', () => {
  assert.equal(mmToPx(25.4, 300), 300);
  assert.equal(mmToPx(25.4, 203), 203);
  assert.equal(pxToMm(300, 300), 25.4);
  assert.ok(Math.abs(pxToMm(mmToPx(88.9, 203), 203) - 88.9) < 1e-9);
  assert.equal(ptToMm(72), 25.4);
  assert.equal(mmToPt(25.4), 72);
  assert.ok(Math.abs(ptToMm(mmToPt(3.7)) - 3.7) < 1e-12);
  assert.equal(ptToPx(72, 300), 300);
  assert.equal(ptToPx(12, 300), 50);
  assert.equal(pxToPt(50, 300), 12);
});

test('labelPixelSize rounds to whole pixels', () => {
  assert.deepEqual(labelPixelSize(DESIGN_EXAMPLE, 300), { widthPx: 1050, heightPx: 338 });
  assert.deepEqual(labelPixelSize(DESIGN_EXAMPLE, 203), { widthPx: 711, heightPx: 229 });
  assert.deepEqual(labelPixelSize({ media: { width_mm: 101.6, height_mm: 152.4 } }, 203), { widthPx: 812, heightPx: 1218 });
});

test('the DESIGN.md example is valid and editable', () => {
  const r = validateTemplate(DESIGN_EXAMPLE);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.warnings, []);
  assert.equal(r.ok, true);
  assert.equal(r.readOnly, false);
  assert.equal(r.version, 1);
});

test('newTemplate is valid and empty', () => {
  const t = newTemplate();
  assert.equal(t.peelprint, FORMAT_VERSION);
  assert.deepEqual(validateTemplate(t).errors, []);
  assert.equal(validateTemplate(t).readOnly, false);
  assert.deepEqual(t.objects, []);
  const p = newTemplate({ name: 'Tall', width_mm: 50, height_mm: 80, stock: 'x', shape: 'rounded' });
  assert.equal(p.orientation, 'portrait');
  assert.deepEqual(p.media, { width_mm: 50, height_mm: 80, stock: 'x' });
  assert.equal(validateTemplate(p).ok, true);
});

test('newObject: every type is valid, explicit, centred, uniquely named', () => {
  const t = newTemplate();
  for (const type of OBJECT_TYPES) {
    const o = newObject(type, {}, t);
    t.objects.push(o);
    for (const key of Object.keys(OBJECT_SCHEMA[type])) {
      if (type === 'line' && key === 'rotate') continue;
      assert.ok(key in o, `${type}.${key} is written out`);
    }
    const b = objectBounds(o);
    assert.ok(Math.abs(b.x + b.w / 2 - 88.9 / 2) < 0.01, `${type} centred horizontally`);
    assert.ok(Math.abs(b.y + b.h / 2 - 28.6 / 2) < 0.01, `${type} centred vertically`);
  }
  assert.deepEqual(t.objects.map((o) => o.id), ['o1', 'o2', 'o3', 'o4', 'o5', 'o6', 'o7', 'o8']);
  const r = validateTemplate(t);
  assert.deepEqual(r.errors, []);
  assert.equal(r.readOnly, false);
  assert.equal(newObject('text', { text: 'Hi', size_pt: 30 }).size_pt, 30);
  assert.throws(() => newObject('hologram'), /Unknown object type/);
});

test('newObject shrinks to a small label; nextObjectId fills gaps', () => {
  const tiny = newTemplate({ width_mm: 12, height_mm: 6 });
  const o = newObject('barcode', {}, tiny);
  assert.ok(o.w <= 12 && o.h <= 6 && o.x >= 0 && o.y >= 0);
  assert.equal(nextObjectId({ objects: [{ id: 'o1' }, { id: 'o3' }] }), 'o2');
  assert.equal(nextObjectId({ objects: [{ id: 'o1' }, { id: 'o2' }] }), 'o3');
  assert.equal(nextObjectId({ objects: [{ id: 'title' }] }), 'o1');
  assert.equal(nextObjectId(null), 'o1');
});

test('defaults: optional fields may be omitted', () => {
  const t = valid();
  t.objects = [
    { id: 'a', type: 'text', x: 0, y: 0, w: 10, h: 5, text: 'hi' },
    { id: 'b', type: 'barcode', x: 0, y: 0, w: 10, h: 5, symbology: 'ean13', data: '5901234123457' },
    { id: 'c', type: 'qr', x: 0, y: 0, w: 10, h: 10, data: 'x' },
    { id: 'd', type: 'image', x: 0, y: 0, w: 10, h: 10, asset: 'abc' },
    { id: 'e', type: 'rect', x: 0, y: 0, w: 10, h: 10 },
    { id: 'f', type: 'line', x: 0, y: 0, x2: 10, y2: 10 },
    { id: 'g', type: 'ellipse', x: 0, y: 0, w: 10, h: 10 },
  ];
  delete t.orientation;
  delete t.shape;
  delete t.variables;
  delete t.media.stock;
  const r = validateTemplate(t);
  assert.deepEqual(r.errors, []);
  assert.equal(r.readOnly, false);
  assert.deepEqual(withDefaults(t.objects[0]), {
    rotate: 0, font: 'Inter', size_pt: 12, weight: 400, italic: false, align: 'left', valign: 'top', fit: 'none',
    line_height: 1.2, invert: false, padding_mm: 0, id: 'a', type: 'text', x: 0, y: 0, w: 10, h: 5, text: 'hi',
  });
  assert.deepEqual(objectDefaults('image'), { rotate: 0, dither: 'atkinson', threshold: 128, invert: false, fit: 'contain', padding_mm: 0 });
  assert.deepEqual(withDefaults({ type: 'mystery', a: 1 }), { type: 'mystery', a: 1 });
});

test('required fields and types', () => {
  const t = valid();
  delete t.name;
  delete t.media.width_mm;
  delete t.objects[0].text;
  delete t.objects[1].symbology;
  delete t.objects[5].x2;
  t.objects[2].w = '16';
  t.objects[3].invert = 'no';
  const r = validateTemplate(t);
  assert.equal(r.ok, false);
  assert.deepEqual(r.errors.map((e) => `${e.path}:${e.code}`), [
    'name:required', 'media.width_mm:required', 'objects[0].text:required', 'objects[1].symbology:required',
    'objects[2].w:type', 'objects[3].invert:type', 'objects[5].x2:required',
  ]);
});

test('ranges and enums', () => {
  const bad = [
    ['objects[0].rotate', (t) => { t.objects[0].rotate = 45; }, 'enum'],
    ['objects[0].align', (t) => { t.objects[0].align = 'justify'; }, 'enum'],
    ['objects[0].fit', (t) => { t.objects[0].fit = 'fill'; }, 'enum'],
    ['objects[0].size_pt', (t) => { t.objects[0].size_pt = 0; }, 'range'],
    ['objects[0].weight', (t) => { t.objects[0].weight = 1001; }, 'range'],
    ['name', (t) => { t.name = '  '; }, 'range'],
    ['variables[0].key', (t) => { t.variables[0].key = 'k'.repeat(65); }, 'variable-key'],
    ['objects[0].line_height', (t) => { t.objects[0].line_height = -1; }, 'range'],
    ['objects[0].w', (t) => { t.objects[0].w = 0; }, 'range'],
    ['objects[0].x', (t) => { t.objects[0].x = Infinity; }, 'type'],
    ['objects[1].symbology', (t) => { t.objects[1].symbology = 'klingon'; }, 'enum'],
    ['objects[2].ecc', (t) => { t.objects[2].ecc = 'X'; }, 'enum'],
    ['objects[3].dither', (t) => { t.objects[3].dither = 'bayer'; }, 'enum'],
    ['objects[3].threshold', (t) => { t.objects[3].threshold = 256; }, 'range'],
    ['objects[3].fit', (t) => { t.objects[3].fit = 'tile'; }, 'enum'],
    ['objects[4].stroke_mm', (t) => { t.objects[4].stroke_mm = -0.1; }, 'range'],
    ['objects[4].radius_mm', (t) => { t.objects[4].radius_mm = -1; }, 'range'],
    ['objects[0].padding_mm', (t) => { t.objects[0].padding_mm = -0.5; }, 'range'],
    ['objects[0].padding_mm', (t) => { t.objects[0].padding_mm = '1'; }, 'type'],
    ['shape', (t) => { t.shape = 'star'; }, 'enum'],
    ['orientation', (t) => { t.orientation = 'sideways'; }, 'enum'],
    ['media.height_mm', (t) => { t.media.height_mm = 0; }, 'range'],
    ['media.stock', (t) => { t.media.stock = 5; }, 'type'],
    ['objects', (t) => { t.objects = {}; }, 'type'],
    ['variables', (t) => { t.variables = 'x'; }, 'type'],
    ['objects[0]', (t) => { t.objects[0] = null; }, 'type'],
    ['media', (t) => { t.media = []; }, 'type'],
  ];
  for (const [path, mutate, code] of bad) {
    const t = valid();
    mutate(t);
    const r = validateTemplate(t);
    assert.equal(r.ok, false, path);
    assert.deepEqual(r.errors.map((e) => `${e.path}:${e.code}`), [`${path}:${code}`]);
  }
  for (const rot of [0, 90, 180, 270]) {
    const t = valid();
    t.objects[0].rotate = rot;
    assert.equal(validateTemplate(t).ok, true);
  }
  const t = valid();
  t.media.stock = null;
  t.objects[0].x = -5; // off the label is allowed
  t.objects[4].stroke_mm = 0;
  t.objects[0].padding_mm = 1.5;
  assert.equal(validateTemplate(t).ok, true);
  // Padding is zero unless a template asks for some.
  for (const type of ['text', 'barcode', 'qr', 'image', 'icon']) assert.equal(withDefaults({ type }).padding_mm, 0, type);
  for (const i of [1, 2, 3]) t.objects[i].padding_mm = 1; // barcode, qr, image
  assert.deepEqual(validateTemplate(t).warnings, []);
  // Shapes have no content to pad: there it is a key nobody knows.
  assert.equal('padding_mm' in withDefaults({ type: 'rect' }), false);
  t.objects[4].padding_mm = 1;
  const r = validateTemplate(t);
  assert.equal(r.readOnly, true);
  assert.deepEqual(r.warnings.map((w) => `${w.path}:${w.code}`), ['objects[4].padding_mm:unknown-key']);
});

test('ids and variables', () => {
  let t = valid();
  t.objects[1].id = 'o1';
  assert.deepEqual(codes(validateTemplate(t).errors), ['duplicate-id']);
  t = valid();
  t.objects[1].id = '';
  assert.deepEqual(codes(validateTemplate(t).errors), ['range']);
  t = valid();
  t.variables.push({ key: 'item' });
  assert.deepEqual(codes(validateTemplate(t).errors), ['duplicate-variable']);
  t = valid();
  t.variables.push({ key: 'best before' });
  assert.deepEqual(codes(validateTemplate(t).errors), ['variable-key']);
  t = valid();
  t.variables.push({ label: 'No key' });
  assert.deepEqual(codes(validateTemplate(t).errors), ['required']);
  t = valid();
  t.variables.push({ key: 'today', label: 'Today', default: '' });
  const r = validateTemplate(t);
  assert.equal(r.ok, true);
  assert.deepEqual(codes(r.warnings), ['reserved-variable-key']);
  assert.equal(r.readOnly, false);
});

test('unknown keys: read-only, warned, never dropped', () => {
  const t = valid();
  t.future = { a: 1 };
  t.media.length = 'auto';
  t.objects[0].letter_spacing = 0.1;
  t.variables[0].choices = ['a', 'b'];
  const before = JSON.stringify(t);
  const r = loadTemplate(JSON.stringify(t));
  assert.equal(r.ok, true);
  assert.equal(r.readOnly, true);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.unknownKeys.sort(), ['future', 'media.length', 'objects[0].letter_spacing', 'variables[0].choices']);
  assert.deepEqual(codes(r.warnings), ['unknown-key', 'unknown-key', 'unknown-key', 'unknown-key']);
  assert.equal(JSON.stringify(r.template), before, 'loaded data is byte-for-byte what was stored');
  assert.deepEqual(JSON.parse(serializeTemplate(r.template)), JSON.parse(before), 'and serialises back losslessly');
});

test('app data: opaque, kept, and the template stays editable', () => {
  const t = valid();
  t.app = { goeshere: { printable_margins_mm: { top: 1.5 }, front_mm: [17.28, 71.28], anything: [null, { deep: true }] } };
  const before = JSON.stringify(t);
  const r = loadTemplate(before);
  assert.equal(r.ok, true);
  assert.equal(r.readOnly, false);
  assert.deepEqual(r.unknownKeys, []);
  assert.deepEqual(r.warnings, []);
  assert.equal(serializeTemplate(r.template).trim(), JSON.stringify(t, null, 2));

  for (const bad of [[1], 'x', null, 3]) {
    const v = validateTemplate({ ...valid(), app: bad });
    assert.equal(v.ok, false, JSON.stringify(bad));
    assert.deepEqual(codes(v.errors), ['type']);
  }
});

test('unknown object type: read-only, kept', () => {
  const t = valid();
  t.objects.push({ id: 'o8', type: 'hologram', x: 1, y: 1, shimmer: true });
  const r = validateTemplate(t);
  assert.equal(r.ok, true);
  assert.equal(r.readOnly, true);
  assert.deepEqual(codes(r.warnings), ['unknown-object-type']);
  assert.equal(t.objects[7].shimmer, true);
  const u = valid();
  delete u.objects[0].type;
  assert.deepEqual(validateTemplate(u).errors.map((e) => `${e.path}:${e.code}`), ['objects[0].type:required']);
});

test('newer peelprint version: read-only with a warning, lenient, data kept', () => {
  const t = valid();
  t.peelprint = 2;
  t.objects[0].rotate = 45; // would be an error in v1
  t.objects.push({ id: 'o9', type: 'curve', points: [1, 2, 3] });
  t.layers = [];
  const before = JSON.stringify(t);
  const r = loadTemplate(t);
  assert.equal(r.ok, true, 'still renders best-effort');
  assert.equal(r.readOnly, true);
  assert.equal(r.version, 2);
  assert.deepEqual(r.errors, []);
  assert.equal(r.warnings[0].code, 'newer-version');
  assert.deepEqual(codes(r.warnings).sort(), ['enum', 'newer-version', 'unknown-key', 'unknown-object-type']);
  assert.equal(JSON.stringify(r.template), before);
  assert.equal(r.template, t, 'the object given is returned, not a stripped copy');
});

test('bad version values and non-templates are errors', () => {
  for (const v of [0, -1, 1.5, '1', null, undefined]) {
    const t = valid();
    if (v === undefined) delete t.peelprint; else t.peelprint = v;
    const r = validateTemplate(t);
    assert.equal(r.ok, false, `peelprint=${v}`);
    assert.ok(codes(r.errors).includes('version'));
  }
  for (const v of [null, [], 'x', 5]) assert.equal(validateTemplate(v).ok, false);
  const j = loadTemplate('{not json');
  assert.equal(j.ok, false);
  assert.equal(j.template, null);
  assert.equal(j.errors[0].code, 'json');
});

test('validation does not mutate its input', () => {
  const t = valid();
  delete t.objects[0].rotate;
  const before = JSON.stringify(t);
  validateTemplate(t);
  assert.equal(JSON.stringify(t), before);
});

test('fonts: bundled families and face matching', () => {
  assert.deepEqual(FONT_FAMILIES, [
    'Inter', 'Atkinson Hyperlegible', 'Roboto Condensed', 'JetBrains Mono', 'Archivo Black',
    'Barlow Condensed', 'IBM Plex Sans', 'IBM Plex Mono', 'Liberation Sans', 'B612', 'B612 Mono',
  ]);
  assert.deepEqual(resolveFace('Inter', 700, true), {
    family: 'Inter', weight: 700, italic: true, file: 'inter/Inter-BoldItalic.woff2', exact: true, known: true,
  });
  assert.equal(resolveFace('Inter', 500, false).weight, 400);
  assert.equal(resolveFace('Inter', 600, false).weight, 700);
  assert.equal(resolveFace('Inter', 300, false).weight, 400);
  assert.equal(resolveFace('Inter', 900, false).weight, 700);
  const black = resolveFace('Archivo Black', 700, true);
  assert.deepEqual([black.weight, black.italic, black.exact], [400, false, false]);
  const unknown = resolveFace('Comic Sans MS', 400, false);
  assert.deepEqual([unknown.family, unknown.known, unknown.exact], ['Inter', false, false]);

  let t = valid();
  t.objects[0].font = 'Comic Sans MS';
  let r = validateTemplate(t);
  assert.equal(r.ok, true);
  assert.equal(r.readOnly, false);
  assert.deepEqual(codes(r.warnings), ['unknown-font']);
  t = valid();
  t.objects[0].weight = 600;
  assert.deepEqual(codes(validateTemplate(t).warnings), ['font-substituted']);
});

test('orientation helpers', () => {
  const t = valid();
  const p = setOrientation(t, 'portrait');
  assert.deepEqual([p.media.width_mm, p.media.height_mm, p.orientation], [28.6, 88.9, 'portrait']);
  assert.equal(t.media.width_mm, 88.9, 'input untouched');
  assert.deepEqual(setOrientation(p, 'portrait').media, p.media);
  t.orientation = 'portrait';
  assert.deepEqual(codes(validateTemplate(t).warnings), ['orientation-mismatch']);
});

test('rotateObject keeps the centre and swaps the footprint', () => {
  const o = { id: 'a', type: 'text', x: 10, y: 5, w: 40, h: 10, rotate: 0 };
  const r = rotateObject(o, 90);
  assert.deepEqual([r.x, r.y, r.w, r.h, r.rotate], [25, -10, 10, 40, 90]);
  assert.deepEqual(rotateObject(r, 270), { ...o, rotate: 0 });
  assert.deepEqual(rotateObject(o, 180), { ...o, rotate: 180 });
  assert.equal(rotateObject({ ...o, rotate: 270 }, 90).rotate, 0);
  assert.equal(o.rotate, 0, 'input untouched');
  const line = rotateObject({ id: 'l', type: 'line', x: 0, y: 5, x2: 10, y2: 5 }, 90);
  assert.deepEqual([line.x, line.y, line.x2, line.y2], [5, 0, 5, 10]);
  assert.deepEqual(objectBounds({ type: 'line', x: 10, y: 8, x2: 2, y2: 3 }), { x: 2, y: 3, w: 8, h: 5 });
});

test('shape corner radius and symbology table', () => {
  assert.equal(shapeCornerRadiusMm(DESIGN_EXAMPLE), 3);
  assert.equal(shapeCornerRadiusMm({ media: { width_mm: 4, height_mm: 20 } }), 2);
  for (const [name, s] of Object.entries(SYMBOLOGIES)) {
    assert.ok(['linear', 'stacked', 'matrix'].includes(s.kind), name);
    assert.equal(typeof s.bcid, 'string');
  }
  for (const need of ['code128', 'code39', 'ean13', 'upca', 'datamatrix', 'pdf417', 'qrcode']) assert.ok(SYMBOLOGIES[need], need);
});
