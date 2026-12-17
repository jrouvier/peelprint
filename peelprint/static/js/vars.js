// Variable substitution (DESIGN.md §4). Pure module: no DOM, no canvas.
//
// Syntax, exactly as the design states it:
//
//   {{key}}             a template variable
//   {{today}}           built-in: local date, ISO 8601 (2026-12-15)
//   {{today:%b %d, %Y}} built-in: local date/time in a strftime-style format
//   {{time}}            built-in: local time, 24 h HH:MM ({{time:%H:%M:%S}} etc.)
//   {{n}}               built-in: serial counter of the label in a batch (1 outside one)
//   {{n:04}}            built-in: counter padded to 4 digits with zeros
//                       ({{n:4}} pads with spaces)
//   \{{                 a literal {{ ; nothing after it is substituted
//
// The backslash is special ONLY directly before `{{`. Anywhere else it is an
// ordinary character, and a lone `{` or `}` needs no escape. Directly before
// `{{`, backslashes pair up: each `\\` is one literal backslash, and an odd
// one left over escapes the braces. So `\\{{dir}}` is a backslash followed by
// the value of `dir`, and `\\\{{dir}}` is a backslash followed by the literal
// text `{{dir}}`.
//
// A `{{...}}` whose key is neither a template variable nor a built-in (or
// whose built-in format is invalid) is left in the output exactly as written
// and is reported in `undefined`, so a typo is visible on the label and the UI
// can warn. It never renders blank.
//
// Whitespace inside the braces is ignored: `{{ item }}` is `{{item}}`.
// Built-in names win over a template variable of the same name.

import { BUILTIN_VARIABLES } from './model.js';

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

function pad(value, width, fill = '0') {
  const s = String(value);
  return s.length >= width ? s : fill.repeat(width - s.length) + s;
}

function dayOfYear(d) {
  const start = new Date(d.getFullYear(), 0, 1);
  const a = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  const b = Date.UTC(start.getFullYear(), 0, 1);
  return Math.round((a - b) / 86400000) + 1;
}

// ISO 8601 week number and week-based year.
function isoWeek(d) {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const dow = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - dow);
  const yearStart = Date.UTC(t.getUTCFullYear(), 0, 1);
  return { year: t.getUTCFullYear(), week: Math.ceil(((t - yearStart) / 86400000 + 1) / 7) };
}

/**
 * Format `date` (local time) with a strftime-style `format`.
 *
 * Supported: %a %A %b %B %h %c %C %d %D %e %F %g %G %H %I %j %k %l %m %M %n %p
 * %P %R %s %S %t %T %u %U %V %w %W %x %X %y %Y %z %%. Flags `-` (no padding),
 * `_` (pad with spaces) and `0` (pad with zeros) are accepted, as in glibc:
 * %-d gives "5", not "05". Names are always English so a template prints the
 * same from every client. An unsupported directive is left as written.
 */
