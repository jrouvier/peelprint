// A blank page on the PeelPrint origin for driving the real frontend modules
// (render.js, fonts.js, bitmap.js) without the editor around them.
//
// The page itself is served by the test (page.route), with the
// Content-Security-Policy header copied from the real server's response, so
// the modules it imports from the server run under the same policy as the
// app. Images for image objects are built from pixel arithmetic, so they are
// identical on every machine.

export const HARNESS_PATH = '/__e2e__/harness.html';

export async function openHarness(page, request) {
  const res = await request.get('/');
  const csp = res.headers()['content-security-policy'];
  if (!csp) throw new Error('the server sent no Content-Security-Policy header');
  await page.route(`**${HARNESS_PATH}`, (route) => route.fulfill({
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': csp },
    body: '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>PeelPrint e2e harness</title></head><body></body></html>',
  }));
  await page.goto(HARNESS_PATH);
  const fonts = await page.evaluate(async () => {
    const { ensureFonts } = await import('/js/fonts.js');
    const r = await ensureFonts();
    return { loaded: r.loaded.length, failed: r.failed.map((f) => `${f.family} ${f.weight}${f.italic ? ' italic' : ''}: ${f.error}`) };
  });
  if (fonts.failed.length) throw new Error(`fonts failed to load: ${fonts.failed.join('; ')}`);
  await page.evaluate(async () => {
    const make = (w, h, pixel) => {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const [v, a] = pixel(x, y);
          const p = (y * w + x) * 4;
          data[p] = v;
          data[p + 1] = v;
          data[p + 2] = v;
          data[p + 3] = a;
        }
      }
      return createImageBitmap(new ImageData(data, w, h), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
    };
    // 300 x 150: left half a vertical ramp above a horizontal one, right half
    // a radial falloff with a solid black square and a white bar in it.
    const gradient = await make(300, 150, (x, y) => {
      if (x >= 200 && x < 230 && y >= 20 && y < 50) return [0, 255];
      if (x >= 160 && x < 290 && y >= 120 && y < 128) return [255, 255];
      if (x < 150) {
        if (y < 75) return [Math.round((x * 255) / 149), 255];
        return [Math.round(((y - 75) * 255) / 74), 255];
      }
      const dx = x - 225;
      const dy = y - 75;
      const d = Math.min(1, Math.sqrt(dx * dx + dy * dy) / 80);
      return [Math.round(40 + 215 * d), 255];
    });
    // 120 x 80: an arrow pointing up, with a notch on its right edge, on a
    // transparent ground. Its "up" and "right" are both visible.
    const logo = await make(120, 80, (x, y) => {
      const head = y < 36 && Math.abs(x - 60) <= ((y + 1) * 56) / 36;
      const shaft = y >= 36 && y < 78 && x >= 40 && x < 80 && !(x >= 70 && y >= 50 && y < 60);
      return head || shaft ? [0, 255] : [255, 0];
    });
    window.__e2eImages = new Map([['e2e-gradient', gradient], ['e2e-logo', logo]]);
  });
  return fonts;
}

/**
 * Render one fixture in the page exactly as printing does: renderDetailed()
 * at the fixture's dpi, then the turn into page orientation by `feed`.
 * Returns { pbm: Buffer, width, height, warnings, objects }.
 */
export async function renderInPage(page, fx, now) {
  const r = await page.evaluate(async ({ template, vars, dpi, n, feed, now: t }) => {
    const { renderDetailed } = await import('/js/render.js');
    const { prepareUpload, toPBM, bytesToBase64 } = await import('/js/bitmap.js');
    const res = renderDetailed(template, vars, { dpi, n, now: new Date(t), images: window.__e2eImages, imageData: false });
    const { bitmap } = prepareUpload(res.bitmap, { feedRotation: feed, encoding: '1bit' });
    return {
      pbm: bytesToBase64(toPBM(bitmap)),
      width: bitmap.width,
      height: bitmap.height,
      warnings: res.warnings.map((w) => ({ code: w.code, objectId: w.objectId, message: w.message })),
      objects: res.objects.map((o) => ({ id: o.id, type: o.type, fontSizePt: o.fontSizePt, moduleWidthPx: o.moduleWidthPx, verified: o.verified })),
    };
  }, { template: fx.template, vars: fx.vars ?? {}, dpi: fx.dpi, n: fx.n ?? 1, feed: fx.feed ?? 0, now });
  return { ...r, pbm: Buffer.from(r.pbm, 'base64') };
}
