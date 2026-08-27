/**
 * Boots the REAL server over a seeded fixture store.
 *
 * Playwright's `webServer` runs this. Nothing here is a test double: it calls
 * `startServer` from `src/server/` exactly as `pnpm dev:api` does, and the only
 * difference is `DATA_DIR` — the storage root, which the seed points at a
 * throwaway directory so the paths that WRITE (a star, a used mark) cannot touch
 * the real notebook.
 */

import { access } from "node:fs/promises";
import { startServer } from "../../server/index.js";
import { DIST_DIR, seedTempStore } from "./harness.js";

const PORT = Number(process.env.E2E_PORT ?? 4488);

const root = await seedTempStore();

try {
  await access(DIST_DIR);
} catch {
  console.error(
    `[e2e] no client build at ${DIST_DIR} — run \`pnpm build\` first ` +
      "(the e2e script does this for you)."
  );
  process.exit(1);
}

console.error(`[e2e] store seeded at ${root}`);
await startServer({ port: PORT });
