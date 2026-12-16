// Remove the throwaway config, data and jobs directory made by
// playwright.config.mjs. Set PEELPRINT_E2E_KEEP=1 to keep it for a look at
// what the fake printer received.
import { rmSync } from 'node:fs';

export default async function teardown() {
  const work = process.env.PEELPRINT_E2E_WORK;
  if (!work) return;
  if (process.env.PEELPRINT_E2E_KEEP) {
    console.log(`e2e: kept ${work}`);
    return;
  }
  rmSync(work, { recursive: true, force: true });
}
