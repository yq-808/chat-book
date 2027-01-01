/**
 * Shared Playwright E2E route isolation & deterministic startup helpers.
 *
 * All Playwright workers share one local E2E server (`DATA_DIR`), and every
 * page load records per-user `shown` history via `POST /api/feedback/sync`
 * (`kind: "shown"`). Intercepting `/api/catalog`, `/api/feedback/sync`, and
 * `/api/marks` prevents parallel workers from polluting the shared server store
 * (`marks/index.json` and `marks/shown/<userKey>.json`) and prevents the 250ms
 * cold-start fallback grace timer from firing on loaded workers before the live
 * fixture catalog responds.
 */

import type { Page } from "@playwright/test";

export interface SyncedEvent {
  clientEventId?: string;
  ref?: string;
  kind?: string;
  at?: string;
}

export interface IsolateTestStateOptions {
  /** Override `coldStartGraceMs` via `window.__CHATBOOK_STORE_CONFIG__` (default `5000`; pass `null` to skip). */
  coldStartGraceMs?: number | null;
  /** Optional fast implicit quick-skip threshold override (ms) for deterministic E2E tests. */
  quickSkipMaxMs?: number;
  /** Optional fast implicit engage dwell threshold override (ms) for deterministic E2E tests. */
  engageMinMs?: number;
  /** Optional fast implicit engage-with-audio dwell threshold override (ms) for deterministic E2E tests. */
  engageWithAudioMinMs?: number;
  /** Cap catalog cards returned by `/api/catalog`. */
  maxCards?: number;
  /** Server-side `shown` map returned by `/api/catalog` (default `{}`). */
  initialShown?: Record<string, string>;
  /** Opaque `userKey` returned by `/api/catalog` (default isolated test key). */
  userKey?: string;
  /** Optional predicate to simulate offline aborts. */
  isOffline?: () => boolean;
}

export async function isolateTestState(
  page: Page,
  opts: IsolateTestStateOptions = {}
): Promise<{
  syncedEvents: SyncedEvent[];
  syncedBatches: Array<{ events: SyncedEvent[] }>;
  setSimulatedOffline: (offline: boolean) => void;
}> {
  const syncedEvents: SyncedEvent[] = [];
  const syncedBatches: Array<{ events: SyncedEvent[] }> = [];
  let simulatedOffline = false;
  const isOffline = () => simulatedOffline || Boolean(opts.isOffline?.());
  const userKey = opts.userKey ?? "e2e000000000000000000001";
  const initialShown = opts.initialShown ?? {};

  const storeCfg: Record<string, number> = {};
  if (opts.coldStartGraceMs !== null) {
    storeCfg.coldStartGraceMs = opts.coldStartGraceMs ?? 5_000;
  }
  if (typeof opts.quickSkipMaxMs === "number") {
    storeCfg.quickSkipMaxMs = opts.quickSkipMaxMs;
  }
  if (typeof opts.engageMinMs === "number") {
    storeCfg.engageMinMs = opts.engageMinMs;
  }
  if (typeof opts.engageWithAudioMinMs === "number") {
    storeCfg.engageWithAudioMinMs = opts.engageWithAudioMinMs;
  }

  if (Object.keys(storeCfg).length > 0) {
    await page.addInitScript((overrides: Record<string, number>) => {
      const g = globalThis as unknown as {
        __CHATBOOK_STORE_CONFIG__?: Record<string, number>;
      };
      g.__CHATBOOK_STORE_CONFIG__ = {
        ...overrides,
        ...(g.__CHATBOOK_STORE_CONFIG__ ?? {}),
      };
    }, storeCfg);
  }

  await page.route("**/api/catalog", async (route) => {
    if (isOffline()) {
      await route.abort("internetdisconnected");
      return;
    }
    try {
      const response = await route.fetch();
      const json = (await response.json()) as {
        cards: Array<Record<string, unknown>>;
        generatedAt: string;
      };
      const cleanCards = json.cards.map((card) => ({
        ...card,
        liked: false,
        disliked: false,
        likedAt: undefined,
      }));
      const selected =
        typeof opts.maxCards === "number"
          ? cleanCards.slice(0, opts.maxCards)
          : cleanCards;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          cards: selected,
          marks: { liked: {}, disliked: {}, feedback: [] },
          shown: initialShown,
          userKey,
          generatedAt: json.generatedAt,
        }),
      });
    } catch {
      // Page navigated away or closed while background catalog request was in flight.
    }
  });

  await page.route("**/api/feedback/sync", async (route) => {
    if (isOffline()) {
      await route.abort("internetdisconnected");
      return;
    }
    try {
      const body = (route.request().postDataJSON() ?? { events: [] }) as {
        events?: SyncedEvent[];
      };
      const events = Array.isArray(body.events) ? body.events : [];
      syncedEvents.push(...events);
      syncedBatches.push({ events });
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ok: true,
          applied: events.length,
          marks: { liked: {}, disliked: {}, feedback: [] },
          shown: initialShown,
          userKey,
        }),
      });
    } catch {
      // Page closed during keepalive/pagehide flush.
    }
  });

  await page.route("**/api/marks", async (route) => {
    if (isOffline()) {
      await route.abort("internetdisconnected");
      return;
    }
    try {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ok: true,
          marks: { liked: {}, disliked: {}, feedback: [] },
        }),
      });
    } catch {
      // Ignore closed page teardown.
    }
  });

  return {
    syncedEvents,
    syncedBatches,
    setSimulatedOffline(offline: boolean) {
      simulatedOffline = offline;
    },
  };
}
