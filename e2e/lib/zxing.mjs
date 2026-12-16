// Barcode decoding with zxing-wasm, in the Node test process. The WebAssembly
// binary is read from node_modules, so nothing is fetched from a CDN (which
// is zxing-wasm's default), and the page's CSP is not involved.

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { prepareZXingModule, readBarcodes } from 'zxing-wasm/reader';
import { toRGBA } from './pbm.mjs';

const require = createRequire(import.meta.url);
let ready = null;

function init() {
  if (!ready) {
    const wasm = readFileSync(require.resolve('zxing-wasm/reader/zxing_reader.wasm'));
    ready = prepareZXingModule({
      overrides: { wasmBinary: wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength) },
      fireImmediately: true,
    });
  }
  return ready;
}

/**
 * Every barcode zxing finds in a 1-bit bitmap: [{ format, text }]. `formats`
 * limits the search (zxing names, e.g. "UPCA"); without it a UPC-A is
 * reported as the equivalent EAN-13.
 * A white border is added so symbols at the edge still have a quiet zone.
 */
export async function decodeAll(bitmap, formats = []) {
  await init();
  const results = await readBarcodes(toRGBA(bitmap, 16), {
    formats,
    tryHarder: true,
    tryRotate: true,
    tryInvert: false,
    tryDownscale: true,
    maxNumberOfSymbols: 16,
  });
  return results.filter((r) => r.isValid).map((r) => ({ format: r.format, text: r.text }));
}
