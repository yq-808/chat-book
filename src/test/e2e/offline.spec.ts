/**
 * v2 Silent Offline & Poor-Network usability, Service Worker fast-timeout
 * app-shell reload (`chat-book-shell-v3`), 0ms bundled English starter deck,
 * captive-portal / lie-fi unified auto-reconnect, tactile drag underlay reveal,
 * implicit visible-dwell + live room-audio engagement steering, background User
 * Style Persona, and legacy CJK card migration specs.
 *
 * Strategy:
 * - Production `/sw.js` remains 100% active for real browsers.
 * - Tests 1, 2, 3 & 5 run on BOTH `[phone]` (WebKit iPhone 14) and `[desktop]`
 *   (Chromium) under `playwright.config.ts`'s default `serviceWorkers: "block"`,
 *   verifying `/sw.js` + `/` cache-control headers, silent offline Data Layer
 *   usability (zero `.err`, zero `.pick-count`, zero `.persona-bar`, zero
 *   `.mic-hint`, zero `<button>`, `0px` overflow), legacy CJK `ai:*` card
 *   purging on load, persona/disliked/cooldown forwarding to
 *   `/api/listen/suggest`, cold-start & mid-session lie-fi / captive-portal
 *   resilience, tactile next-sheet underlay reveal during drag, and unified
 *   background auto-reconnect sync.
 * - Test 4 runs with `serviceWorkers: "allow"` on Chromium to test real
 *   Service Worker registration (`chat-book-shell-v3`), controller takeover,
 *   `1.2s` fast-timeout cached shell on hanging navigation, captive-portal HTML
 *   cache-poisoning immunity, and real offline `page.reload()` under
 *   `context.setOffline(true)`.
 */

import { expect, test, type Page } from "@playwright/test";
import { isolateTestState, type SyncedEvent } from "./helpers.js";

interface Measurable {
  scrollWidth: number;
  clientWidth: number;
  scrollHeight: number;
  clientHeight: number;
}

interface SwContainer {
  ready?: Promise<unknown>;
  controller?: unknown | null;
  addEventListener?: (type: string, fn: () => void, opts?: { once?: boolean }) => void;
}

interface FakeMicApi {
  setSpeech: (speaking: boolean) => void;
}

interface FakeMicOptions {
  initialSpeech?: boolean;
  denied?: boolean;
}

interface SuggestBody {
  tone?: string | null;
  recentOpeners?: string[];
  dislikedOpeners?: string[];
  cooldownOpeners?: string[];
  userPersona?: {
    summary?: string;
    preferredDepths?: string[];
    preferredThemes?: string[];
    avoidedThemes?: string[];
    styleTags?: string[];
    avoidedStyles?: string[];
  };
}

interface StoredState {
  catalog?: Array<{ ref: string; topic: { opener: string } }>;
  aiBank?: Array<{ ref: string; topic: { opener: string } }>;
  ambientCues?: Array<{ heard: string; at: string }>;
  feedback?: Record<string, { ref: string; kind: "like" | "dislike"; opener?: string }>;
  likedCooldowns?: Record<string, { ref: string; opener?: string }>;
  persona?: {
    totalLikes?: number;
    totalDislikes?: number;
    summary?: string | null;
  };
  pendingSync?: Array<{ ref: string; kind: string }>;
}

declare const document: { documentElement: Measurable };
declare const window: {
  dispatchEvent: (event: unknown) => boolean;
};
declare const navigator: {
  serviceWorker?: SwContainer;
};
declare const Event: new (
  type: string,
  init?: { bubbles?: boolean; cancelable?: boolean }
) => object;

const overflow = (page: Page): Promise<{ x: number; y: number }> =>
  page.evaluate(() => ({
    x: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    y: document.documentElement.scrollHeight - document.documentElement.clientHeight,
  }));

async function readStoredState(page: Page): Promise<StoredState | null> {
  return page.evaluate(() => {
    const raw = (
      globalThis as unknown as {
        localStorage?: { getItem(k: string): string | null };
      }
    ).localStorage?.getItem("chatbook:v2:state");
    return raw ? (JSON.parse(raw) as StoredState) : null;
  });
}

function trackErrors(page: Page): {
  assertClean: () => void;
} {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    const text = msg.text();
    if (
      /Failed to load resource|ERR_INTERNET_DISCONNECTED|ERR_TIMED_OUT|Load failed|cancelled|network connection was lost|503/i.test(
        text
      )
    ) {
      return;
    }
    consoleErrors.push(text);
  });
  return {
    assertClean: () => {
      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    },
  };
}

async function isolateServerMarks(
  page: Page,
  opts?: {
    isOffline?: () => boolean;
    quickSkipMaxMs?: number;
    engageMinMs?: number;
    engageWithAudioMinMs?: number;
  }
): Promise<{
  syncedBatches: Array<{ events: SyncedEvent[] }>;
  setSimulatedOffline: (offline: boolean) => void;
}> {
  const { syncedBatches, setSimulatedOffline } = await isolateTestState(page, {
    isOffline: opts?.isOffline,
    quickSkipMaxMs: opts?.quickSkipMaxMs,
    engageMinMs: opts?.engageMinMs,
    engageWithAudioMinMs: opts?.engageWithAudioMinMs,
  });
  return { syncedBatches, setSimulatedOffline };
}

async function waitForServiceWorkerControl(page: Page): Promise<boolean> {
  return page.evaluate(async () => {
    const sw = navigator.serviceWorker;
    if (!sw || !sw.ready) return false;
    await Promise.race([
      (async () => {
        await sw.ready;
        if (!sw.controller && sw.addEventListener) {
          await new Promise<void>((resolve) => {
            const done = () => resolve();
            sw.addEventListener!("controllerchange", done, { once: true });
            setTimeout(done, 2_000);
          });
        }
      })(),
      new Promise<void>((resolve) => setTimeout(resolve, 4_500)),
    ]);
    return Boolean(sw.controller);
  });
}

