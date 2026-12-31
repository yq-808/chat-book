/**
 * Browser integration tests.
 *
 * A separate runner from `pnpm test` on purpose: everything else here runs under
 * `node:test` with no browser, and the spec files are named `*.spec.ts` precisely
 * so the `src/**\/*.test.ts` glob never picks them up.
 *
 * `webServer` boots the real `src/server/` over a seeded fixture store (see
 * `src/test/e2e/harness.ts`). No network, no credentials, no `data/`.
 *
 * The default project is a PHONE, not a desktop. This app is opened one-handed
 * in a pub, so the phone is the case that has to work and the laptop is the
 * afterthought — the reverse of the usual default, and the reason `desktop` is
 * the second project rather than the first.
 */

import { defineConfig, devices } from "@playwright/test";

// Not 4321 (`pnpm dev:api`): the suite boots its own server and refuses to reuse
// one, so a collision fails the run rather than quietly testing someone else's
// notebook.
const PORT = Number(process.env.E2E_PORT ?? 4488);

export default defineConfig({
  testDir: "./src/test/e2e",
  testMatch: /.*\.spec\.ts/,
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: process.env.CI ? "list" : [["list"], ["html", { open: "never" }]],

  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    // Default to blocking Service Worker network interception in specs that use
    // frame-level `page.route()` (especially on Playwright WebKit, where an
    // active SW controller bypasses `page.route()`). Real `/sw.js` registration
    // and offline `page.reload()` run under `serviceWorkers: "allow"` in
    // `offline.spec.ts`.
    serviceWorkers: "block",
    // Pinned, because the pages render dates through `toLocaleDateString` and
    // the local UTC offset: without these, the expected strings are the
    // developer's machine rather than the app.
    locale: "en-US",
    timezoneId: "UTC",
    trace: "retain-on-failure",
  },

  projects: [
    { name: "phone", use: { ...devices["iPhone 14"] } },
    { name: "desktop", use: { ...devices["Desktop Chrome"] } },
  ],

  webServer: {
    command: "node --import tsx/esm src/test/e2e/serve.ts",
    url: `http://127.0.0.1:${PORT}/api/pick`,
    reuseExistingServer: false,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
    env: { E2E_PORT: String(PORT) },
  },
});
