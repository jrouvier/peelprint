// The PeelPrint MCP server: tools that let an LLM design labels, preview the
// exact bitmap, save templates, and queue (or, when allowed, print) labels
// through a running PeelPrint server.

import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { formatGuide } from './guide.js';
import { PeelPrintError } from './peelprint.js';
import { AssetCache, bitmapToPng, loadCore, readableScale, renderLabel } from './renderer.js';

export const VERSION = '0.1.0';

/** An error the model should read and act on. */
class ToolError extends Error {
  constructor(message, details = null) {
    super(message);
    this.details = details;
  }
}

const text = (value) => ({ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) });
const ok = (...content) => ({ content });
const json = (value) => ok(text(value));

function slugify(name) {
  const s = String(name).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 56);
  return s || 'label';
}

const INSTRUCTIONS = `PeelPrint designs and prints labels on thermal label printers.
Before designing or editing a template, call get_format_guide once: it explains units (millimetres, origin top-left), every object type and field, fonts, icons, barcode symbologies and {{variables}}.
For a pictogram (warning sign, arrow, recycling, food, tools, devices...) use an icon object: call search_icons for a name and write { "type": "icon", "icon": "mdi:<name>" }; the outline (its path) is filled in for you.
Typical flow: list_printers (label sizes, printable margins) -> write or fetch a template (list_templates, get_template) -> preview_label and look at the image; fix every issue and warning -> save_template -> queue_labels with values for the variables.
Labels are queued for a person to print from the PeelPrint web app (or with print_queue when printing is enabled). Hard issues (barcode data a symbology cannot encode, missing images, a label size the printer does not have) are refused; the reply says why.`;

const templateSchema = z.record(z.string(), z.unknown()).describe('A full PeelPrint template document (see get_format_guide).');
const varsSchema = z.record(z.string(), z.union([z.string(), z.number()])).describe('Values for the template variables, by key. Missing keys use the variable default.');
const labelSource = {
  slug: z.string().optional().describe('A saved template, by slug (from list_templates).'),
  template: templateSchema.optional().describe('An inline template document, instead of slug.'),
};

/**
 * Create the MCP server. opts: { client (PeelPrintClient), allowPrint }.
 * Print tools are registered only when allowPrint is true.
 */
