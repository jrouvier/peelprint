// Right panel (§6): properties of the selected object (every §4 field for its
// type), or the template's own settings and variables when nothing is
// selected. Warnings from the renderer are shown here too.

import {
  h, clear, icon, iconButton, field, select, numberInput, checkbox, segmented, openMenu, fmtMm, fmtSize,
} from './dom.js';
import {
  FONTS, SYMBOLOGIES, TEXT_FIT, IMAGE_FIT, DITHER_METHODS, QR_ECC, VARIABLE_KEY_RE, BUILTIN_VARIABLES,
  withDefaults, rotateObject, pxToMm, isContinuous,
} from '../model.js';
import { TOOLS, describeObject } from './rail.js';
import { toast } from './dom.js';
import { iconSvg, iconLabel } from './icons.js';
import { pathProblem, isVariableIcon } from '../icons.js';

const FIT_LABEL = { none: 'Fixed size', shrink: 'Shrink to fit', grow: 'Fill the box' };
const IMAGE_FIT_LABEL = { contain: 'Fit inside', cover: 'Fill and crop', stretch: 'Stretch' };
const DITHER_LABEL = { threshold: 'Threshold (line art)', 'floyd-steinberg': 'Floyd–Steinberg', atkinson: 'Atkinson' };
const WEIGHT_LABEL = {
  100: 'Thin', 200: 'Extra light', 300: 'Light', 400: 'Regular', 500: 'Medium',
  600: 'Semibold', 700: 'Bold', 800: 'Extra bold', 900: 'Black',
};

const BUILTIN_TOKENS = [
  ['{{today}}', 'Today’s date'],
  ['{{today:%b %d, %Y}}', 'Date, formatted'],
  ['{{time}}', 'Time'],
  ['{{n}}', 'Serial number'],
  ['{{n:04}}', 'Serial, zero-padded'],
];

