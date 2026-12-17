// Fonts added on the server (GET /api/fonts). addFonts() changes the shared
// FONTS list, so these tests live in their own file (node --test runs each
// file in its own process).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FONTS, FONT_FAMILIES, addFonts, resolveFace } from '../peelprint/static/js/model.js';
import { fontFileUrl, fontFormat } from '../peelprint/static/js/fonts.js';

const bundled = FONTS.length;

test('server fonts join the list; bundled families win', () => {
  const added = addFonts([
    { family: 'Lato', faces: [
      { weight: 400, italic: false, file: '/api/fonts/aaaaaaaaaaaaaaaaaaaa.ttf' },
      { weight: 700, italic: true, file: '/api/fonts/bbbbbbbbbbbbbbbbbbbb.woff2' },
      { weight: 450, italic: false, file: '/api/fonts/cccccccccccccccccccc.ttf' }, // not a CSS weight step
      { weight: 300, italic: false, file: 'relative.ttf' }, // not a URL path
    ] },
    { family: 'Inter', faces: [{ weight: 400, italic: false, file: '/api/fonts/dddddddddddddddddddd.ttf' }] },
    { family: 'Bad"Name', faces: [{ weight: 400, italic: false, file: '/api/fonts/eeeeeeeeeeeeeeeeeeee.ttf' }] },
    { family: 'No faces', faces: [] },
  ]);
  assert.deepEqual(added.map((f) => f.family), ['Lato']);
  assert.equal(FONTS.length, bundled + 1);
  assert.equal(FONT_FAMILIES.at(-1), 'Lato');
  assert.equal(FONTS.find((f) => f.family === 'Inter').server, undefined);

  const face = resolveFace('Lato', 700, true);
  assert.equal(face.file, '/api/fonts/bbbbbbbbbbbbbbbbbbbb.woff2');
  assert.equal(face.known, true);
  assert.equal(face.exact, true);
  // Bold upright is missing: the nearest face is used and reported as inexact.
  assert.equal(resolveFace('Lato', 700, false).exact, false);

  // Loading the list again replaces the family instead of adding it twice.
  addFonts([{ family: 'Lato', faces: [{ weight: 400, italic: false, file: '/api/fonts/ffffffffffffffffffff.otf' }] }]);
  assert.equal(FONTS.length, bundled + 1);
  assert.equal(FONT_FAMILIES.filter((f) => f === 'Lato').length, 1);
  assert.equal(resolveFace('Lato', 400, false).file, '/api/fonts/ffffffffffffffffffff.otf');
});

test('font file URLs and format hints', () => {
  assert.match(fontFileUrl('inter/Inter-Regular.woff2'), /\/static\/fonts\/inter\/Inter-Regular\.woff2$/);
  assert.match(fontFileUrl('/api/fonts/aaaaaaaaaaaaaaaaaaaa.ttf'), /\/api\/fonts\/aaaaaaaaaaaaaaaaaaaa\.ttf$/);
  assert.equal(fontFormat('x/Y-Regular.woff2'), 'woff2');
  assert.equal(fontFormat('/api/fonts/a.TTF'), 'truetype');
  assert.equal(fontFormat('/api/fonts/a.otf'), 'opentype');
  assert.equal(fontFormat('/api/fonts/a.woff'), 'woff');
});