async function installFakeMic(
  page: Page,
  opts: FakeMicOptions = {}
): Promise<void> {
  await page.addInitScript((cfg: FakeMicOptions) => {
    interface BlobCtor {
      new (parts: unknown[], init?: { type?: string }): unknown;
    }
    interface Host {
      __CHATBOOK_LISTEN_CONFIG__?: Record<string, unknown>;
      __CHATBOOK_FAKE_MIC__?: FakeMicApi;
      Blob: BlobCtor;
      MediaRecorder?: unknown;
      AudioContext?: unknown;
      webkitAudioContext?: unknown;
      navigator: {
        mediaDevices?: { getUserMedia: () => Promise<unknown> };
        permissions?: { query: () => Promise<unknown> };
      };
    }

    const g = globalThis as unknown as Host;
    g.__CHATBOOK_LISTEN_CONFIG__ = {
      windowMs: 280,
      minRecordMs: 40,
      backoffBaseMs: 120,
      backoffMaxMs: 600,
      vadSampleMs: 25,
      minActiveFrames: 2,
    };

    let speaking = cfg.initialSpeech ?? false;
    const denied = cfg.denied ?? false;
    g.__CHATBOOK_FAKE_MIC__ = {
      setSpeech: (next: boolean) => {
        speaking = next;
      },
    };

    class FakeTrack {
      readyState = "live";
      stop(): void {
        this.readyState = "ended";
      }
      addEventListener(): void {}
      removeEventListener(): void {}
    }

    class FakeStream {
      private tracks = [new FakeTrack()];
      getTracks(): FakeTrack[] {
        return this.tracks;
      }
      getAudioTracks(): FakeTrack[] {
        return this.tracks;
      }
    }

    class FakeMediaRecorder {
      static isTypeSupported(mime: string): boolean {
        return mime === "audio/webm" || mime === "audio/mp4";
      }
      state: "inactive" | "recording" = "inactive";
      mimeType = "audio/webm";
      ondataavailable: ((ev: { data: unknown }) => void) | null = null;
      onstop: (() => void) | null = null;
      onerror: (() => void) | null = null;

      start(): void {
        this.state = "recording";
      }
      stop(): void {
        if (this.state === "inactive") return;
        this.state = "inactive";
        const bytes = Uint8Array.from({ length: 256 }, (_, i) => (i * 11 + 5) % 256);
        const blob = new g.Blob([bytes], { type: this.mimeType });
        setTimeout(() => {
          this.ondataavailable?.({ data: blob });
          this.onstop?.();
        }, 5);
      }
    }

    class FakeAudioContext {
      state = "running";
      resume(): Promise<void> {
        return Promise.resolve();
      }
      close(): Promise<void> {
        this.state = "closed";
        return Promise.resolve();
      }
      createMediaStreamSource() {
        return { connect() {}, disconnect() {} };
      }
      createAnalyser() {
        return {
          fftSize: 1024,
          disconnect() {},
          getByteTimeDomainData(arr: Uint8Array) {
            if (!speaking) {
              arr.fill(128);
              return;
            }
            for (let i = 0; i < arr.length; i += 1) {
              arr[i] = i % 2 === 0 ? 205 : 50;
            }
          },
        };
      }
    }

    g.MediaRecorder = FakeMediaRecorder;
    g.AudioContext = FakeAudioContext;
    g.webkitAudioContext = FakeAudioContext;

    const md = {
      getUserMedia: () => {
        if (denied) {
          const err = new Error("NotAllowedError");
          err.name = "NotAllowedError";
          return Promise.reject(err);
        }
        return Promise.resolve(new FakeStream());
      },
    };
    const perms = {
      query: () =>
        Promise.resolve({
          state: denied ? "denied" : "granted",
          onchange: null,
          addEventListener() {},
          removeEventListener() {},
        }),
    };
    try {
      Object.defineProperty(g.navigator, "mediaDevices", { configurable: true, value: md });
    } catch {
      g.navigator.mediaDevices = md;
    }
    try {
      Object.defineProperty(g.navigator, "permissions", { configurable: true, value: perms });
    } catch {
      g.navigator.permissions = perms;
    }
  }, opts);
}