export function mountPanel(app) {
  const root = document.getElementById('panel');
  const ed = app.editor;
  let signature = null;
  let refreshers = [];
  let frame = 0;

  // Rendering is deferred a frame so that, when a field commits on blur, the
  // focus has already moved on and can be restored after a rebuild.
  const schedule = (force = false) => {
    if (force) signature = null;
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      render();
    });
  };

  function computeSignature() {
    const t = app.template;
    const sel = ed.selected();
    if (sel.length === 1) {
      const o = sel[0];
      return `one:${o.id}:${o.type}:${o.symbology ?? ''}:${o.font ?? ''}:${o.fit ?? ''}:${o.dither ?? ''}:${o.asset ?? ''}:${o.icon ?? ''}:${typeof o.path === 'string' ? o.path.length : ''}:${o.type === 'icon' ? (t.variables ?? []).map((v) => v.key).join(',') : ''}:${ed.canEdit}`;
    }
    if (sel.length > 1) return `many:${sel.map((o) => o.id).join(',')}:${ed.canEdit}`;
    const use = app.variableUse();
    return `tpl:${(t.variables ?? []).map((v) => v.key).join(',')}:${use.unused.join(',')}:${use.undefined.map((u) => u.key).join(',')}:${t.orientation}:${ed.canEdit}:${app.geo?.media?.keyword}`;
  }

  function render() {
    if (!app.template) return;
    const sig = computeSignature();
    if (sig !== signature) {
      signature = sig;
      const focusKey = root.contains(document.activeElement) ? document.activeElement.dataset.fkey : null;
      refreshers = [];
      clear(root);
      const sel = ed.selected();
      if (sel.length === 1) buildObject(sel[0]);
      else if (sel.length > 1) buildMany(sel);
      else buildTemplate();
      if (focusKey) root.querySelector(`[data-fkey="${CSS.escape(focusKey)}"]`)?.focus();
    }
    for (const fn of refreshers) fn();
  }

  // ------------------------------------------------------------ helpers ---

  const disabled = () => !ed.canEdit;
  const current = (id) => withDefaults(ed.object(id) ?? {});

  function keyed(el, key) {
    const target = el.input ?? (el.matches?.('input,select,textarea') ? el : el.querySelector('input,select,textarea'));
    if (target) {
      target.dataset.fkey = key;
      if (disabled()) target.disabled = true;
    }
    return el;
  }

  // A number field bound to obj[key].
  function num(id, key, label, opts = {}) {
    const c = numberInput(current(id)[key], (v) => ed.update({ [key]: v }, { ids: [id], coalesce: `${id}.${key}` }), { ...opts, label });
    refreshers.push(() => c.set(current(id)[key]));
    return field(label, keyed(c, key), { inline: true });
  }

  // Room kept free inside the box, on every side.
  function padding(id) {
    const f = num(id, 'padding_mm', 'Padding', { min: 0, max: 100, step: 0.25, unit: 'mm' });
    const type = current(id).type;
    f.title = `Room kept free inside the box on every side. ${
      type === 'barcode' || type === 'qr' ? 'With padding the box is white to its edges: the quiet zone a scanner needs.'
        : type === 'image' ? 'The picture is drawn in what is left.'
          : 'With White on black, the black box keeps its full size.'}`;
    return f;
  }

  function choice(id, key, label, options) {
    const c = select(options, current(id)[key], (v) => ed.update({ [key]: v }, { ids: [id] }));
    refreshers.push(() => { if (document.activeElement !== c) c.value = String(current(id)[key]); });
    return field(label, keyed(c, key));
  }

  function toggle(id, key, label) {
    const c = checkbox(label, Boolean(current(id)[key]), (v) => ed.update({ [key]: v }, { ids: [id] }));
    const input = c.querySelector('input');
    refreshers.push(() => { input.checked = Boolean(current(id)[key]); });
    keyed(c, key);
    return c;
  }

  // A text area bound to obj[key], with a menu that inserts {{variables}}.
  function textArea(id, key, label, rows = 3) {
    const ta = h('textarea.input', { rows, spellcheck: 'false', 'aria-label': label });
    ta.value = current(id)[key] ?? '';
    ta.addEventListener('input', () => ed.update({ [key]: ta.value }, { ids: [id], coalesce: `${id}.${key}` }));
    refreshers.push(() => {
      const v = current(id)[key] ?? '';
      if (document.activeElement !== ta && ta.value !== v) ta.value = v;
    });
    keyed(ta, key);
    const insertBtn = h('button.btn.small', {
      type: 'button', 'aria-haspopup': 'menu', disabled: disabled(), title: 'Insert a variable',
      onclick: () => {
        const put = (token) => {
          const start = ta.selectionStart ?? ta.value.length;
          const end = ta.selectionEnd ?? start;
          ta.value = ta.value.slice(0, start) + token + ta.value.slice(end);
          ed.update({ [key]: ta.value }, { ids: [id] });
          ta.focus();
          ta.setSelectionRange(start + token.length, start + token.length);
        };
        const vars = (app.template.variables ?? []).map((v) => ({ label: `{{${v.key}}}`, sub: v.label || null, onSelect: () => put(`{{${v.key}}}`) }));
        openMenu(insertBtn, [
          vars.length ? { heading: 'Template variables' } : null, ...vars,
          { heading: 'Built in' },
          ...BUILTIN_TOKENS.map(([token, sub]) => ({ label: token, sub, onSelect: () => put(token) })),
        ], { align: 'end', label: 'Insert a variable' });
      },
    }, icon('braces', 14), 'Variable');
    return h('div.field', h('div.field-row', h('label.field-label', { for: (ta.id = `ta-${id}-${key}`) }, label), insertBtn), ta);
  }

  function section(title, ...children) {
    return h('section.panel-section', title ? h('h3', title) : null, children);
  }

  function arrange(many) {
    const btn = (name, label, fn) => iconButton(name, label, fn, { disabled: disabled() });
    const to = many ? 'each other' : 'the label';
    return section('Arrange',
      h('div.button-row', { role: 'group', 'aria-label': 'Align' },
        btn('align-left', `Align left edges to ${to}`, () => ed.align('left')),
        btn('align-center', `Centre horizontally on ${to}`, () => ed.align('center')),
        btn('align-right', `Align right edges to ${to}`, () => ed.align('right')),
        h('span.row-gap'),
        btn('align-top', `Align top edges to ${to}`, () => ed.align('top')),
        btn('align-middle', `Centre vertically on ${to}`, () => ed.align('middle')),
        btn('align-bottom', `Align bottom edges to ${to}`, () => ed.align('bottom'))),
      h('div.button-row', { role: 'group', 'aria-label': 'Order and actions' },
        btn('to-front', 'Bring to front (])', () => ed.reorder('front')),
        btn('to-back', 'Send to back ([)', () => ed.reorder('back')),
        h('span.row-gap'),
        btn('copy', 'Duplicate', () => ed.duplicateSelection()),
        btn('trash', 'Delete', () => ed.deleteSelection())));
  }

  function warningList(filter) {
    const box = h('div.warnings', { role: 'status' });
    refreshers.push(() => {
      const items = app.warnings.filter(filter);
      const key = JSON.stringify(items);
      if (box.dataset.key === key) return;
      box.dataset.key = key;
      clear(box);
      for (const w of items) {
        const obj = w.objectId ? ed.object(w.objectId) : null;
        const clickable = obj && !ed.selection.has(obj.id);
        box.append(h(clickable ? 'button.warning.warning-link' : 'div.warning', clickable ? { type: 'button', onclick: () => ed.select([obj.id]) } : {},
          icon('warn', 14), h('span', clickable ? h('strong', `${describeObject(obj)}: `) : null, w.message)));
      }
    });
    return box;
  }

  // -------------------------------------------------------------- object ---

  function buildObject(o) {
    const id = o.id;
    const tool = TOOLS.find((t) => t.type === o.type);
    root.append(h('header.panel-head', icon(tool ? o.type : 'help', 18), h('h2', tool ? tool.label : o.type)));
    root.append(warningList((w) => w.objectId === id));
    const info = h('p.panel-info', { hidden: true });

    if (o.type === 'text') {
      const fonts = FONTS.map((f) => [f.family, f.family]);
      if (o.font && !FONTS.some((f) => f.family === o.font)) fonts.push([o.font, `${o.font} (not installed)`]);
      const family = FONTS.find((f) => f.family === (o.font ?? 'Inter')) ?? FONTS[0];
      const weights = [...new Set(family.faces.map((f) => f.weight))].map((w) => [w, WEIGHT_LABEL[w] ?? String(w)]);
      const cur = withDefaults(o);
      if (!weights.some(([w]) => w === cur.weight)) weights.push([cur.weight, `${cur.weight} (substituted)`]);
      const weightSel = select(weights, cur.weight, (v) => ed.update({ weight: Number(v) }, { ids: [id] }));
      refreshers.push(() => { if (document.activeElement !== weightSel) weightSel.value = String(current(id).weight); });
      const italic = toggle(id, 'italic', 'Italic');
      if (!family.faces.some((f) => f.italic)) {
        italic.querySelector('input').disabled = true;
        italic.title = `${family.family} has no italic`;
      }
      const alignSeg = (key, label, opts) => {
        const seg = segmented(opts, current(id)[key], (v) => ed.update({ [key]: v }, { ids: [id] }), { label });
        refreshers.push(() => {
          const input = seg.querySelector(`input[value="${current(id)[key]}"]`);
          if (input) input.checked = true;
        });
        if (disabled()) seg.querySelectorAll('input').forEach((i) => { i.disabled = true; });
        return seg;
      };
      root.append(
        section(null, textArea(id, 'text', 'Text', 3)),
        section('Type',
          choice(id, 'font', 'Font', fonts),
          h('div.grid2', num(id, 'size_pt', 'Size', { min: 1, max: 2000, step: 1, decimals: 2, unit: 'pt' }), field('Weight', keyed(weightSel, 'weight'), { inline: true })),
          h('div.grid2', num(id, 'line_height', 'Leading', { min: 0.5, max: 10, step: 0.05, decimals: 2, unit: '×' }), italic),
          choice(id, 'fit', 'Sizing', TEXT_FIT.map((f) => [f, FIT_LABEL[f]])),
          info,
          h('div.field-row.align-row',
            alignSeg('align', 'Horizontal alignment', [
              { value: 'left', label: 'Left', icon: 'text-left' }, { value: 'center', label: 'Centre', icon: 'text-center' }, { value: 'right', label: 'Right', icon: 'text-right' }]),
            alignSeg('valign', 'Vertical alignment', [
              { value: 'top', label: 'Top', icon: 'align-top' }, { value: 'middle', label: 'Middle', icon: 'align-middle' }, { value: 'bottom', label: 'Bottom', icon: 'align-bottom' }])),
          h('div.grid2', padding(id), toggle(id, 'invert', 'White on black'))),
      );
      refreshers.push(() => {
        const r = ed.renderInfo(id);
        const c = current(id);
        const show = r && r.fontSizePt && (c.fit !== 'none' || r.lines > 1);
        info.hidden = !show;
        if (show) info.textContent = `Drawn at ${fmtMm(r.fontSizePt)} pt on ${r.lines} line${r.lines === 1 ? '' : 's'}.`;
      });
    } else if (o.type === 'barcode') {
      const kinds = Object.entries(SYMBOLOGIES).filter(([k]) => k !== 'qrcode').map(([k, v]) => [k, v.label]);
      if (!SYMBOLOGIES[o.symbology]) kinds.push([o.symbology, `${o.symbology} (unknown)`]);
      root.append(section(null,
        choice(id, 'symbology', 'Symbology', kinds),
        textArea(id, 'data', 'Data', 2),
        SYMBOLOGIES[o.symbology]?.kind === 'linear' ? toggle(id, 'show_text', 'Show the text under the bars') : null,
        h('div.grid2', padding(id)),
        info));
    } else if (o.type === 'qr') {
      root.append(section(null,
        textArea(id, 'data', 'Data', 3),
        choice(id, 'ecc', 'Error correction', QR_ECC.map((e) => [e, { L: 'L (7%)', M: 'M (15%)', Q: 'Q (25%)', H: 'H (30%)' }[e]])),
        h('div.grid2', padding(id)),
        info));
    } else if (o.type === 'image') {
      const valid = /^[0-9a-f]{64}$/.test(o.asset ?? '');
      const thresholdRow = num(id, 'threshold', o.dither === 'threshold' ? 'Threshold' : 'Brightness', { min: 0, max: 255, step: 8, decimals: 0 });
      root.append(section(null,
        h('div.image-row',
          valid ? h('img.thumb', { src: `/api/assets/${o.asset}`, alt: 'The picture in this object' }) : h('div.thumb.thumb-empty', icon('image', 20)),
          h('button.btn', { type: 'button', disabled: disabled(), onclick: () => app.replaceImage(id) }, icon('upload'), valid ? 'Replace…' : 'Choose…')),
        choice(id, 'fit', 'Scaling', IMAGE_FIT.map((f) => [f, IMAGE_FIT_LABEL[f]])),
        choice(id, 'dither', 'Conversion to black and white', DITHER_METHODS.map((d) => [d, DITHER_LABEL[d]])),
        thresholdRow,
        h('div.grid2', padding(id), toggle(id, 'invert', 'Invert'))));
    } else if (o.type === 'icon') {
      const byVariable = isVariableIcon(o);
      const drawable = !byVariable && typeof o.path === 'string' && !pathProblem(o.path);
      // Which icon: this one, or one named by a variable when printing.
      const variables = app.template.variables ?? [];
      const named = byVariable ? /^\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/.exec(o.icon)?.[1] : null;
      const sourceValue = !byVariable ? 'fixed' : (named && variables.some((v) => v.key === named) ? `var:${named}` : 'custom');
      const source = select([
        ['fixed', 'Always this icon'],
        ...variables.map((v) => [`var:${v.key}`, `Chosen when printing: {{${v.key}}}`]),
        ...(sourceValue === 'custom' ? [['custom', `Chosen when printing: ${o.icon}`]] : []),
        ['new', 'Chosen when printing (new variable)…'],
      ], sourceValue, (v) => {
        if (v === 'fixed') {
          // A fixed icon needs its outline, so one has to be chosen.
          app.replaceIcon(id).then(() => schedule(true));
          return;
        }
        if (v === 'custom') return;
        ed.edit((tt) => {
          let key = v.slice(4);
          if (v === 'new') {
            const taken = new Set((tt.variables ?? []).map((x) => x.key));
            key = 'icon';
            for (let n = 2; taken.has(key); n++) key = `icon${n}`;
            // The icon shown now becomes the default, so nothing changes on the label.
            tt.variables = [...(tt.variables ?? []), { key, label: 'Icon', default: byVariable ? '' : (o.icon ?? '') }];
          }
          const obj = tt.objects.find((x) => x.id === id);
          obj.icon = `{{${key}}}`;
          delete obj.path;
        });
      }, { disabled: disabled(), dataset: { fkey: `${id}.iconsource` } });
      root.append(section(null,
        byVariable
          ? h('div.image-row',
            h('div.thumb.thumb-icon', icon('braces', 20)),
            h('div.icon-about', h('span.icon-name', iconLabel(o.icon)),
              h('span.field-hint', 'Filled in when printing with a name such as mdi:alert. Its default is under Variables.')))
          : h('div.image-row',
            h('div.thumb.thumb-icon', drawable ? iconSvg(o.path, 40) : icon('help', 20)),
            h('div.icon-about',
              h('span.icon-name', o.icon ? iconLabel(o.icon) : 'Custom outline'),
              h('button.btn', { type: 'button', disabled: disabled(), onclick: () => app.replaceIcon(id) }, icon('search'), 'Change…'))),
        field('Which icon', source),
        h('div.grid2', padding(id), toggle(id, 'invert', 'White on black')),
        info));
      refreshers.push(() => {
        const r = ed.renderInfo(id);
        const show = r && (r.sizePx || (byVariable && r.text !== undefined));
        info.hidden = !show;
        if (!show) return;
        info.textContent = r.sizePx
          ? `${byVariable ? `Showing “${r.text}”. ` : ''}Drawn ${fmtMm(pxToMm(r.sizePx, app.geo.dpi))} mm (${r.sizePx} dots) across. An icon keeps its square shape inside the box.`
          : (r.text ? `There is no icon named “${r.text}”.` : 'No value yet, so no icon is drawn.');
      });
    } else if (o.type === 'rect' || o.type === 'ellipse' || o.type === 'line') {
      root.append(section(null,
        h('div.grid2',
          num(id, 'stroke_mm', 'Stroke', { min: 0, max: 50, step: 0.1, unit: 'mm' }),
          o.type === 'rect' ? num(id, 'radius_mm', 'Radius', { min: 0, max: 200, step: 0.5, unit: 'mm' }) : null),
        o.type !== 'line' ? toggle(id, 'fill', 'Filled') : null));
    } else {
      root.append(h('p.panel-note', `This version of PeelPrint does not know “${o.type}” objects. It is kept as it is.`));
    }

    if (o.type === 'barcode' || o.type === 'qr') {
      refreshers.push(() => {
        const r = ed.renderInfo(id);
        const show = r && r.moduleWidthPx;
        info.hidden = !show;
        if (show) {
          const mm = pxToMm(r.moduleWidthPx, app.geo.dpi);
          info.textContent = `Module ${fmtMm(mm)} mm (${r.moduleWidthPx} dot${r.moduleWidthPx === 1 ? '' : 's'}), symbol ${fmtMm(pxToMm(r.symbolPx.w, app.geo.dpi))} × ${fmtMm(pxToMm(r.symbolPx.h, app.geo.dpi))} mm.`;
        }
      });
    }

    // Geometry: always the footprint on the label, whatever the rotation.
    const geom = o.type === 'line'
      ? h('div.grid2',
        num(id, 'x', 'X1', { step: 0.5, unit: 'mm' }), num(id, 'y', 'Y1', { step: 0.5, unit: 'mm' }),
        num(id, 'x2', 'X2', { step: 0.5, unit: 'mm' }), num(id, 'y2', 'Y2', { step: 0.5, unit: 'mm' }))
      : h('div.grid2',
        num(id, 'x', 'X', { step: 0.5, unit: 'mm' }), num(id, 'y', 'Y', { step: 0.5, unit: 'mm' }),
        num(id, 'w', 'W', { min: 0.1, step: 0.5, unit: 'mm' }), num(id, 'h', 'H', { min: 0.1, step: 0.5, unit: 'mm' }));
    let rotation = null;
    if (o.type !== 'line' && typeof o.w === 'number') {
      const seg = segmented([0, 90, 180, 270].map((r) => ({ value: r, label: `${r}°` })), current(id).rotate, (v) => {
        const now = current(id);
        const turned = rotateObject(ed.object(id), Number(v) - (now.rotate ?? 0));
        ed.update({ x: turned.x, y: turned.y, w: turned.w, h: turned.h, rotate: turned.rotate }, { ids: [id] });
      }, { label: 'Rotation' });
      refreshers.push(() => {
        const input = seg.querySelector(`input[value="${current(id).rotate}"]`);
        if (input) input.checked = true;
      });
      if (disabled()) seg.querySelectorAll('input').forEach((i) => { i.disabled = true; });
      seg.querySelectorAll('input').forEach((i) => { i.dataset.fkey = `rotate${i.value}`; });
      rotation = field('Rotation', seg);
    }
    root.append(section('Position and size', geom, rotation), arrange(false));
  }

  function buildMany(sel) {
    root.append(
      h('header.panel-head', icon('layers', 18), h('h2', `${sel.length} objects`)),
      h('p.panel-note', 'Drag to move them together, or use a corner handle to scale the group.'),
      arrange(true));
  }

  // ------------------------------------------------------------ template ---

  function buildTemplate() {
    const t = app.template;
    root.append(h('header.panel-head', icon('file', 18), h('h2', 'Label')));

    // On a roll the orientation is the side that runs along it, whatever
    // shape the label has at its present length.
    const roll = isContinuous(t) ? t.media.continuous : null;
    const landscape = roll ? roll.along !== 'height' : t.media.width_mm >= t.media.height_mm;
    const orient = segmented([{ value: 'landscape', label: roll ? 'Along the roll' : 'Landscape' }, { value: 'portrait', label: roll ? 'Across the roll' : 'Portrait' }],
      landscape ? 'landscape' : 'portrait', (v) => app.setOrientation(v), { label: 'Orientation' });
    orient.querySelectorAll('input').forEach((i) => { i.dataset.fkey = `orient-${i.value}`; i.disabled = disabled() || (!roll && t.media.width_mm === t.media.height_mm); });

    // Length of a label on a roll: as long as its objects need, or fixed (D14).
    let length = null;
    if (roll) {
      const auto = roll.length !== 'fixed';
      const g = app.geo.continuous;
      const mode = segmented([{ value: 'auto', label: 'Automatic' }, { value: 'fixed', label: 'Fixed' }],
        auto ? 'auto' : 'fixed', (v) => app.setContinuousLength(v), { label: 'Label length' });
      mode.querySelectorAll('input').forEach((i) => { i.dataset.fkey = `length-${i.value}`; i.disabled = disabled(); });
      const mm = numberInput(g?.lengthMm ?? 0, (v) => app.setContinuousLength('fixed', v),
        { min: g?.minMm ?? 1, max: g?.maxMm ?? 5000, step: 1, decimals: 1, unit: 'mm', label: 'Label length in millimetres' });
      mm.input.dataset.fkey = 'length-mm';
      mm.input.disabled = disabled() || auto;
      refreshers.push(() => { if (app.geo.continuous) mm.set(app.geo.continuous.lengthMm); });
      length = field('Length', h('div.field-row.choice-num', mode, mm), {
        hint: auto
          ? 'As long as the objects need: the label ends as far after the last object as the first one is from the start.'
          : 'The label is this long, whatever is on it.',
      });
    }
    const shape = select([['rect', 'Rectangle'], ['rounded', 'Rounded corners'], ['ellipse', 'Ellipse']], t.shape ?? 'rect', (v) => ed.edit((tt) => { tt.shape = v; }));
    refreshers.push(() => { if (document.activeElement !== shape) shape.value = app.template.shape ?? 'rect'; });
    const facts = h('dl.facts');
    refreshers.push(() => {
      const g = app.geo;
      const r = ed.lastRender;
      const rows = [['Size', fmtSize(g.labelW, g.labelH)]];
      if (app.printer?.capabilities) {
        rows.push(['Resolution', `${g.dpi} dpi`]);
        if (r?.widthPx) rows.push(['Bitmap', `${r.widthPx} × ${r.heightPx} dots`]);
        if (g.media) rows.push(['Sent to the printer', g.rotation ? `turned ${g.rotation}° clockwise` : 'as designed']);
      }
      const key = JSON.stringify(rows);
      if (facts.dataset.key === key) return;
      facts.dataset.key = key;
      clear(facts);
      for (const [k, v] of rows) facts.append(h('dt', k), h('dd', v));
    });
    root.append(section(null,
      field('Orientation', orient),
      length,
      field('Shape', keyed(shape, 'shape'), { hint: 'Only affects the outline and where the picture is clipped.' }),
      facts));

    // Variables.
    const use = app.variableUse();
    const rows = (t.variables ?? []).map((v, i) => {
      const setVar = (patch) => ed.edit((tt) => { tt.variables[i] = { ...tt.variables[i], ...patch }; });
      const key = h('input.input.mono', { type: 'text', value: v.key, 'aria-label': `Variable ${i + 1} name`, spellcheck: 'false', autocomplete: 'off', dataset: { fkey: `var${i}.key` }, disabled: disabled() });
      key.addEventListener('change', () => {
        const k = key.value.trim();
        if (k === v.key) return;
        const problem = !VARIABLE_KEY_RE.test(k) ? 'Use letters, digits and underscores, starting with a letter.'
          : BUILTIN_VARIABLES.includes(k) ? `“${k}” is built in and cannot be redefined.`
            : t.variables.some((o, j) => j !== i && o.key === k) ? `There is already a variable “${k}”.` : null;
        if (problem) {
          toast(problem, { kind: 'error', timeout: 4000 });
          key.value = v.key;
          return;
        }
        // Renaming keeps the label in step: every {{old}} becomes {{new}}.
        const re = new RegExp(`\\{\\{\\s*${v.key}\\s*\\}\\}`, 'g');
        ed.edit((tt) => {
          tt.variables[i] = { ...tt.variables[i], key: k };
          tt.objects = tt.objects.map((o) => {
            if (typeof o.text === 'string') return { ...o, text: o.text.replace(re, `{{${k}}}`) };
            if (typeof o.data === 'string') return { ...o, data: o.data.replace(re, `{{${k}}}`) };
            if (o.type === 'icon' && typeof o.icon === 'string') return { ...o, icon: o.icon.replace(re, `{{${k}}}`) };
            return o;
          });
        });
      });
      const label = h('input.input', { type: 'text', value: v.label ?? '', placeholder: 'Label on the print form', 'aria-label': `Label for ${v.key}`, dataset: { fkey: `var${i}.label` }, disabled: disabled(), onchange: () => setVar({ label: label.value }) });
      const def = h('input.input', { type: 'text', value: v.default ?? '', placeholder: 'Default value', 'aria-label': `Default for ${v.key}`, dataset: { fkey: `var${i}.default` }, disabled: disabled(), onchange: () => setVar({ default: def.value }) });
      return h('li.var-row',
        h('div.var-top', h('span.var-brace', { 'aria-hidden': 'true' }, '{{'), key, h('span.var-brace', { 'aria-hidden': 'true' }, '}}'),
          use.unused.includes(v.key) ? h('span.chip', { title: 'No object on the label uses this variable yet' }, 'unused') : null,
          iconButton('trash', `Remove variable ${v.key}`, () => ed.edit((tt) => { tt.variables.splice(i, 1); }), { disabled: disabled(), dataset: { fkey: `var${i}.del` } })),
        label, def);
    });
    const addVariable = (key) => {
      const taken = new Set((app.template.variables ?? []).map((v) => v.key));
      let k = key;
      if (!k) for (let i = 1; !k || taken.has(k); i++) k = `field${i}`;
      ed.edit((tt) => { tt.variables = [...(tt.variables ?? []), { key: k, label: '', default: '' }]; });
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const input = root.querySelector(`[data-fkey="var${app.template.variables.length - 1}.${key ? 'default' : 'key'}"]`);
        if (input) { input.focus(); input.select(); }
      }));
    };
    const undefinedKeys = [...new Set(use.undefined.map((u) => u.key))];
    root.append(section('Variables',
      rows.length ? h('ul.var-list', rows) : h('p.panel-note', 'Write {{name}} in a text, barcode or QR code to fill it in when printing. Built in: {{today}}, {{time}} and the serial number {{n}}.'),
      h('p.panel-note', rows.length
        ? 'Print asks for these values. Its Batch tab prints one label per row of a spreadsheet or CSV file.'
        : 'With a variable on the label, Print asks for its value, and can print a whole batch from a spreadsheet or CSV file.'),
      undefinedKeys.map((k) => h('div.warning', icon('warn', 14),
        h('span', h('code', `{{${k}}}`), ' is not a variable, so it prints as written.'),
        VARIABLE_KEY_RE.test(k) && !disabled() ? h('button.btn.small', { type: 'button', dataset: { fkey: `mkvar-${k}` }, onclick: () => addVariable(k) }, 'Make it one') : null)),
      h('button.btn', { type: 'button', disabled: disabled(), dataset: { fkey: 'addvar' }, onclick: () => addVariable(null) }, icon('plus'), 'Add a variable')));

    const checks = warningList((w) => w.code !== 'undefined-variable');
    const checksSection = section('Checks', checks);
    refreshers.push(() => { checksSection.hidden = !checks.childElementCount; });
    root.append(checksSection);
  }

  app.on('document environment', () => schedule(true));
  app.on('change warnings', () => schedule());
  ed.addEventListener('selection', () => schedule());
  ed.addEventListener('view', () => schedule());
}
