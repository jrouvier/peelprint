import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  substitute, strftime, findTokens, resolveVariables, createContext, checkVariables, expandLineBreaks,
} from '../peelprint/static/js/vars.js';

// Tuesday 15 December 2026, 09:05:07 local time.
const NOW = new Date(2026, 11, 15, 9, 5, 7);
const ctx = (values = {}, extra = {}) => ({ values, now: NOW, n: 7, ...extra });
const sub = (text, values, extra) => substitute(text, ctx(values, extra)).text;

test('user variables', () => {
  assert.equal(sub('{{item}}', { item: 'Flour' }), 'Flour');
  assert.equal(sub('A {{a}} and {{b}}.', { a: '1', b: '2' }), 'A 1 and 2.');
  assert.equal(sub('{{a}}{{a}}', { a: 'x' }), 'xx');
  assert.equal(sub('{{ item }}', { item: 'Flour' }), 'Flour', 'whitespace inside braces is ignored');
  assert.equal(sub('{{item}}', { item: '' }), '', 'an empty value is a value');
  assert.equal(sub('no variables here', {}), 'no variables here');
  assert.equal(sub('', {}), '');
});

test('values are inserted literally, never re-scanned', () => {
  assert.equal(sub('{{a}}', { a: '{{b}}', b: 'nope' }), '{{b}}');
  assert.equal(sub('{{a}}', { a: '\\{{x}}' }), '\\{{x}}');
});

test('{{today}} is the ISO date', () => {
  assert.equal(sub('{{today}}'), '2026-12-15');
});

test('{{today:FORMAT}} uses strftime', () => {
  assert.equal(sub('{{today:%b %d, %Y}}'), 'Dec 15, 2026');
  assert.equal(sub('{{today:%d/%m/%y}}'), '15/12/26');
  assert.equal(sub('{{today:%A %-d %B}}'), 'Tuesday 15 December');
  assert.equal(sub('{{today:%H:%M}}'), '09:05', 'format containing colons');
  assert.equal(sub('Best before {{today:%Y-%m}}!'), 'Best before 2026-12!');
});

test('{{time}}', () => {
  assert.equal(sub('{{time}}'), '09:05');
  assert.equal(sub('{{time:%H:%M:%S}}'), '09:05:07');
  assert.equal(sub('{{time:%I:%M %p}}'), '09:05 AM');
});

test('{{n}} and {{n:04}}', () => {
  assert.equal(sub('{{n}}'), '7');
  assert.equal(sub('{{n:04}}'), '0007');
  assert.equal(sub('{{n:4}}'), '   7');
  assert.equal(sub('{{n:02}}', {}, { n: 123 }), '123', 'never truncates');
  assert.equal(sub('SN-{{n:06}}', {}, { n: 42 }), 'SN-000042');
  assert.equal(substitute('{{n}}', { values: {} }).text, '1', 'n defaults to 1 outside a batch');
});

test('an invalid built-in format is left as written and reported', () => {
  const r = substitute('{{n:abc}}', ctx());
  assert.equal(r.text, '{{n:abc}}');
  assert.deepEqual(r.undefined, ['n:abc']);
});

test('escape: \\{{ prints a literal {{', () => {
  assert.equal(sub('\\{{item}}', { item: 'Flour' }), '{{item}}');
  assert.equal(sub('use \\{{name}} here', { name: 'X' }), 'use {{name}} here');
  assert.equal(sub('\\{{today}}'), '{{today}}', 'built-ins are escaped too');
  assert.equal(sub('\\{{', {}), '{{', 'no closing braces needed');
  assert.equal(sub('\\{{a}} {{a}}', { a: '1' }), '{{a}} 1', 'only the escaped one is literal');
  assert.deepEqual(substitute('\\{{nope}}', ctx()).undefined, [], 'an escaped token is not "undefined"');
});

test('escape: backslash is ordinary anywhere but directly before {{', () => {
  assert.equal(sub('C:\\temp\\file', {}), 'C:\\temp\\file');
  assert.equal(sub('a\\\\b', {}), 'a\\\\b', 'a doubled backslash elsewhere stays doubled');
  assert.equal(sub('\\n \\{ \\} \\', {}), '\\n \\{ \\} \\');
  assert.equal(sub('\\ {{a}}', { a: '1' }), '\\ 1', 'backslash then space is not an escape');
  assert.equal(sub('{{a}}\\', { a: '1' }), '1\\');
  assert.equal(sub('\\{a}', { a: '1' }), '\\{a}', 'single brace: backslash is ordinary');
});