test("1. serves /sw.js & / with no-cache headers, runs offline Data Layer 100% silently (0 buttons/stamps/banners/hints, 0px overflow), and flushes pendingSync on reconnect", async ({
  page,
  context,
}) => {
  const errors = trackErrors(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const { syncedBatches, setSimulatedOffline } = await isolateServerMarks(page, {
    quickSkipMaxMs: 650,
    engageMinMs: 1_500,
    engageWithAudioMinMs: 950,
  });

  const swRes = await page.request.get("/sw.js");
  expect(swRes.status()).toBe(200);
  expect(swRes.headers()["content-type"]).toContain("javascript");
  expect(swRes.headers()["cache-control"]).toBe("no-cache");
  expect(swRes.headers()["service-worker-allowed"]).toBe("/");

  const rootRes = await page.request.get("/");
  expect(rootRes.status()).toBe(200);
  expect(rootRes.headers()["cache-control"]).toBe("no-cache");

  await installFakeMic(page, { denied: true });
  await page.route("**/api/listen/status", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        configured: true,
        models: ["gemini-3.5-flash-lite"],
        maxAudioBytes: 6_291_456,
      }),
    })
  );

  const catalogReady = page.waitForResponse(
    (res) => res.url().includes("/api/catalog") && res.status() === 200
  );
  await page.goto("/");
  await catalogReady;
  await expect(page.locator(".topic .opener")).toContainText("FIXTURE");
  const initialMountedAt = Date.now();
  await expect(page.locator(".mic-hint")).toHaveCount(0);

  setSimulatedOffline(true);
  await context.setOffline(true);
  await page.evaluate(() => {
    window.dispatchEvent(new Event("offline"));
  });
  const batchesBeforeOffline = syncedBatches.length;

  for (const sel of [
    "button",
    "a",
    ".err",
    ".pick-count",
    ".swipe-hint",
    ".swipe-stamp",
    ".persona-bar",
    ".mic-hint",
    ".topic .from",
  ]) {
    await expect(page.locator(sel)).toHaveCount(0);
  }
  const preOver = await overflow(page);
  expect(preOver.x).toBe(0);
  expect(preOver.y).toBe(0);

  try {
    // Offline forward/back navigation keeps the sheet intact (settle inside neutral window [650, 1500) first)
    const firstOffline = await page.locator(".topic .opener").innerText();
    const elapsedOnInitial = Date.now() - initialMountedAt;
    if (elapsedOnInitial < 850) {
      await page.waitForTimeout(850 - elapsedOnInitial);
    }
    await page.keyboard.press("ArrowDown");
    await expect(page.locator(".topic .opener")).not.toHaveText(firstOffline);
    await page.keyboard.press("ArrowUp");
    await expect(page.locator(".topic .opener")).toHaveText(firstOffline);
    await page.keyboard.press("ArrowDown");
    await expect(page.locator(".topic .opener")).not.toHaveText(firstOffline);

    // Offline implicit quick-skip (< 650ms) advances away from the skipped card and queues pendingSync
    const dislikedOpener = (await page.locator(".topic .opener").innerText()).trim();
    await page.keyboard.press("ArrowDown");
    await expect(page.locator(".topic .opener")).not.toHaveText(dislikedOpener);

    for (let i = 0; i < 3; i += 1) {
      const current = (await page.locator(".topic .opener").innerText()).trim();
      expect(current).not.toBe(dislikedOpener);
      await page.waitForTimeout(820);
      await page.keyboard.press("ArrowDown");
      await expect(page.locator(".topic .opener")).not.toHaveText(current);
    }
    expect((await page.locator(".topic .opener").innerText()).trim()).not.toBe(dislikedOpener);

    // Offline sustained dwell (>= 1500ms) + shift-up records like + cooldown + persona with zero visible persona bar
    const likedOpener = (await page.locator(".topic .opener").innerText()).trim();
    await page.waitForTimeout(1_620);
    await page.keyboard.press("ArrowDown");
    await expect(page.locator(".topic .opener")).not.toHaveText(likedOpener);
    await expect(page.locator(".persona-bar")).toHaveCount(0);

    await expect
      .poll(async () => Boolean((await readStoredState(page))?.persona?.summary))
      .toBe(true);
    const storedOffline = await readStoredState(page);
    expect((storedOffline?.pendingSync ?? []).length).toBeGreaterThanOrEqual(2);
    expect(
      Object.values(storedOffline?.likedCooldowns ?? {}).some((c) => c.opener === likedOpener)
    ).toBe(true);

    // Walk back offline to verify zero status pill, zero stamps, and zero overflow
    await page.keyboard.press("ArrowUp");
    await expect(page.locator(".topic .opener")).toHaveText(likedOpener);
    await expect(page.locator(".topic .status-pill")).toHaveCount(0);
    await expect(page.locator(".swipe-stamp")).toHaveCount(0);

    const over = await overflow(page);
    expect(over.x).toBe(0);
    expect(over.y).toBe(0);
  } finally {
    setSimulatedOffline(false);
    await context.setOffline(false);
  }

  // Reconnect online -> automatically flushes queued offline feedback + shown events to `/api/feedback/sync`
  await page.evaluate(() => {
    window.dispatchEvent(new Event("online"));
  });
  await expect
    .poll(() => syncedBatches.length, { timeout: 5_000 })
    .toBeGreaterThan(batchesBeforeOffline);
  const reconnectedEvents = syncedBatches
    .slice(batchesBeforeOffline)
    .flatMap((b) => b.events);
  expect(reconnectedEvents.some((e) => e.kind === "dislike")).toBe(true);
  expect(reconnectedEvents.some((e) => e.kind === "like")).toBe(true);
  expect(syncedBatches.flatMap((b) => b.events).some((e) => e.kind === "shown")).toBe(true);
  errors.assertClean();
});