export function strftime(format, date = new Date()) {
  const d = date;
  const out = [];
  for (let i = 0; i < format.length; i++) {
    const ch = format[i];
    if (ch !== '%' || i === format.length - 1) {
      out.push(ch);
      continue;
    }
    let j = i + 1;
    let flag = '';
    if (format[j] === '-' || format[j] === '_' || format[j] === '0') {
      flag = format[j];
      j++;
    }
    const code = format[j];
    const numeric = (value, width, defaultFill = '0') => {
      if (flag === '-') return String(value);
      const fill = flag === '_' ? ' ' : flag === '0' ? '0' : defaultFill;
      return pad(value, width, fill);
    };
    const h12 = d.getHours() % 12 === 0 ? 12 : d.getHours() % 12;
    let piece;
    switch (code) {
      case 'a': piece = DAYS[d.getDay()].slice(0, 3); break;
      case 'A': piece = DAYS[d.getDay()]; break;
      case 'b':
      case 'h': piece = MONTHS[d.getMonth()].slice(0, 3); break;
      case 'B': piece = MONTHS[d.getMonth()]; break;
      case 'c': piece = strftime('%a %b %e %H:%M:%S %Y', d); break;
      case 'C': piece = numeric(Math.floor(d.getFullYear() / 100), 2); break;
      case 'd': piece = numeric(d.getDate(), 2); break;
      case 'D': piece = strftime('%m/%d/%y', d); break;
      case 'e': piece = numeric(d.getDate(), 2, ' '); break;
      case 'F': piece = strftime('%Y-%m-%d', d); break;
      case 'g': piece = numeric(isoWeek(d).year % 100, 2); break;
      case 'G': piece = numeric(isoWeek(d).year, 4); break;
      case 'H': piece = numeric(d.getHours(), 2); break;
      case 'I': piece = numeric(h12, 2); break;
      case 'j': piece = numeric(dayOfYear(d), 3); break;
      case 'k': piece = numeric(d.getHours(), 2, ' '); break;
      case 'l': piece = numeric(h12, 2, ' '); break;
      case 'm': piece = numeric(d.getMonth() + 1, 2); break;
      case 'M': piece = numeric(d.getMinutes(), 2); break;
      case 'n': piece = '\n'; break;
      case 'p': piece = d.getHours() < 12 ? 'AM' : 'PM'; break;
      case 'P': piece = d.getHours() < 12 ? 'am' : 'pm'; break;
      case 'R': piece = strftime('%H:%M', d); break;
      case 's': piece = String(Math.floor(d.getTime() / 1000)); break;
      case 'S': piece = numeric(d.getSeconds(), 2); break;
      case 't': piece = '\t'; break;
      case 'T': piece = strftime('%H:%M:%S', d); break;
      case 'u': piece = String(d.getDay() || 7); break;
      case 'U': piece = numeric(Math.floor((dayOfYear(d) + 6 - d.getDay()) / 7), 2); break;
      case 'V': piece = numeric(isoWeek(d).week, 2); break;
      case 'w': piece = String(d.getDay()); break;
      case 'W': piece = numeric(Math.floor((dayOfYear(d) + 6 - ((d.getDay() + 6) % 7)) / 7), 2); break;
      case 'x': piece = strftime('%m/%d/%y', d); break;
      case 'X': piece = strftime('%H:%M:%S', d); break;
      case 'y': piece = numeric(d.getFullYear() % 100, 2); break;
      case 'Y': piece = numeric(d.getFullYear(), 4); break;
      case 'z': {
        const off = -d.getTimezoneOffset();
        const abs = Math.abs(off);
        piece = (off < 0 ? '-' : '+') + pad(Math.floor(abs / 60), 2) + pad(abs % 60, 2);
        break;
      }
      case '%': piece = '%'; break;
      default: piece = undefined;
    }
    if (piece === undefined) {
      out.push(ch);
      continue;
    }
    out.push(piece);
    i = j;
  }
  return out.join('');
}

function builtinValue(name, format, ctx) {
  const now = ctx.now ?? new Date();
  switch (name) {
    case 'today':
      return strftime(format === null ? '%Y-%m-%d' : format, now);
    case 'time':
      return strftime(format === null ? '%H:%M' : format, now);
    case 'n': {
      const n = Number.isFinite(ctx.n) ? Math.trunc(ctx.n) : 1;
      if (format === null) return String(n);
      const m = /^(0?)([0-9]{1,3})$/.exec(format.trim());
      if (!m) return undefined;
      const width = parseInt(m[2], 10);
      const digits = String(Math.abs(n));
      if (m[1] === '0') return (n < 0 ? '-' : '') + pad(digits, width - (n < 0 ? 1 : 0), '0');
      return pad(String(n), width, ' ');
    }
    default:
      return undefined;
  }
}

/**
 * Split the text between `{{` and `}}` into its parts:
 * { raw, name, format, builtin }. `format` is null when there is no colon.
 * The format keeps its spaces (they matter to strftime).
 */
