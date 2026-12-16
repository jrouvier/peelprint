// The `test` every spec uses: Playwright's, with a page that fails the test on
// any console error, uncaught exception or Content-Security-Policy violation.
//
// CSP violations are caught twice: by a `securitypolicyviolation` listener
// installed before any page script runs (reported through an exposed binding,
// so it survives reloads), and by Chromium's own console message.
//
// A test that provokes an error on purpose lists it:
//     consoleGuard.allow(/status of 400/);

import { test as base, expect } from '@playwright/test';

export const test = base.extend({
  consoleGuard: [async ({}, use) => {
    const guard = {
      errors: [],
      csp: [],
      allowed: [],
      allow(re) { this.allowed.push(re); },
    };
    await use(guard);
  }, { scope: 'test' }],

  page: async ({ page, consoleGuard }, use, testInfo) => {
    await page.exposeBinding('__e2eCspViolation', (_source, v) => consoleGuard.csp.push(v));
    await page.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', (e) => {
        window.__e2eCspViolation({
          directive: e.violatedDirective, blocked: e.blockedURI, source: e.sourceFile, line: e.lineNumber,
        });
      });
    });
    page.on('console', (msg) => {
      if (msg.type() !== 'error') return;
      const loc = msg.location();
      consoleGuard.errors.push(`console.error: ${msg.text()}${loc?.url ? ` (${loc.url}:${loc.lineNumber})` : ''}`);
    });
    page.on('pageerror', (err) => consoleGuard.errors.push(`uncaught: ${err.stack || err.message}`));

    await use(page);

    const errors = consoleGuard.errors.filter((e) => !consoleGuard.allowed.some((re) => re.test(e)));
    const csp = consoleGuard.csp.map((v) => JSON.stringify(v));
    if (errors.length || csp.length) {
      await testInfo.attach('console-and-csp', { body: [...errors, ...csp].join('\n'), contentType: 'text/plain' });
    }
    expect(csp, 'Content-Security-Policy violations').toEqual([]);
    expect(errors, 'console errors and uncaught exceptions').toEqual([]);
  },
});

export { expect };
