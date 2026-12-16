import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createBitmap, rotateBitmap, pack1bit, unpack1bit, packGray8, unpackGray8, bytesToBase64, base64ToBytes,
  encodeBitmap, prepareUpload, bitmapFromImageData, bitmapToRGBA, toPBM, fromPBM, pixelRuns,
} from '../peelprint/static/js/bitmap.js';

// Build a bitmap from rows of '#' (black) and '.' (white).
const bmp = (...rows) => ({
  width: rows[0].length,
  height: rows.length,
  data: Uint8Array.from(rows.join(''), (c) => (c === '#' ? 1 : 0)),
});
const show = (b) => Array.from({ length: b.height }, (_, y) =>
  Array.from(b.data.subarray(y * b.width, (y + 1) * b.width), (v) => (v ? '#' : '.')).join(''));

const F = bmp(
  '###',
  '#..',
  '##.',
  '#..',
);

test('rotateBitmap: clockwise quarter turns', () => {
  assert.deepEqual(show(rotateBitmap(F, 0)), ['###', '#..', '##.', '#..']);
  assert.deepEqual(show(rotateBitmap(F, 90)), ['####', '.#.#', '...#']);
  assert.deepEqual(show(rotateBitmap(F, 180)), ['..#', '.##', '..#', '###']);
  assert.deepEqual(show(rotateBitmap(F, 270)), ['#...', '#.#.', '####']);
});

test('rotateBitmap: sizes, composition, and no aliasing of the input', () => {
  const r90 = rotateBitmap(F, 90);
  assert.deepEqual([r90.width, r90.height], [4, 3]);
  assert.deepEqual(show(rotateBitmap(r90, 270)), show(F));
  assert.deepEqual(show(rotateBitmap(rotateBitmap(F, 90), 90)), show(rotateBitmap(F, 180)));
  assert.deepEqual(show(rotateBitmap(F, 450)), show(r90));
  assert.deepEqual(show(rotateBitmap(F, -90)), show(rotateBitmap(F, 270)));
  const same = rotateBitmap(F, 0);
  assert.notEqual(same.data, F.data);
  assert.throws(() => rotateBitmap(F, 45), RangeError);
});

test('rotateBitmap: the design top edge becomes the right edge at 90', () => {
  const top = bmp('####', '....'); // black top row, 4 wide x 2 high
  assert.deepEqual(show(rotateBitmap(top, 90)), ['.#', '.#', '.#', '.#']);
});

test('pack1bit: MSB first, 1 = black, rows padded to bytes', () => {
  assert.deepEqual([...pack1bit(bmp('#.......'))], [0x80]);
  assert.deepEqual([...pack1bit(bmp('.......#'))], [0x01]);
  assert.deepEqual([...pack1bit(bmp('#.#.#.#.#'))], [0xaa, 0x80], '9 pixels need 2 bytes; padding bits are 0');
  assert.deepEqual([...pack1bit(bmp('##########', '..........', '.........#'))], [0xff, 0xc0, 0x00, 0x00, 0x00, 0x40]);
  assert.equal(pack1bit(createBitmap(1200, 1800)).length, 150 * 1800);
  assert.equal(pack1bit(createBitmap(1, 3)).length, 3);
  assert.deepEqual([...pack1bit(createBitmap(3, 2, 1))], [0xe0, 0xe0], 'all black; pad bits stay 0');
});

test('pack1bit / unpack1bit round trip for awkward widths', () => {
  for (const w of [1, 7, 8, 9, 15, 16, 17, 33]) {
    const b = createBitmap(w, 5);
    for (let i = 0; i < b.data.length; i++) b.data[i] = (i * 7 + (i >> 2)) % 3 === 0 ? 1 : 0;
    const packed = pack1bit(b);
    assert.equal(packed.length, Math.ceil(w / 8) * 5);
    assert.deepEqual(unpack1bit(packed, w, 5), b);
  }
  assert.throws(() => unpack1bit(new Uint8Array(1), 9, 1), RangeError);
});

test('packGray8: 0 = black, 255 = white', () => {
  assert.deepEqual([...packGray8(bmp('#.', '.#'))], [0, 255, 255, 0]);
  assert.deepEqual(unpackGray8(packGray8(F), 3, 4), F);
  assert.throws(() => unpackGray8(new Uint8Array(3), 2, 2), RangeError);
});