export function parseToken(inner) {
  const colon = inner.indexOf(':');
  const name = (colon < 0 ? inner : inner.slice(0, colon)).trim();
  let format = colon < 0 ? null : inner.slice(colon + 1);
  if (format !== null && name !== 'today' && name !== 'time') format = format.trim();
  return { raw: inner.trim(), name, format, builtin: BUILTIN_VARIABLES.includes(name) };
}

// Walk `text`, calling onLiteral(str) for text to copy through and
// onToken(inner, source) for each unescaped {{...}}; onToken returns the
// replacement string, or undefined to keep `source` as written.
function scan(text, onLiteral, onToken) {
  let i = 0;
  while (i < text.length) {
    let j = text.indexOf('{{', i);
    if (j < 0) {
      onLiteral(text.slice(i));
      return;
    }
    let slashes = 0;
    while (j - slashes - 1 >= i && text[j - slashes - 1] === '\\') slashes++;
    onLiteral(text.slice(i, j - slashes));
    if (slashes > 0) onLiteral('\\'.repeat(Math.floor(slashes / 2)));
    if (slashes % 2 === 1) {
      onLiteral('{{');
      i = j + 2;
      continue;
    }
    // "{{{x}}}" is a brace around {{x}}: bind the innermost pair.
    while (text[j + 2] === '{') {
      onLiteral('{');
      j++;
    }
    const close = text.indexOf('}}', j + 2);
    if (close < 0) {
      onLiteral(text.slice(j));
      return;
    }
    const inner = text.slice(j + 2, close);
    const source = text.slice(j, close + 2);
    const replacement = onToken(inner, source);
    onLiteral(replacement === undefined ? source : replacement);
    i = close + 2;
  }
}

/**
 * Substitute variables in one string.
 *
 * ctx: {
 *   values?: { key: string }  resolved template-variable values (see resolveVariables)
 *   now?: Date                clock for {{today}} / {{time}} (default: new Date())
 *   n?: number                serial counter for {{n}} (default 1)
 * }
 *
 * Returns { text, undefined: string[], used: string[] }.
 *  - undefined: the inner text (trimmed) of every `{{...}}` left as written
 *    because its key is not defined or its built-in format is invalid;
 *    de-duplicated, in order of first appearance.
 *  - used: names of the variables and built-ins that were substituted.
 */
export function substitute(text, ctx = {}) {
  const values = ctx.values ?? {};
  const out = [];
  const missing = [];
  const used = [];
  const note = (list, item) => {
    if (!list.includes(item)) list.push(item);
  };
  scan(
    String(text ?? ''),
    (s) => out.push(s),
    (inner) => {
      const tok = parseToken(inner);
      let value;
      if (tok.builtin) {
        value = builtinValue(tok.name, tok.format, ctx);
      } else if (tok.format === null && Object.prototype.hasOwnProperty.call(values, tok.name)) {
        value = String(values[tok.name] ?? '');
      }
      if (value === undefined) note(missing, tok.raw);
      else note(used, tok.name);
      return value;
    },
  );
  return { text: out.join(''), undefined: missing, used };
}

/**
 * The unescaped `{{...}}` tokens in a string, in order, without substituting:
 * [{ raw, name, format, builtin }]. For editor hints and "which variables
 * does this template use".
 */
export function findTokens(text) {
  const tokens = [];
  scan(String(text ?? ''), () => {}, (inner) => {
    tokens.push(parseToken(inner));
    return undefined;
  });
  return tokens;
}

/**
 * Line breaks in a variable's value. A value often has to fit on one line (a
 * cell of a spreadsheet, a field of the print form), so the two characters
 * `\n` stand for a line break: "12 High St\nLeeds" prints on two lines.
 * `\\n` is a literal backslash followed by n. No other backslash is special,
 * so "C:\temp" stays as it is. Real line breaks are kept, with CRLF and a
 * lone CR turned into LF.
 */
export function expandLineBreaks(value) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\\(\\n|n)/g, (m) => (m === '\\n' ? '\n' : '\\n'));
}