test("2. forwards userPersona, dislikedOpeners, and cooldownOpeners silently to /api/listen/suggest and mixes aiBank offline", async ({
  page,
  context,
}) => {
  const errors = trackErrors(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  let listenOffline = false;
  const { setSimulatedOffline } = await isolateServerMarks(page, {
    isOffline: () => listenOffline,
    quickSkipMaxMs: 650,
    engageMinMs: 1_500,
    engageWithAudioMinMs: 950,
  });
  await installFakeMic(page, { initialSpeech: false });

  await page.route("**/api/listen/status", async (route) => {
    if (listenOffline) {
      await route.abort("internetdisconnected");
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        configured: true,
        models: ["gemini-3.5-flash-lite"],
        maxAudioBytes: 6_291_456,
      }),
    });
  });

  const suggestBodies: SuggestBody[] = [];
  await page.route("**/api/listen/suggest", async (route) => {
    if (listenOffline) {
      await route.abort("internetdisconnected");
      return;
    }
    suggestBodies.push((route.request().postDataJSON() ?? {}) as SuggestBody);
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        heard: "Weekend plans",
        language: "en",
        quiet: false,
        model: "gemini-3.5-flash-lite",
        cards: [
          {
            ref: "ai:p1",
            sourceId: "ai-listen",
            sourceTitle: "Weekend plans",
            sourceEmoji: "✨",
            liked: false,
            topic: {
              id: "p1",
              opener: "AI tailored suggestion one?",
              followups: ["Anyone else?"],
              depth: "light",
              note: "1 / 3",
            },
          },
          {
            ref: "ai:p2",
            sourceId: "ai-listen",
            sourceTitle: "Weekend plans",
            sourceEmoji: "✨",
            liked: false,
            topic: {
              id: "p2",
              opener: "AI tailored suggestion two?",
              followups: ["Anyone else?"],
              depth: "medium",
              note: "2 / 3",
            },
          },
          {
            ref: "ai:p3",
            sourceId: "ai-listen",
            sourceTitle: "Weekend plans",
            sourceEmoji: "✨",
            liked: false,
            topic: {
              id: "p3",
              opener: "AI tailored suggestion three?",
              followups: ["Anyone else?"],
              depth: "light",
              note: "3 / 3",
            },
          },
        ],
      }),
    });
  });

  const catalogReady = page.waitForResponse(
    (res) => res.url().includes("/api/catalog") && res.status() === 200
  );
  await page.goto("/");
  await catalogReady;
  await expect(page.locator(".topic .opener")).toContainText("FIXTURE");

  // 1) Engage first card via sustained visible dwell (>= 1500ms) + shift-up (enters cooldownOpeners)
  const likedOpener = (await page.locator(".topic .opener").innerText()).trim();
  await page.waitForTimeout(1_620);
  await page.keyboard.press("ArrowDown");
  await expect(page.locator(".topic .opener")).not.toHaveText(likedOpener);

  // 2) Quick-skip second card immediately (< 650ms) via shift-up (enters dislikedOpeners & reaches >=2 marks for userPersona)
  const dislikedOpener = (await page.locator(".topic .opener").innerText()).trim();
  await page.keyboard.press("ArrowDown");
  await expect(page.locator(".topic .opener")).not.toHaveText(dislikedOpener);
  await expect(page.locator(".persona-bar")).toHaveCount(0);
  await expect(page.locator(".swipe-stamp")).toHaveCount(0);
  await expect
    .poll(async () => Boolean((await readStoredState(page))?.persona?.summary))
    .toBe(true);

  // 3) Start speech so ambient controller sends `/api/listen/suggest`
  await page.evaluate(() => {
    (
      globalThis as unknown as { __CHATBOOK_FAKE_MIC__?: FakeMicApi }
    ).__CHATBOOK_FAKE_MIC__?.setSpeech(true);
  });

  await expect.poll(() => suggestBodies.length, { timeout: 6_000 }).toBeGreaterThanOrEqual(1);
  const latest = suggestBodies[suggestBodies.length - 1]!;
  expect(latest.dislikedOpeners).toContain(dislikedOpener);
  expect(latest.cooldownOpeners).toContain(likedOpener);
  expect(Boolean(latest.userPersona?.summary)).toBe(true);
  await expect(page.locator(".topic .from")).toHaveCount(0);
  await expect(page.locator(".topic .ai-tag")).toHaveCount(0);
  await expect(page.locator(".topic .next")).toHaveCount(0);

  await expect
    .poll(
      async () => ((await readStoredState(page))?.aiBank ?? []).some((c) => c.ref === "ai:p1"),
      { timeout: 3_000 }
    )
    .toBe(true);
  const storedWithAi = await readStoredState(page);
  expect((storedWithAi?.ambientCues ?? []).some((c) => c.heard === "Weekend plans")).toBe(true);

  // Stop speech & go offline -> advancing offline draws cleanly from unified catalog + aiBank with zero banners
  await page.evaluate(() => {
    (
      globalThis as unknown as { __CHATBOOK_FAKE_MIC__?: FakeMicApi }
    ).__CHATBOOK_FAKE_MIC__?.setSpeech(false);
  });
  listenOffline = true;
  setSimulatedOffline(true);
  await context.setOffline(true);
  await page.evaluate(() => {
    window.dispatchEvent(new Event("offline"));
  });
  try {
    await expect(page.locator(".pick-count")).toHaveCount(0);
    await expect(page.locator(".err")).toHaveCount(0);

    // Cycle offline draws (>= 6 guaranteed draws, up to 48) to verify zero back-to-back
    // self-repeat AND subtle organic mixing of both FIXTURE seeds and aiBank cards offline.
    let prevOpener = (await page.locator(".topic .opener").innerText()).trim();
    const offlineSeen = new Set<string>([prevOpener]);
    let sawAiOffline = prevOpener.startsWith("AI tailored suggestion");
    for (let i = 0; i < 48 && (i < 6 || !sawAiOffline); i += 1) {
      await page.keyboard.press("ArrowDown");
      await expect(page.locator(".topic .opener")).not.toHaveText(prevOpener);
      prevOpener = (await page.locator(".topic .opener").innerText()).trim();
      offlineSeen.add(prevOpener);
      if (prevOpener.startsWith("AI tailored suggestion")) {
        sawAiOffline = true;
      }
    }
    expect(sawAiOffline).toBe(true);
    expect([...offlineSeen].some((t) => t.includes("FIXTURE"))).toBe(true);
    await expect(page.locator(".pick-count")).toHaveCount(0);
    await expect(page.locator(".err")).toHaveCount(0);
  } finally {
    listenOffline = false;
    setSimulatedOffline(false);
    await context.setOffline(false);
    await page.evaluate(() => {
      window.dispatchEvent(new Event("online"));
    });
  }

  errors.assertClean();
});

