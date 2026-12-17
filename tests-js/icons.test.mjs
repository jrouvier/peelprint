// icons.js: SVG path data, the icon library and the `icon` object's schema.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  parsePath, pathProblem, tracePath, iconSteps, iconLibrary, searchIcons, fillIconPaths, isVariableIcon, hasVariableIcons,
  MAX_ICON_PATH, ICON_GRID,
} from '../peelprint/static/js/icons.js';
import { validateTemplate, newObject, newTemplate, OBJECT_TYPES } from '../peelprint/static/js/model.js';
import { checkVariables } from '../peelprint/static/js/vars.js';
import { renderDetailed, setIconLibrary } from '../peelprint/static/js/render.js';
import { labelIssues } from '../peelprint/static/js/preflight.js';

const library = iconLibrary(JSON.parse(readFileSync(new URL('../peelprint/static/vendor/mdi/icons.json', import.meta.url), 'utf8')));
const round = (ops) => ops.map((op) => op.map((v) => (typeof v === 'number' ? Math.round(v * 1000) / 1000 : v)));

test('parsePath: absolute and relative lines, H and V, implicit repeats', () => {
  assert.deepEqual(parsePath('M1 2L3 4H10V20Z'), [['M', 1, 2], ['L', 3, 4], ['L', 10, 4], ['L', 10, 20], ['Z']]);
  assert.deepEqual(parsePath('m1,2 l2,2 h7 v16 z'), [['M', 1, 2], ['L', 3, 4], ['L', 10, 4], ['L', 10, 20], ['Z']]);
  // Extra pairs after M are lines; numbers may run together.
  assert.deepEqual(parsePath('M0 0 5 5-1-1.5.5 2'), [['M', 0, 0], ['L', 5, 5], ['L', -1, -1.5], ['L', 0.5, 2]]);
  assert.deepEqual(parsePath('M0 0 1.5.5'), [['M', 0, 0], ['L', 1.5, 0.5]]);
  assert.deepEqual(parsePath('M1e1-2E-1'), [['M', 10, -0.2]]);
  // After Z the current point is the start of the subpath.
  assert.deepEqual(parsePath('M2 2h4zl1 1'), [['M', 2, 2], ['L', 6, 2], ['Z'], ['L', 3, 3]]);
});

test('parsePath: curves, with S and T reflecting the last control point', () => {
  assert.deepEqual(parsePath('M0 0C1 2 3 4 5 6S9 10 11 12'), [['M', 0, 0], ['C', 1, 2, 3, 4, 5, 6], ['C', 7, 8, 9, 10, 11, 12]]);
  assert.deepEqual(parsePath('M0 0S1 2 3 4'), [['M', 0, 0], ['C', 0, 0, 1, 2, 3, 4]]);
  assert.deepEqual(parsePath('M0 0Q2 2 4 0T8 0'), [['M', 0, 0], ['Q', 2, 2, 4, 0], ['Q', 6, -2, 8, 0]]);
  assert.deepEqual(parsePath('M1 1c1 0 2 1 2 2'), [['M', 1, 1], ['C', 2, 1, 3, 2, 3, 3]]);
});