/**
 * Work out the value of every template variable for one label.
 *
 * `values` holds what the user typed or one CSV row, keyed by variable key.
 * A variable with no entry takes its `default`. Each value is then itself
 * substituted, but with built-ins only, so a default of "{{today}}" becomes
 * the date while values can never refer to each other (no cycles). `\n` in a
 * value or a default is a line break (expandLineBreaks). Keys in
 * `values` that the template does not declare are ignored: per §4 only
 * template variables and built-ins are defined.
 *
 * opts: { now?: Date, n?: number }
 * Returns { values: { key: string }, undefined: string[] } where `undefined`
 * lists unresolved `{{...}}` found inside the values themselves.
 */
export function resolveVariables(template, values = {}, opts = {}) {
  const resolved = {};
  const missing = [];
  const inner = { values: {}, now: opts.now, n: opts.n };
  for (const v of template?.variables ?? []) {
    if (!v || typeof v.key !== 'string' || BUILTIN_VARIABLES.includes(v.key)) continue;
    const given = values != null && Object.prototype.hasOwnProperty.call(values, v.key) ? values[v.key] : undefined;
    const raw = given === undefined || given === null ? (v.default ?? '') : given;
    const r = substitute(expandLineBreaks(raw), inner);
    resolved[v.key] = r.text;
    for (const k of r.undefined) if (!missing.includes(k)) missing.push(k);
  }
  return { values: resolved, undefined: missing };
}

/** Object fields that take variables, per object type. */
export const SUBSTITUTED_FIELDS = { text: ['text'], barcode: ['data'], qr: ['data'], icon: ['icon'] };

/**
 * Build the substitution context for one label: resolves the template's
 * variables and fixes the clock, so every object on the label sees the same
 * time. Pass the result as `ctx` to substitute().
 * opts: { now?: Date, n?: number }
 * Returns { values, now, n, undefined } (`undefined` as in resolveVariables).
 */
export function createContext(template, values = {}, opts = {}) {
  const now = opts.now ?? new Date();
  const n = Number.isFinite(opts.n) ? opts.n : 1;
  const r = resolveVariables(template, values, { now, n });
  return { values: r.values, now, n, undefined: r.undefined };
}

/**
 * Check a template's variable use without rendering it.
 * Returns {
 *   used: string[]       template-variable keys referenced by some object
 *   builtins: string[]   built-ins referenced
 *   unused: string[]     declared variables no object references
 *   undefined: [{ key, objectId, field }]  tokens that will print as written
 * }
 * `values`/`opts` are as for createContext; with none given the defaults apply.
 */
export function checkVariables(template, values = {}, opts = {}) {
  const ctx = createContext(template, values, opts);
  const used = [];
  const builtins = [];
  const missing = [];
  const add = (list, item) => {
    if (!list.includes(item)) list.push(item);
  };
  for (const v of template?.variables ?? []) {
    if (!v || typeof v.key !== 'string') continue;
    const given = values != null && Object.prototype.hasOwnProperty.call(values, v.key) ? values[v.key] : undefined;
    const r = substitute(String(given ?? v.default ?? ''), { values: {}, now: ctx.now, n: ctx.n });
    for (const key of r.undefined) missing.push({ key, objectId: null, field: `variables.${v.key}` });
    for (const name of r.used) add(builtins, name);
  }
  for (const obj of template?.objects ?? []) {
    for (const field of SUBSTITUTED_FIELDS[obj?.type] ?? []) {
      if (typeof obj[field] !== 'string') continue;
      const r = substitute(obj[field], ctx);
      for (const key of r.undefined) missing.push({ key, objectId: obj.id ?? null, field });
      for (const name of r.used) add(BUILTIN_VARIABLES.includes(name) ? builtins : used, name);
    }
  }
  const unused = (template?.variables ?? [])
    .map((v) => v && v.key)
    .filter((k) => typeof k === 'string' && !BUILTIN_VARIABLES.includes(k) && !used.includes(k));
  return { used, builtins, unused, undefined: missing };
}
