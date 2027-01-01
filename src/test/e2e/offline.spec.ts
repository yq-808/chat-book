/**
 * v2 Offline usability, Service Worker app-shell reload, 👍/👎 feedback
 * scheduling, and understated User Style Persona E2E specs.
 *
 * Strategy (Decision 1):
 * - Production `/sw.js` remains 100% active for real browsers.
 * - Tests 1 & 2 run on BOTH `[phone]` (WebKit iPhone 14) and `[desktop]`
 *   (Chromium) under `playwright.config.ts`'s default `serviceWorkers: "block"`,
 *   verifying `/sw.js` + `/` cache-control headers, full offline Data Layer
 *   usability (`setOffline(true)` -> swipe/Fun/Real/👍/👎/persona/aiBank ->
 *   `setOffline(false)` sync), `>= 44px` `.persona-reset` touch target
 *   (Decision 2), zero phone overflow even with `.persona-bar` + `.mic-hint` +
 *   `Offline`, and strict isolation from the shared E2E `marks/index.json`.
 * - Test 3 runs with `serviceWorkers: "allow"` on Chromium to test real
 *   Service Worker registration, controller takeover, and real offline
 *   `page.reload()` under `context.setOffline(true)` (skipping WebKit where
 *   Playwright WebKit's `FrameManager` aborts offline `page.reload()`).
 */

import { expect, test, type Page } from "@playwright/test";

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

declare const document: { documentElement: Measurable };
declare const window: {
  innerHeight: number;
  dispatchEvent: (event: unknown) => boolean;
};
declare const navigator: {
  serviceWorker?: SwContainer;
};
declare const Event: new (type: string) => unknown;

const overflow = (page: Page): Promise<{ x: number; y: number }> =>
  page.evaluate(() => ({
    x: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    y: document.documentElement.scrollHeight - document.documentElement.clientHeight,
  }));