test('escape: \\\\{{dir}} is a literal backslash followed by the variable', () => {
  assert.equal(sub('\\\\{{dir}}', { dir: 'home' }), '\\home');
  assert.equal(sub('C:\\\\{{dir}}', { dir: 'Users' }), 'C:\\Users');
  assert.equal(sub('\\\\\\{{dir}}', { dir: 'home' }), '\\{{dir}}', 'three: backslash, then escaped braces');
  assert.equal(sub('\\\\\\\\{{dir}}', { dir: 'home' }), '\\\\home', 'four: two backslashes, then the variable');
});

test('lone braces need no escape', () => {
  assert.equal(sub('{a} } { }} {', { a: '1' }), '{a} } { }} {');
  assert.equal(sub('{ {{a}} }', { a: '1' }), '{ 1 }');
  assert.equal(sub('{{{a}}}', { a: '1' }), '{1}', 'braces around a variable');
  assert.equal(sub('{{a}', { a: '1' }), '{{a}', 'unclosed token is literal');
  assert.equal(sub('x {{ unclosed', {}), 'x {{ unclosed');
});

test('undefined keys render as written and are reported', () => {
  const r = substitute('{{iten}} / {{item}} / {{iten}} / {{other}}', ctx({ item: 'Flour' }));
  assert.equal(r.text, '{{iten}} / Flour / {{iten}} / {{other}}');
  assert.deepEqual(r.undefined, ['iten', 'other']);
  assert.deepEqual(r.used, ['item']);
  assert.equal(substitute('{{}}', ctx()).text, '{{}}');
  assert.deepEqual(substitute('{{}}', ctx()).undefined, ['']);
  assert.equal(sub('{{item:04}}', { item: 'x' }), '{{item:04}}', 'formats apply to built-ins only');
  assert.equal(sub('\\\\{{iten}}', {}), '\\{{iten}}', 'paired backslashes still collapse before an undefined token');
});

test('keys are case-sensitive and prototype-safe', () => {
  assert.equal(sub('{{Item}}', { item: 'x' }), '{{Item}}');
  assert.equal(sub('{{toString}} {{constructor}} {{__proto__}}', {}), '{{toString}} {{constructor}} {{__proto__}}');
});

test('built-ins win over a template variable of the same name', () => {
  assert.equal(sub('{{today}}', { today: 'custom' }), '2026-12-15');
});

test('strftime directives', () => {
  const d = new Date(2026, 0, 5, 14, 3, 9); // Monday 5 January 2026
  assert.equal(strftime('%Y-%m-%d %H:%M:%S', d), '2026-01-05 14:03:09');
  assert.equal(strftime('%a %A %b %B', d), 'Mon Monday Jan January');
  assert.equal(strftime('%e|%-d|%_d|%d', d), ' 5|5| 5|05');
  assert.equal(strftime('%I %p %l %P', d), '02 PM  2 pm');
  assert.equal(strftime('%j %u %w', d), '005 1 1');
  assert.equal(strftime('%F %T %R %D', d), '2026-01-05 14:03:09 14:03 01/05/26');
  assert.equal(strftime('%y %C %G %V', d), '26 20 2026 02');
  assert.equal(strftime('100%% %q %', d), '100% %q %', 'unknown directives and a trailing % are kept');
  assert.equal(strftime('%V %G', new Date(2027, 0, 1)), '53 2026', 'ISO week at a year boundary');
  assert.equal(strftime('%I', new Date(2026, 0, 5, 0, 0)), '12');
  assert.equal(strftime('%U %W', new Date(2026, 0, 4)), '01 00', 'Sunday 4 Jan 2026');
  assert.match(strftime('%z', d), /^[+-]\d{4}$/);
  assert.equal(strftime('%s', d), String(Math.floor(d.getTime() / 1000)));
});

test('findTokens lists unescaped tokens', () => {
  assert.deepEqual(findTokens('{{a}} \\{{b}} {{today:%Y}} {{n:04}}'), [
    { raw: 'a', name: 'a', format: null, builtin: false },
    { raw: 'today:%Y', name: 'today', format: '%Y', builtin: true },
    { raw: 'n:04', name: 'n', format: '04', builtin: true },
  ]);
});

