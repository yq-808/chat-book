/**
 * Zero-button, zero-banner continuous ambient listening E2E specs.
 *
 * Stubs `mediaDevices`, `MediaRecorder`, `AudioContext`/`AnalyserNode`, and
 * `permissions.query` deterministically in the browser and intercepts
 * `/api/listen/status` + `/api/listen/suggest` to verify continuous rolling
 * windows, silence skipping, quiet-room & 503 silent resilience, zero auto-turn
 * background folding into `aiBank` + `ambientCues`, iOS Safari gesture-gated
 * autoplay + suspended `AudioContext` recovery via natural sheet interaction,
 * `permissions.query` unsupported (`"unknown"`) elapsed-time classification,
 * `visibilitychange` pause/resume, and silent mic-denial degradation (`0`
 * `.mic-hint`, `0` `.err`, `0` `<button>`).
 */

import { expect, test, type Page } from "@playwright/test";
import { isolateTestState } from "./helpers.js";

test.beforeEach(async ({ page }) => {
  await isolateTestState(page);
});

interface Measurable {
  scrollWidth: number;
  clientWidth: number;
  scrollHeight: number;
  clientHeight: number;
}
declare const document: { documentElement: Measurable };

interface FakeMicOpts {
  initialSpeech?: boolean;
  initialPermission?: "granted" | "prompt" | "denied" | "unknown";
  initialAudioContextState?: "running" | "suspended";
  rejectName?: string | null;
  rejectCount?: number;
  rejectDelayMs?: number;
}

interface FakeMicApi {
  getUserMediaCalls: number;
  audioContextState: "running" | "suspended" | "closed";
  activeRecorders: number;
  setSpeech: (speaking: boolean) => void;
}

interface SuggestBody {
  audioBase64?: string;
  mimeType?: string;
  tone?: string | null;
  previousHeard?: string;
  recentOpeners?: string[];
}

const aiCard = (
  id: string,
  opener: string,
  sourceTitle = "From your chat",
  followup = "Anyone else feel that way?"
) => ({
  ref: `ai:${id}`,
  sourceId: "ai-listen",
  sourceTitle,
  sourceEmoji: "✨",
  liked: false,
  topic: { id, opener, followups: [followup], depth: "medium", note: "1 / 1" },
});

interface StoredListenState {
  aiBank?: Array<{ ref: string; topic: { opener: string } }>;
  aiMeta?: Record<string, string>;
  ambientCues?: Array<{ heard: string; at: string }>;
  feedback?: Record<string, { ref: string; kind: "like" | "dislike"; opener?: string }>;
  likedCooldowns?: Record<string, { ref: string; opener?: string }>;
}

async function readStoredListenState(page: Page): Promise<StoredListenState | null> {
  return page.evaluate(() => {
    const raw = (
      globalThis as unknown as {
        localStorage?: { getItem(k: string): string | null };
      }
    ).localStorage?.getItem("chatbook:v2:state");
    return raw ? (JSON.parse(raw) as StoredListenState) : null;
  });
}

const overflow = (page: Page) =>
  page.evaluate(() => ({
    x: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    y: document.documentElement.scrollHeight - document.documentElement.clientHeight,
  }));

function trackErrors(page: Page): { pageErrors: string[]; consoleErrors: string[] } {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  page.on("console", (m) => {
    if (m.type() === "error") consoleErrors.push(m.text());
  });
  return { pageErrors, consoleErrors };
}

async function mockStatus(page: Page, configured = true): Promise<void> {
  await page.route("**/api/listen/status", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        configured,
        models: configured ? ["gemini-3.5-flash-lite"] : [],
        maxAudioBytes: 6_291_456,
      }),
    })
  );
}