function trackErrors(page: Page): {
  assertClean: () => void;
} {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    const text = msg.text();
    // Ignore expected browser network-disconnected logs while context.setOffline(true) is active.
    if (
      /Failed to load resource|ERR_INTERNET_DISCONNECTED|Load failed|cancelled|network connection was lost/i.test(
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

async function isolateServerMarks(page: Page): Promise<{
  syncedBatches: Array<{ events: Array<{ ref: string; kind: string }> }>;
}> {
  const syncedBatches: Array<{ events: Array<{ ref: string; kind: string }> }> = [];

  // Normalize `/api/catalog` so a real like written concurrently by `pick.spec.ts`
  // never pre-marks a fixture card in this spec.
  await page.route("**/api/catalog", async (route) => {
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

  await page.route("**/api/feedback/sync", async (route) => {
    const body = (route.request().postDataJSON() ?? { events: [] }) as {
      events: Array<{ ref: string; kind: string }>;
    };
    syncedBatches.push(body);
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ok: true,
        applied: body.events.length,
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

  return { syncedBatches };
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
      manualReadGraceMs: 4_000,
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

test("1. serves /sw.js & / with no-cache headers, runs offline Data Layer (Fun/Real, 👍/👎, >=44px Reset, 0px overflow with .mic-hint), and syncs on reconnect", async ({
  page,
  context,
  isMobile,
}) => {
  const errors = trackErrors(page);
  const { syncedBatches } = await isolateServerMarks(page);

  // Verify `/sw.js` and `/` headers directly (covers WebKit & Chromium).
  const swRes = await page.request.get("/sw.js");
  expect(swRes.status()).toBe(200);
  expect(swRes.headers()["content-type"]).toContain("javascript");
  expect(swRes.headers()["cache-control"]).toBe("no-cache");
  expect(swRes.headers()["service-worker-allowed"]).toBe("/");

  const rootRes = await page.request.get("/");
  expect(rootRes.status()).toBe(200);
  expect(rootRes.headers()["cache-control"]).toBe("no-cache");

  // Enable `.mic-hint` too so we verify 0px overflow when `.persona-bar`,
  // `.mic-hint`, and `· Offline` are ALL rendered at once on iPhone 14 (390x844)!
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
  await expect(page.locator(".pick-count")).toContainText("6 to choose from");
  await expect(page.locator(".mic-hint")).toBeVisible();

  await context.setOffline(true);
  await page.evaluate(() => {
    window.dispatchEvent(new Event("offline"));
  });
  await expect(page.locator(".pick-count")).toContainText("6 to choose from · Offline");
  await expect(page.locator(".swipe-hint")).toBeVisible();
  await expect(page.locator(".err")).toHaveCount(0);
  const preMoveOver = await overflow(page);
  expect(preMoveOver.x).toBeLessThanOrEqual(1);
  if (isMobile) {
    expect(preMoveOver.y).toBeLessThanOrEqual(1);
  }

  try {
    // Offline forward/back navigation & Fun/Real toggles
    const firstOffline = await page.locator(".topic .opener").innerText();
    await page.keyboard.press("ArrowDown");
    await expect(page.locator(".topic .opener")).not.toHaveText(firstOffline);
    await page.keyboard.press("ArrowUp");
    await expect(page.locator(".topic .opener")).toHaveText(firstOffline);

    await page.getByRole("button", { name: "Fun", exact: true }).click();
    await expect(page.locator(".pick-count")).toContainText("3 to choose from · Offline");
    await page.getByRole("button", { name: "Real", exact: true }).click();
    await expect(page.locator(".pick-count")).toContainText("3 to choose from · Offline");
    // Tap Real again to clear tone back to all 6 topics
    await page.getByRole("button", { name: "Real", exact: true }).click();
    await expect(page.locator(".pick-count")).toContainText("6 to choose from · Offline");

    // Offline 👎 (Pass) on active card -> flies left, advances immediately, and never resurfaces across draws
    const dislikedOpener = (await page.locator(".topic .opener").innerText()).trim();
    await page.getByRole("button", { name: "Pass on this topic", exact: true }).click();
    await expect(page.locator(".topic .opener")).not.toHaveText(dislikedOpener);
    await expect(page.locator(".pick-count")).toContainText("5 to choose from · Offline");

    for (let i = 0; i < 6; i += 1) {
      const current = (await page.locator(".topic .opener").innerText()).trim();
      expect(current).not.toBe(dislikedOpener);
      await page.keyboard.press("ArrowDown");
      await page.waitForTimeout(50);
    }
    expect((await page.locator(".topic .opener").innerText()).trim()).not.toBe(dislikedOpener);

    // Offline 👍 (Like) on active card -> flies right, advances, pauses on cooldown & reveals `.persona-bar`
    const likedOpener = (await page.locator(".topic .opener").innerText()).trim();
    await page.getByRole("button", { name: "Like this topic", exact: true }).click();
    await expect(page.locator(".topic .opener")).not.toHaveText(likedOpener);
    await expect(page.locator(".persona-bar")).toBeVisible();
    await expect(page.locator(".persona-bar")).toContainText("Style:");

    // Tapping Back (`Previous topic`) shows the liked card's preserved liked state, then step forward again.
    await page.getByRole("button", { name: "Previous topic", exact: true }).click();
    await expect(page.locator(".topic .opener")).toHaveText(likedOpener);
    await expect(
      page.getByRole("button", { name: "Like this topic", exact: true })
    ).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".topic .status-pill.liked")).toBeVisible();
    await page.keyboard.press("ArrowDown");
    await expect(page.locator(".topic .opener")).not.toHaveText(likedOpener);

    // Decision 2: `.persona-reset` must clear the 44px thumb target minimum
    // while keeping 0px overflow even with `.persona-bar` + `.mic-hint` + `Offline`!
    const resetBox = await page
      .getByRole("button", { name: "Reset style profile" })
      .boundingBox();
    expect(resetBox).not.toBeNull();
    expect(resetBox!.width).toBeGreaterThanOrEqual(44);
    expect(resetBox!.height).toBeGreaterThanOrEqual(44);

    const over = await overflow(page);
    expect(over.x).toBeLessThanOrEqual(1);
    if (isMobile) {
      expect(over.y).toBeLessThanOrEqual(1);
      const height = await page.evaluate(() => window.innerHeight);
      for (const name of [
        "Previous topic",
        "Pass on this topic",
        "Like this topic",
        "Fun",
        "Real",
      ]) {
        const box = await page.getByRole("button", { name, exact: true }).boundingBox();
        expect(box!.height).toBeGreaterThanOrEqual(44);
        expect(box!.y).toBeGreaterThan(height / 2);
        expect(box!.y + box!.height).toBeLessThanOrEqual(height);
      }
    }
  } finally {
    await context.setOffline(false);
  }

  // Reconnect online -> automatically flushes queued offline feedback to `/api/feedback/sync`
  await page.evaluate(() => {
    window.dispatchEvent(new Event("online"));
  });
  await expect.poll(() => syncedBatches.length, { timeout: 5_000 }).toBeGreaterThanOrEqual(1);
  const allEvents = syncedBatches.flatMap((b) => b.events);
  expect(allEvents.some((e) => e.kind === "dislike")).toBe(true);
  expect(allEvents.some((e) => e.kind === "like")).toBe(true);
  errors.assertClean();
});

test("2. forwards userPersona (incl. styleTags/avoidedStyles), dislikedOpeners, and cooldownOpeners to /api/listen/suggest, mixes aiBank offline, and resets cleanly", async ({
  page,
  context,
}) => {
  const errors = trackErrors(page);
  await isolateServerMarks(page);
  await installFakeMic(page, { initialSpeech: false });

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

  const suggestBodies: SuggestBody[] = [];
  await page.route("**/api/listen/suggest", async (route) => {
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
              opener: "AI tailored suggestion?",
              followups: ["Anyone else?"],
              depth: "light",
              note: "1 / 1",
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

  // 1) Like first card (flies right, enters cooldownOpeners, and advances to next card)
  const likedOpener = (await page.locator(".topic .opener").innerText()).trim();
  await page.getByRole("button", { name: "Like this topic", exact: true }).click();
  await expect(page.locator(".topic .opener")).not.toHaveText(likedOpener);

  // 2) Dislike second card (flies left, enters dislikedOpeners, and reaches >=2 feedback for userPersona)
  const dislikedOpener = (await page.locator(".topic .opener").innerText()).trim();
  await page.getByRole("button", { name: "Pass on this topic", exact: true }).click();
  await expect(page.locator(".topic .opener")).not.toHaveText(dislikedOpener);
  await expect(page.locator(".persona-bar")).toBeVisible();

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
  await expect(page.locator(".topic .opener")).toHaveText("AI tailored suggestion?");

  // Stop speech & go offline -> switching tone draws cleanly with aiBank + catalog
  await page.evaluate(() => {
    (
      globalThis as unknown as { __CHATBOOK_FAKE_MIC__?: FakeMicApi }
    ).__CHATBOOK_FAKE_MIC__?.setSpeech(false);
  });
  await context.setOffline(true);
  await page.evaluate(() => {
    window.dispatchEvent(new Event("offline"));
  });
  try {
    await page.getByRole("button", { name: "Fun", exact: true }).click();
    await expect(page.locator(".pick-count")).toContainText("Offline");
    await expect(page.locator(".err")).toHaveCount(0);
  } finally {
    await context.setOffline(false);
    await page.evaluate(() => {
      window.dispatchEvent(new Event("online"));
    });
  }

  // 4) Resetting style profile clears `.persona-bar` immediately
  await page.getByRole("button", { name: "Reset style profile" }).click();
  await expect(page.locator(".persona-bar")).toHaveCount(0);
  errors.assertClean();
});

test.describe("3. real Service Worker app-shell offline page.reload()", () => {
  test.use({ serviceWorkers: "allow" });

  test("registers /sw.js, controls the page, and survives real offline page.reload() with cached catalog & persona", async ({
    page,
    context,
    browserName,
  }) => {
    test.skip(
      browserName === "webkit",
      "Playwright WebKit aborts offline page.reload() internally; Chromium verifies real SW reload while WebKit verifies /sw.js headers + offline Data Layer in Test 1"
    );

    const errors = trackErrors(page);

    // Intercept sync/marks on Chromium CDP so zero marks leak to shared server store.
    await page.route("**/api/feedback/sync", async (route) => {
      const body = (route.request().postDataJSON() ?? { events: [] }) as {
        events: unknown[];
      };
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ok: true,
          applied: body.events.length,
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

    const catalogReady = page.waitForResponse(
      (res) => res.url().includes("/api/catalog") && res.status() === 200
    );
    await page.goto("/");
    await catalogReady;
    await expect(page.locator(".topic .opener")).toContainText("FIXTURE");

    const controlled = await waitForServiceWorkerControl(page);
    expect(controlled).toBe(true);

    await context.setOffline(true);
    try {
      // Real browser reload while 100% offline -> served by `/sw.js` + `localStorage`!
      await page.reload();
      await expect(page.locator(".topic .opener")).toContainText("FIXTURE");
      await expect(page.locator(".pick-count")).toContainText("Offline");
      await expect(page.locator(".err")).toHaveCount(0);

      const firstOffline = await page.locator(".topic .opener").innerText();
      await page.keyboard.press("ArrowDown");
      await expect(page.locator(".topic .opener")).not.toHaveText(firstOffline);

      const likeBtn = page.getByRole("button", { name: "Like this topic", exact: true });
      for (let step = 0; step < 6; step += 1) {
        if ((await likeBtn.getAttribute("aria-pressed")) === "false") {
          break;
        }
        await page.keyboard.press("ArrowDown");
        await page.waitForTimeout(40);
      }
      const firstLikedOpener = await page.locator(".topic .opener").innerText();
      await likeBtn.click();
      await expect(page.locator(".topic .opener")).not.toHaveText(firstLikedOpener);

      for (let step = 0; step < 6; step += 1) {
        if ((await likeBtn.getAttribute("aria-pressed")) === "false") {
          break;
        }
        await page.keyboard.press("ArrowDown");
        await page.waitForTimeout(40);
      }
      const secondLikedOpener = await page.locator(".topic .opener").innerText();
      await likeBtn.click();
      await expect(page.locator(".topic .opener")).not.toHaveText(secondLikedOpener);
      await expect(page.locator(".persona-bar")).toBeVisible();

      // Second real offline reload -> `.persona-bar` and `Offline` indicator persist!
      await page.reload();
      await expect(page.locator(".topic .opener")).toContainText("FIXTURE");
      await expect(page.locator(".pick-count")).toContainText("Offline");
      await expect(page.locator(".persona-bar")).toBeVisible();
      await expect(page.locator(".err")).toHaveCount(0);

      // Clear local pendingSync before leaving offline so even an un-intercepted
      // teardown flush could never touch the shared server store.
      await page.evaluate(() => {
        const g = globalThis as unknown as {
          localStorage?: { removeItem: (k: string) => void };
        };
        g.localStorage?.removeItem("chatbook:v2:state");
      });
    } finally {
      await context.setOffline(false);
    }

    errors.assertClean();
  });
});
