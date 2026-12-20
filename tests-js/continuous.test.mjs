// Labels on a continuous roll (DESIGN.md D14): the template's
// media.continuous, the automatic length and the geometry on a printer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateTemplate, isContinuous, continuousLength, syncContinuousSize, EMPTY_CONTINUOUS_MM,
} from '../peelprint/static/js/model.js';
import { matchMedia, pageRotation, computeGeometry } from '../peelprint/static/js/geometry.js';
import { jobPage } from '../peelprint/static/js/preflight.js';
import { createBitmap } from '../peelprint/static/js/bitmap.js';

// A tape label maker at 180 dpi, as the fake CUPS queue advertises it.
const ROLL = {
  keyword: 'custom_12.14x1411.11mm_12.14x1411.11mm', name: '12.1 mm continuous', stock: null,
  width_mm: 12.14, height_mm: 1411.11, width_px: 86, height_px: 10000, continuous: true, min_height_mm: 5.64,
  margins_mm: { top: 0, right: 3.25, bottom: 0, left: 3.25 },
};
const FIXED = {
  keyword: 'custom_12.14x50.8mm_12.14x50.8mm', name: '12.1 × 50.8 mm', stock: null,
  width_mm: 12.14, height_mm: 50.8, width_px: 86, height_px: 360, continuous: false, min_height_mm: null,
  margins_mm: { top: 10.58, right: 3.25, bottom: 10.58, left: 3.25 },
};
const printer = (feed = 90) => ({
  id: 'tape', name: 'Tape',
  capabilities: { resolution_default: { x: 180, y: 180 }, resolutions: [{ x: 180, y: 180 }], media: [FIXED, ROLL] },
  settings: { feed_rotation: feed }, resolved: {},
});
const box = (x, y, w, h) => ({ id: `o${x}`, type: 'rect', x, y, w, h });
const tape = (objects = [], continuous = { along: 'width', length: 'auto' }, size = [40, 12.14]) => ({
  peelprint: 1, name: 'Tape', media: { width_mm: size[0], height_mm: size[1], stock: null, continuous },
  variables: [], objects,
});

test('media.continuous is validated, and its unknown keys make the template read-only', () => {
  assert.equal(validateTemplate(tape()).ok, true);
  assert.equal(isContinuous(tape()), true);
  assert.equal(isContinuous({ media: { width_mm: 1, height_mm: 1 } }), false);
  const bad = validateTemplate(tape([], { along: 'diagonal', length: 'sometimes' }));
  assert.deepEqual(bad.errors.map((e) => e.path).sort(), ['media.continuous.along', 'media.continuous.length']);
  assert.equal(validateTemplate(tape([], { length: 'auto' })).errors[0].path, 'media.continuous.along');
  const extra = validateTemplate(tape([], { along: 'width', length: 'auto', cut: 'half' }));
  assert.deepEqual(extra.unknownKeys, ['media.continuous.cut']);
  assert.equal(extra.readOnly, true);
  // No orientation complaint while the automatic length changes the shape.
  const t = { ...tape([], undefined, [8, 12.14]), orientation: 'landscape' };
  assert.deepEqual(validateTemplate(t).warnings, []);
});

test('an automatic length ends as far after the last object as the first starts', () => {
  assert.equal(continuousLength(tape()), EMPTY_CONTINUOUS_MM);
  assert.equal(continuousLength(tape([box(2, 1, 20, 8)])), 24);
  assert.equal(continuousLength(tape([box(3, 1, 10, 8), box(20, 1, 12.5, 8)])), 35.5);
  // An object hanging over the start adds no gap; a line counts by its end points.
  assert.equal(continuousLength(tape([box(-2, 1, 10, 8)])), 8);
  assert.equal(continuousLength(tape([{ id: 'l', type: 'line', x: 30, y: 2, x2: 4, y2: 9 }])), 34);
  // Along the height the y extents count.
  assert.equal(continuousLength(tape([box(1, 5, 8, 20)], { along: 'height', length: 'auto' }, [12.14, 40])), 30);
  // The stored size follows an automatic length, and only that.
  assert.equal(syncContinuousSize(tape([box(2, 1, 20, 8)])).media.width_mm, 24);
  assert.equal(syncContinuousSize(tape([box(2, 1, 20, 8)], { along: 'width', length: 'fixed' })).media.width_mm, 40);
  assert.deepEqual(syncContinuousSize({ media: { width_mm: 5, height_mm: 6 }, objects: [] }).media, { width_mm: 5, height_mm: 6 });
  // A fixed length is the stored size, whatever the objects.
  assert.equal(continuousLength(tape([box(2, 1, 20, 8)], { along: 'width', length: 'fixed' }, [60, 12.14])), 60);
});