test('base64', () => {
  const enc = (s) => bytesToBase64(Uint8Array.from(s, (c) => c.charCodeAt(0)));
  assert.equal(enc(''), '');
  assert.equal(enc('f'), 'Zg==');
  assert.equal(enc('fo'), 'Zm8=');
  assert.equal(enc('foo'), 'Zm9v');
  assert.equal(enc('foobar'), 'Zm9vYmFy');
  assert.equal(bytesToBase64(new Uint8Array([0xfb, 0xff, 0xfe])), '+//+');
  const big = Uint8Array.from({ length: 100003 }, (_, i) => (i * 31 + 7) & 0xff);
  assert.equal(bytesToBase64(big), Buffer.from(big).toString('base64'));
  assert.deepEqual(base64ToBytes(bytesToBase64(big)), big);
  assert.deepEqual([...base64ToBytes('Zm9v\nYmFy')], [...Buffer.from('foobar')]);
  assert.deepEqual([...base64ToBytes('Zg')], [0x66], 'padding is optional');
  assert.throws(() => base64ToBytes('Zm9*'), SyntaxError);
});

test('encodeBitmap produces the request fields', () => {
  const e = encodeBitmap(bmp('#.......#', '.........'), '1bit');
  assert.deepEqual(e, { width_px: 9, height_px: 2, encoding: '1bit', bitmap_b64: Buffer.from([0x80, 0x80, 0, 0]).toString('base64') });
  const g = encodeBitmap(bmp('#.'), 'gray8');
  assert.deepEqual(g, { width_px: 2, height_px: 1, encoding: 'gray8', bitmap_b64: Buffer.from([0, 255]).toString('base64') });
  assert.equal(encodeBitmap(F).encoding, '1bit');
  assert.throws(() => encodeBitmap(F, 'png'), RangeError);
});

test('prepareUpload rotates into page orientation, then encodes', () => {
  const p = prepareUpload(F, { feedRotation: 90 });
  assert.deepEqual([p.width_px, p.height_px, p.encoding], [4, 3, '1bit']);
  assert.deepEqual(show(p.bitmap), ['####', '.#.#', '...#']);
  assert.deepEqual([...base64ToBytes(p.bitmap_b64)], [0xf0, 0x50, 0x10]);
  const q = prepareUpload(F);
  assert.deepEqual([q.width_px, q.height_px], [3, 4], 'default rotation is 0');
  assert.equal(prepareUpload(F, { feedRotation: 270, encoding: 'gray8' }).bitmap_b64.length, 16);
});

test('ImageData conversion both ways', () => {
  const rgba = bitmapToRGBA(bmp('#.'));
  assert.deepEqual([...rgba], [0, 0, 0, 255, 255, 255, 255, 255]);
  assert.deepEqual(bitmapFromImageData({ width: 2, height: 1, data: rgba }), bmp('#.'));
  const target = new Uint8ClampedArray(8);
  assert.equal(bitmapToRGBA(bmp('.#'), target), target);
  assert.deepEqual([...target], [255, 255, 255, 255, 0, 0, 0, 255]);
  const mixed = { width: 3, height: 1, data: new Uint8ClampedArray([0, 0, 0, 0, 100, 100, 100, 255, 0, 0, 0, 200]) };
  assert.deepEqual([...bitmapFromImageData(mixed).data], [0, 1, 1], 'transparent is white');
});

test('PBM (P4) round trip', () => {
  const file = toPBM(F);
  assert.equal(Buffer.from(file.subarray(0, 7)).toString('latin1'), 'P4\n3 4\n');
  assert.deepEqual([...file.subarray(7)], [0xe0, 0x80, 0xc0, 0x80]);
  assert.deepEqual(fromPBM(file), F);
  const withComment = Buffer.concat([Buffer.from('P4\n# made by hand\n3 4\n'), Buffer.from([0xe0, 0x80, 0xc0, 0x80])]);
  assert.deepEqual(fromPBM(new Uint8Array(withComment)), F);
  assert.throws(() => fromPBM(new Uint8Array(Buffer.from('P1\n1 1\n0'))), SyntaxError);
});

test('pixelRuns', () => {
  assert.deepEqual(pixelRuns(bmp('##..#...'), 0), { first: 1, runs: [2, 2, 1, 3] });
  assert.deepEqual(pixelRuns(bmp('..#'), 0), { first: 0, runs: [2, 1] });
  assert.deepEqual(pixelRuns(F, 1, true), { first: 1, runs: [1, 1, 1, 1] });
});
