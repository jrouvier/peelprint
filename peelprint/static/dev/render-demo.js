// Standalone demo / verification page for the renderer. No server needed:
// serve peelprint/static with any static file server and open
// dev/render-demo.html. Results are also put on window.peelprintDemo so they
// can be inspected from the console or from an automated test.

import { renderDetailed } from '../js/render.js';
import { ensureFonts } from '../js/fonts.js';
import { rasterizeSvg, loadImage } from '../js/assets.js';
import { prepareUpload, pixelRuns, bitmapToRGBA } from '../js/bitmap.js';
import { validateTemplate, pxToMm } from '../js/model.js';
import { FIXTURES } from './fixtures.js';

const NOW = new Date(2026, 11, 15, 9, 30, 0); // fixed clock so output is reproducible
const form = document.getElementById('controls');
const status = document.getElementById('status');
const main = document.getElementById('fixtures');

// A photo-like test picture: smooth gradients, a sphere and some hard edges.
function makePhoto() {
  const c = new OffscreenCanvas(640, 480);
  const g = c.getContext('2d');
  const sky = g.createLinearGradient(0, 0, 0, 480);
  sky.addColorStop(0, '#f4f4f4');
  sky.addColorStop(1, '#3a3a3a');
  g.fillStyle = sky;
  g.fillRect(0, 0, 640, 480);
  const ball = g.createRadialGradient(250, 190, 10, 300, 240, 190);
  ball.addColorStop(0, '#ffffff');
  ball.addColorStop(0.6, '#777777');
  ball.addColorStop(1, '#0a0a0a');
  g.fillStyle = ball;
  g.beginPath();
  g.arc(300, 240, 170, 0, Math.PI * 2);
  g.fill();
  const ramp = g.createLinearGradient(0, 0, 640, 0);
  ramp.addColorStop(0, '#000');
  ramp.addColorStop(1, '#fff');
  g.fillStyle = ramp;
  g.fillRect(0, 430, 640, 50);
  g.fillStyle = '#000';
  g.font = 'bold 54px sans-serif';
  g.fillText('PHOTO', 420, 70);
  return c.transferToImageBitmap();
}

// A hard-edged logo with transparency, wider than tall, with an obvious "up".
function makeLogo() {
  const c = new OffscreenCanvas(300, 200);
  const g = c.getContext('2d');
  g.fillStyle = '#000';
  g.beginPath();
  g.moveTo(150, 10);
  g.lineTo(290, 110);
  g.lineTo(200, 110);
  g.lineTo(200, 190);
  g.lineTo(100, 190);
  g.lineTo(100, 110);
  g.lineTo(10, 110);
  g.closePath();
  g.fill();
  g.fillStyle = '#fff';
  g.fillRect(135, 120, 30, 50);
  return c.transferToImageBitmap();
}

const DEMO_SVG = `<?xml version="1.0"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 120">
  <circle cx="50" cy="45" r="38" fill="none" stroke="#000" stroke-width="7"/>
  <path d="M30 47 l14 14 l28 -30" fill="none" stroke="#000" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"/>
  <text x="50" y="112" font-family="sans-serif" font-size="22" font-weight="bold" text-anchor="middle">SVG</text>
</svg>`;

async function makeImages() {
  const svg = await rasterizeSvg(DEMO_SVG, { maxPx: 900 });
  return {
    images: new Map([
      ['demo-photo', makePhoto()],
      ['demo-logo', makeLogo()],
      ['demo-svg', await loadImage(svg.blob)],
    ]),
    svgSize: { width: svg.width, height: svg.height, type: svg.blob.type },
  };
}

function paint(canvas, bitmap) {
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(bitmap.width, bitmap.height);
  bitmapToRGBA(bitmap, img.data);
  ctx.putImageData(img, 0, 0);
}

// Check a drawn barcode straight from the output bitmap: every bar and space
// along the middle of the symbol must be a whole multiple of the module width.
function inspectBarcode(bitmap, info, rotate) {
  const { box, symbolPx, moduleWidthPx: k } = info;
  if (!symbolPx || !k) return null;
  const sx = box.x + Math.floor((box.w - symbolPx.w) / 2);
  const sy = box.y + Math.floor((box.h - symbolPx.h) / 2);
  const vertical = rotate === 90 || rotate === 270; // bars run along y after a quarter turn
  // Sample near the bar end that has no text: 20% in from the "top" of the unrotated symbol.
  const frac = { 0: 0.2, 90: 0.8, 180: 0.8, 270: 0.2 }[rotate] ?? 0.2;
  const index = vertical ? sx + Math.floor(symbolPx.w * frac) : sy + Math.floor(symbolPx.h * frac);
  const all = pixelRuns(bitmap, index, vertical);
  // Keep only the runs inside the symbol.
  const start = vertical ? sy : sx;
  const length = vertical ? symbolPx.h : symbolPx.w;
  const runs = [];
  let pos = 0;
  let colour = all.first;
  for (const run of all.runs) {
    const a = Math.max(pos, start);
    const b = Math.min(pos + run, start + length);
    if (b > a) runs.push({ colour, n: b - a });
    pos += run;
    colour ^= 1;
  }
  while (runs.length && runs[0].colour === 0) runs.shift();
  while (runs.length && runs[runs.length - 1].colour === 0) runs.pop();
  const lengths = runs.map((r) => r.n);
  return {
    moduleWidthPx: k,
    runs: lengths,
    narrowest: Math.min(...lengths),
    allMultiples: lengths.length > 0 && lengths.every((n) => n % k === 0),
    distinct: [...new Set(lengths)].sort((a, b) => a - b),
  };
}

