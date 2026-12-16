import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { FONTS } from '../peelprint/static/js/model.js';

const fontsDir = fileURLToPath(new URL('../peelprint/static/fonts/', import.meta.url));

test('every face in the manifest is a WOFF2 file with its licence beside it', () => {
  for (const family of FONTS) {
    for (const face of family.faces) {
      const path = fontsDir + face.file;
      assert.ok(existsSync(path), face.file);
      assert.equal(readFileSync(path).subarray(0, 4).toString('latin1'), 'wOF2', face.file);
      const licence = readFileSync(`${fontsDir}${face.file.split('/')[0]}/OFL.txt`, 'utf8');
      assert.match(licence, /SIL OPEN FONT LICENSE Version 1\.1/i, face.file);
      assert.doesNotMatch(licence, /^(<<<<<<<|>>>>>>>)/m, 'no merge markers');
    }
  }
});

test('no font file ships without a manifest entry', () => {
  const listed = new Set(FONTS.flatMap((f) => f.faces.map((face) => face.file)));
  for (const dir of readdirSync(fontsDir, { withFileTypes: true }).filter((d) => d.isDirectory())) {
    for (const file of readdirSync(fontsDir + dir.name).filter((n) => n.endsWith('.woff2'))) {
      assert.ok(listed.has(`${dir.name}/${file}`), `${dir.name}/${file}`);
    }
  }
});

test('fonts.css declares exactly the manifest faces', () => {
  const css = readFileSync(`${fontsDir}fonts.css`, 'utf8');
  const declared = [...css.matchAll(/@font-face\s*\{([^}]*)\}/g)].map(([, body]) => {
    const get = (prop) => new RegExp(`${prop}:\\s*([^;]+);`).exec(body)[1].trim();
    return [
      get('font-family').replace(/"/g, ''), get('font-weight'), get('font-style'),
      /url\("\.\/([^"]+)"\)/.exec(body)[1], get('font-display'),
    ].join('|');
  }).sort();
  const expected = FONTS.flatMap((f) => f.faces.map((face) =>
    [f.family, face.weight, face.italic ? 'italic' : 'normal', face.file, 'block'].join('|'))).sort();
  assert.deepEqual(declared, expected);
  assert.doesNotMatch(css, /https?:\/\//, 'no remote URLs');
});

test('vendored bwip-js carries its licence and version note', () => {
  const dir = fileURLToPath(new URL('../peelprint/static/vendor/bwip-js/', import.meta.url));
  assert.match(readFileSync(`${dir}LICENSE`, 'utf8'), /The MIT License/);
  assert.match(readFileSync(`${dir}VERSION.txt`, 'utf8'), /bwip-js 4\.11\.4/);
  assert.match(readFileSync(`${dir}bwip-js.mjs`, 'utf8'), /BWIPJS_VERSION = '4\.11\.4 /);
});
