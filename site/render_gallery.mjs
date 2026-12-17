// Draws site/gallery/<name>.png from site/gallery/<name>.json with PeelPrint's
// own renderer (the one the MCP server uses), at 300 dpi and with each
// variable's default value. The pictures are committed, so building the
// website needs no Node. Run it again after changing a gallery template or
// the renderer:
//
//   (cd mcp && npm ci) && node site/render_gallery.mjs
//
// It refuses a template that is invalid or draws with a warning.

import { readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AssetCache, bitmapToPng, loadCore, renderLabel } from '../mcp/src/renderer.js';

const dir = join(dirname(fileURLToPath(import.meta.url)), 'gallery');
const core = await loadCore();
const assets = new AssetCache(null);
let failed = false;

for (const file of (await readdir(dir)).filter((f) => f.endsWith('.json')).sort()) {
  const template = JSON.parse(await readFile(join(dir, file), 'utf8'));
  const check = core.model.validateTemplate(template);
  const problems = [...check.errors, ...(check.readOnly ? check.warnings : [])].map((e) => e.message);
  if (!problems.length) {
    const r = await renderLabel(core, assets, template);
    problems.push(...r.issues.map((i) => i.message), ...r.warnings.map((w) => w.message));
    if (!problems.length) {
      await writeFile(join(dir, file.replace(/\.json$/, '.png')), bitmapToPng(core, r.bitmap));
      console.log(`${file}: ${r.bitmap.width} x ${r.bitmap.height}`);
      continue;
    }
  }
  failed = true;
  console.error(`${file}:\n  ${problems.join('\n  ')}`);
}
process.exit(failed ? 1 : 0);