async function installFakeMic(page: Page, opts: FakeMicOpts = {}): Promise<void> {
  await page.addInitScript((cfg: FakeMicOpts) => {
    interface BlobCtor {
      new (parts: unknown[], init?: { type?: string }): unknown;
    }
    interface PermStatus {
      state: "granted" | "prompt" | "denied";
      onchange: (() => void) | null;
      addEventListener: (t: string, fn: () => void) => void;
      removeEventListener: (t: string, fn: () => void) => void;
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
        permissions?: { query: () => Promise<PermStatus> };
      };
    }

    const g = globalThis as unknown as Host;
    g.__CHATBOOK_LISTEN_CONFIG__ = {
      windowMs: 320,
      minRecordMs: 50,
      backoffBaseMs: 120,
      backoffMaxMs: 600,
      vadSampleMs: 25,
      minActiveFrames: 2,
    };

    let speaking = cfg.initialSpeech ?? true;
    const permState = cfg.initialPermission ?? "granted";
    const initialCtxState = cfg.initialAudioContextState ?? "running";
    const rejectName = cfg.rejectName ?? null;
    const rejectDelayMs = cfg.rejectDelayMs ?? 0;
    let remaining = cfg.rejectCount ?? (rejectName ? 999 : 0);

    const api: FakeMicApi = {
      getUserMediaCalls: 0,
      audioContextState: initialCtxState,
      activeRecorders: 0,
      setSpeech: (next: boolean) => {
        speaking = next;
      },
    };
    g.__CHATBOOK_FAKE_MIC__ = api;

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
        return mime === "audio/mp4" || mime === "audio/webm";
      }
      state: "inactive" | "recording" = "inactive";
      mimeType = "audio/webm";
      ondataavailable: ((ev: { data: unknown }) => void) | null = null;
      onstop: (() => void) | null = null;
      onerror: (() => void) | null = null;

      constructor(_s: unknown, init?: { mimeType?: string }) {
        if (init?.mimeType) this.mimeType = init.mimeType;
      }
      start(): void {
        this.state = "recording";
        api.activeRecorders += 1;
      }
      stop(): void {
        if (this.state === "inactive") return;
        this.state = "inactive";
        api.activeRecorders = Math.max(0, api.activeRecorders - 1);
        const bytes = Uint8Array.from({ length: 256 }, (_, i) => (i * 7 + 13) % 256);
        const blob = new g.Blob([bytes], { type: this.mimeType });
        setTimeout(() => {
          this.ondataavailable?.({ data: blob });
          this.onstop?.();
        }, 5);
      }
    }

    class FakeAudioContext {
      state: "running" | "suspended" | "closed" = initialCtxState;
      private autoResumeBlocked = initialCtxState === "suspended";
      resume(): Promise<void> {
        if (this.autoResumeBlocked) {
          this.autoResumeBlocked = false;
          return Promise.resolve();
        }
        this.state = "running";
        api.audioContextState = "running";
        return Promise.resolve();
      }
      close(): Promise<void> {
        this.state = "closed";
        api.audioContextState = "closed";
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
              arr[i] = i % 2 === 0 ? 200 : 56;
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
        api.getUserMediaCalls += 1;
        if (rejectName && remaining > 0) {
          remaining -= 1;
          const e = new Error(rejectName);
          e.name = rejectName;
          if (rejectDelayMs > 0) {
            return new Promise((_resolve, reject) => {
              setTimeout(() => reject(e), rejectDelayMs);
            });
          }
          return Promise.reject(e);
        }
        return Promise.resolve(new FakeStream());
      },
    };
    const perms = {
      query: () => {
        if (permState === "unknown") {
          return Promise.reject(new TypeError("Permissions API unsupported for microphone"));
        }
        return Promise.resolve({
          state: permState,
          onchange: null,
          addEventListener() {},
          removeEventListener() {},
        });
      },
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

test("(a) auto-starts continuous ambient listening, runs >=2 cycles, renders pure tagless sheet, preserves history, never dims card", async ({
  page,
}) => {
  const { pageErrors, consoleErrors } = trackErrors(page);
  await mockStatus(page);
  await installFakeMic(page, { initialSpeech: true });

  const calls: Array<{ body: SuggestBody; xrw?: string }> = [];
  let initialLoaded = false;
  let sawWaiting = false;

  await page.route("**/api/listen/suggest", async (route) => {
    const req = route.request();
    calls.push({
      body: (req.postDataJSON() ?? {}) as SuggestBody,
      xrw: req.headers()["x-requested-with"],
    });
    if (initialLoaded && (await page.locator(".pick-card.waiting").count()) > 0) {
      sawWaiting = true;
    }
    const n = calls.length;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        heard: `heard cycle ${n}`,
        language: "en",
        quiet: false,
        model: "gemini-3.5-flash-lite",
        cards: [
          aiCard(`c${n}a`, `AI cycle ${n} idea A`, `heard cycle ${n}`),
          aiCard(`c${n}b`, `AI cycle ${n} idea B`, `heard cycle ${n}`),
        ],
      }),
    });
  });

  await page.goto("/");
  await expect(page.locator(".topic .opener")).toContainText("FIXTURE");
  await expect(page.locator(".pick-card.waiting")).toHaveCount(0);
  initialLoaded = true;

  const initialFixture = await page.locator(".topic .opener").innerText();
  await expect(page.locator("button")).toHaveCount(0);
  await expect(page.locator(".pick-count")).toHaveCount(0);
  await expect(page.locator(".topic .from")).toHaveCount(0);
  await expect(page.locator(".topic .ai-tag")).toHaveCount(0);

  const countAtReady = calls.length;
  await expect
    .poll(() => calls.length, { timeout: 10_000 })
    .toBeGreaterThanOrEqual(Math.max(2, countAtReady + 1));
  expect(sawWaiting).toBe(false);
  expect(calls[0]?.xrw).toBe("XMLHttpRequest");
  expect(calls[1]?.xrw).toBe("XMLHttpRequest");
  expect(calls[1]?.body.previousHeard).toBe("heard cycle 1");

  // Active sheet must NEVER auto-flip and never splice a fixed AI block over upcoming swipes:
  // incoming AI ideas and room cues fold silently into `aiBank` + `ambientCues` in localStorage.
  await expect(page.locator(".topic .opener")).toHaveText(initialFixture);
  await expect(page.locator(".pick-count")).toHaveCount(0);
  await expect(page.locator(".topic .from")).toHaveCount(0);
  await expect(page.locator(".topic .ai-tag")).toHaveCount(0);
  await expect(page.locator(".topic .next")).toHaveCount(0);

  await expect
    .poll(async () => (await readStoredListenState(page))?.aiBank?.length ?? 0, {
      timeout: 5_000,
    })
    .toBeGreaterThanOrEqual(2);
  const storedAfterAmbient = await readStoredListenState(page);
  expect(
    (storedAfterAmbient?.ambientCues ?? []).some((c) => c.heard.includes("heard cycle"))
  ).toBe(true);

  // Advancing manually moves cleanly to a fresh card and ArrowUp recovers `initialFixture`.
  await page.keyboard.press("ArrowDown");
  await expect(page.locator(".topic .opener")).not.toHaveText(initialFixture);
  await page.keyboard.press("ArrowUp");
  await expect(page.locator(".topic .opener")).toHaveText(initialFixture);

  const over = await overflow(page);
  expect(over.x).toBe(0);
  expect(over.y).toBe(0);
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test("(b) skips silent windows and fires suggest once speech amplitude starts", async ({
  page,
}) => {
  const { pageErrors, consoleErrors } = trackErrors(page);
  await mockStatus(page);
  await installFakeMic(page, { initialSpeech: false });

  let count = 0;
  await page.route("**/api/listen/suggest", (route) => {
    count += 1;
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        heard: "Late night noodles",
        language: "en",
        quiet: false,
        model: "gemini-3.5-flash-lite",
        cards: [aiCard("sp1", "AI after speech started")],
      }),
    });
  });

  await page.goto("/");
  await expect(page.locator(".topic .opener")).toContainText("FIXTURE");
  const initialFixture = await page.locator(".topic .opener").innerText();
  await page.waitForTimeout(750);
  expect(count).toBe(0);

  await page.evaluate(() => {
    (
      globalThis as unknown as { __CHATBOOK_FAKE_MIC__?: FakeMicApi }
    ).__CHATBOOK_FAKE_MIC__?.setSpeech(true);
  });

  await expect.poll(() => count, { timeout: 5_000 }).toBeGreaterThanOrEqual(1);
  // Active sheet stays calmly on screen (no auto-flip); speech suggestion folds silently into aiBank + ambientCues.
  await expect(page.locator(".topic .opener")).toHaveText(initialFixture);
  await expect
    .poll(
      async () =>
        (await readStoredListenState(page))?.aiBank?.some((c) => c.ref === "ai:sp1") ?? false,
      { timeout: 3_000 }
    )
    .toBe(true);
  expect(
    ((await readStoredListenState(page))?.ambientCues ?? []).some(
      (c) => c.heard === "Late night noodles"
    )
  ).toBe(true);
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test("(c) leaves active sheet untouched on quiet: true and silently backs off on 503", async ({
  page,
}) => {
  const { pageErrors, consoleErrors } = trackErrors(page);
  await mockStatus(page);
  await installFakeMic(page, { initialSpeech: true });

  let n = 0;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((r) => {
    releaseFirst = r;
  });
  let releaseSecond!: () => void;
  const secondGate = new Promise<void>((r) => {
    releaseSecond = r;
  });
  let releaseThird!: () => void;
  const thirdGate = new Promise<void>((r) => {
    releaseThird = r;
  });

  await page.route("**/api/listen/suggest", async (route) => {
    const seq = ++n;
    if (seq === 1) {
      await firstGate;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          heard: "Quiet room",
          language: "en",
          quiet: true,
          cards: [aiCard("q1", "QUIET ROOM SHOULD NOT SHOW")],
          model: "gemini-3.5-flash-lite",
        }),
      });
      return;
    }
    if (seq === 2) {
      await secondGate;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "Upstream temporarily busy" }),
      });
      return;
    }
    await thirdGate;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        heard: "Recovered chat",
        language: "en",
        quiet: false,
        model: "gemini-3.5-flash-lite",
        cards: [aiCard("rec1", "AI recovered cleanly")],
      }),
    });
  });

  await page.goto("/");
  await expect(page.locator(".topic .opener")).toContainText("FIXTURE");
  const initialOpener = await page.locator(".topic .opener").innerText();

  await expect.poll(() => n, { timeout: 5_000 }).toBeGreaterThanOrEqual(1);
  const res1 = page.waitForResponse(
    (res) => res.url().includes("/api/listen/suggest") && res.status() === 200
  );
  releaseFirst();
  await res1;
  await expect.poll(() => n, { timeout: 5_000 }).toBeGreaterThanOrEqual(2);
  await expect(page.locator(".topic .opener")).toHaveText(initialOpener);

  const res2 = page.waitForResponse(
    (res) => res.url().includes("/api/listen/suggest") && res.status() === 503
  );
  releaseSecond();
  await res2;
  await expect.poll(() => n, { timeout: 5_000 }).toBeGreaterThanOrEqual(3);
  await expect(page.locator(".topic .opener")).toHaveText(initialOpener);
  await expect(page.locator(".err")).toHaveCount(0);

  const res3 = page.waitForResponse(
    (res) => res.url().includes("/api/listen/suggest") && res.status() === 200
  );
  releaseThird();
  await res3;
  // Recovered AI card folds silently into aiBank without auto-flipping the active sheet.
  await expect(page.locator(".topic .opener")).toHaveText(initialOpener);
  await expect
    .poll(
      async () =>
        (await readStoredListenState(page))?.aiBank?.some((c) => c.ref === "ai:rec1") ?? false,
      { timeout: 3_000 }
    )
    .toBe(true);
  await expect(page.locator(".err")).toHaveCount(0);
  expect(pageErrors).toEqual([]);
  expect(consoleErrors.filter((e) => !/Failed to load resource.*503/i.test(e))).toEqual([]);
});

