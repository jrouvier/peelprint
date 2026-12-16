// Renderer golden tests (DESIGN.md §10).
//
// Each fixture in fixtures/golden-templates.mjs is rendered in Chromium by
// the real static/js/render.js, turned into page orientation as printing
// does, and compared byte for byte with a committed PBM file:
//
//   golden/portable/<id>.pbm     output that is pure JavaScript arithmetic
//                                (barcodes, square fills, rotations); the
//                                same on every platform
//   golden/<platform>/<id>.pbm   anything drawn through the canvas (text,
//                                curves, scaled images), which depends on the
//                                platform's font and path rasteriser;
//                                <platform> is darwin, linux or win32
//
// Every barcode is also decoded with zxing-wasm, which proves it scans.
//
// To regenerate after an intended rendering change, from e2e/:
//
//   npx playwright test --project=golden --update-snapshots
//
// then look at the changed files (any PBM viewer, or `open file.pbm` on
// macOS) before committing them. A missing golden file is written on a
// normal local run and the test fails once, asking for a re-run; in CI
// (CI=true) nothing is written.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '../lib/test.mjs';
import { openHarness, renderInPage } from '../lib/harness.mjs';
import { parsePBM, diffBitmaps, diffPGM } from '../lib/pbm.mjs';
import { decodeAll } from '../lib/zxing.mjs';
import { FIXTURES, NOW } from '../fixtures/golden-templates.mjs';

const GOLDEN = join(dirname(fileURLToPath(import.meta.url)), '..', 'golden');

function goldenPath(fx) {
  return join(GOLDEN, fx.portable ? 'portable' : process.platform, `${fx.id}.pbm`);
}

test.describe('renderer goldens', () => {
  test.beforeEach(async ({ page, request }) => {
    await openHarness(page, request);
  });

  for (const fx of FIXTURES) {
    test(fx.id, async ({ page }, testInfo) => {
      test.fail(Boolean(fx.bug), fx.bug);
      const out = await renderInPage(page, fx, NOW);

      // Warnings the fixture does not expect mean something did not draw as
      // intended (a missing font, a barcode error, an unloaded image).
      const allowed = new Set(fx.warnings ?? []);
      expect(out.warnings.filter((w) => !allowed.has(w.code)), 'unexpected render warnings').toEqual([]);

      const file = goldenPath(fx);
      const update = testInfo.config.updateSnapshots;
      if (!existsSync(file)) {
        if (process.env.CI) throw new Error(`no golden file ${file}; generate it locally with --update-snapshots`);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, out.pbm);
        if (update !== 'all' && update !== 'changed') {
          throw new Error(`wrote the missing golden file ${file}; check it and run again`);
        }
      }
      const expected = readFileSync(file);
      if (!expected.equals(out.pbm)) {
        if (update === 'all' || update === 'changed') {
          writeFileSync(file, out.pbm);
          testInfo.annotations.push({ type: 'updated', description: file });
        } else {
          await testInfo.attach('actual.pbm', { body: out.pbm, contentType: 'image/x-portable-bitmap' });
          await testInfo.attach('expected.pbm', { body: expected, contentType: 'image/x-portable-bitmap' });
          const a = parsePBM(out.pbm);
          const b = parsePBM(expected);
          if (a.width !== b.width || a.height !== b.height) {
            throw new Error(`${fx.id}: size ${a.width} x ${a.height}, golden ${b.width} x ${b.height}`);
          }
          await testInfo.attach('diff.pgm', { body: diffPGM(a, b), contentType: 'image/x-portable-graymap' });
          const d = diffBitmaps(a, b);
          throw new Error(`${fx.id}: ${d.count} pixels differ from ${file}, within ${JSON.stringify(d.box)}`);
        }
      }

      if (fx.barcodes) {
        const found = await decodeAll(parsePBM(out.pbm), [...new Set(fx.barcodes.map((b) => b.format))]);
        const want = fx.barcodes.flatMap((b) => Array(b.count ?? 1).fill({ format: b.format, text: b.text }));
        const key = (r) => `${r.format}|${r.text}`;
        expect(found.map(key).sort(), 'barcodes read back by zxing-wasm').toEqual(want.map(key).sort());
      }
    });
  }
});