test("3. purges legacy cached non-English CJK ai:* cards from persisted localStorage on load", async ({
  page,
}) => {
  const errors = trackErrors(page);
  await isolateServerMarks(page);

  const catalogReady = page.waitForResponse(
    (res) => res.url().includes("/api/catalog") && res.status() === 200
  );
  await page.goto("/");
  await catalogReady;
  await expect(page.locator(".topic .opener")).toContainText("FIXTURE");

  // Inject a legacy Chinese `ai:legacy-zh` card into persisted `chatbook:v2:state` and reload
  await page.evaluate(() => {
    const ls = (
      globalThis as unknown as {
        localStorage?: { getItem(k: string): string | null; setItem(k: string, v: string): void };
      }
    ).localStorage;
    if (!ls) return;
    const current = JSON.parse(ls.getItem("chatbook:v2:state") ?? "{}") as {
      aiBank?: unknown[];
    };
    current.aiBank = [
      {
        ref: "ai:legacy-zh",
        sourceId: "ai-listen",
        sourceTitle: "周末聊天",
        sourceEmoji: "✨",
        liked: false,
        topic: {
          id: "legacy-zh",
          opener: "大家最近最想去哪里旅游？",
          followups: ["有没有推荐的地方？"],
          depth: "light",
        },
      },
    ];
    ls.setItem("chatbook:v2:state", JSON.stringify(current));
  });

  const reloadCatalog = page.waitForResponse(
    (res) => res.url().includes("/api/catalog") && res.status() === 200
  );
  await page.reload();
  await reloadCatalog;
  await expect(page.locator(".topic .opener")).toContainText("FIXTURE");
  await expect
    .poll(async () => (await readStoredState(page))?.aiBank?.length ?? -1)
    .toBe(0);

  errors.assertClean();
});

test.describe("4. real Service Worker app-shell offline & fast-timeout page.reload()", () => {
  test.use({ serviceWorkers: "allow" });

  test("registers /sw.js (chat-book-shell-v3), serves 1.2s fast-timeout cached shell on hung/captive navigations, and survives real offline page.reload()", async ({
    page,
    context,
    browserName,
  }) => {
    test.skip(
      browserName === "webkit",
      "Playwright WebKit aborts offline page.reload() internally; Chromium verifies real SW reload while WebKit verifies /sw.js headers + offline Data Layer in Tests 1 & 5"
    );

    const errors = trackErrors(page);
    await page.emulateMedia({ reducedMotion: "reduce" });
    const { syncedBatches, setSimulatedOffline } = await isolateServerMarks(page, {
      quickSkipMaxMs: 650,
      engageMinMs: 1_500,
      engageWithAudioMinMs: 950,
    });

    const catalogReady = page.waitForResponse(
      (res) => res.url().includes("/api/catalog") && res.status() === 200
    );
    await page.goto("/");
    await catalogReady;
    await expect(page.locator(".topic .opener")).toContainText("FIXTURE");

    const controlled = await waitForServiceWorkerControl(page);
    expect(controlled).toBe(true);

    // Verify SW cache upgraded cleanly to chat-book-shell-v3 (no stale v2).
    await expect
      .poll(async () =>
        page.evaluate(async () => {
          const g = globalThis as unknown as {
            caches?: { keys(): Promise<string[]> };
          };
          return g.caches ? await g.caches.keys() : [];
        })
      )
      .toContain("chat-book-shell-v3");

    const cacheKeys = await page.evaluate(async () => {
      const g = globalThis as unknown as {
        caches?: { keys(): Promise<string[]> };
      };
      return g.caches ? await g.caches.keys() : [];
    });
    expect(cacheKeys).not.toContain("chat-book-shell-v2");

    // Verify 1.2s fast-timeout SW shell when origin HTML `/` hangs (>2.8s lie-fi).
    await context.route("**/*", async (route) => {
      const reqUrl = new URL(route.request().url());
      if (reqUrl.pathname === "/") {
        await new Promise((resolve) => setTimeout(resolve, 2_800));
        await route.abort("timedout").catch(() => undefined);
        return;
      }
      await route.continue();
    });
    try {
      const slowStart = Date.now();
      await page.reload({ waitUntil: "domcontentloaded" });
      const slowElapsed = Date.now() - slowStart;
      expect(slowElapsed).toBeLessThan(2_400);
      await expect(page.locator(".topic .opener")).toContainText("FIXTURE");
    } finally {
      await context.unroute("**/*");
    }

    // Verify captive-portal 200 text/html on `/` does NOT poison cached `/` shell.
    await context.route("**/*", async (route) => {
      const reqUrl = new URL(route.request().url());
      if (reqUrl.pathname === "/") {
        await route.fulfill({
          status: 200,
          contentType: "text/html; charset=utf-8",
          body: "<html><body><h1>Cafe Captive Wi-Fi Sign In</h1></body></html>",
        });
        return;
      }
      await route.continue();
    });
    try {
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(page.locator(".topic .opener")).toContainText("FIXTURE");
    } finally {
      await context.unroute("**/*");
    }

    setSimulatedOffline(true);
    await context.setOffline(true);
    const batchesBeforeOffline = syncedBatches.length;
    try {
      // Real browser reload while 100% offline -> served by `/sw.js` + `localStorage`!
      await page.reload();
      await expect(page.locator(".topic .opener")).toContainText("FIXTURE");
      await expect(page.locator("button")).toHaveCount(0);
      await expect(page.locator(".swipe-stamp")).toHaveCount(0);
      await expect(page.locator(".pick-count")).toHaveCount(0);
      await expect(page.locator(".persona-bar")).toHaveCount(0);
      await expect(page.locator(".err")).toHaveCount(0);

      const firstLikedOpener = await page.locator(".topic .opener").innerText();
      await page.waitForTimeout(1_620);
      await page.keyboard.press("ArrowDown");
      await expect(page.locator(".topic .opener")).not.toHaveText(firstLikedOpener);

      const secondLikedOpener = await page.locator(".topic .opener").innerText();
      await page.waitForTimeout(1_620);
      await page.keyboard.press("ArrowDown");
      await expect(page.locator(".topic .opener")).not.toHaveText(secondLikedOpener);

      await expect
        .poll(async () => Boolean((await readStoredState(page))?.persona?.summary))
        .toBe(true);
      await expect(page.locator(".persona-bar")).toHaveCount(0);
      expect(syncedBatches).toHaveLength(batchesBeforeOffline);

      // Second real offline reload -> cached sheet + silent persona + pendingSync persist!
      await page.reload();
      await expect(page.locator(".topic .opener")).toContainText("FIXTURE");
      await expect(page.locator(".pick-count")).toHaveCount(0);
      await expect(page.locator(".persona-bar")).toHaveCount(0);
      await expect(page.locator(".err")).toHaveCount(0);

      const persistedAfterReload = await readStoredState(page);
      expect(Boolean(persistedAfterReload?.persona?.summary)).toBe(true);
      expect((persistedAfterReload?.pendingSync ?? []).length).toBeGreaterThanOrEqual(2);
      expect(syncedBatches).toHaveLength(batchesBeforeOffline);

      await page.evaluate(() => {
        const g = globalThis as unknown as {
          localStorage?: { removeItem: (k: string) => void };
        };
        g.localStorage?.removeItem("chatbook:v2:state");
      });
      await page.goto("about:blank");
    } finally {
      setSimulatedOffline(false);
      await context.setOffline(false);
    }

    errors.assertClean();
  });
});

