// Preflight: which render problems block a print and which only ask, and the
// request body that sends a rendered label to the server.
//
// Pure module: no DOM, no canvas. Shared by the web app and the MCP server,
// so both refuse exactly the same labels.

import { prepareUpload } from './bitmap.js';

/** Render problems that must never reach the printer: the label would be wrong. */
export const HARD_CODES = new Set(['barcode-error', 'image-missing', 'icon-missing', 'object-error', 'unknown-object-type', 'font-failed', 'media-unavailable']);
/** Problems the user may knowingly print through. */
export const SOFT_CODES = new Set(['barcode-too-small', 'font-substituted']);

export const TYPE_NAMES = { text: 'Text', barcode: 'Barcode', qr: 'QR code', image: 'Image', icon: 'Icon', rect: 'Box', line: 'Line', ellipse: 'Ellipse' };

/**
 * The blocking and "print anyway" problems of one rendered label, as
 * [{ hard, code, message }]. Text overflow, undefined variables and margin
 * warnings are not listed: they stay ordinary warnings.
 * `resources.failedFonts` lists faces that could not be loaded.
 */
export function labelIssues(template, result, resources) {
  const out = [];
  for (const f of resources?.failedFonts ?? []) {
    out.push({ hard: true, code: 'font-failed', message: `The font ${f.family} ${f.weight}${f.italic ? ' italic' : ''} could not be loaded, so text would print in the wrong typeface.` });
  }
  for (const w of result?.warnings ?? []) {
    const hard = HARD_CODES.has(w.code);
    if (!hard && !SOFT_CODES.has(w.code)) continue;
    const obj = template.objects.find((o) => o.id === w.objectId);
    const what = obj ? TYPE_NAMES[obj.type] ?? obj.type : null;
    out.push({ hard, code: w.code, message: what ? `${what}: ${w.message}` : w.message });
  }
  return out;
}

/**
 * The hard issue for a label that cannot go to this printer at all (no such
 * label size, offline, unsupported resolution), or null. `blocker` is
 * geometry.printBlocker()'s answer.
 */
export function geometryIssue(blocker) {
  return blocker ? { hard: true, code: 'media-unavailable', message: blocker } : null;
}

/** An Error for a label that was held back; `issues` says why. */
export class LabelProblem extends Error {
  constructor(issues) {
    super(issues[0].message);
    this.name = 'LabelProblem';
    this.issues = issues;
  }
}

const breathe = () => new Promise((r) => setTimeout(r, 0));
const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/**
 * Check every item without sending anything. `check(item, index)` resolves to
 * its issues ([{ hard, code, message }]); a throw counts as a hard issue.
 * Resolves to { hard: [{ row, code, message }], soft: [...], checked,
 * stopped }; `row` counts from 1 unless `rowOf(item, index)` names it.
 * Yields to the event loop now and then so a long batch keeps a page alive;
 * onProgress(done, total) reports progress and shouldStop() ends it early.
 */
export async function runPreflight(items, check, { onProgress = null, shouldStop = null, rowOf = null } = {}) {
  const hard = [];
  const soft = [];
  let last = now();
  let checked = 0;
  for (let i = 0; i < items.length; i++) {
    if (shouldStop && shouldStop()) return { hard, soft, checked, stopped: true };
    let issues;
    try {
      issues = await check(items[i], i);
    } catch (e) {
      issues = [{ hard: true, code: 'object-error', message: `This label cannot be drawn: ${e.message}` }];
    }
    const row = rowOf ? rowOf(items[i], i) : i + 1;
    for (const issue of issues) (issue.hard ? hard : soft).push({ row, ...issue });
    checked = i + 1;
    if (now() - last > 30 || i === items.length - 1) {
      if (onProgress) onProgress(checked, items.length);
      await breathe();
      last = now();
    }
  }
  return { hard, soft, checked, stopped: false };
}

/**
 * The lines of a preflight report, grouped so a long batch stays readable.
 * opts.noun names one entry ("Row", "Item"); rows may be numbers or names.
 */
export function issueLines(list, total, limit = 12, { noun = 'Row' } = {}) {
  // Same problem on many rows reads as one line with the rows listed.
  const groups = new Map();
  for (const i of list) {
    if (!groups.has(i.message)) groups.set(i.message, []);
    groups.get(i.message).push(i.row);
  }
  const lines = [];
  for (const [message, rows] of groups) {
    const uniq = [...new Set(rows)];
    let where = '';
    if (total > 1) {
      where = uniq.length === total ? `Every ${noun.toLowerCase()}: `
        : `${noun}${uniq.length === 1 ? '' : 's'} ${uniq.slice(0, 8).join(', ')}${uniq.length > 8 ? ` and ${uniq.length - 8} more` : ''}: `;
    }
    lines.push(`${where}${message}`);
  }
  const more = lines.length - limit;
  return more > 0 ? [...lines.slice(0, limit), `…and ${more} more problem${more === 1 ? '' : 's'}`] : lines;
}

/**
 * The JSON body of POST /api/printers/{id}/print for one rendered label.
 * `bitmap` is the design-orientation 1-bit bitmap from renderDetailed();
 * it is turned into page orientation by `geo.rotation` here.
 * opts: { copies, jobName, vars, slug, format, queueId }
 */
export function printRequest(bitmap, geo, { copies = 1, jobName = 'PeelPrint label', vars = {}, slug = null, format = null, queueId = null } = {}) {
  const upload = prepareUpload(bitmap, { feedRotation: geo.rotation, encoding: '1bit' });
  const body = {
    media: geo.media.keyword,
    width_px: upload.width_px,
    height_px: upload.height_px,
    bitmap_b64: upload.bitmap_b64,
    encoding: upload.encoding,
    copies,
    job_name: jobName,
    vars: { ...vars },
  };
  if (slug) body.template = slug;
  if (geo.dpiParam) body.dpi = geo.dpiParam;
  if (format) body.format = format;
  if (queueId) body.queue_id = queueId;
  return body;
}