test('parsePath: arcs become Béziers that end on the given point', () => {
  const half = round(parsePath('M0 0A5 5 0 0 1 10 0'));
  assert.deepEqual(half[0], ['M', 0, 0]);
  assert.equal(half.length, 3);
  assert.deepEqual(half[1].slice(5), [5, -5], 'sweep 1 from the left goes over the top');
  assert.deepEqual(half[2].slice(5), [10, 0]);
  // Compact flags, as minifiers write them.
  assert.deepEqual(round(parsePath('M0 0a5 5 0 0110 0')), half);
  assert.deepEqual(round(parsePath('M0 0A5 5 0 0 0 10 0'))[1].slice(5), [5, 5]);
  // A radius of zero is a straight line; too small a radius is scaled up.
  assert.deepEqual(parsePath('M0 0A0 5 0 0 1 10 0'), [['M', 0, 0], ['L', 10, 0]]);
  assert.deepEqual(round(parsePath('M0 0A1 1 0 0 1 10 0'))[1].slice(5), [5, -5]);
  // Every point of a quarter circle lies on the circle.
  const [, c] = parsePath('M10 0A10 10 0 0 1 0 10');
  const at = (t) => [0, 1].map((k) => (1 - t) ** 3 * [10, 0][k] + 3 * (1 - t) ** 2 * t * c[1 + k] + 3 * (1 - t) * t * t * c[3 + k] + t ** 3 * c[5 + k]);
  for (const t of [0.25, 0.5, 0.75]) assert.ok(Math.abs(Math.hypot(...at(t)) - 10) < 0.005);
});

test('parsePath: what is not path data is refused with the place', () => {
  assert.match(pathProblem(''), /empty/);
  assert.match(pathProblem('   '), /empty/);
  assert.match(pathProblem('L1 1'), /must start with M/);
  assert.match(pathProblem('M1'), /number is missing at character 3/);
  assert.match(pathProblem('M1 1X2 2'), /"X" is not a path command at character 5/);
  assert.match(pathProblem('M1 1<script>'), /not a path command/);
  assert.match(pathProblem('M0 0A5 5 0 2 1 10 0'), /arc flag/);
  assert.match(pathProblem('M1e999 0'), /out of range/);
  assert.match(pathProblem(`M0 0${'L1 1'.repeat(MAX_ICON_PATH)}`), /longer than/);
  assert.match(pathProblem(12), /string/);
  assert.equal(pathProblem('M0 0L1 1'), null);
});

test('tracePath plays the steps into a context, scaled and moved', () => {
  const calls = [];
  const ctx = new Proxy({}, { get: (_, name) => (...args) => calls.push([name, ...args]) });
  tracePath(ctx, parsePath('M0 0L24 0Q24 24 0 24C0 12 6 12 6 6Z'), 0.5, 10, 20);
  assert.deepEqual(calls, [
    ['moveTo', 10, 20], ['lineTo', 22, 20], ['quadraticCurveTo', 22, 32, 10, 32], ['bezierCurveTo', 10, 26, 13, 26, 13, 23], ['closePath'],
  ]);
  assert.equal(iconSteps('M0 0L1 1'), iconSteps('M0 0L1 1'), 'parsed once');
});