test("5. cold-start & mid-session lie-fi / captive portal deals instant English starter sheet, reveals tactile next sheet on drag, and auto-reconnects silently", async ({
  page,
  isMobile,
}) => {
  const errors = trackErrors(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await installFakeMic(page, { denied: true });

  await page.addInitScript(() => {
    const g = globalThis as unknown as {
      localStorage?: { clear(): void };
      __CHATBOOK_STORE_CONFIG__?: Record<string, number>;
    };
    g.localStorage?.clear();
    g.__CHATBOOK_STORE_CONFIG__ = {
      coldStartGraceMs: 60,
      reconnectBaseMs: 160,
      reconnectMaxMs: 500,
      reconnectJitter: 0,
      probeDebounceMs: 20,
      quickSkipMaxMs: 650,
      engageMinMs: 1_500,
      engageWithAudioMinMs: 950,
    };
  });

  let catalogMode: "captive" | "ok" = "captive";
  let syncMode: "503" | "captive" | "ok" = "503";
  let catalogRequests = 0;
  const syncedPayloads: Array<{ events?: Array<{ ref: string; kind: string }> }> = [];

  await page.route("**/api/catalog", async (route) => {
    catalogRequests += 1;
    if (catalogMode === "captive") {
      await route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: "<html><body><h1>Airport Wi-Fi Sign In</h1></body></html>",
      });
      return;
    }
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
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        cards: cleanCards,
        marks: { liked: {}, disliked: {}, feedback: [] },
        generatedAt: json.generatedAt,
      }),
    });
  });

  await page.route("**/api/listen/status", async (route) => {
    await route.fulfill({
      status: 503,
      contentType: "application/json",
      body: '{"error":"offline"}',
    });
  });

  await page.route("**/api/feedback/sync", async (route) => {
    if (syncMode === "503") {
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: '{"error":"unavailable"}',
      });
      return;
    }
    if (syncMode === "captive") {
      await route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: "<html><body>Captive Portal</body></html>",
      });
      return;
    }
    const body = (route.request().postDataJSON() ?? { events: [] }) as {
      events?: Array<{ ref: string; kind: string }>;
    };
    syncedPayloads.push(body);
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ok: true,
        applied: (body.events ?? []).length,
        marks: { liked: {}, disliked: {}, feedback: [] },
      }),
    });
  });

  await page.route("**/api/marks", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ok: true,
        marks: { liked: {}, disliked: {}, feedback: [] },
      }),
    });
  });

  await page.goto("/");

  // Instant bundled English starter sheet despite captive portal & navigator.onLine === true.
  await expect(page.locator(".topic .opener")).toBeVisible({ timeout: 3_000 });
  await expect(page.locator(".pick-card.waiting")).toHaveCount(0);
  const starterOpener = (await page.locator(".topic .opener").innerText()).trim();
  expect(starterOpener.length).toBeGreaterThan(0);
  expect(/[\u3400-\u9fff]/.test(starterOpener)).toBe(false);

  // Zero-chrome / zero-error / zero-overflow invariants.
  for (const sel of [
    "button",
    "a",
    ".err",
    ".pick-count",
    ".swipe-hint",
    ".swipe-stamp",
    ".persona-bar",
    ".mic-hint",
    ".topic .from",
  ]) {
    await expect(page.locator(sel)).toHaveCount(0);
  }
  const over = await overflow(page);
  expect(over.x).toBe(0);
  expect(over.y).toBe(0);

  // Verify tactile next-sheet underlay is hidden at rest, reveals real English ink mid-drag, and hides on cancel.
  const atRestVisibility = await page.evaluate(() => {
    interface El {
      textContent: string | null;
    }
    const g = globalThis as unknown as {
      document: { querySelector(s: string): El | null };
      getComputedStyle(e: El): { visibility: string };
    };
    const u = g.document.querySelector(".underlay-sheet");
    return u ? g.getComputedStyle(u).visibility : "missing";
  });
  expect(atRestVisibility).toBe("hidden");

  if (isMobile) {
    await page.evaluate(() => {
      interface TargetEl {
        dispatchEvent(ev: object): boolean;
      }
      const g = globalThis as unknown as {
        document: { querySelector(s: string): TargetEl | null };
      };
      const target = g.document.querySelector(".pick-card")!;
      const fire = (type: string, y: number) => {
        const touch = { identifier: 7, target, clientX: 195, clientY: y, pageX: 195, pageY: y };
        const ev = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(ev, "changedTouches", { value: [touch] });
        Object.defineProperty(ev, "touches", { value: [touch] });
        Object.defineProperty(ev, "targetTouches", { value: [touch] });
        target.dispatchEvent(ev);
      };
      fire("touchstart", 420);
      fire("touchmove", 365);
    });
  } else {
    const box = await page.locator(".pick-card").boundingBox();
    const cx = Math.round(box!.x + box!.width / 2);
    const cy = Math.round(box!.y + box!.height / 2);
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    await page.mouse.move(cx, cy - 55, { steps: 3 });
  }

  const midDragUnderlay = await page.evaluate(() => {
    interface El {
      textContent: string | null;
    }
    const g = globalThis as unknown as {
      document: { querySelector(s: string): El | null };
      getComputedStyle(e: El): { visibility: string; opacity: string };
    };
    const u = g.document.querySelector(".underlay-sheet");
    const op = g.document.querySelector(".underlay-opener");
    return {
      visibility: u ? g.getComputedStyle(u).visibility : "missing",
      opacity: u ? Number(g.getComputedStyle(u).opacity) : 0,
      text: (op?.textContent ?? "").trim(),
    };
  });
  expect(midDragUnderlay.visibility).toBe("visible");
  expect(midDragUnderlay.opacity).toBeGreaterThan(0.85);
  expect(midDragUnderlay.text.length).toBeGreaterThan(10);

  // Cancel drag cleanly via window blur.
  await page.evaluate(() => {
    window.dispatchEvent(new Event("blur"));
  });
  if (!isMobile) {
    await page.mouse.up();
  }

  // Shift up on starter cards (sustained dwell then quick-skip); pendingSync must NOT contain builtin:* refs.
  await page.waitForTimeout(1_620);
  await page.keyboard.press("ArrowDown");
  await expect(page.locator(".topic .opener")).not.toHaveText(starterOpener);
  const secondStarter = await page.locator(".topic .opener").innerText();
  await page.keyboard.press("ArrowDown");
  await expect(page.locator(".topic .opener")).not.toHaveText(secondStarter);

  const storedStarter = await readStoredState(page);
  expect(
    (storedStarter?.pendingSync ?? []).filter((op) => op.ref.startsWith("builtin:")).length
  ).toBe(0);

  // Restore /api/catalog and trigger visibilitychange; active starter sheet must NOT snap away!
  const activeBeforeHydrate = (await page.locator(".topic .opener").innerText()).trim();
  catalogMode = "ok";
  const reqsBefore = catalogRequests;
  await page.evaluate(() => {
    const g = globalThis as unknown as {
      document: { hidden?: boolean; dispatchEvent(ev: object): boolean };
    };
    Object.defineProperty(g.document, "hidden", { configurable: true, value: false });
    g.document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.poll(() => catalogRequests, { timeout: 3_000 }).toBeGreaterThan(reqsBefore);
  await expect
    .poll(async () => (await readStoredState(page))?.catalog?.length ?? 0, {
      timeout: 3_000,
    })
    .toBeGreaterThan(0);
  await expect(page.locator(".topic .opener")).toHaveText(activeBeforeHydrate);

  // Advance onto hydrated FIXTURE pack:* sheets; dwell-engage fixture1 & quick-skip fixture2 while sync fails (503 -> captive HTML).
  await page.keyboard.press("ArrowDown");
  await expect(page.locator(".topic .opener")).toContainText("FIXTURE");
  const fixture1 = await page.locator(".topic .opener").innerText();
  await page.waitForTimeout(1_620);
  await page.keyboard.press("ArrowDown");
  await expect(page.locator(".topic .opener")).not.toHaveText(fixture1);

  syncMode = "captive";
  const fixture2 = await page.locator(".topic .opener").innerText();
  await page.keyboard.press("ArrowDown");
  await expect(page.locator(".topic .opener")).not.toHaveText(fixture2);
  await expect(page.locator(".err")).toHaveCount(0);

  // Restore /api/feedback/sync and trigger visibilitychange -> queued pack:* swipes flush automatically!
  syncMode = "ok";
  await page.evaluate(() => {
    const g = globalThis as unknown as {
      document: { dispatchEvent(ev: object): boolean };
    };
    g.document.dispatchEvent(new Event("visibilitychange"));
  });

  await expect
    .poll(() => syncedPayloads.flatMap((p) => p.events ?? []).length, { timeout: 4_000 })
    .toBeGreaterThanOrEqual(2);
  const flushedEvents = syncedPayloads.flatMap((p) => p.events ?? []);
  expect(flushedEvents.some((e) => e.kind === "like")).toBe(true);
  expect(flushedEvents.some((e) => e.kind === "dislike")).toBe(true);
  expect(flushedEvents.every((e) => !e.ref.startsWith("builtin:"))).toBe(true);

  errors.assertClean();
});

