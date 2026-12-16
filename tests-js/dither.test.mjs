import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  luma, rgbaToGray, alphaMask, threshold, floydSteinberg, atkinson, ditherGray,
} from '../peelprint/static/js/dither.js';

const sum = (a) => a.reduce((x, y) => x + y, 0);
const flat = (w, h, v) => new Uint8Array(w * h).fill(v);

test('luma', () => {
  assert.equal(luma(0, 0, 0), 0);
  assert.equal(luma(255, 255, 255), 255);
  assert.equal(luma(255, 0, 0), 76);
  assert.equal(luma(0, 255, 0), 150);
  assert.equal(luma(0, 0, 255), 29);
});

test('rgbaToGray composites over white', () => {
  const rgba = new Uint8ClampedArray([
    0, 0, 0, 255, // opaque black
    0, 0, 0, 0, // transparent
    0, 0, 0, 128, // half black
    255, 255, 255, 255, // white
  ]);
  const { gray, alpha } = rgbaToGray(rgba, 4, 1);
  assert.deepEqual([...gray], [0, 255, 127, 255]);
  assert.deepEqual([...alpha], [255, 0, 128, 255]);
});

test('alphaMask: coverage at or above 128 is ink', () => {
  const rgba = new Uint8ClampedArray([0, 0, 0, 0, 0, 0, 0, 127, 0, 0, 0, 128, 0, 0, 0, 255]);
  assert.deepEqual([...alphaMask(rgba, 4, 1)], [0, 0, 1, 1]);
  assert.deepEqual([...alphaMask(rgba, 4, 1, 255)], [0, 0, 0, 1]);
});

test('threshold: black when gray < level', () => {
  const g = new Uint8Array([0, 127, 128, 255]);
  assert.deepEqual([...threshold(g, 4, 1)], [1, 1, 0, 0]);
  assert.deepEqual([...threshold(g, 4, 1, 129)], [1, 1, 1, 0]);
  assert.deepEqual([...threshold(g, 4, 1, 0)], [0, 0, 0, 0]);
});

for (const [name, fn] of [['floyd-steinberg', floydSteinberg], ['atkinson', atkinson]]) {
  test(`${name}: pure black and white pass through unchanged`, () => {
    assert.equal(sum(fn(flat(16, 16, 0), 16, 16)), 256);
    assert.equal(sum(fn(flat(16, 16, 255), 16, 16)), 0);
    const half = new Uint8Array(64);
    half.fill(255, 32);
    assert.deepEqual([...fn(half, 8, 8)], [...threshold(half, 8, 8)]);
  });

  test(`${name}: output is only 0 or 1 and input is not modified`, () => {
    const g = Uint8Array.from({ length: 400 }, (_, i) => (i * 37) % 256);
    const copy = g.slice();
    const bits = fn(g, 20, 20);
    assert.ok(bits.every((b) => b === 0 || b === 1));
    assert.deepEqual(g, copy);
    assert.equal(bits.length, 400);
  });

  test(`${name}: darker input gives more ink`, () => {
    const density = (v) => sum(fn(flat(64, 64, v), 64, 64)) / 4096;
    assert.ok(density(64) > density(128));
    assert.ok(density(128) > density(192));
  });
}

test('floyd-steinberg preserves average tone', () => {
  for (const v of [64, 128, 192]) {
    const ink = sum(floydSteinberg(flat(64, 64, v), 64, 64)) / 4096;
    assert.ok(Math.abs(ink - (255 - v) / 255) < 0.02, `gray ${v} -> ink ${ink}`);
  }
});

test('floyd-steinberg: known 4x1 result', () => {
  // 100 -> black, err 100: next 100 + 43.75 = 143.75 -> white, err -111.25:
  // next 100 - 48.67 = 51.33 -> black, err 51.33: next 100 + 22.46 = 122.46 -> black
  assert.deepEqual([...floydSteinberg(new Uint8Array([100, 100, 100, 100]), 4, 1)], [1, 0, 1, 1]);
});

test('atkinson: known 4x1 result and lost error', () => {
  // 100 -> black, err/8 = 12.5 to x+1 and x+2: 112.5 -> black (14.06 to next two):
  // 100 + 12.5 + 14.06 = 126.56 -> black (15.82): 100 + 14.06 + 15.82 = 129.88 -> white
  assert.deepEqual([...atkinson(new Uint8Array([100, 100, 100, 100]), 4, 1)], [1, 1, 1, 0]);
  // Atkinson drops a quarter of the error, so light grays print lighter than they are.
  const ink = sum(atkinson(flat(64, 64, 224), 64, 64)) / 4096;
  assert.ok(ink < (255 - 224) / 255);
});

test('ditherGray: method, threshold and invert', () => {
  const g = new Uint8Array([0, 100, 200, 255]);
  assert.deepEqual([...ditherGray(g, 4, 1)], [1, 1, 0, 0], 'defaults to threshold at 128');
  assert.deepEqual([...ditherGray(g, 4, 1, { method: 'threshold', threshold: 210 })], [1, 1, 1, 0]);
  assert.deepEqual([...ditherGray(g, 4, 1, { method: 'threshold', invert: true })], [0, 0, 1, 1]);
  assert.deepEqual([...ditherGray(g, 4, 1, { method: 'atkinson' })], [...atkinson(g, 4, 1)]);
  assert.deepEqual([...ditherGray(g, 4, 1, { method: 'floyd-steinberg' })], [...floydSteinberg(g, 4, 1)]);
  assert.deepEqual([...g], [0, 100, 200, 255], 'invert does not modify the input');
  assert.throws(() => ditherGray(g, 4, 1, { method: 'bayer' }), /Unknown dither method/);
});
