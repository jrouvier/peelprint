// Playwright configuration for PeelPrint's optional end-to-end and renderer
// golden tests (DESIGN.md §9, §10). Chromium only.
//
// It starts two processes for the run and stops them afterwards:
//   - the fake IPP printer (tests/fakeipp.py), saving every document it
//     receives to a throwaway directory
//   - the real PeelPrint server, with a throwaway config file and data dir
// on free ports (by default the first free ones in 8820-8829; set
// PEELPRINT_E2E_PORTS=lo-hi to use another range).
//
// The Python interpreter is $PEELPRINT_PYTHON, else ../.venv/bin/python when
// it exists, else python3. It needs PeelPrint installed (pip install -e .).
//
// The config file is also loaded by every worker process. The main process
// picks the ports and directories once and passes them on in the
// environment, which the workers inherit.

import { defineConfig } from '@playwright/test';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..');

function portFree(port) {
  return new Promise((done) => {
    const srv = createServer();
    srv.once('error', () => done(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => done(true)));
  });
}

async function freePorts(count) {
  const [lo, hi] = (process.env.PEELPRINT_E2E_PORTS ?? '8820-8829').split('-').map(Number);
  const found = [];
  for (let p = lo; p <= hi && found.length < count; p++) {
    if (await portFree(p)) found.push(p);
  }
  if (found.length < count) throw new Error(`e2e: need ${count} free ports in ${lo}-${hi}`);
  return found;
}

if (!process.env.PEELPRINT_E2E_BASE_URL) {
  const [appPort, ippPort, firstRunPort] = await freePorts(3);
  const work = mkdtempSync(join(process.env.PEELPRINT_E2E_TMP ?? tmpdir(), 'peelprint-e2e-'));
  const dataDir = join(work, 'data');
  const jobsDir = join(work, 'jobs');
  mkdirSync(dataDir);
  mkdirSync(jobsDir);
  // An explicit config file, so the server never picks up a real one from
  // /etc/peelprint or the user's data directory. The fake DYMO is configured
  // here, as a real install would be; the first-run test starts a second
  // server of its own with no printers (lib/firstrun.mjs).
  const configFile = join(work, 'config.toml');
  writeFileSync(configFile, [
    `listen = "127.0.0.1:${appPort}"`,
    `data_dir = "${dataDir}"`,
    '',
    '[[printer]]',
    'id = "dymo"',
    'name = "DYMO LabelWriter 450 Turbo"',
    `uri = "ipp://127.0.0.1:${ippPort}/printers/DYMO_LW450T"`,
    'feed_rotation = 270',
    '',
    // A tape label maker, for labels on a continuous roll (DESIGN.md D14).
    '[[printer]]',
    'id = "tape"',
    'name = "Tape label maker"',
    `uri = "ipp://127.0.0.1:${ippPort}/printers/TAPE"`,
    'feed_rotation = 90',
    '',
  ].join('\n'));
  Object.assign(process.env, {
    PEELPRINT_E2E_BASE_URL: `http://127.0.0.1:${appPort}`,
    PEELPRINT_E2E_APP_PORT: String(appPort),
    PEELPRINT_E2E_IPP_PORT: String(ippPort),
    PEELPRINT_E2E_FIRSTRUN_PORT: String(firstRunPort),
    PEELPRINT_E2E_WORK: work,
    PEELPRINT_E2E_DATA: dataDir,
    PEELPRINT_E2E_JOBS: jobsDir,
    PEELPRINT_E2E_CONFIG: configFile,
  });
}

const env = process.env;
const python = env.PEELPRINT_PYTHON
  ?? (existsSync(join(repo, '.venv/bin/python')) ? join(repo, '.venv/bin/python') : 'python3');
// A job stays "processing" this long at the fake printer, which leaves time
// to cancel it.
const JOB_SECONDS = 4;

export default defineConfig({
  testDir: './tests',
  outputDir: './test-results',
  // One server and one fake printer are shared, so tests run one at a time.
  workers: 1,
  fullyParallel: false,
  forbidOnly: Boolean(env.CI),
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: env.CI ? [['list'], ['github']] : [['list']],
  globalTeardown: './lib/teardown.mjs',
  use: {
    baseURL: env.PEELPRINT_E2E_BASE_URL,
    browserName: 'chromium',
    viewport: { width: 1440, height: 900 },
    colorScheme: 'light',
    locale: 'en-GB',
    timezoneId: 'UTC',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'golden', testMatch: /golden\.spec\.mjs$/ },
    { name: 'smoke', testMatch: /smoke\.spec\.mjs$/ },
    { name: 'screenshots', testMatch: /screenshots\.spec\.mjs$/ },
  ],
  webServer: [
    {
      name: 'fake IPP printer',
      command: `"${python}" -m tests.fakeipp --host 127.0.0.1 --port ${env.PEELPRINT_E2E_IPP_PORT} --save-dir "${env.PEELPRINT_E2E_JOBS}" --job-seconds ${JOB_SECONDS}`,
      cwd: repo,
      port: Number(env.PEELPRINT_E2E_IPP_PORT),
      reuseExistingServer: false,
      timeout: 30_000,
      gracefulShutdown: { signal: 'SIGTERM', timeout: 3000 },
      stdout: 'ignore',
      stderr: 'pipe',
    },
    {
      name: 'PeelPrint',
      command: `"${python}" -m peelprint serve --config "${env.PEELPRINT_E2E_CONFIG}"`,
      cwd: repo,
      url: `${env.PEELPRINT_E2E_BASE_URL}/healthz`,
      reuseExistingServer: false,
      timeout: 30_000,
      gracefulShutdown: { signal: 'SIGTERM', timeout: 3000 },
      stdout: 'ignore',
      // The server logs every request; show that only when asked.
      stderr: env.PEELPRINT_E2E_VERBOSE ? 'pipe' : 'ignore',
    },
  ],
});

export { JOB_SECONDS };