test("6. cold-start behind captive portal / 503 pauses mic churn and auto-recovers ambient listening on store reconnect (C-P1-3)", async ({
  page,
}) => {
  const errors = trackErrors(page);
  await installFakeMic(page, { initialSpeech: true });
  await page.addInitScript(() => {
    const g = globalThis as unknown as {
      localStorage?: { clear(): void };
      __CHATBOOK_STORE_CONFIG__?: Record<string, number>;
    };
    g.localStorage?.clear();
    g.__CHATBOOK_STORE_CONFIG__ = {
      coldStartGraceMs: 60,
      reconnectBaseMs: 180,
      reconnectMaxMs: 500,
      reconnectJitter: 0,
      probeDebounceMs: 25,
    };
  });

  let degraded = true;
  let catalogHits = 0;
  let statusHits = 0;
  let suggestHits = 0;

  await page.route("**/api/catalog", async (route) => {
    catalogHits += 1;
    if (degraded) {
      await route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: "<html><body>Subway Captive Wi-Fi</body></html>",
      });
      return;
    }
    const r = await route.fetch();
    const json = (await r.json()) as {
      cards: Array<Record<string, unknown>>;
      generatedAt: string;
    };
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        cards: json.cards.map((c) => ({ ...c, liked: false, disliked: false, likedAt: undefined })),
        marks: { liked: {}, disliked: {}, feedback: [] },
        generatedAt: json.generatedAt,
      }),
    });
  });

  await page.route("**/api/listen/status", async (route) => {
    statusHits += 1;
    if (degraded) {
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: '{"error":"offline"}',
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        configured: true,
        models: ["gemini-3.5-flash-lite"],
        maxAudioBytes: 6_291_456,
      }),
    });
  });

  await page.route("**/api/listen/suggest", async (route) => {
    suggestHits += 1;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        heard: "Travel detour",
        language: "en",
        quiet: false,
        model: "gemini-3.5-flash-lite",
        cards: [
          {
            ref: "ai:recover-1",
            sourceId: "ai-listen",
            sourceTitle: "Travel detour",
            sourceEmoji: "✨",
            liked: false,
            topic: {
              id: "recover-1",
              opener: "What was the best unplanned detour you ever took on a trip?",
              followups: ["Would you go back on purpose?"],
              depth: "light",
              note: "1 / 1",
            },
          },
        ],
      }),
    });
  });

  await page.route("**/api/feedback/sync", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ok: true,
        applied: 0,
        marks: { liked: {}, disliked: {}, feedback: [] },
      }),
    })
  );
  await page.route("**/api/marks", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: true, marks: { liked: {}, disliked: {}, feedback: [] } }),
    })
  );

  await page.goto("/");
  await expect(page.locator(".topic .opener")).toBeVisible({ timeout: 3_000 });
  await expect(page.locator("button")).toHaveCount(0);
  await expect(page.locator(".err")).toHaveCount(0);
  expect(catalogHits).toBeGreaterThanOrEqual(1);
  expect(suggestHits).toBe(0);

  // Restore network without reloading: store auto-reconnect probe wakes ambient controller -> retries getListenStatus() -> folds AI card + cue silently into background pool!
  degraded = false;
  await expect.poll(() => statusHits, { timeout: 5_000 }).toBeGreaterThanOrEqual(2);
  await expect.poll(() => suggestHits, { timeout: 5_000 }).toBeGreaterThanOrEqual(1);
  await expect
    .poll(
      async () =>
        ((await readStoredState(page))?.aiBank ?? []).some((c) => c.ref === "ai:recover-1"),
      { timeout: 5_000 }
    )
    .toBe(true);
  expect(
    ((await readStoredState(page))?.ambientCues ?? []).some((c) => c.heard === "Travel detour")
  ).toBe(true);
  await expect(page.locator(".err")).toHaveCount(0);
  errors.assertClean();
});