const TEMPLATE = {
  variables: [
    { key: 'item', label: 'Item', default: '' },
    { key: 'date', label: 'Date', default: '{{today}}' },
    { key: 'serial', label: 'Serial', default: 'SN{{n:03}}' },
  ],
  objects: [
    { id: 'o1', type: 'text', text: '{{item}} {{date}}' },
    { id: 'o2', type: 'barcode', data: '{{sku}}' },
    { id: 'o3', type: 'qr', data: 'https://x/{{serial}}' },
    { id: 'o4', type: 'image', asset: '{{item}}' },
  ],
};

test('resolveVariables: defaults, built-ins inside values, undeclared keys', () => {
  const r = resolveVariables(TEMPLATE, { item: 'Rice', extra: 'ignored' }, { now: NOW, n: 5 });
  assert.deepEqual(r.values, { item: 'Rice', date: '2026-12-15', serial: 'SN005' });
  assert.deepEqual(r.undefined, []);
  const r2 = resolveVariables(TEMPLATE, { item: '{{date}} {{today:%Y}}', date: '1 Jan' }, { now: NOW });
  assert.equal(r2.values.item, '{{date}} 2026', 'values see built-ins but not other variables');
  assert.equal(r2.values.date, '1 Jan', 'a given value replaces the default');
  assert.deepEqual(r2.undefined, ['date']);
  assert.equal(resolveVariables(TEMPLATE, { item: null }, { now: NOW }).values.item, '', 'null falls back to the default');
});

test('createContext + substitute: the documented per-label flow', () => {
  const c = createContext(TEMPLATE, { item: 'Rice' }, { now: NOW, n: 12 });
  assert.equal(substitute('{{item}} {{date}} {{serial}} #{{n}}', c).text, 'Rice 2026-12-15 SN012 #12');
  assert.equal(substitute('{{extra}}', createContext(TEMPLATE, { extra: 'x' }, { now: NOW })).text, '{{extra}}',
    'a value for an undeclared key does not define it');
});

test('checkVariables reports undefined tokens per object', () => {
  const r = checkVariables(TEMPLATE, {}, { now: NOW });
  assert.deepEqual(r.undefined, [{ key: 'sku', objectId: 'o2', field: 'data' }]);
  assert.deepEqual(r.used, ['item', 'date', 'serial']);
  assert.deepEqual(r.builtins, ['today', 'n']);
  assert.deepEqual(r.unused, []);
});

test('values: \n is a line break, \\n a literal backslash-n, other backslashes are ordinary', () => {
  assert.equal(expandLineBreaks('12 High St\\nLeeds\\nLS1 1AA'), '12 High St\nLeeds\nLS1 1AA');
  assert.equal(expandLineBreaks('a\\\\nb'), 'a\\nb');
  assert.equal(expandLineBreaks('C:\\temp\\x \\N \\'), 'C:\\temp\\x \\N \\');
  assert.equal(expandLineBreaks('a\r\nb\rc\nd'), 'a\nb\nc\nd');
  assert.equal(expandLineBreaks('\\n\\n'), '\n\n');
  assert.equal(expandLineBreaks(null), '');
  assert.equal(expandLineBreaks(7), '7');

  const t = {
    variables: [{ key: 'address', default: 'Nobody\\nNowhere' }, { key: 'path', default: '' }],
    objects: [{ id: 'a', type: 'text', text: 'To:\\n{{address}}' }, { id: 'q', type: 'qr', data: '{{address}}' }],
  };
  // Typed in a field or a CSV cell, and as a default.
  assert.equal(resolveVariables(t, { address: 'Ann Lee\\n12 High St' }).values.address, 'Ann Lee\n12 High St');
  assert.equal(resolveVariables(t, {}).values.address, 'Nobody\nNowhere');
  // A real line break (a quoted CSV cell, a JSON string) is kept.
  assert.equal(resolveVariables(t, { address: 'Ann Lee\r\n12 High St' }).values.address, 'Ann Lee\n12 High St');
  assert.equal(resolveVariables(t, { path: 'C:\\\\new\\notes \\{{x}}' }).values.path, 'C:\\new\notes {{x}}');
  // The template's own text is not touched: only values are.
  const ctx = createContext(t, { address: 'A\\nB' });
  assert.equal(substitute(t.objects[0].text, ctx).text, 'To:\\nA\nB');
  assert.equal(substitute(t.objects[1].data, ctx).text, 'A\nB');
});
