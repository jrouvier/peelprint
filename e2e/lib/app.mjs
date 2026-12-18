// Helpers for the end-to-end tests: server state through the HTTP API, the
// documents the fake printer received, and a few page shortcuts.

import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync, crc32 } from 'node:zlib';
import { expect } from './test.mjs';

export const IPP_PORT = Number(process.env.PEELPRINT_E2E_IPP_PORT);
export const DYMO_URI = `ipp://127.0.0.1:${IPP_PORT}/printers/DYMO_LW450T`;
export const EVERYWHERE_URI = `ipp://127.0.0.1:${IPP_PORT}/ipp/print`;
export const JOBS_DIR = process.env.PEELPRINT_E2E_JOBS;
export const DATA_DIR = process.env.PEELPRINT_E2E_DATA;

// ------------------------------------------------------------ server ---

async function ok(res) {
  if (!res.ok()) throw new Error(`${res.url()}: HTTP ${res.status()} ${await res.text()}`);
  return res.status() === 204 ? null : res.json();
}

/**
 * Put the configured fake DYMO (`dymo` in config.toml) into a known state.
 * Settings changed through the API are stored in settings.json, so every
 * test sets the ones it relies on. No label roll is on record afterwards, so
 * the first print is not asked to confirm a roll change.
 */
export async function ensureDymo(request, settings = {}) {
  forgetLoadedMedia();
  await ok(await request.put('/api/printers/dymo/settings', { data: { feed_rotation: 270, format: 'auto', ...settings } }));
}

/** Forget the label size each printer last printed on (DESIGN.md D12). */
export function forgetLoadedMedia() {
  rmSync(join(DATA_DIR, 'loaded_media.json'), { force: true });
}

export async function putTemplate(request, slug, template) {
  return ok(await request.put(`/api/templates/${slug}`, { data: template }));
}

export async function getJSON(request, path) {
  return ok(await request.get(path));
}

export async function uploadAsset(request, png) {
  return ok(await request.post('/api/assets', { data: { data_b64: png.toString('base64') } }));
}

// ------------------------------------------------------ fake printer ---

/** Highest job id the fake printer has saved so far (0 when none). */
export function lastJobId() {
  const ids = readdirSync(JOBS_DIR).filter((n) => /^job-\d+\.json$/.test(n)).map((n) => Number(n.slice(4, 8)));
  return ids.length ? Math.max(...ids) : 0;
}

/** Saved jobs with an id above `since`, oldest first: [{ ...json, files }]. */
export function jobsSince(since) {
  return readdirSync(JOBS_DIR)
    .filter((n) => /^job-\d+\.json$/.test(n))
    .map((n) => JSON.parse(readFileSync(join(JOBS_DIR, n), 'utf8')))
    .filter((j) => j.job_id > since)
    .sort((a, b) => a.job_id - b.job_id);
}

export async function waitForJobs(since, count) {
  await expect.poll(() => jobsSince(since).length, { message: `${count} new job(s) at the fake printer` }).toBe(count);
  return jobsSince(since);
}

export function jobFile(job, ext) {
  return readFileSync(join(JOBS_DIR, `job-${String(job.job_id).padStart(4, '0')}.${ext}`));
}

/** Page `number` (from 1) of a PWG raster job, as the fake printer saved it. */
export function jobPageFile(job, number, ext = 'pbm') {
  const suffix = number === 1 ? '' : `-p${number}`;
  return readFileSync(join(JOBS_DIR, `job-${String(job.job_id).padStart(4, '0')}${suffix}.${ext}`));
}

/**
 * What a PDF from pdf.py holds: MediaBox, image size and the 1-bit samples
 * turned back into PBM bytes (the stencil mask is stored inverted).
 */
export function readPdf(buf) {
  const text = buf.toString('latin1');
  const box = /\/MediaBox \[([^\]]+)\]/.exec(text)[1].trim().split(/\s+/).map(Number);
  const width = Number(/\/Width (\d+)/.exec(text)[1]);
  const height = Number(/\/Height (\d+)/.exec(text)[1]);
  const imageMask = /\/ImageMask true/.test(text);
  const head = /\/Subtype \/Image[^>]*\/Length (\d+) >>\nstream\n/.exec(text);
  const start = head.index + head[0].length;
  const samples = inflateSync(buf.subarray(start, start + Number(head[1])));
  const bits = imageMask ? Buffer.from(samples.map((b) => b ^ 0xff)) : samples;
  const pbm = Buffer.concat([Buffer.from(`P4\n${width} ${height}\n`, 'latin1'), bits]);
  return { mediaBox: box, width, height, imageMask, pbm };
}

// ---------------------------------------------------------------- page ---

/** Open the app and wait until it has started. */
export async function openApp(page, path = '/') {
  await page.goto(path);
  await expect(page.locator('html')).toHaveAttribute('data-ready', 'true');
}

/**
 * The bitmap the app would send for the open template right now, in page
 * orientation, as PBM bytes: the label rendered through app.renderLabel()
 * and turned by the printer's feed_rotation.
 */
export async function appUploadPBM(page, vars = {}, n = 1) {
  const b64 = await page.evaluate(async ({ v, serial }) => {
    const { app } = await import('/js/main.js');
    const { prepareUpload, toPBM, bytesToBase64 } = await import('/js/bitmap.js');
    const r = await app.renderLabel(app.template, v, serial, app.geo);
    return bytesToBase64(toPBM(prepareUpload(r.bitmap, { feedRotation: app.geo.rotation }).bitmap));
  }, { v: vars, serial: n });
  return Buffer.from(b64, 'base64');
}

export function toast(page, text) {
  return page.locator('.toast').filter({ hasText: text });
}

// ---------------------------------------------------------------- PNG ---

/** A greyscale PNG from pixel arithmetic: pixel(x, y) -> 0..255. */
export function makePng(width, height, pixel) {
  const raw = Buffer.alloc((width + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width + 1)] = 0;
    for (let x = 0; x < width; x++) raw[y * (width + 1) + 1 + x] = pixel(x, y);
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // greyscale
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** A small jar-shaped logo, dark on white. */
export function logoPng() {
  return makePng(96, 96, (x, y) => {
    const lid = y >= 8 && y < 22 && x >= 26 && x < 70;
    const body = y >= 24 && y < 90 && x >= 16 && x < 80 && !((x < 20 || x >= 76) && (y < 30 || y >= 84));
    const label = y >= 44 && y < 70 && x >= 26 && x < 70;
    if (label) return 235;
    return lid || body ? 40 : 255;
  });
}
