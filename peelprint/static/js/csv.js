// CSV / TSV parsing for batch printing (DESIGN.md §6). Pure module.
//
// Follows RFC 4180 with the usual leniencies:
//  * fields may be quoted with "; inside quotes, "" is a literal quote and
//    delimiters and line breaks are data;
//  * rows end with LF, CRLF or a lone CR;
//  * a UTF-8 byte-order mark at the start is dropped;
//  * blank lines are skipped;
//  * a quote in the middle of an unquoted field is kept as an ordinary
//    character (so 5" stays 5");
//  * the delimiter is detected (tab, comma or semicolon) unless given.

export const DELIMITERS = [',', '\t', ';'];

/**
 * Guess the delimiter from the first non-empty line: the candidate that
 * splits it (outside quotes) into the most fields. Tab wins a tie with comma
 * (pasted spreadsheets), and comma is the answer when nothing splits.
 */
export function detectDelimiter(text) {
  const src = String(text ?? '').replace(/^﻿/, '');
  let line = '';
  let inQuotes = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === '"') inQuotes = !inQuotes;
    if (!inQuotes && (ch === '\n' || ch === '\r')) {
      if (line.trim() !== '') break;
      line = '';
      continue;
    }
    line += ch;
  }
  let best = ',';
  let bestCount = 0;
  for (const d of ['\t', ',', ';']) {
    let count = 0;
    let q = false;
    for (const ch of line) {
      if (ch === '"') q = !q;
      else if (!q && ch === d) count++;
    }
    if (count > bestCount) {
      best = d;
      bestCount = count;
    }
  }
  return best;
}

/**
 * Parse delimited text into rows of strings.
 * opts: { delimiter?: ',' | '\t' | ';' | 'auto' (default 'auto'),
 *         trim?: strip spaces around UNQUOTED fields (default false) }
 * Returns { rows: string[][], delimiter, errors: [{ row, message }] }.
 * `row` in an error is the 1-based index into `rows`. The only error is an
 * unterminated quoted field; the text up to the end is then taken as the field.
 */
export function parseDelimited(text, opts = {}) {
  const src = String(text ?? '').replace(/^﻿/, '');
  const delimiter = !opts.delimiter || opts.delimiter === 'auto' ? detectDelimiter(src) : opts.delimiter;
  const rows = [];
  const errors = [];
  let row = [];
  let field = '';
  let quoted = false; // the current field started with a quote
  let inQuotes = false;
  let fieldStart = true;
  const trim = Boolean(opts.trim);
  const endField = () => {
    row.push(trim && !quoted ? field.trim() : field);
    field = '';
    fieldStart = true;
  };
  const endRow = () => {
    const blank = row.length === 0 && !quoted && field.trim() === '';
    endField();
    if (!blank) rows.push(row);
    row = [];
    quoted = false;
  };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && fieldStart) {
      inQuotes = true;
      quoted = true;
      fieldStart = false;
    } else if (ch === delimiter) {
      endField();
      quoted = false;
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      endRow();
    } else {
      field += ch;
      fieldStart = false;
    }
  }
  if (inQuotes) errors.push({ row: rows.length + 1, message: 'Quoted field is never closed' });
  if (field !== '' || quoted || row.length > 0) endRow();
  return { rows, delimiter, errors };
}

function normaliseName(s) {
  return String(s ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '');
}

/**
 * Match CSV header cells to template variables.
 * A header matches a variable when it equals the variable's key or its label,
 * ignoring case, surrounding space and the difference between spaces,
 * underscores and hyphens ("Item Name" matches key `item_name`). Keys are
 * tried before labels; the first header to claim a variable keeps it.
 *
 * Returns {
 *   columns: (string | null)[]   variable key for each header cell, or null
 *   unmatchedHeaders: string[]   header cells that map to no variable
 *   missingVariables: string[]   variable keys no column supplies (their
 *                                defaults are used)
 * }
 */
export function mapHeaders(headers, variables = []) {
  const vars = (variables ?? []).filter((v) => v && typeof v.key === 'string');
  const columns = headers.map(() => null);
  const taken = new Set();
  const claim = (nameOf) => {
    headers.forEach((h, i) => {
      if (columns[i] !== null) return;
      const name = normaliseName(h);
      if (name === '') return;
      const v = vars.find((cand) => !taken.has(cand.key) && normaliseName(nameOf(cand)) === name);
      if (v) {
        columns[i] = v.key;
        taken.add(v.key);
      }
    });
  };
  claim((v) => v.key);
  claim((v) => v.label);
  return {
    columns,
    unmatchedHeaders: headers.filter((h, i) => columns[i] === null),
    missingVariables: vars.map((v) => v.key).filter((k) => !taken.has(k)),
  };
}

/**
 * Parse pasted or uploaded CSV/TSV for a batch print.
 * The first row is the header. Each further row becomes one record keyed by
 * template-variable key, ready to pass to render() as `vars`.
 *
 * Spaces around unquoted values are stripped ("a, b" gives "b"); quote a
 * value to keep them.
 *
 * opts: { delimiter?: as parseDelimited }
 * Returns {
 *   headers: string[]            header cells as written
 *   columns: (string | null)[]   variable key per column (mapHeaders)
 *   records: { key: string }[]   one per data row; only mapped columns appear,
 *                                short rows simply lack the missing keys
 *   rows: string[][]             the data rows as parsed (no header)
 *   delimiter, unmatchedHeaders, missingVariables
 *   errors: [{ row, message }]   row is 1-based among data rows (0 = header)
 * }
 * With no input rows everything is empty.
 */
export function parseBatch(text, variables = [], opts = {}) {
  const parsed = parseDelimited(text, { ...opts, trim: true });
  const [headerRow, ...rows] = parsed.rows;
  const headers = (headerRow ?? []).map((h) => h.trim());
  const map = mapHeaders(headers, variables);
  const errors = parsed.errors.map((e) => ({ row: e.row - 1, message: e.message }));
  const records = rows.map((cells, r) => {
    if (cells.length > headers.length) {
      errors.push({ row: r + 1, message: `Row has ${cells.length} fields but the header has ${headers.length}` });
    }
    const record = {};
    map.columns.forEach((key, i) => {
      if (key !== null && i < cells.length) record[key] = cells[i];
    });
    return record;
  });
  return {
    headers,
    columns: map.columns,
    records,
    rows,
    delimiter: parsed.delimiter,
    unmatchedHeaders: map.unmatchedHeaders,
    missingVariables: map.missingVariables,
    errors,
  };
}
