// Only the DOM-free part of assets.js; rasterisation is checked in a browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { looksLikeSvg, assetUrl } from '../peelprint/static/js/assets.js';

test('looksLikeSvg', () => {
  assert.equal(looksLikeSvg('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), true);
  assert.equal(looksLikeSvg('﻿<?xml version="1.0"?>\n<!-- made by x -->\n<svg>'), true);
  assert.equal(looksLikeSvg('<?xml version="1.0"?><!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x.dtd">\n<SVG width="1">'), true);
  assert.equal(looksLikeSvg('<!DOCTYPE svg [ <!ENTITY a "b"> ]><svg>'), true);
  assert.equal(looksLikeSvg('<html><body><svg></svg></body></html>'), false);
  assert.equal(looksLikeSvg('\x89PNG\r\n\x1a\n'), false);
  assert.equal(looksLikeSvg('<svgfoo>'), false);
  assert.equal(looksLikeSvg(''), false);
});

test('assetUrl', () => {
  assert.equal(assetUrl('abc123'), '/api/assets/abc123');
  assert.equal(assetUrl('../x'), '/api/assets/..%2Fx');
});