test("(d) incoming ambient cards never auto-turn the active sheet and fold silently into aiBank while keeping mic stream alive", async ({
  page,
}) => {
  const { pageErrors, consoleErrors } = trackErrors(page);
  await mockStatus(page);
  await installFakeMic(page, { initialSpeech: false });

  let suggestCalls = 0;
  await page.route("**/api/listen/suggest", async (route) => {
    suggestCalls += 1;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        heard: "Weekend cooking",
        language: "en",
        quiet: false,
        model: "gemini-3.5-flash-lite",
        cards: [aiCard("grace1", "AI queued during read grace")],
      }),
    });
  });

  const catalogReady = page.waitForResponse(
    (res) => res.url().includes("/api/catalog") && res.status() === 200
  );
  await page.goto("/");
  await catalogReady;
  const firstFixture = await page.locator(".topic .opener").innerText();
  expect(firstFixture).toContain("FIXTURE");

  // Wait for mic stream acquisition on mount before checking stream reuse.
  await expect
    .poll(
      () =>
        page.evaluate(
          () =>
            (globalThis as unknown as { __CHATBOOK_FAKE_MIC__?: FakeMicApi })
              .__CHATBOOK_FAKE_MIC__?.getUserMediaCalls ?? 0
        ),
      { timeout: 3_000 }
    )
    .toBe(1);

  // User advances manually to a second fixture sheet.
  await page.keyboard.press("ArrowDown");
  await expect(page.locator(".topic .opener")).not.toHaveText(firstFixture);
  const secondFixture = await page.locator(".topic .opener").innerText();

  // Register response listener before enabling speech so fast windows never race (C-P2-3).
  const suggestRes = page.waitForResponse(
    (res) => res.url().includes("/api/listen/suggest") && res.status() === 200
  );
  await page.evaluate(() => {
    (
      globalThis as unknown as { __CHATBOOK_FAKE_MIC__?: FakeMicApi }
    ).__CHATBOOK_FAKE_MIC__?.setSpeech(true);
  });
  await suggestRes;
  expect(suggestCalls).toBeGreaterThanOrEqual(1);

  // Stop speech and verify `secondFixture` stayed calmly on screen without auto-flipping,
  // while the ambient card + cue folded silently into background `aiBank` + `ambientCues`.
  await page.evaluate(() => {
    (
      globalThis as unknown as { __CHATBOOK_FAKE_MIC__?: FakeMicApi }
    ).__CHATBOOK_FAKE_MIC__?.setSpeech(false);
  });
  await page.waitForTimeout(120);
  await expect(page.locator(".topic .opener")).toHaveText(secondFixture);
  await expect
    .poll(
      async () =>
        (await readStoredListenState(page))?.aiBank?.some((c) => c.ref === "ai:grace1") ?? false,
      { timeout: 3_000 }
    )
    .toBe(true);

  const afterCalls = await page.evaluate(
    () =>
      (globalThis as unknown as { __CHATBOOK_FAKE_MIC__?: FakeMicApi })
        .__CHATBOOK_FAKE_MIC__?.getUserMediaCalls ?? 0
  );
  expect(afterCalls).toBe(1);
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test("(e) iOS Safari unknown-permission fast NotAllowedError + suspended AudioContext recovers on natural sheet tap/gesture", async ({
  page,
}) => {
  const { pageErrors, consoleErrors } = trackErrors(page);
  await mockStatus(page);
  await installFakeMic(page, {
    initialSpeech: true,
    initialPermission: "unknown",
    initialAudioContextState: "suspended",
    rejectName: "NotAllowedError",
    rejectCount: 1,
    rejectDelayMs: 0,
  });

  const bodies: SuggestBody[] = [];
  await page.route("**/api/listen/suggest", (route) => {
    bodies.push((route.request().postDataJSON() ?? {}) as SuggestBody);
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        heard: "after gesture",
        language: "en",
        quiet: false,
        model: "gemini-3.5-flash-lite",
        cards: [aiCard("g1", "AI AFTER GESTURE")],
      }),
    });
  });

  await page.goto("/");
  await expect(page.locator(".topic .opener")).toContainText("FIXTURE");
  await expect
    .poll(
      () =>
        page.evaluate(
          () =>
            (globalThis as unknown as { __CHATBOOK_FAKE_MIC__?: FakeMicApi })
              .__CHATBOOK_FAKE_MIC__?.getUserMediaCalls ?? 0
        ),
      { timeout: 3_000 }
    )
    .toBe(1);

  await expect(page.locator(".mic-hint")).toHaveCount(0);
  await expect(page.locator(".err")).toHaveCount(0);
  await expect(page.locator("button")).toHaveCount(0);

  // pointerdown / touchstart alone must NOT consume the gesture before pointerup/touchend/click.
  await page.evaluate(() => {
    interface EventCtor {
      new (type: string, init?: { bubbles?: boolean }): unknown;
    }
    const h = globalThis as unknown as {
      Event: EventCtor;
      document: { body: { dispatchEvent: (ev: unknown) => void } };
    };
    h.document.body.dispatchEvent(new h.Event("pointerdown", { bubbles: true }));
    h.document.body.dispatchEvent(new h.Event("touchstart", { bubbles: true }));
  });
  const callsAfterDownOnly = await page.evaluate(
    () =>
      (globalThis as unknown as { __CHATBOOK_FAKE_MIC__?: FakeMicApi })
        .__CHATBOOK_FAKE_MIC__?.getUserMediaCalls ?? 0
  );
  expect(callsAfterDownOnly).toBe(1);

  // Tapping the full-screen paper sheet dispatches pointerup/click -> acquires stream & resumes AudioContext.
  const initialOpener = await page.locator(".topic .opener").innerText();
  await page.locator(".pick-card").click();
  await expect.poll(() => bodies.length, { timeout: 6_000 }).toBeGreaterThanOrEqual(1);
  await expect(page.locator(".topic .opener")).toHaveText(initialOpener);
  await expect
    .poll(
      async () =>
        (await readStoredListenState(page))?.aiBank?.some((c) => c.ref === "ai:g1") ?? false,
      { timeout: 3_000 }
    )
    .toBe(true);

  const ctxState = await page.evaluate(
    () =>
      (globalThis as unknown as { __CHATBOOK_FAKE_MIC__?: FakeMicApi })
        .__CHATBOOK_FAKE_MIC__?.audioContextState
  );
  expect(ctxState).toBe("running");
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test("(f) explicit mic denial degrades 100% silently with zero .mic-hint, zero .err, and zero phone overflow", async ({
  page,
}) => {
  const { pageErrors, consoleErrors } = trackErrors(page);
  await mockStatus(page);
  await installFakeMic(page, {
    initialSpeech: true,
    initialPermission: "denied",
    rejectName: "NotAllowedError",
  });

  const catalogReady = page.waitForResponse(
    (res) => res.url().includes("/api/catalog") && res.status() === 200
  );
  await page.goto("/");
  await catalogReady;
  const first = await page.locator(".topic .opener").innerText();
  expect(first).toContain("FIXTURE");

  await expect(page.locator(".mic-hint")).toHaveCount(0);
  await expect(page.locator(".err")).toHaveCount(0);
  await expect(page.locator("button")).toHaveCount(0);

  await page.keyboard.press("ArrowDown");
  await expect(page.locator(".topic .opener")).not.toHaveText(first);

  const over = await overflow(page);
  expect(over.x).toBe(0);
  expect(over.y).toBe(0);
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test("(g) suspended AudioContext fails open without false quiet-room engagement (B-P0-1) and visibilitychange pauses/resumes cleanly", async ({
  page,
}) => {
  const { pageErrors, consoleErrors } = trackErrors(page);
  await page.addInitScript(() => {
    const g = globalThis as unknown as {
      __CHATBOOK_STORE_CONFIG__?: Record<string, number>;
    };
    g.__CHATBOOK_STORE_CONFIG__ = {
      ...(g.__CHATBOOK_STORE_CONFIG__ ?? {}),
      quickSkipMaxMs: 60,
      engageWithAudioMinMs: 220,
      engageMinMs: 60_000,
    };
  });
  await mockStatus(page);
  await installFakeMic(page, {
    initialSpeech: false,
    initialPermission: "granted",
    initialAudioContextState: "suspended",
  });

  let allowNonQuiet = false;
  let quietSuggestCount = 0;
  let suggestCount = 0;
  await page.route("**/api/listen/suggest", (route) => {
    if (!allowNonQuiet) {
      quietSuggestCount += 1;
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          heard: "Quiet room",
          language: "en",
          quiet: true,
          cards: [],
          model: "gemini-3.5-flash-lite",
        }),
      });
    }
    suggestCount += 1;
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        heard: "Suspended fail-open chat",
        language: "en",
        quiet: false,
        model: "gemini-3.5-flash-lite",
        cards: [aiCard(`sf-${suggestCount}`, `AI fail-open ${suggestCount}`)],
      }),
    });
  });

  await page.goto("/");
  await expect(page.locator(".topic .opener")).toContainText("FIXTURE");
  // Fail-open unmeasured window returning quiet:true MUST NOT mark speech detected or settle false like (B-P0-1).
  await expect.poll(() => quietSuggestCount, { timeout: 5_000 }).toBeGreaterThanOrEqual(1);
  await page.waitForTimeout(300);
  expect(Object.keys((await readStoredListenState(page))?.feedback ?? {})).toHaveLength(0);

  // Once server confirms real speech (quiet:false + cards) under fail-open, suggestions ingest and audio+dwell settles like.
  allowNonQuiet = true;
  await expect.poll(() => suggestCount, { timeout: 5_000 }).toBeGreaterThanOrEqual(1);
  await expect
    .poll(async () => (await readStoredListenState(page))?.aiBank?.length ?? 0, {
      timeout: 3_000,
    })
    .toBeGreaterThanOrEqual(1);
  await expect
    .poll(
      async () =>
        Object.values((await readStoredListenState(page))?.feedback ?? {}).some(
          (f) => f.kind === "like"
        ),
      { timeout: 3_000 }
    )
    .toBe(true);

  await page.evaluate(() => {
    interface EventCtor {
      new (type: string): unknown;
    }
    const h = globalThis as unknown as {
      Event: EventCtor;
      document: { dispatchEvent: (ev: unknown) => void };
    };
    Object.defineProperty(h.document, "hidden", { configurable: true, value: true });
    h.document.dispatchEvent(new h.Event("visibilitychange"));
  });
  await expect
    .poll(
      () =>
        page.evaluate(
          () =>
            (globalThis as unknown as { __CHATBOOK_FAKE_MIC__?: FakeMicApi })
              .__CHATBOOK_FAKE_MIC__?.activeRecorders ?? -1
        ),
      { timeout: 3_000 }
    )
    .toBe(0);

  const countWhileHidden = suggestCount;
  await page.waitForTimeout(600);
  expect(suggestCount).toBe(countWhileHidden);

  await page.evaluate(() => {
    interface EventCtor {
      new (type: string): unknown;
    }
    const h = globalThis as unknown as {
      Event: EventCtor;
      document: { dispatchEvent: (ev: unknown) => void };
    };
    Object.defineProperty(h.document, "hidden", { configurable: true, value: false });
    h.document.dispatchEvent(new h.Event("visibilitychange"));
  });
  await expect
    .poll(() => suggestCount, { timeout: 5_000 })
    .toBeGreaterThan(countWhileHidden);

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test("(h) slow (>=350ms) prompt dismissal when Permissions API is unknown classifies as denied silently without retry storms", async ({
  page,
}) => {
  const { pageErrors, consoleErrors } = trackErrors(page);
  await mockStatus(page);
  await installFakeMic(page, {
    initialSpeech: true,
    initialPermission: "unknown",
    rejectName: "NotAllowedError",
    rejectDelayMs: 420,
  });

  await page.goto("/");
  await expect(page.locator(".topic .opener")).toContainText("FIXTURE");
  await page.waitForTimeout(600);
  await expect(page.locator(".mic-hint")).toHaveCount(0);
  await expect(page.locator(".err")).toHaveCount(0);
  await expect(page.locator("button")).toHaveCount(0);

  const calls = await page.evaluate(
    () =>
      (globalThis as unknown as { __CHATBOOK_FAKE_MIC__?: FakeMicApi })
        .__CHATBOOK_FAKE_MIC__?.getUserMediaCalls ?? 0
  );
  expect(calls).toBe(1);
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test("(i) pauses dwell while setInteractionLocked(true) during active vertical drag, buffers incoming ambient suggestions until window blur, and settles audio+dwell engagement after unlock (B-P1-1, C-P1-3)", async ({
  page,
  isMobile,
}) => {
  const { pageErrors, consoleErrors } = trackErrors(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addInitScript(() => {
    const g = globalThis as unknown as {
      __CHATBOOK_STORE_CONFIG__?: Record<string, number>;
    };
    g.__CHATBOOK_STORE_CONFIG__ = {
      ...(g.__CHATBOOK_STORE_CONFIG__ ?? {}),
      quickSkipMaxMs: 60,
      engageWithAudioMinMs: 1_800,
      engageMinMs: 60_000,
    };
  });
  await mockStatus(page);
  await installFakeMic(page, { initialSpeech: false });

  let suggestCount = 0;
  await page.route("**/api/listen/suggest", async (route) => {
    suggestCount += 1;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        heard: "Mid-drag table chat",
        language: "en",
        quiet: false,
        model: "gemini-3.5-flash-lite",
        cards: [aiCard("blur-flush-1", "AI flushed on window blur")],
      }),
    });
  });

  const catalogReady = page.waitForResponse(
    (res) => res.url().includes("/api/catalog") && res.status() === 200
  );
  await page.goto("/");
  await catalogReady;
  const initialOpener = (await page.locator(".topic .opener").innerText()).trim();
  expect(initialOpener).toContain("FIXTURE");

  // Immediately begin and hold an active vertical upward drag (well before engageWithAudioMinMs = 1800ms).
  const box = await page.locator(".pick-card").boundingBox();
  expect(box).not.toBeNull();
  const startX = Math.round(box!.x + box!.width / 2);
  const startY = Math.round(box!.y + box!.height / 2);

  if (isMobile) {
    await page.evaluate(
      ({ sx, sy }: { sx: number; sy: number }) => {
        interface EventCtor {
          new (
            type: string,
            init?: { bubbles?: boolean; cancelable?: boolean }
          ): object;
        }
        interface TargetEl {
          dispatchEvent: (ev: object) => boolean;
        }
        const h = globalThis as unknown as {
          Event: EventCtor;
          document: { querySelector: (sel: string) => TargetEl | null };
        };
        const target = h.document.querySelector(".pick-card");
        if (!target) throw new Error(".pick-card missing");
        const fire = (type: string, x: number, y: number) => {
          const touch = {
            identifier: 1,
            target,
            clientX: x,
            clientY: y,
            pageX: x,
            pageY: y,
          };
          const ev = new h.Event(type, { bubbles: true, cancelable: true });
          Object.defineProperty(ev, "changedTouches", { value: [touch] });
          Object.defineProperty(ev, "touches", { value: [touch] });
          Object.defineProperty(ev, "targetTouches", { value: [touch] });
          target.dispatchEvent(ev);
        };
        fire("touchstart", sx, sy);
        fire("touchmove", sx, sy - 48);
      },
      { sx: startX, sy: startY }
    );
  } else {
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX, startY - 48, { steps: 3 });
  }

  // Deliver an ambient suggestion while dragRef.current !== null (interactionLocked === true).
  const dragSuggestRes = page.waitForResponse(
    (res) => res.url().includes("/api/listen/suggest") && res.status() === 200
  );
  await page.evaluate(() => {
    (
      globalThis as unknown as { __CHATBOOK_FAKE_MIC__?: FakeMicApi }
    ).__CHATBOOK_FAKE_MIC__?.setSpeech(true);
  });
  await dragSuggestRes;
  await page.evaluate(() => {
    (
      globalThis as unknown as { __CHATBOOK_FAKE_MIC__?: FakeMicApi }
    ).__CHATBOOK_FAKE_MIC__?.setSpeech(false);
  });
  expect(suggestCount).toBeGreaterThanOrEqual(1);

  // Hold drag for 1,900ms (> 1,800ms in wall time): setInteractionLocked(true) MUST keep dwell paused,
  // so like has NOT settled mid-drag and incoming AI cards remain buffered!
  await page.waitForTimeout(1_900);
  await expect(page.locator(".topic .opener")).toHaveText(initialOpener);
  const midDragState = await readStoredListenState(page);
  expect(
    Object.values(midDragState?.feedback ?? {}).some(
      (f) => f.kind === "like" && f.opener === initialOpener
    )
  ).toBe(false);
  expect(
    midDragState?.aiBank?.some((c) => c.ref === "ai:blur-flush-1") ?? false
  ).toBe(false);

  // Window blur cancels the active drag (unlocking & resuming dwell) AND flushes bufferedAmbient into aiBank.
  await page.evaluate(() => {
    interface EventCtor {
      new (type: string): unknown;
    }
    const h = globalThis as unknown as {
      Event: EventCtor;
      window: { dispatchEvent: (ev: unknown) => boolean };
    };
    h.window.dispatchEvent(new h.Event("blur"));
  });

  if (!isMobile) {
    await page.mouse.up();
  }
  await expect(page.locator(".topic .opener")).toHaveText(initialOpener);
  await expect
    .poll(
      async () =>
        (await readStoredListenState(page))?.aiBank?.some((c) => c.ref === "ai:blur-flush-1") ??
        false,
      { timeout: 3_000 }
    )
    .toBe(true);

  // Now dwell unlocked past engageWithAudioMinMs (1,800ms) and advance -> settles implicit like on initialOpener!
  await page.waitForTimeout(1_850);
  await page.keyboard.press("ArrowDown");
  await expect(page.locator(".topic .opener")).not.toHaveText(initialOpener);
  await expect
    .poll(
      async () =>
        Object.values((await readStoredListenState(page))?.feedback ?? {}).some(
          (f) => f.kind === "like" && f.opener === initialOpener
        ),
      { timeout: 3_000 }
    )
    .toBe(true);
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
