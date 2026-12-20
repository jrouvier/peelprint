// Only the DOM-free part of assets.js; rasterisation is checked in a browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { looksLikeSvg, parseLength, assetUrl, SVG_SNIFF_CHARS } from '../peelprint/static/js/assets.js';

test('looksLikeSvg', () => {
  assert.equal(looksLikeSvg('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), true);
  assert.equal(looksLikeSvg('﻿<?xml version="1.0"?>\n<!-- made by x -->\n<svg>'), true);
  assert.equal(looksLikeSvg('<?xml version="1.0"?><!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x.dtd">\n<SVG width="1">'), true);
  assert.equal(looksLikeSvg('<!DOCTYPE svg [ <!ENTITY a "b"> ]><svg>'), true);
  assert.equal(looksLikeSvg('<html><body><svg></svg></body></html>'), false);
  assert.equal(looksLikeSvg('\x89PNG\r\n\x1a\n'), false);
  assert.equal(looksLikeSvg('<svgfoo>'), false);
  assert.equal(looksLikeSvg(''), false);
  // As the server decides (store.py): any processing instruction, either case, a subset with '>' in it.
  assert.equal(looksLikeSvg('<?xml version="1.0"?><?xml-stylesheet href="a.css"?><svg >'), true);
  assert.equal(looksLikeSvg('<?xml version="1.0"?><!doctype svg [<!ENTITY a "b>">]>\n<SVG\twidth="1">'), true);
  assert.equal(looksLikeSvg('<!-- \u0130 --><svg>'), true);
  assert.equal(looksLikeSvg('<!-- <svg> -->  <html>'), false);
  assert.equal(looksLikeSvg('<!-- never closed <svg>'), false);
  assert.equal(looksLikeSvg('<?xml never closed <svg>'), false);
  assert.equal(looksLikeSvg('<!DOCTYPE svg [ never closed <svg>'), false);
  assert.equal(looksLikeSvg('<svg'), false);
  assert.equal(looksLikeSvg('<svg/>'), false);
  assert.equal(looksLikeSvg({ toString: () => '<svg>' }), true);
});

test('looksLikeSvg takes time in proportion to the input, whatever it holds', () => {
  // A regular expression did this once, and took twice as long for each comment more.
  const fill = (unit, tail) => unit.repeat(Math.floor(SVG_SNIFF_CHARS / unit.length) - 1) + tail;
  const started = performance.now();
  assert.equal(looksLikeSvg(fill('<!---->', 'x')), false);
  assert.equal(looksLikeSvg(fill('<!---->', '<svg>')), true);
  assert.equal(looksLikeSvg(fill('<!--a-->-->', 'x')), false);
  assert.equal(looksLikeSvg(fill('<?a?>', 'x')), false);
  assert.equal(looksLikeSvg(fill('<!DOCTYPE a>', 'x')), false);
  assert.equal(looksLikeSvg(fill('<!DOCTYPE a[]>', 'x')), false);
  assert.equal(looksLikeSvg('<!DOCTYPE' + ' '.repeat(SVG_SNIFF_CHARS)), false);
  assert.equal(looksLikeSvg('<!DOCTYPE' + '['.repeat(SVG_SNIFF_CHARS)), false);
  assert.equal(looksLikeSvg(' '.repeat(SVG_SNIFF_CHARS - 5) + '<svg>'), true);
  // Past what is read, nothing counts.
  assert.equal(looksLikeSvg(' '.repeat(SVG_SNIFF_CHARS) + '<svg>'), false);
  assert.ok(performance.now() - started < 1000, 'hostile input is scanned once');
});

test('parseLength', () => {
  assert.equal(parseLength('96'), 96);
  assert.equal(parseLength(' 1in '), 96);
  assert.equal(parseLength('25.4 MM'), 96);
  assert.equal(parseLength('.5in'), 48);
  assert.equal(parseLength('1e2px'), 100);
  assert.equal(parseLength('72pt'), 96);
  for (const bad of ['', '5.', '.', 'abc', '10%', '1 2', '-5', '0', '1em', null, undefined]) {
    assert.equal(parseLength(bad), null, String(bad));
  }
  // A long run of digits or spaces is read once, not once for every way to split it.
  const started = performance.now();
  assert.equal(parseLength('1'.repeat(200000) + 'x'), null);
  assert.equal(parseLength('1' + ' '.repeat(200000) + 'x'), null);
  assert.equal(parseLength(' '.repeat(200000) + 'x'), null);
  assert.equal(parseLength('1.' + '1'.repeat(200000) + 'x'), null);
  assert.ok(performance.now() - started < 1000, 'no backtracking over the run');
});

test('assetUrl', () => {
  assert.equal(assetUrl('abc123'), '/api/assets/abc123');
  assert.equal(assetUrl('../x'), '/api/assets/..%2Fx');
});
