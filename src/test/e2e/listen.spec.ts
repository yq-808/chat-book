/**
 * Zero-button continuous ambient listening E2E specs.
 *
 * Stubs `mediaDevices`, `MediaRecorder`, `AudioContext`/`AnalyserNode`, and
 * `permissions.query` deterministically in the browser and intercepts
 * `/api/listen/status` + `/api/listen/suggest` to verify continuous rolling
 * windows, silence skipping, quiet-room & 503 resilience, tone propagation
 * with stale-request abort, iOS Safari gesture-gated autoplay + suspended
 * `AudioContext` recovery, `permissions.query` unsupported (`"unknown"`)
 * elapsed-time classification, `visibilitychange` pause/resume, and explicit
 * mic-denial degradation.
 */

import { expect, test, type Page } from "@playwright/test";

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
  sourceTitle = "From chat",
  followup = "Anyone else feel that way?"
) => ({
  ref: `ai:${id}`,
  sourceId: "ai-listen",
  sourceTitle,
  sourceEmoji: "✨",
  liked: false,
  topic: { id, opener, followups: [followup], depth: "medium", note: "1 / 1" },
});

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
      manualReadGraceMs: 4000,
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
        // On iOS Safari, createSpeechMonitor's mount-time `ctx.resume()` stays
        // suspended until a user gesture invokes `monitor.resume()`.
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