test("7. 401 enters auth_paused with zero catalog retry polling and preserves pendingSync (A-P1-8, C-P2-1)", async ({
  page,
}) => {
  const errors = trackErrors(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await installFakeMic(page, { initialSpeech: false });
  await page.addInitScript(() => {
    const g = globalThis as unknown as {
      __CHATBOOK_STORE_CONFIG__?: Record<string, number>;
    };
    g.__CHATBOOK_STORE_CONFIG__ = {
      coldStartGraceMs: 5_000,
      reconnectBaseMs: 120,
      reconnectMaxMs: 300,
      reconnectJitter: 0,
      probeDebounceMs: 20,
      quickSkipMaxMs: 10_000,
    };
  });

  let catalogHits = 0;
  let listenStatusHits = 0;
  let syncHits = 0;

  await page.route("**/api/catalog", async (route) => {
    catalogHits += 1;
    const r = await route.fetch();
    const json = (await r.json()) as {
      cards: Array<Record<string, unknown>>;
      generatedAt: string;
    };
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        cards: json.cards.map((c) => ({ ...c, liked: false, disliked: false, likedAt: undefined })),
        marks: { liked: {}, disliked: {}, feedback: [] },
        generatedAt: json.generatedAt,
      }),
    });
  });
  await page.route("**/api/listen/status", (route) => {
    listenStatusHits += 1;
    return route.fulfill({
      status: 401,
      contentType: "application/json",
      body: '{"error":"IAP session expired"}',
    });
  });
  await page.route("**/api/feedback/sync", async (route) => {
    syncHits += 1;
    await route.fulfill({
      status: 401,
      contentType: "application/json",
      body: '{"error":"IAP session expired"}',
    });
  });
  await page.route("**/api/marks", (route) =>
    route.fulfill({
      status: 401,
      contentType: "application/json",
      body: '{"error":"IAP session expired"}',
    })
  );

  await page.goto("/");
  await expect(page.locator(".topic .opener")).toContainText("FIXTURE");
  await expect.poll(() => listenStatusHits, { timeout: 5_000 }).toBeGreaterThanOrEqual(1);
  await page.waitForTimeout(100);
  const hitsAtPause = catalogHits;

  // Shifting up while auth_paused preserves pendingSync in localStorage without triggering catalog retry storms!
  await page.keyboard.press("ArrowDown");
  await expect
    .poll(async () => (await readStoredState(page))?.pendingSync?.length ?? 0, {
      timeout: 3_000,
    })
    .toBeGreaterThanOrEqual(1);
  await page.waitForTimeout(450);
  expect(catalogHits).toBe(hitsAtPause);
  expect(syncHits).toBe(0);
  await expect(page.locator(".err")).toHaveCount(0);
  errors.assertClean();
});