test('a roll label matches the roll of its width, and a fixed label never matches a roll', () => {
  assert.equal(matchMedia(tape().media, [FIXED, ROLL]), ROLL);
  assert.equal(matchMedia(tape([], { along: 'height', length: 'auto' }, [12, 50.8]).media, [FIXED, ROLL]), ROLL);
  assert.equal(matchMedia(tape([], undefined, [40, 19]).media, [FIXED, ROLL]), null);
  assert.equal(matchMedia({ width_mm: 50.8, height_mm: 12.14 }, [FIXED, ROLL]), FIXED);
  // A template that was sized to the whole roll does not print 1.4 m of it.
  assert.equal(matchMedia({ width_mm: 1411.11, height_mm: 12.14 }, [FIXED, ROLL]), null);
});

test('pageRotation on a roll goes by the side along the roll, not by the shape', () => {
  const short = tape([], undefined, [8, 12.14]).media; // shorter than the tape is wide
  assert.equal(pageRotation(short, ROLL, 90), 90);
  assert.equal(pageRotation(short, ROLL, 0), 90);
  const down = tape([], { along: 'height', length: 'auto' }, [12.14, 8]).media;
  assert.equal(pageRotation(down, ROLL, 90), 0);
  assert.equal(pageRotation(down, ROLL, 180), 180);
});

test('computeGeometry gives a roll label its own length in dots', () => {
  const geo = computeGeometry(tape([box(2, 1, 20, 8)]), printer());
  assert.equal(geo.media, ROLL);
  assert.equal(geo.problem, null);
  assert.deepEqual(geo.continuous, { along: 'width', auto: true, lengthMm: 24, minMm: 5.64, maxMm: 1411.11 });
  assert.deepEqual([geo.labelW, geo.labelH], [24, 12.14]);
  assert.deepEqual([geo.widthPx, geo.heightPx, geo.rotation], [170, 86, 90]);
  // The ends of a custom size have no margin; across the tape the roll's.
  assert.deepEqual(geo.margins, { top: 3.25, right: 0, bottom: 3.25, left: 0 });

  // Along the height, and a fixed length.
  const down = computeGeometry(tape([], { along: 'height', length: 'fixed' }, [12.14, 30]), printer());
  assert.deepEqual([down.labelW, down.labelH, down.widthPx, down.heightPx, down.rotation], [12.14, 30, 86, 213, 0]);
  assert.equal(down.continuous.auto, false);

  // Held to what the printer takes.
  assert.equal(computeGeometry(tape([box(0, 1, 2, 8)]), printer()).labelW, 5.64);
  const long = computeGeometry(tape([], { along: 'width', length: 'fixed' }, [5000, 12.14]), printer());
  assert.equal(long.labelW, 1411.11);
});

test('computeGeometry without a matching roll, or without a printer', () => {
  const wide = computeGeometry(tape([box(2, 1, 20, 8)], undefined, [40, 24]), printer());
  assert.equal(wide.media, null);
  assert.match(wide.problem, /Tape has no 24 mm continuous roll\./);
  assert.deepEqual([wide.labelW, wide.labelH], [24, 24]); // still its automatic length
  const none = computeGeometry(tape([box(2, 1, 20, 8)]), null);
  assert.deepEqual([none.labelW, none.labelH], [24, 12.14]);
  // The whole roll as a fixed size is not a label.
  const old = { peelprint: 1, name: 'Old', media: { width_mm: 1411.11, height_mm: 12.14, stock: null }, variables: [], objects: [] };
  assert.match(computeGeometry(old, printer()).problem, /has no 1411\.1 × 12\.1 mm label/);
});

test('a roll label goes to the printer in page orientation, under the roll\'s keyword', () => {
  const geo = computeGeometry(tape([box(2, 1, 20, 8)]), printer());
  const label = jobPage(createBitmap(geo.widthPx, geo.heightPx), geo);
  assert.equal(label.media, ROLL.keyword);
  assert.deepEqual([label.width_px, label.height_px], [86, 170]);
});