test("(a) auto-starts continuous ambient listening, runs >=2 cycles, preserves history, never dims card", async ({
  page,
  isMobile,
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
  await expect(page.locator(".strip button")).toHaveCount(2);
  await expect(page.locator(".card-actions button")).toHaveCount(3);
  await expect(page.locator(".topic button")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /listen|record|stop/i })).toHaveCount(0);

  const countAtReady = calls.length;
  await expect
    .poll(() => calls.length, { timeout: 10_000 })
    .toBeGreaterThanOrEqual(Math.max(2, countAtReady + 1));
  expect(sawWaiting).toBe(false);
  expect(calls[0]?.xrw).toBe("XMLHttpRequest");
  expect(calls[1]?.xrw).toBe("XMLHttpRequest");
  expect(calls[1]?.body.previousHeard).toBe("heard cycle 1");

  await expect(page.locator(".topic .opener")).toContainText("AI cycle");
  await expect(page.locator(".pick-count")).toHaveText("From your chat · swipe right or left");

  // Walk queued AI ideas forward, and walk back to recover the original fixture card.
  const currentAi = await page.locator(".topic .opener").innerText();
  await page.keyboard.press("ArrowDown");
  await expect(page.locator(".topic .opener")).not.toHaveText(currentAi);

  await expect(async () => {
    if ((await page.locator(".topic .opener").innerText()) === initialFixture) return;
    await page.keyboard.press("ArrowUp");
    throw new Error("walking back to initial fixture card");
  }).toPass({ timeout: 5_000 });

  const over = await overflow(page);
  expect(over.x).toBeLessThanOrEqual(1);
  if (isMobile) expect(over.y).toBeLessThanOrEqual(1);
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
  await page.waitForTimeout(750);
  expect(count).toBe(0);

  await page.evaluate(() => {
    (
      globalThis as unknown as { __CHATBOOK_FAKE_MIC__?: FakeMicApi }
    ).__CHATBOOK_FAKE_MIC__?.setSpeech(true);
  });

  await expect.poll(() => count, { timeout: 5_000 }).toBeGreaterThanOrEqual(1);
  await expect(page.locator(".topic .opener")).toHaveText("AI after speech started");
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test("(c) leaves active card untouched on quiet: true and silently backs off on 503", async ({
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

  // Wait for request #1 to arrive, release it, and wait until request #2 arrives
  // (proving the browser finished processing #1's `quiet: true` payload) while #2 is still held.
  await expect.poll(() => n, { timeout: 5_000 }).toBeGreaterThanOrEqual(1);
  const res1 = page.waitForResponse(
    (res) => res.url().includes("/api/listen/suggest") && res.status() === 200
  );
  releaseFirst();
  await res1;
  await expect.poll(() => n, { timeout: 5_000 }).toBeGreaterThanOrEqual(2);
  await expect(page.locator(".topic .opener")).toHaveText(initialOpener);

  // Release request #2 (503), wait for its response and request #3's post-backoff arrival,
  // and verify zero `.err` banner appeared in the UI.
  const res2 = page.waitForResponse(
    (res) => res.url().includes("/api/listen/suggest") && res.status() === 503
  );
  releaseSecond();
  await res2;
  await expect.poll(() => n, { timeout: 5_000 }).toBeGreaterThanOrEqual(3);
  await expect(page.locator(".topic .opener")).toHaveText(initialOpener);
  await expect(page.locator(".err")).toHaveCount(0);

  // Release request #3 and verify clean recovery.
  releaseThird();
  await expect(page.locator(".topic .opener")).toHaveText("AI recovered cleanly");
  await expect(page.locator(".err")).toHaveCount(0);
  expect(pageErrors).toEqual([]);
  expect(consoleErrors.filter((e) => !/Failed to load resource.*503/i.test(e))).toEqual([]);
});

test("(d) clicking Fun aborts in-flight suggest, keeps mic alive, never flashes stale card, sends tone: fun", async ({
  page,
}) => {
  const { pageErrors, consoleErrors } = trackErrors(page);
  await mockStatus(page);
  await installFakeMic(page, { initialSpeech: true });

  const bodies: SuggestBody[] = [];
  let abortedSuggestRequests = 0;
  page.on("requestfailed", (req) => {
    if (req.url().includes("/api/listen/suggest")) {
      abortedSuggestRequests += 1;
    }
  });

  let releaseFirst!: () => void;
  const firstPending = new Promise<void>((r) => {
    releaseFirst = r;
  });
  let releaseSecond!: () => void;
  const secondPending = new Promise<void>((r) => {
    releaseSecond = r;
  });

  await page.route("**/api/listen/suggest", async (route) => {
    const body = (route.request().postDataJSON() ?? {}) as SuggestBody;
    const seq = bodies.push(body);
    if (seq === 1) {
      await firstPending;
      try {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            heard: "stale",
            language: "en",
            quiet: false,
            model: "gemini-3.5-flash-lite",
            cards: [aiCard("stale", "STALE PRE-FUN OPENER")],
          }),
        });
      } catch {
        // Request #1 was already aborted on the client by notifyToneChange("fun").
      }
      return;
    }
    if (seq === 2) {
      await secondPending;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        heard: "fun chat",
        language: "en",
        quiet: false,
        model: "gemini-3.5-flash-lite",
        cards: [aiCard("fun1", "FRESH FUN OPENER")],
      }),
    });
  });

  await page.goto("/");
  await expect(page.locator(".topic .opener")).toContainText("FIXTURE");
  await expect.poll(() => bodies.length, { timeout: 5_000 }).toBeGreaterThanOrEqual(1);

  // Record every opener string rendered into the DOM from this moment onward (C-3).
  await page.evaluate(() => {
    interface NodeLike {
      textContent: string | null;
    }
    interface ObserverCtor {
      new (cb: () => void): {
        observe: (target: unknown, opts: { childList: boolean; subtree: boolean; characterData: boolean }) => void;
      };
    }
    interface DomHost {
      __CHATBOOK_SEEN_OPENERS__?: string[];
      MutationObserver: ObserverCtor;
      document: {
        body: unknown;
        querySelector: (sel: string) => NodeLike | null;
      };
    }
    const h = globalThis as unknown as DomHost;
    const seen: string[] = [];
    const snap = () => {
      const text = h.document.querySelector(".topic .opener")?.textContent?.trim();
      if (text && seen[seen.length - 1] !== text) seen.push(text);
    };
    snap();
    const obs = new h.MutationObserver(snap);
    obs.observe(h.document.body, { childList: true, subtree: true, characterData: true });
    h.__CHATBOOK_SEEN_OPENERS__ = seen;
  });

  const beforeCalls = await page.evaluate(
    () =>
      (globalThis as unknown as { __CHATBOOK_FAKE_MIC__?: FakeMicApi })
        .__CHATBOOK_FAKE_MIC__?.getUserMediaCalls ?? 0
  );

  await page.getByRole("button", { name: "Fun", exact: true }).click();
  await expect(page.locator(".pick-count")).toContainText("3 to choose from");

  // Finding A-5 / B-1: clicking Fun must abort the in-flight pre-Fun suggest request.
  await expect.poll(() => abortedSuggestRequests, { timeout: 3_000 }).toBeGreaterThanOrEqual(1);
  releaseFirst();

  // Hold request #2 on secondPending so we can verify no stale card ever flashed before #2 settles.
  await expect.poll(() => bodies.length, { timeout: 6_000 }).toBeGreaterThanOrEqual(2);
  await expect(page.locator(".topic .opener")).toContainText("FIXTURE");
  const seenBeforeSecond = await page.evaluate(
    () =>
      (globalThis as unknown as { __CHATBOOK_SEEN_OPENERS__?: string[] })
        .__CHATBOOK_SEEN_OPENERS__ ?? []
  );
  expect(seenBeforeSecond).not.toContain("STALE PRE-FUN OPENER");

  releaseSecond();
  await expect(page.locator(".topic .opener")).toHaveText("FRESH FUN OPENER");

  const afterCalls = await page.evaluate(
    () =>
      (globalThis as unknown as { __CHATBOOK_FAKE_MIC__?: FakeMicApi })
        .__CHATBOOK_FAKE_MIC__?.getUserMediaCalls ?? 0
  );
  const seenAll = await page.evaluate(
    () =>
      (globalThis as unknown as { __CHATBOOK_SEEN_OPENERS__?: string[] })
        .__CHATBOOK_SEEN_OPENERS__ ?? []
  );

  expect(afterCalls).toBe(beforeCalls);
  expect(bodies[1]?.tone).toBe("fun");
  expect(seenAll).not.toContain("STALE PRE-FUN OPENER");
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test("(e) iOS Safari unknown-permission fast NotAllowedError + suspended AudioContext recovers on user activation (A-2, A-3, C-4)", async ({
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
        cards: [aiCard("g1", "AI FUN AFTER GESTURE")],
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

  // Fast (<150ms) mount NotAllowedError with unknown permission must enter gesture-required, NOT denied.
  await expect(page.locator(".mic-hint")).toHaveCount(0);
  await expect(page.locator(".err")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /listen|record|stop/i })).toHaveCount(0);

  // Finding A-2: pointerdown / touchstart alone must NOT consume the gesture before pointerup/touchend/click.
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

  // Clicking Fun dispatches pointerup/click, acquiring the stream and resuming AudioContext to "running".
  await page.getByRole("button", { name: "Fun", exact: true }).click();
  await expect.poll(() => bodies.length, { timeout: 6_000 }).toBeGreaterThanOrEqual(1);
  expect(bodies[0]?.tone).toBe("fun");
  await expect(page.locator(".topic .opener")).toHaveText("AI FUN AFTER GESTURE");

  const ctxState = await page.evaluate(
    () =>
      (globalThis as unknown as { __CHATBOOK_FAKE_MIC__?: FakeMicApi })
        .__CHATBOOK_FAKE_MIC__?.audioContextState
  );
  expect(ctxState).toBe("running");
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test("(f) explicit mic denial shows only understated .mic-hint with zero phone overflow", async ({
  page,
  isMobile,
}) => {
  const { pageErrors, consoleErrors } = trackErrors(page);
  await mockStatus(page);
  await installFakeMic(page, {
    initialSpeech: true,
    initialPermission: "denied",
    rejectName: "NotAllowedError",
  });

  await page.goto("/");
  await expect(page.locator(".topic .opener")).toContainText("FIXTURE");
  await expect(page.locator(".mic-hint")).toBeVisible();
  await expect(page.locator(".mic-hint")).toHaveText(
    "Mic access is off — allow it in browser settings for live updates."
  );
  await expect(page.locator(".err")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /listen|record|stop/i })).toHaveCount(0);

  await page.getByRole("button", { name: "Fun", exact: true }).click();
  await expect(page.locator(".pick-count")).toContainText("3 to choose from");
  await page.getByRole("button", { name: "Real", exact: true }).click();
  await expect(page.locator(".pick-count")).toContainText("3 to choose from");

  const over = await overflow(page);
  expect(over.x).toBeLessThanOrEqual(1);
  if (isMobile) expect(over.y).toBeLessThanOrEqual(1);
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test("(g) suspended AudioContext fails open before tap and visibilitychange pauses/resumes cleanly (C-4, C-8)", async ({
  page,
}) => {
  const { pageErrors, consoleErrors } = trackErrors(page);
  await mockStatus(page);
  await installFakeMic(page, {
    initialSpeech: false,
    initialPermission: "granted",
    initialAudioContextState: "suspended",
  });

  let suggestCount = 0;
  await page.route("**/api/listen/suggest", (route) => {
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

  // 1. Suspended AudioContext before first tap MUST fail open even when FakeAnalyser outputs silence (C-4).
  await page.goto("/");
  await expect(page.locator(".topic .opener")).toContainText("FIXTURE");
  await expect.poll(() => suggestCount, { timeout: 5_000 }).toBeGreaterThanOrEqual(1);
  await expect(page.locator(".topic .opener")).toContainText("AI fail-open");

  // 2. Hiding the tab tears down active recorders and pauses rolling windows; showing resumes cleanly (C-8).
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

test("(h) slow (>=350ms) prompt dismissal when Permissions API is unknown classifies as denied (A-3)", async ({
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
  await expect(page.locator(".mic-hint")).toBeVisible();
  await expect(page.locator(".mic-hint")).toHaveText(
    "Mic access is off — allow it in browser settings for live updates."
  );
  await expect(page.locator(".err")).toHaveCount(0);
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