test('every bundled icon is drawable and stays near its grid', () => {
  assert.ok(library.icons.length > 7000);
  assert.equal(library.set, 'mdi');
  const names = new Set();
  for (const icon of library.icons) {
    assert.match(icon.name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
    assert.ok(!names.has(icon.name), icon.name);
    names.add(icon.name);
    assert.ok(icon.path.length <= MAX_ICON_PATH);
    for (const op of parsePath(icon.path)) {
      for (let i = 1; i < op.length; i++) assert.ok(op[i] > -ICON_GRID && op[i] < 2 * ICON_GRID, `${icon.name}: ${op[i]}`);
    }
  }
  // Brand logos are left out of the bundled set.
  for (const brand of ['google', 'apple', 'microsoft-windows', 'facebook']) assert.equal(library.get(brand), null, brand);
});

test('searchIcons: every word must match; names rank before aliases and tags', () => {
  const names = (q, opts) => searchIcons(library, q, opts).map((i) => i.name);
  assert.equal(names('alert')[0], 'alert');
  assert.ok(names('alert').slice(0, 10).every((n) => n.startsWith('alert')));
  assert.ok(names('arrow left').includes('arrow-left'));
  assert.equal(names('mdi:arrow-left')[0], 'arrow-left');
  assert.deepEqual(names('zzzznothing'), []);
  assert.equal(names('').length, library.icons.length);
  assert.equal(names('alert', { limit: 3 }).length, 3);
  const food = library.tags.indexOf('Food / Drink');
  assert.ok(food >= 0);
  assert.ok(names('', { tag: food }).length > 100);
  assert.ok(searchIcons(library, 'a', { tag: food }).every((i) => i.tags.includes(food)));
  // An alias finds an icon whose name does not contain the word.
  const byAlias = library.icons.find((i) => i.aliases && !i.aliases.split(' ').some((a) => i.name.includes(a.split('-')[0])));
  assert.ok(names(byAlias.aliases.split(' ')[0]).includes(byAlias.name));
});

test('fillIconPaths adds the outline of named icons and keeps paths that are there', () => {
  const t = {
    ...newTemplate(),
    objects: [
      { id: 'a', type: 'icon', x: 0, y: 0, w: 5, h: 5, icon: 'mdi:alert' },
      { id: 'b', type: 'icon', x: 0, y: 0, w: 5, h: 5, icon: 'recycle' },
      { id: 'c', type: 'icon', x: 0, y: 0, w: 5, h: 5, icon: 'mdi:alert', path: 'M0 0L1 1' },
      { id: 'd', type: 'icon', x: 0, y: 0, w: 5, h: 5, icon: 'mdi:no-such-icon' },
      { id: 'e', type: 'icon', x: 0, y: 0, w: 5, h: 5 },
      { id: 'f', type: 'text', x: 0, y: 0, w: 5, h: 5, text: 'x', icon: 'mdi:alert' },
    ],
  };
  const before = JSON.stringify(t);
  const { template, unknown } = fillIconPaths(t, library);
  assert.equal(JSON.stringify(t), before, 'the input is not changed');
  assert.equal(template.objects[0].path, library.get('alert').path);
  assert.deepEqual([template.objects[1].icon, template.objects[1].path], ['mdi:recycle', library.get('recycle').path]);
  assert.equal(template.objects[2].path, 'M0 0L1 1');
  assert.deepEqual(unknown, ['mdi:no-such-icon', '']);
  assert.equal(template.objects[5].path, undefined);
  const same = { ...newTemplate(), objects: [{ id: 'a', type: 'rect', x: 0, y: 0, w: 1, h: 1 }] };
  assert.equal(fillIconPaths(same, library).template, same);
});

test('model: an icon object needs path data it can draw', () => {
  assert.ok(OBJECT_TYPES.includes('icon'));
  const t = newTemplate();
  t.objects.push(newObject('icon', {}, t));
  assert.deepEqual(validateTemplate(t).errors, []);
  assert.equal(validateTemplate(t).readOnly, false);
  t.objects[0] = { id: 'o1', type: 'icon', x: 1, y: 1, w: 8, h: 8, icon: 'mdi:alert', path: library.get('alert').path, invert: true, rotate: 90 };
  assert.deepEqual(validateTemplate(t).errors, []);
  delete t.objects[0].path;
  assert.deepEqual(validateTemplate(t).errors.map((e) => [e.path, e.code]), [['objects[0].path', 'required']]);
  t.objects[0].path = '';
  assert.deepEqual(validateTemplate(t).errors.map((e) => e.code), ['range']);
  t.objects[0].path = 'M0 0 L nope';
  const [err] = validateTemplate(t).errors;
  assert.deepEqual([err.path, err.code], ['objects[0].path', 'path']);
  assert.match(err.message, /not an icon outline: a number is missing at character 8/);
});

// A canvas that records the path it is asked to fill and hands back blank pixels.
function recordingCanvas() {
  const calls = [];
  const canvas = { width: 1, height: 1 };
  const noop = () => {};
  canvas.ctx = {
    canvas, calls,
    createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
    getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    save: noop, restore: noop, setTransform: noop, clearRect: noop, beginPath: noop, rect: noop, clip: noop, closePath: noop,
    bezierCurveTo: noop, quadraticCurveTo: noop, lineTo: noop,
    moveTo: (x, y) => calls.push(['moveTo', x, y]),
    fill: () => calls.push(['fill']),
  };
  canvas.getContext = () => canvas.ctx;
  return canvas;
}

test('an icon named by a variable is looked up when the label is drawn', () => {
  const t = {
    ...newTemplate(),
    variables: [{ key: 'symbol', label: 'Symbol', default: 'mdi:alert' }],
    objects: [{ id: 'i', type: 'icon', x: 2, y: 2, w: 10, h: 10, icon: '{{symbol}}' }],
  };
  assert.equal(isVariableIcon(t.objects[0]), true);
  assert.equal(hasVariableIcons(t), true);
  assert.equal(isVariableIcon({ type: 'icon', icon: 'mdi:alert', path: 'M0 0' }), false);
  assert.equal(isVariableIcon({ type: 'text', text: '{{symbol}}', icon: '{{symbol}}' }), false);
  // No path is needed, and the variable counts as used.
  assert.deepEqual(validateTemplate(t).errors, []);
  assert.deepEqual(checkVariables(t).used, ['symbol']);
  assert.deepEqual(checkVariables(t).unused, []);
  // A path that is there must still be path data.
  assert.deepEqual(validateTemplate({ ...t, objects: [{ ...t.objects[0], path: 'nope' }] }).errors.map((e) => e.code), ['path']);

  const draw = (vars, opts = {}) => {
    const canvas = recordingCanvas();
    const r = renderDetailed(t, vars, { dpi: 254, canvas, imageData: false, ...opts });
    return { r, fills: canvas.ctx.calls.filter((c) => c[0] === 'fill').length, first: canvas.ctx.calls.find((c) => c[0] === 'moveTo') };
  };
  // 10 mm at 254 dpi is 100 px, so the 24-unit grid is scaled by 100 / 24.
  const at = (name) => {
    const [, x, y] = parsePath(library.get(name).path)[0];
    return ['moveTo', x * (100 / 24), y * (100 / 24)]; // in the box's own frame
  };
  const byDefault = draw({}, { icons: library });
  assert.deepEqual(byDefault.r.warnings, []);
  assert.equal(byDefault.fills, 1);
  assert.deepEqual(byDefault.first, at('alert'));
  assert.deepEqual([byDefault.r.objects[0].text, byDefault.r.objects[0].sizePx], ['mdi:alert', 100]);
  // The value may be written loosely.
  for (const value of ['recycle', 'mdi:recycle', ' Recycle ']) assert.deepEqual(draw({ symbol: value }, { icons: library }).first, at('recycle'), value);
  assert.deepEqual(draw({ symbol: 'Arrow Left' }, { icons: library }).first, at('arrow-left'));

  // An empty value draws nothing and is not a problem.
  const empty = draw({ symbol: '' }, { icons: library });
  assert.deepEqual([empty.fills, empty.r.warnings], [0, []]);
  // An unknown name, or no library, must not print.
  const unknown = draw({ symbol: 'no-such-icon' }, { icons: library });
  assert.equal(unknown.fills, 0);
  assert.deepEqual(unknown.r.warnings.map((w) => [w.code, w.objectId]), [['icon-missing', 'i']]);
  assert.match(unknown.r.warnings[0].message, /no icon named "no-such-icon"/);
  assert.deepEqual(labelIssues(t, unknown.r).map((i) => [i.hard, i.code]), [[true, 'icon-missing']]);
  setIconLibrary(null);
  assert.match(draw({}).r.warnings[0].message, /library is not loaded/);
  // setIconLibrary() makes the library the default.
  setIconLibrary(library);
  assert.deepEqual(draw({}).r.warnings, []);
  setIconLibrary(null);
  // fillIconPaths leaves such an object alone.
  assert.deepEqual(fillIconPaths(t, library), { template: t, unknown: [] });
});
