// A second, short-lived PeelPrint server with no printers, for the first-run
// test. (The shared server has the fake DYMO in its config.toml, and the API
// only adds printers while none is configured: allow_ui_printers.)

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export async function startFirstRunServer() {
  const port = Number(process.env.PEELPRINT_E2E_FIRSTRUN_PORT);
  const work = mkdtempSync(join(process.env.PEELPRINT_E2E_WORK, 'firstrun-'));
  mkdirSync(join(work, 'data'));
  const config = join(work, 'config.toml');
  writeFileSync(config, `listen = "127.0.0.1:${port}"\ndata_dir = "${join(work, 'data')}"\n`);
  const python = process.env.PEELPRINT_PYTHON
    ?? (existsSync(join(repo, '.venv/bin/python')) ? join(repo, '.venv/bin/python') : 'python3');
  const proc = spawn(python, ['-m', 'peelprint', 'serve', '--config', config], { cwd: repo, stdio: 'ignore' });
  const baseURL = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    try {
      if ((await fetch(`${baseURL}/healthz`)).ok) break;
    } catch { /* not up yet */ }
    if (i > 100 || proc.exitCode !== null) {
      proc.kill();
      throw new Error('the first-run server did not start');
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    baseURL,
    async stop() {
      proc.kill('SIGTERM');
      await new Promise((r) => (proc.exitCode !== null ? r() : proc.once('exit', r)));
      rmSync(work, { recursive: true, force: true });
    },
  };
}
