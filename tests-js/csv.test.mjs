import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDelimited, detectDelimiter, mapHeaders, parseBatch } from '../peelprint/static/js/csv.js';

const rows = (text, opts) => parseDelimited(text, opts).rows;

test('plain rows', () => {
  assert.deepEqual(rows('a,b,c\n1,2,3\n'), [['a', 'b', 'c'], ['1', '2', '3']]);
  assert.deepEqual(rows('a,b,c\n1,2,3'), [['a', 'b', 'c'], ['1', '2', '3']], 'no final newline');
  assert.deepEqual(rows(''), []);
  assert.deepEqual(rows('single'), [['single']]);
});

test('line endings: LF, CRLF, CR', () => {
  assert.deepEqual(rows('a,b\r\n1,2\r\n'), [['a', 'b'], ['1', '2']]);
  assert.deepEqual(rows('a,b\r1,2\r'), [['a', 'b'], ['1', '2']]);
});

test('quoted fields: delimiters, quotes and newlines inside', () => {
  assert.deepEqual(rows('name,note\n"Smith, J","said ""hi"""\n'), [['name', 'note'], ['Smith, J', 'said "hi"']]);
  assert.deepEqual(rows('a,b\n"line1\nline2",x\n'), [['a', 'b'], ['line1\nline2', 'x']]);
  assert.deepEqual(rows('a,b\r\n"line1\r\nline2",x\r\n'), [['a', 'b'], ['line1\r\nline2', 'x']]);
  assert.deepEqual(rows('"a","b"\n"",""\n'), [['a', 'b'], ['', '']]);
  assert.deepEqual(rows('"tab\there",x', { delimiter: '\t' }), [['tab\there,x']]);
  assert.deepEqual(rows('"a\tb"\tc', { delimiter: '\t' }), [['a\tb', 'c']]);
});

test('empty fields and blank lines', () => {
  assert.deepEqual(rows('a,,c\n,,\n'), [['a', '', 'c'], ['', '', '']]);
  assert.deepEqual(rows('a,b\n\n\n1,2\n\n'), [['a', 'b'], ['1', '2']], 'blank lines are skipped');
  assert.deepEqual(rows('a\n""\nb\n'), [['a'], [''], ['b']], 'a quoted empty field is a real row');
  assert.deepEqual(rows('a,b,\n'), [['a', 'b', '']], 'trailing delimiter gives an empty last field');
});

test('a quote inside an unquoted field is ordinary', () => {
  assert.deepEqual(rows('size,name\n5",bolt\n'), [['size', 'name'], ['5"', 'bolt']]);
  assert.deepEqual(rows('a "b" c,d\n'), [['a "b" c', 'd']]);
});

test('BOM is dropped', () => {
  assert.deepEqual(rows('\uFEFFa,b\n1,2'), [['a', 'b'], ['1', '2']]);
});

test('unterminated quote is reported, text kept', () => {
  const r = parseDelimited('a,b\n"oops,1\n2,3');
  assert.deepEqual(r.rows, [['a', 'b'], ['oops,1\n2,3']]);
  assert.equal(r.errors.length, 1);
  assert.equal(r.errors[0].row, 2);
});

test('delimiter detection', () => {
  assert.equal(detectDelimiter('a,b,c\n1,2,3'), ',');
  assert.equal(detectDelimiter('a\tb\tc\n1\t2\t3'), '\t');
  assert.equal(detectDelimiter('a;b;c\n1;2;3'), ';');
  assert.equal(detectDelimiter('"a,b"\tc\n'), '\t', 'delimiters inside quotes do not count');
  assert.equal(detectDelimiter('name\tnote, with comma\n'), '\t', 'tab wins a tie');
  assert.equal(detectDelimiter('single'), ',');
  assert.equal(detectDelimiter('\n\na;b\n'), ';', 'skips leading blank lines');
  assert.equal(parseDelimited('a\tb\n1\t2').delimiter, '\t');
  assert.deepEqual(rows('a;b\n1,5;2', { delimiter: ';' }), [['a', 'b'], ['1,5', '2']]);
});

test('trim option strips unquoted fields only', () => {
  assert.deepEqual(rows('a , b\n" x ", y ', { trim: true }), [['a', 'b'], [' x ', 'y']]);
  assert.deepEqual(rows('a , b'), [['a ', ' b']]);
});

const VARS = [
  { key: 'item', label: 'Item' },
  { key: 'best_before', label: 'Best before' },
  { key: 'sku', label: 'Part number' },
];

test('mapHeaders matches keys then labels, loosely', () => {
  const m = mapHeaders(['Item', 'BEST BEFORE', 'part number', 'Notes'], VARS);
  assert.deepEqual(m.columns, ['item', 'best_before', 'sku', null]);
  assert.deepEqual(m.unmatchedHeaders, ['Notes']);
  assert.deepEqual(m.missingVariables, []);
  const m2 = mapHeaders(['sku', 'item', 'item'], VARS);
  assert.deepEqual(m2.columns, ['sku', 'item', null], 'first header to claim a variable keeps it');
  assert.deepEqual(m2.missingVariables, ['best_before']);
  assert.deepEqual(mapHeaders(['best-before'], VARS).columns, ['best_before']);
});

test('parseBatch: header row maps to variables', () => {
  const b = parseBatch('Item,Best before,Notes\nFlour,2027-01-01,x\n"Rice, long grain",,y\nSalt\n', VARS);
  assert.deepEqual(b.headers, ['Item', 'Best before', 'Notes']);
  assert.deepEqual(b.records, [
    { item: 'Flour', best_before: '2027-01-01' },
    { item: 'Rice, long grain', best_before: '' },
    { item: 'Salt' },
  ]);
  assert.equal(b.rows.length, 3);
  assert.deepEqual(b.unmatchedHeaders, ['Notes']);
  assert.deepEqual(b.missingVariables, ['sku']);
  assert.deepEqual(b.errors, []);
});

test('parseBatch: TSV paste, embedded newline, too many fields', () => {
  const b = parseBatch('item\tsku\nBolt M4\t"A-1\nrev B"\nNut\tB-2\textra\n', VARS);
  assert.equal(b.delimiter, '\t');
  assert.deepEqual(b.records, [{ item: 'Bolt M4', sku: 'A-1\nrev B' }, { item: 'Nut', sku: 'B-2' }]);
  assert.deepEqual(b.errors, [{ row: 2, message: 'Row has 3 fields but the header has 2' }]);
});

test('parseBatch: empty and header-only input', () => {
  assert.deepEqual(parseBatch('', VARS).records, []);
  assert.deepEqual(parseBatch('', VARS).headers, []);
  const b = parseBatch('item,sku\n', VARS);
  assert.deepEqual(b.records, []);
  assert.deepEqual(b.columns, ['item', 'sku']);
});