export async function createServer({ client, allowPrint = false }) {
  const core = await loadCore();
  const { model, vars: varsModule, preflight, geometry } = core;
  const assets = new AssetCache(client);
  const server = new McpServer({ name: 'peelprint', version: VERSION }, { instructions: INSTRUCTIONS + (allowPrint ? '\nPrinting is enabled: print_label and print_queue send labels to a real printer. Only print when the user asked for it. When a reply says the label roll must be changed, ask the user to load it and wait for their answer: pass label_roll_confirmed: true only after they confirm.' : '') });

  const tool = (name, config, handler) => server.registerTool(name, config, async (args) => {
    try {
      return await handler(args ?? {});
    } catch (e) {
      if (e instanceof ToolError) return { isError: true, content: [text(e.details ? { error: e.message, ...e.details } : e.message)] };
      if (e instanceof PeelPrintError) {
        return { isError: true, content: [text({ error: e.message, code: e.code, status: e.status || undefined })] };
      }
      throw e;
    }
  });

  // -- helpers ---------------------------------------------------------------

  async function printers() {
    return client.printers();
  }

  /** The printer `id`, else the first one that answers, else the first, else null. */
  async function pickPrinter(id) {
    const list = await printers();
    if (id) {
      const p = list.find((x) => x.id === id);
      if (!p) throw new ToolError(`No printer "${id}". Printers: ${list.map((x) => x.id).join(', ') || 'none'}`);
      return p;
    }
    return list.find((p) => p.capabilities) ?? list[0] ?? null;
  }

  function checkTemplate(template) {
    const v = model.validateTemplate(template);
    const errors = [...v.errors];
    for (const key of v.unknownKeys ?? []) {
      errors.push({ path: typeof key === 'string' ? key : key.path, code: 'unknown-key', message: `unknown key ${JSON.stringify(typeof key === 'string' ? key : key.path)}: remove it (unknown keys make the template read-only)` });
    }
    if (v.readOnly && !v.unknownKeys?.length) errors.push(...v.warnings.map((w) => ({ ...w, code: w.code ?? 'read-only' })));
    for (const obj of Array.isArray(template?.objects) ? template.objects : []) {
      if (obj?.type === 'image' && !/^[0-9a-f]{64}$/.test(obj.asset ?? '')) {
        errors.push({ path: `objects[${obj.id}].asset`, code: 'asset', message: 'image objects need the 64-character hash of an uploaded picture; this server cannot upload images' });
      }
    }
    return errors;
  }

  /**
   * The template with the outline of every icon object that names a library
   * icon but has no `path` filled in, so a model never copies path data.
   */
  async function withIconPaths(template) {
    const objects = Array.isArray(template?.objects) ? template.objects : [];
    if (!objects.some((o) => o?.type === 'icon' && !core.icons.isVariableIcon(o) && !(typeof o.path === 'string' && o.path !== ''))) return template;
    const library = await core.iconLibrary();
    const { template: filled, unknown } = core.icons.fillIconPaths(template, library);
    if (unknown.length) {
      throw new ToolError(`No icon named ${unknown.map((n) => JSON.stringify(n)).join(', ')}. Call search_icons to find one; write its name as "icon": "${library.set}:<name>".`, {
        suggestions: Object.fromEntries(unknown.filter(Boolean).map((n) => [n, core.icons.searchIcons(library, n, { limit: 8 }).map((i) => `${library.set}:${i.name}`)])),
      });
    }
    return filled;
  }

  function requireValid(template) {
    const errors = checkTemplate(template);
    if (errors.length) {
      throw new ToolError('The template is not valid. Fix these and try again (see get_format_guide).', { errors });
    }
  }

  /** { template, slug, etag } from either a slug or an inline template. */
  async function resolveLabel({ slug, template }) {
    if (slug && template) throw new ToolError('Give either slug or template, not both.');
    if (slug) {
      try {
        const r = await client.template(slug);
        return { template: r.template, slug, etag: r.etag };
      } catch (e) {
        if (e.status === 404) throw new ToolError(`No template "${slug}". Call list_templates for the slugs.`);
        if (e.status === 422) throw new ToolError(`"${slug}" is not a valid slug.`);
        throw e;
      }
    }
    if (!template) throw new ToolError('Give a template slug or an inline template.');
    const filled = await withIconPaths(template);
    requireValid(filled);
    return { template: filled, slug: null, etag: null };
  }

  const issueText = (list) => list.map((i) => ({ code: i.code, message: i.message }));

  function summary(r, printer) {
    const { geo, result } = r;
    return {
      printer: printer ? { id: printer.id, name: printer.name } : null,
      label: geo.media
        ? { media: geo.media.name, media_keyword: geo.media.keyword, design_size_mm: [geo.labelW, geo.labelH], printable_margins_mm: geo.margins, feed_rotation: geo.rotation }
        : { design_size_mm: [r.result.widthPx / geo.dpi * 25.4, r.result.heightPx / geo.dpi * 25.4].map((v) => Math.round(v * 100) / 100) },
      bitmap: { width_px: result.widthPx, height_px: result.heightPx, dpi: geo.dpi },
      can_print_here: !r.blocker && !r.issues.some((i) => i.hard),
      cannot_print_because: r.blocker ?? undefined,
      hard_issues: issueText(r.issues.filter((i) => i.hard)),
      soft_issues: issueText(r.issues.filter((i) => !i.hard)),
      warnings: r.warnings.map((w) => ({ code: w.code, object: w.objectId ?? undefined, key: w.key, message: w.message })),
      objects: result.objects.map((o) => {
        const out = { id: o.id, type: o.type, box_px: o.box };
        if (o.text !== undefined) out.text = o.text;
        if (o.fontSizePt !== undefined) out.font_size_pt = Math.round(o.fontSizePt * 10) / 10;
        if (o.lines !== undefined) out.lines = o.lines;
        if (o.fits !== undefined) out.fits = o.fits;
        if (o.moduleWidthPx !== undefined) out.module_px = o.moduleWidthPx;
        return out;
      }),
    };
  }

  /** One rendered label as a page of a print job (see preflight.JobBatcher). */
  function jobPage(r, template, { slug, vars, n, copies, queueId = null }) {
    const recordSerial = varsModule.checkVariables(template).builtins.includes('n');
    return preflight.jobPage(r.bitmap, r.geo, {
      copies, vars: recordSerial ? { ...vars, n } : vars, slug, queueId, name: template.name,
    });
  }

  const ROLL_ARG = 'label_roll_confirmed';
  const GONE = 'no longer queued (printed or removed elsewhere)';

  /**
   * Send one job. The printer last printed on another label size: the roll
   * has to be changed first, which only the person at the printer can do,
   * so the call fails with what to ask them (unless they already confirmed).
   */
  async function sendJob(printer, job, { confirmed = false, tool }) {
    const body = confirmed ? { ...job.body, confirm_media: job.media } : job.body;
    try {
      return await client.print(printer.id, body);
    } catch (e) {
      if (e.code !== 'media_change') throw e;
      const from = e.body?.loaded_media_name ?? 'another size of';
      throw new ToolError(
        `Not printed: ${printer.name} last printed on ${from} labels, and the next labels are ${job.mediaName}. ` +
        `Ask the user to load a roll of ${job.mediaName} labels and to tell you when it is in. Only after they confirm, call ${tool} again with ${ROLL_ARG}: true.`,
        { loaded_media: e.body?.loaded_media ?? null, loaded_media_name: e.body?.loaded_media_name ?? null, media: job.media, media_name: job.mediaName },
      );
    }
  }

  // -- reading -------------------------------------------------------------

  tool('get_format_guide', {
    title: 'Label template format guide',
    description: 'Read this before designing or editing a template: units, coordinates, every object type and field, fonts, barcode symbologies, variables, and a worked example.',
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true },
  }, async () => {
    await assets.fonts.sync(core);
    return ok(text(formatGuide(model)));
  });

  tool('search_icons', {
    title: 'Search the icon library',
    description: 'Find pictograms for icon objects in the bundled Material Design Icons library (about 7,000: warnings, arrows, food, tools, devices, weather, transport...). Every word of the query must occur in an icon\'s name, aliases or category. Returns names to use as { "type": "icon", "icon": "mdi:<name>" }. Many icons have variants: "-outline" (thin lines), "-circle", "-box", "-off".',
    inputSchema: z.object({
      query: z.string().optional().describe('Words to look for, e.g. "alert", "arrow left", "recycle". Omit to list a category.'),
      category: z.string().optional().describe('Only icons of this category (see `categories` in a reply).'),
      limit: z.number().int().min(1).max(200).optional().describe('Most names to return. Default 40.'),
    }),
    annotations: { readOnlyHint: true },
  }, async ({ query = '', category, limit = 40 }) => {
    const library = await core.iconLibrary();
    let tag = null;
    if (category) {
      tag = library.tags.findIndex((t) => t.toLowerCase() === category.toLowerCase());
      if (tag < 0) throw new ToolError(`No category "${category}".`, { categories: library.tags });
    }
    const all = core.icons.searchIcons(library, query, { tag });
    const out = {
      library: `${library.title} ${library.version}`,
      total: all.length,
      icons: all.slice(0, limit).map((i) => `${library.set}:${i.name}`),
    };
    if (all.length === 0 || (!query && !category)) out.categories = library.tags;
    return json(out);
  });

  tool('list_printers', {
    title: 'List printers and label sizes',
    description: 'Printers PeelPrint knows, with state, resolution and every label size they have: its name, its size in design orientation (landscape and portrait) and the printable margins in that orientation. A continuous roll (tape) is listed with its width and the range of label lengths; see "Continuous rolls" in the format guide.',
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true },
  }, async () => {
    const list = await printers();
    return json(list.map((p) => {
      const caps = p.capabilities;
      const media = (caps?.media ?? []).filter((m) => m.continuous || m.height_mm <= 1000).map((m) => {
        if (m.continuous) {
          // A roll: the label is cut to length. Margins are those of a label along the roll.
          const sample = { media: { width_mm: 40, height_mm: m.width_mm, stock: m.stock ?? null, continuous: { along: 'width', length: 'fixed' } }, objects: [] };
          const out = {
            keyword: m.keyword, name: m.name, stock: m.stock ?? null,
            continuous: {
              roll_width_mm: m.width_mm, min_length_mm: m.min_height_mm, max_length_mm: m.height_mm,
              printable_margins_mm_along_width: geometry.computeGeometry(sample, p).margins,
              use: `media: { width_mm: <length>, height_mm: ${m.width_mm}, continuous: { along: "width", length: "auto" } }`,
            },
          };
          if (m.keyword === p.resolved?.media) out.default = true;
          return out;
        }
        const long = Math.max(m.width_mm, m.height_mm);
        const short = Math.min(m.width_mm, m.height_mm);
        const layout = (w, h) => {
          const geo = geometry.computeGeometry({ media: { width_mm: w, height_mm: h, stock: m.stock ?? null }, objects: [] }, p);
          return { width_mm: geo.labelW, height_mm: geo.labelH, printable_margins_mm: geo.margins };
        };
        const out = { keyword: m.keyword, name: m.name, stock: m.stock ?? null, landscape: layout(long, short) };
        if (long - short > 0.5) out.portrait = layout(short, long);
        if (m.keyword === p.resolved?.media) out.default = true;
        return out;
      });
      const geo = geometry.computeGeometry({ media: { width_mm: 10, height_mm: 10 }, objects: [] }, p);
      return {
        id: p.id, name: p.name, state: p.state, error: p.error ?? undefined,
        dpi: caps ? geo.dpi : null, feed_rotation: p.settings?.feed_rotation, media,
      };
    }));
  });

  tool('list_templates', {
    title: 'List saved templates',
    description: 'Saved label templates: slug, name, label size, the variables each one takes, and when it was last saved.',
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true },
  }, async () => {
    const list = await client.templates();
    const out = [];
    for (const t of list) {
      const entry = { slug: t.slug, name: t.name, media: t.media, updated: t.updated };
      if (out.length < 100) {
        try {
          const { template } = await client.template(t.slug);
          entry.variables = (template.variables ?? []).map((v) => ({ key: v.key, label: v.label || undefined, default: v.default || undefined }));
        } catch { /* listed without variables */ }
      }
      out.push(entry);
    }
    return json(out);
  });

  tool('get_template', {
    title: 'Get a template',
    description: 'A saved template document with its etag (pass the etag to save_template to update it) and the variables it takes.',
    inputSchema: z.object({ slug: z.string() }),
    annotations: { readOnlyHint: true },
  }, async ({ slug }) => {
    const { template, etag } = await resolveLabel({ slug });
    const use = varsModule.checkVariables(template);
    return json({
      slug, etag, template,
      variables: (template.variables ?? []).map((v) => ({ key: v.key, label: v.label || undefined, default: v.default || undefined, used: use.used.includes(v.key) })),
      builtins_used: use.builtins,
      undefined_tokens: use.undefined.map((u) => u.key),
    });
  });

  // -- preview and save ----------------------------------------------------

  tool('preview_label', {
    title: 'Preview a label',
    description: 'Render a saved template (slug) or an inline template with variable values, exactly as it would print: returns the 1-bit bitmap as a PNG (design orientation) and every issue and warning. Look at the image and fix all warnings before saving or queueing.',
    inputSchema: z.object({
      ...labelSource,
      vars: varsSchema.optional(),
      n: z.number().int().min(0).optional().describe('Serial counter for {{n}} (default 1).'),
      printer: z.string().optional().describe('Printer id (default: the first printer that answers).'),
    }),
    annotations: { readOnlyHint: true },
  }, async (args) => {
    const { template, slug } = await resolveLabel(args);
    const printer = await pickPrinter(args.printer);
    const r = await renderLabel(core, assets, template, { vars: args.vars ?? {}, n: args.n ?? 1, printer });
    const info = summary(r, printer);
    if (slug) info.slug = slug;
    const scale = readableScale(r.bitmap);
    info.images = scale > 1
      ? `Image 1 is the exact bitmap (${r.bitmap.width}x${r.bitmap.height} px, 1 dot per pixel). Image 2 is the same scaled ${scale}x for reading.`
      : `The image is the exact bitmap (${r.bitmap.width}x${r.bitmap.height} px, 1 dot per pixel).`;
    info.images += ' It is in design orientation; PeelPrint rotates it to the printer\'s feed direction when printing.';
    const content = [text(info), { type: 'image', data: bitmapToPng(core, r.bitmap).toString('base64'), mimeType: 'image/png' }];
    if (scale > 1) content.push({ type: 'image', data: bitmapToPng(core, r.bitmap, scale).toString('base64'), mimeType: 'image/png' });
    return { content };
  });

  tool('save_template', {
    title: 'Save a template',
    description: 'Create a template, or update one you read with get_template. To update, pass its slug and the etag get_template returned; the save is refused (nothing is overwritten) if someone changed it since. Without an etag a new template is created, under `slug` or one made from the name; an existing slug is refused.',
    inputSchema: z.object({
      template: templateSchema,
      slug: z.string().optional().describe('Slug to create or update: a-z, 0-9 and -, at most 64 characters.'),
      etag: z.string().optional().describe('The etag from get_template; required to update an existing template.'),
    }),
    annotations: { destructiveHint: false },
  }, async ({ template: given, slug, etag }) => {
    const template = await withIconPaths(given);
    requireValid(template);
    model.syncContinuousSize(template);
    let saved;
    if (etag) {
      if (!slug) throw new ToolError('Updating needs the slug as well as the etag.');
      try {
        saved = await client.putTemplate(slug, template, { ifMatch: etag });
      } catch (e) {
        if (e.status === 412) {
          throw new ToolError(`"${slug}" was changed (or deleted) after you read it, so it was not saved. Call get_template again, re-apply your change to the current version, and save with the new etag.`, { current_etag: e.body?.current_etag ?? null });
        }
        throw e;
      }
    } else {
      const base = slug ?? slugify(template.name);
      const tries = slug ? [base] : [base, ...Array.from({ length: 8 }, (_, i) => `${base}-${i + 2}`)];
      for (const candidate of tries) {
        try {
          saved = await client.putTemplate(candidate, template, { create: true });
          break;
        } catch (e) {
          if (e.status !== 412) throw e;
          if (slug) {
            throw new ToolError(`A template "${slug}" already exists. To change it, call get_template("${slug}") and save with its etag; to keep both, choose another slug.`);
          }
        }
      }
      if (!saved) throw new ToolError(`Every slug from "${base}" to "${tries.at(-1)}" is taken; pass a slug.`);
    }
    const printer = await pickPrinter().catch(() => null);
    const r = await renderLabel(core, assets, template, { printer });
    return json({
      saved: true, slug: saved.slug, etag: saved.etag, created: saved.created,
      check: {
        can_print_on: printer && !r.blocker ? printer.id : null,
        cannot_print_because: r.blocker ?? undefined,
        hard_issues: issueText(r.issues.filter((i) => i.hard)),
        warnings: r.warnings.map((w) => w.message),
      },
    });
  });

  // -- queue -----------------------------------------------------------------

  const itemSchema = z.object({
    ...labelSource,
    vars: varsSchema.optional(),
    copies: z.number().int().min(1).max(999).optional().describe('Copies of this label (default 1).'),
    n: z.number().int().min(0).optional().describe('Serial counter for {{n}} (default 1).'),
    name: z.string().max(200).optional().describe('A name for the queue entry (default: the template name).'),
  });

  function queueSummary(item) {
    return {
      id: item.id, name: item.name, slug: item.slug ?? undefined, vars: item.vars, copies: item.copies,
      n: item.n, source: item.source, added: item.added,
      size_mm: item.template?.media ? [item.template.media.width_mm, item.template.media.height_mm] : undefined,
    };
  }

  tool('queue_labels', {
    title: 'Queue labels',
    description: 'Add one or more labels to the shared print queue (a person prints the queue from PeelPrint later). Each item is a saved template (slug) or an inline template, with variable values. Every label is rendered first: items with hard issues are refused with the reason, the rest are queued.',
    inputSchema: z.object({
      items: z.array(itemSchema).min(1).max(500),
      printer: z.string().optional().describe('Check the labels against this printer\'s label sizes (default: the first printer that answers).'),
    }),
  }, async ({ items, printer: printerId }) => {
    const printer = await pickPrinter(printerId);
    const results = [];
    const accepted = [];
    const cache = new Map();
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      let label;
      try {
        if (item.slug && !item.template && cache.has(item.slug)) label = cache.get(item.slug);
        else {
          label = await resolveLabel(item);
          if (label.slug) cache.set(label.slug, label);
        }
      } catch (e) {
        if (!(e instanceof ToolError)) throw e;
        results.push({ index: i, status: 'refused', reason: e.message, ...(e.details ?? {}) });
        continue;
      }
      const vars = item.vars ?? {};
      const r = await renderLabel(core, assets, label.template, { vars, n: item.n ?? 1, printer });
      const hard = r.issues.filter((x) => x.hard);
      // A label size the (answering) printer does not have can never print there.
      if (r.blocker && printer?.capabilities) hard.unshift({ code: 'media-unavailable', message: r.blocker });
      if (hard.length) {
        results.push({ index: i, status: 'refused', hard_issues: issueText(hard) });
        continue;
      }
      results.push({
        index: i, status: 'queued',
        soft_issues: r.issues.length ? issueText(r.issues) : undefined,
        warnings: r.warnings.length ? r.warnings.map((w) => w.message) : undefined,
      });
      accepted.push({
        result: results.at(-1),
        body: { template: label.template, slug: label.slug, name: item.name, vars, copies: item.copies ?? 1, n: item.n ?? 1, source: 'mcp' },
      });
    }
    let count = null;
    if (accepted.length) {
      const res = await client.addToQueue(accepted.map((a) => a.body));
      res.items.forEach((created, k) => { accepted[k].result.id = created.id; });
      count = res.count;
    }
    const queued = accepted.length;
    return json({
      queued, refused: items.length - queued, queue_length: count ?? undefined, results,
      note: queued ? 'Queued labels wait in PeelPrint\'s queue until someone prints them.' : undefined,
    });
  });

  tool('list_queue', {
    title: 'List the print queue',
    description: 'Labels waiting in the shared print queue, oldest first.',
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true },
  }, async () => {
    const q = await client.queue();
    return json({ count: q.count, max_items: q.max_items, items: q.items.map(queueSummary) });
  });

  tool('remove_from_queue', {
    title: 'Remove from the queue',
    description: 'Remove one label from the print queue by its id (from list_queue or queue_labels).',
    inputSchema: z.object({ id: z.string() }),
    annotations: { destructiveHint: true, idempotentHint: true },
  }, async ({ id }) => {
    try {
      await client.removeFromQueue(id);
    } catch (e) {
      if (e.status === 404) throw new ToolError(`No queued label with id "${id}"; it may have been printed or removed already.`);
      throw e;
    }
    return json({ removed: id });
  });

  // -- printing (only when enabled) -------------------------------------------

  if (!allowPrint) return server;

  function printerFor(printer) {
    if (!printer) throw new ToolError('No printer is set up in PeelPrint.');
    if (!printer.capabilities) throw new ToolError(`${printer.name} is offline${printer.error ? `: ${printer.error}` : ''}.`);
    return printer;
  }

  tool('print_label', {
    title: 'Print a label',
    description: 'Print a saved or inline template with variable values on a real printer now. Refused when the label has hard issues; soft issues (e.g. a substituted font) are refused too unless allow_soft_issues is true.',
    inputSchema: z.object({
      ...labelSource,
      vars: varsSchema.optional(),
      copies: z.number().int().min(1).max(999).optional(),
      n: z.number().int().min(0).optional(),
      printer: z.string().optional(),
      allow_soft_issues: z.boolean().optional(),
      [ROLL_ARG]: z.boolean().optional().describe('Set only after the user has confirmed that the label roll in the printer was changed to this label size (the reply asks for it when the size changes).'),
    }),
    annotations: { destructiveHint: false, openWorldHint: true },
  }, async (args) => {
    const { template, slug } = await resolveLabel(args);
    const printer = printerFor(await pickPrinter(args.printer));
    const vars = args.vars ?? {};
    const n = args.n ?? 1;
    const r = await renderLabel(core, assets, template, { vars, n, printer });
    if (r.blocker) throw new ToolError(`Not printed: ${r.blocker}`);
    const hard = r.issues.filter((i) => i.hard);
    const soft = r.issues.filter((i) => !i.hard);
    if (hard.length) throw new ToolError('Not printed: the label would print wrong.', { hard_issues: issueText(hard) });
    if (soft.length && !args.allow_soft_issues) {
      throw new ToolError('Not printed: the label may not come out as intended. Fix these, or call again with allow_soft_issues: true.', { soft_issues: issueText(soft) });
    }
    const batcher = new preflight.JobBatcher({ jobName: template.name });
    batcher.add(jobPage(r, template, { slug, vars, n, copies: args.copies ?? 1 }));
    const res = await sendJob(printer, batcher.flush(), { confirmed: args[ROLL_ARG], tool: 'print_label' });
    return json({ printed: true, printer: printer.id, job_id: res.job_id, job_state: res.job_state, copies: res.copies, warnings: r.warnings.map((w) => w.message) });
  });

  tool('print_queue', {
    title: 'Print the queue',
    description: 'Print queued labels (all, or the given ids) on a real printer, one label size per call. Every label is rendered and checked first: nothing is sent if any has a hard issue, or a soft issue unless allow_soft_issues is true. The labels of one size go out as one job, starting with the size of the roll in the printer; labels of other sizes stay queued, and the reply says which roll to ask the user to load before calling again. Printed labels leave the queue, so calling it again also resumes after a failure.',
    inputSchema: z.object({
      ids: z.array(z.string()).optional().describe('Queue ids to print (default: the whole queue).'),
      printer: z.string().optional(),
      allow_soft_issues: z.boolean().optional(),
      [ROLL_ARG]: z.boolean().optional().describe('Set only after the user has confirmed that the label roll in the printer was changed to the size this call prints (a reply asks for it when the size changes).'),
    }),
    annotations: { destructiveHint: false, openWorldHint: true },
  }, async (args) => {
    const printer = printerFor(await pickPrinter(args.printer));
    const queue = (await client.queue()).items;
    const items = args.ids ? queue.filter((i) => args.ids.includes(i.id)) : queue;
    const missing = args.ids ? args.ids.filter((id) => !queue.some((i) => i.id === id)) : [];
    if (!items.length) throw new ToolError(missing.length ? `None of those ids is queued: ${missing.join(', ')}` : 'The queue is empty.');
    const rendered = new Map();
    const report = await preflight.runPreflight(items, async (item) => {
      const r = await renderLabel(core, assets, item.template, { vars: item.vars ?? {}, n: item.n ?? 1, printer });
      rendered.set(item.id, r);
      const blocked = preflight.geometryIssue(r.blocker);
      return blocked ? [blocked, ...r.issues] : r.issues;
    }, { rowOf: (item, i) => `${i + 1} ("${item.name}", id ${item.id})` });
    if (report.hard.length) {
      throw new ToolError('Nothing was printed: some labels would print wrong.', { problems: preflight.issueLines(report.hard, items.length, 50, { noun: 'Item' }) });
    }
    if (report.soft.length && !args.allow_soft_issues) {
      throw new ToolError('Nothing was printed: some labels may not come out as intended. Fix them, or call again with allow_soft_issues: true.', { problems: preflight.issueLines(report.soft, items.length, 50, { noun: 'Item' }) });
    }
    // One label size per call: the roll in the printer first, if any of
    // the labels are for it; the rest wait for the roll to be changed.
    const mediaOf = (item) => rendered.get(item.id).geo.media?.keyword ?? '';
    const [group, ...later] = preflight.groupByMedia(items, mediaOf, printer.loaded_media?.media ?? null);
    const batcher = new preflight.JobBatcher();
    const jobs = [];
    for (const item of group.items) {
      jobs.push(...batcher.add(jobPage(rendered.get(item.id), item.template, {
        slug: item.slug, vars: item.vars ?? {}, n: item.n ?? 1, copies: item.copies ?? 1, queueId: item.id,
      })));
    }
    jobs.push(batcher.flush());
    const byId = new Map(items.map((i) => [i.id, i]));
    const sent = [];
    const skipped = [];
    for (const [index, job] of jobs.entries()) {
      let res;
      try {
        // Only the first job sent can meet another roll; later ones are the same size.
        res = await sendJob(printer, job, { confirmed: args[ROLL_ARG], tool: 'print_queue' });
      } catch (e) {
        if (e.code === 'queue_item_not_found') {
          for (const label of job.labels) skipped.push({ id: label.page.queue_id, reason: GONE });
          continue;
        }
        if (e instanceof ToolError && !sent.length) throw e;
        return {
          isError: true,
          content: [text({
            error: `Stopped after ${sent.length} of ${group.items.length} labels: ${e.message}`,
            sent, skipped, not_sent: jobs.slice(index).flatMap((j) => j.labels.map((l) => l.page.queue_id)),
            note: 'Printed labels have left the queue; call print_queue again to resume with the rest.',
          })],
        };
      }
      const gone = new Set(res.queue_skipped ?? []);
      for (const label of job.labels) {
        const id = label.page.queue_id;
        if (gone.has(id)) skipped.push({ id, reason: GONE });
        else sent.push({ id, name: byId.get(id)?.name, job_id: res.job_id });
      }
    }
    const reply = {
      printed: sent.length, printer: printer.id, label_size: group.items.length ? jobs[0].mediaName : null,
      jobs: new Set(sent.map((s) => s.job_id)).size, sent,
      skipped: skipped.length ? skipped : undefined, ids_not_found: missing.length ? missing : undefined,
    };
    if (later.length) {
      reply.still_queued = later.map((g) => ({
        label_size: rendered.get(g.items[0].id).geo.media?.name ?? g.media, count: g.items.length, ids: g.items.map((i) => i.id),
      }));
      const nextName = reply.still_queued[0].label_size;
      reply.next_step = `${later.reduce((sum, g) => sum + g.items.length, 0)} label(s) of other sizes are still queued. ` +
        `Ask the user to load a roll of ${nextName} labels and to tell you when it is in; then call print_queue again with ${ROLL_ARG}: true` +
        (args.ids ? ' and the same ids.' : '.');
    }
    return json(reply);
  });

  return server;
}