function renderAll(images) {
  const dpi = Number(form.dpi.value);
  const feed = Number(form.feed.value);
  const zoom = form.zoom.value;
  main.textContent = '';
  const results = [];
  for (const fx of FIXTURES) {
    const t0 = performance.now();
    const check = validateTemplate(fx.template);
    const r = renderDetailed(fx.template, fx.vars ?? {}, { dpi, images, now: NOW, n: fx.n ?? 1 });
    const ms = performance.now() - t0;
    const upload = prepareUpload(r.bitmap, { feedRotation: feed, encoding: '1bit' });

    const section = document.createElement('section');
    section.id = fx.id;
    const h2 = document.createElement('h2');
    h2.textContent = fx.title;
    section.append(h2);
    if (fx.note) {
      const note = document.createElement('p');
      note.className = 'note';
      note.textContent = fx.note;
      section.append(note);
    }
    const meta = document.createElement('p');
    meta.className = 'meta';
    meta.textContent = `${fx.template.media.width_mm} x ${fx.template.media.height_mm} mm at ${dpi} dpi = ${r.widthPx} x ${r.heightPx} px, `
      + `rendered in ${ms.toFixed(1)} ms. Upload at feed rotation ${feed}: ${upload.width_px} x ${upload.height_px} px, `
      + `${Math.ceil(upload.bitmap_b64.length / 1024)} kB base64 (1bit). Schema: ${check.ok ? 'valid' : 'INVALID'}.`;
    section.append(meta);

    const stage = document.createElement('div');
    stage.className = 'stage';
    const canvas = document.createElement('canvas');
    paint(canvas, r.bitmap);
    if (zoom === 'fit') canvas.style.width = `min(100%, ${r.widthPx}px)`;
    else canvas.style.width = `${r.widthPx * Number(zoom)}px`;
    stage.append(canvas);
    section.append(stage);

    const codes = [];
    for (const info of r.objects) {
      if (info.type !== 'barcode' && info.type !== 'qr') continue;
      const obj = fx.template.objects.find((o) => o.id === info.id);
      const seen = inspectBarcode(r.bitmap, info, obj.rotate ?? 0);
      if (seen) codes.push({ id: info.id, symbology: obj.symbology ?? 'qrcode', rotate: obj.rotate ?? 0, text: info.text, modulesWide: info.modulesWide, symbolPx: info.symbolPx, ...seen });
    }
    if (codes.length) {
      const table = document.createElement('table');
      table.innerHTML = '<tr><th>id</th><th>symbology</th><th>rotate</th><th>module</th><th>module width</th><th>symbol</th><th>run lengths seen (px)</th><th>pixel check</th></tr>';
      for (const c of codes) {
        const tr = document.createElement('tr');
        const cells = [
          c.id, c.symbology, String(c.rotate), `${c.moduleWidthPx} px`, `${pxToMm(c.moduleWidthPx, dpi).toFixed(3)} mm`,
          `${c.symbolPx.w} x ${c.symbolPx.h} px`, c.distinct.join(', '),
        ];
        for (const v of cells) {
          const td = document.createElement('td');
          td.textContent = v;
          tr.append(td);
        }
        const td = document.createElement('td');
        td.textContent = c.allMultiples && c.narrowest === c.moduleWidthPx ? 'exact' : 'MISMATCH';
        td.className = c.allMultiples && c.narrowest === c.moduleWidthPx ? 'ok' : 'bad';
        tr.append(td);
        table.append(tr);
      }
      section.append(table);
    }

    const texts = r.objects.filter((o) => o.type === 'text');
    if (texts.length) {
      const d = document.createElement('details');
      const s = document.createElement('summary');
      s.textContent = `Text sizes (${texts.length})`;
      d.append(s);
      const table = document.createElement('table');
      table.innerHTML = '<tr><th>id</th><th>fit</th><th>asked</th><th>drawn</th><th>lines</th><th>fits</th></tr>';
      for (const info of texts) {
        const obj = fx.template.objects.find((o) => o.id === info.id);
        const tr = document.createElement('tr');
        for (const v of [info.id, obj.fit, `${obj.size_pt} pt`, `${info.fontSizePt.toFixed(2)} pt`, String(info.lines), String(info.fits)]) {
          const td = document.createElement('td');
          td.textContent = v;
          tr.append(td);
        }
        table.append(tr);
      }
      d.append(table);
      section.append(d);
    }

    const warnings = [...check.errors.map((e) => `schema: ${e.message}`), ...check.warnings.map((e) => `schema: ${e.message}`),
      ...r.warnings.map((w) => `${w.objectId ?? 'template'}: [${w.code}] ${w.message}`)];
    if (warnings.length) {
      const ul = document.createElement('ul');
      ul.className = 'warnings';
      for (const w of warnings) {
        const li = document.createElement('li');
        li.textContent = w;
        ul.append(li);
      }
      section.append(ul);
    }
    main.append(section);
    results.push({ id: fx.id, dpi, result: r, upload, barcodes: codes, valid: check.ok, ms });
  }
  window.peelprintDemo.results = results;
  status.textContent = `Rendered ${results.length} fixtures at ${dpi} dpi.`;
}

window.peelprintDemo = { results: [], ready: null, renderDetailed, FIXTURES };
window.peelprintDemo.ready = (async () => {
  const fonts = await ensureFonts();
  const { images, svgSize } = await makeImages();
  window.peelprintDemo.fonts = fonts;
  window.peelprintDemo.images = images;
  window.peelprintDemo.svgSize = svgSize;
  if (fonts.failed.length) status.textContent = `Fonts failed to load: ${fonts.failed.map((f) => f.family).join(', ')}`;
  renderAll(images);
  form.addEventListener('change', () => renderAll(images));
  return true;
})().catch((e) => {
  status.textContent = `Error: ${e.message}`;
  throw e;
});
