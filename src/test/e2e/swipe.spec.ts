/**
 * Pure 1:1 Vertical Paper-Shift-Up gesture specs on the full-screen movable
 * writing-paper sheet.
 *
 * Verifies:
 *  1. Zero `.swipe-stamp` and zero `👍` / `👎` anywhere in the DOM; 1:1 upward
 *     drag (`dy = -54`) moves straight up (`ty < -35`, `tx === 0`, `angleDeg === 0`,
 *     `opacity === 1`, `--edge-alpha > 0`), reveals `.underlay-sheet`, and does
 *     not commit before lift.
 *  2. Short slow upward drag & mid-range slow upward drag (`[30px, 68px)` with
 *     `vy > -0.38`) snap back cleanly to `ty = 0`.
 *  3. Reverse-downward flick velocity veto (`vy >= 0.25`) cancels upward drags
 *     even when lifted past the `68px` commit threshold.
 *  4. Upward drag (`dy = -120`) glides sheet off the top of the screen, promotes
 *     `.underlay-sheet` synchronously via `useLayoutEffect` with zero flash, and
 *     implicitly records quick-skip in background & `/api/feedback/sync`.
 *  5. Quick upward velocity flick (`dy = -48` in `<80ms`) commits shift-up below
 *     the `68px` distance threshold, and sustained visible dwell + upward shift
 *     records implicit positive engagement (`like` + cooldown).
 *  6. Downward drag (`dy = +120`) resists gently (`<= 36px`) and snaps back at
 *     `deck.at === 0`, and navigates back (`back()`) when `deck.at > 0` without
 *     recording skip.
 *  7. Horizontal drag (`dx = ±120, dy = 0`) does NOT move `.deal`, does NOT
 *     reveal `.underlay-sheet`, and does NOT switch cards.
 *  8. 24px iOS Safari screen edge-zone guard (`x = 8` / `innerWidth - 8`),
 *     active vertical drag blocking concurrent keyboard shortcuts, multi-touch
 *     `Touch.identifier` isolation, and `touchcancel` cleanup.
 *  9. At `MAX_DECK_HISTORY = 40` on a 1-card pool (`currentKey` unchanged after
 *     wrap deal), `commitShiftUp` settles `.deal` cleanly back to `ty = 0, opacity = 1`.
 * 10. Desktop mouse vertical drag follows 1:1 upward without tilt, commits
 *     shift-up, and downward mouse drag walks back cleanly.
 */

import { expect, test, type Page } from "@playwright/test";
import { isolateTestState, type IsolateTestStateOptions, type SyncedEvent } from "./helpers.js";

// Narrow browser globals so `tsc -p tsconfig.typecheck.json` stays on `lib: ["ES2022"]`.
interface LocalElement {
  dispatchEvent(ev: object): boolean;
  textContent?: string | null;
}
declare const document: {
  body: { textContent: string | null };
  querySelector(selector: string): LocalElement | null;
};
declare const window: { innerWidth: number };
declare function getComputedStyle(el: LocalElement): {
  transform: string;
  opacity: string;
  visibility: string;
  getPropertyValue(name: string): string;
};
declare function requestAnimationFrame(cb: (t: number) => void): number;
declare function setTimeout(cb: () => void, ms: number): number;
declare const Event: new (
  type: string,
  init?: { bubbles?: boolean; cancelable?: boolean }
) => object;

interface TransformReadout {
  tx: number;
  ty: number;
  angleDeg: number;
  opacity: number;
  edgeAlpha: number;
}

interface StoredState {
  catalog?: Array<{ ref: string }>;
  feedback?: Record<string, { ref: string; kind: "like" | "dislike"; opener?: string }>;
  likedCooldowns?: Record<string, { ref: string; opener?: string }>;
}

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

async function readDealTransform(page: Page): Promise<TransformReadout> {
  return page.evaluate(() => {
    const el = document.querySelector(".deal");
    if (!el) return { tx: 0, ty: 0, angleDeg: 0, opacity: 1, edgeAlpha: 0 };
    const cs = getComputedStyle(el);
    const t = cs.transform;
    let tx = 0;
    let ty = 0;
    let angleDeg = 0;
    if (t && t !== "none") {
      const parts = t
        .slice(t.indexOf("(") + 1, t.lastIndexOf(")"))
        .split(",")
        .map((n) => Number(n.trim()));
      if (t.startsWith("matrix3d(") && parts.length >= 14) {
        tx = parts[12] ?? 0;
        ty = parts[13] ?? 0;
        angleDeg = Math.atan2(parts[1] ?? 0, parts[0] ?? 1) * (180 / Math.PI);
      } else if (parts.length >= 6) {
        tx = parts[4] ?? 0;
        ty = parts[5] ?? 0;
        angleDeg = Math.atan2(parts[1] ?? 0, parts[0] ?? 1) * (180 / Math.PI);
      }
    }
    const rawOpacity = cs.opacity.trim();
    const cleanZero = (v: number) => (Object.is(v, -0) ? 0 : v);
    return {
      tx: cleanZero(tx),
      ty: cleanZero(ty),
      angleDeg: cleanZero(angleDeg),
      opacity: rawOpacity === "" ? 1 : Number(rawOpacity),
      edgeAlpha: Number(cs.getPropertyValue("--edge-alpha").trim() || "0"),
    };
  });
}

async function dispatchTouchDrag(
  page: Page,
  opts: {
    startX?: number;
    startY?: number;
    dx?: number;
    dy: number;
    steps?: number;
    stepDelayMs?: number;
    lift?: boolean;
    touchId?: number;
  }
): Promise<void> {
  await page.evaluate(
    async ({
      startX,
      startY,
      dx,
      dy,
      steps,
      stepDelayMs,
      lift,
      touchId,
    }: {
      startX: number;
      startY: number;
      dx: number;
      dy: number;
      steps: number;
      stepDelayMs: number;
      lift: boolean;
      touchId: number;
    }) => {
      const target = document.querySelector(".pick-card");
      if (!target) throw new Error(".pick-card not found");

      const fire = (type: string, x: number, y: number, active: boolean) => {
        const touch = {
          identifier: touchId,
          target,
          clientX: x,
          clientY: y,
          pageX: x,
          pageY: y,
        };
        const ev = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(ev, "changedTouches", { value: [touch] });
        Object.defineProperty(ev, "touches", { value: active ? [touch] : [] });
        Object.defineProperty(ev, "targetTouches", { value: active ? [touch] : [] });
        target.dispatchEvent(ev);
      };

      const wait = () =>
        stepDelayMs > 0
          ? new Promise<void>((resolve) => setTimeout(resolve, stepDelayMs))
          : new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

      fire("touchstart", startX, startY, true);
      for (let i = 1; i <= steps; i += 1) {
        await wait();
        const frac = i / steps;
        fire("touchmove", startX + dx * frac, startY + dy * frac, true);
      }
      if (lift) {
        await wait();
        fire("touchend", startX + dx, startY + dy, false);
      }
    },
    {
      startX: opts.startX ?? 195,
      startY: opts.startY ?? 440,
      dx: opts.dx ?? 0,
      dy: opts.dy,
      steps: opts.steps ?? 4,
      stepDelayMs: opts.stepDelayMs ?? 16,
      lift: opts.lift ?? true,
      touchId: opts.touchId ?? 1,
    }
  );
}

async function setupMobilePage(
  page: Page,
  opts: IsolateTestStateOptions = {}
): Promise<{ syncedEvents: SyncedEvent[] }> {
  const { syncedEvents } = await isolateTestState(page, opts);
  const catalogReady = page.waitForResponse(
    (res) => res.url().includes("/api/catalog") && res.status() === 200
  );
  await page.goto("/");
  await catalogReady;
  await expect(page.locator(".topic .opener")).toBeVisible();
  return { syncedEvents };
}

test.describe("Pure vertical paper-shift-up touch gestures", () => {
  test("1. zero .swipe-stamp / zero thumbs in DOM; follows upward drag 1:1 with zero tilt, solid opacity, and underlay reveal without committing before lift", async ({
    page,
    isMobile,
  }) => {
    test.skip(!isMobile, "touch gesture physics run on the phone project");
    await setupMobilePage(page);

    await expect(page.locator(".swipe-stamp")).toHaveCount(0);
    const hasThumbs = await page.evaluate(() => {
      const text = document.body.textContent ?? "";
      return text.includes("\u{1F44D}") || text.includes("\u{1F44E}");
    });
    expect(hasThumbs).toBe(false);

    const before = await page.locator(".topic .opener").innerText();
    await dispatchTouchDrag(page, { dy: -54, steps: 4, stepDelayMs: 20, lift: false });
    const mid = await readDealTransform(page);
    expect(mid.ty).toBeLessThan(-35);
    expect(mid.tx).toBe(0);
    expect(mid.angleDeg).toBe(0);
    expect(mid.opacity).toBe(1);
    expect(mid.edgeAlpha).toBeGreaterThan(0.8);

    const underlayState = await page.evaluate(() => {
      const u = document.querySelector(".underlay-sheet");
      return u ? getComputedStyle(u).visibility : "missing";
    });
    expect(underlayState).toBe("visible");
    await expect(page.locator(".topic .opener")).toHaveText(before);

    await page.evaluate(() => {
      const target = document.querySelector(".pick-card");
      if (!target) return;
      const touch = {
        identifier: 1,
        target,
        clientX: 195,
        clientY: 386,
        pageX: 195,
        pageY: 386,
      };
      const ev = new Event("touchcancel", { bubbles: true, cancelable: true });
      Object.defineProperty(ev, "changedTouches", { value: [touch] });
      Object.defineProperty(ev, "touches", { value: [] });
      Object.defineProperty(ev, "targetTouches", { value: [] });
      target.dispatchEvent(ev);
    });
    await expect.poll(async () => Math.abs((await readDealTransform(page)).ty)).toBeLessThan(1);
  });

  test("2. short and mid-range slow upward drags below commit threshold snap back cleanly to ty = 0", async ({
    page,
    isMobile,
  }) => {
    test.skip(!isMobile, "touch gesture physics run on the phone project");
    await setupMobilePage(page);

    const before = await page.locator(".topic .opener").innerText();
    await dispatchTouchDrag(page, { dy: -24, steps: 4, stepDelayMs: 55, lift: true });
    await expect.poll(async () => Math.abs((await readDealTransform(page)).ty)).toBeLessThan(1);
    await expect(page.locator(".topic .opener")).toHaveText(before);

    // Slow upward drag inside [30px, 68px) with |vy| < 0.38 snaps back rather than flick-committing.
    await dispatchTouchDrag(page, { dy: -48, steps: 4, stepDelayMs: 65, lift: true });
    await expect.poll(async () => Math.abs((await readDealTransform(page)).ty)).toBeLessThan(1);
    await expect(page.locator(".topic .opener")).toHaveText(before);
  });

  test("3. reverse-downward flick velocity veto cancels upward drag even when lifted past 68px commit threshold", async ({
    page,
    isMobile,
  }) => {
    test.skip(!isMobile, "touch gesture physics run on the phone project");
    const { syncedEvents } = await setupMobilePage(page);
    const first = await page.locator(".topic .opener").innerText();

    // Drag up to -115px, hold >100ms, flick downward lifting at -74px (<= -68px threshold, vy >= +0.25) -> vetoed!
    await page.evaluate(async () => {
      const target = document.querySelector(".pick-card");
      if (!target) throw new Error(".pick-card not found");
      const fire = (type: string, y: number, active: boolean) => {
        const touch = {
          identifier: 9,
          target,
          clientX: 195,
          clientY: y,
          pageX: 195,
          pageY: y,
        };
        const ev = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(ev, "changedTouches", { value: [touch] });
        Object.defineProperty(ev, "touches", { value: active ? [touch] : [] });
        Object.defineProperty(ev, "targetTouches", { value: active ? [touch] : [] });
        target.dispatchEvent(ev);
      };
      const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
      fire("touchstart", 460, true);
      await wait(16);
      fire("touchmove", 402, true);
      await wait(16);
      fire("touchmove", 345, true); // dy = -115
      await wait(125); // hold past VELOCITY_WINDOW_MS (100ms)
      fire("touchmove", 366, true);
      await wait(16);
      fire("touchmove", 386, true); // dy = -74 (still past -68px!), vy > +0.25
      await wait(4);
      fire("touchend", 386, false);
    });

    await expect.poll(async () => Math.abs((await readDealTransform(page)).ty)).toBeLessThan(1);
    await expect(page.locator(".topic .opener")).toHaveText(first);
    expect(syncedEvents.filter((e) => e.kind !== "shown")).toHaveLength(0);
  });

  test("4. upward drag (dy = -120) glides sheet off top, promotes .underlay-sheet flash-free via useLayoutEffect, and implicitly records quick-skip", async ({
    page,
    isMobile,
  }) => {
    test.skip(!isMobile, "touch gesture physics run on the phone project");
    const { syncedEvents } = await setupMobilePage(page);

    const skippedOpener = (await page.locator(".topic .opener").innerText()).trim();
    const underlayBefore = await page.evaluate(
      () => document.querySelector(".underlay-opener")?.textContent?.trim() ?? ""
    );
    expect(underlayBefore.length).toBeGreaterThan(0);

    await dispatchTouchDrag(page, { dy: -120, steps: 4, stepDelayMs: 16, lift: true });
    await expect(page.locator(".topic .opener")).toHaveText(underlayBefore, { timeout: 2_000 });
    await expect
      .poll(() => syncedEvents.filter((e) => e.kind === "dislike").length)
      .toBe(1);

    const post = await page.evaluate(() => {
      const u = document.querySelector(".underlay-sheet");
      const d = document.querySelector(".deal");
      return {
        underlayVisibility: u ? getComputedStyle(u).visibility : "",
        dealOpacity: d ? Number(getComputedStyle(d).opacity || "1") : 0,
      };
    });
    expect(post.underlayVisibility).toBe("hidden");
    expect(post.dealOpacity).toBe(1);

    const stored = await readStoredState(page);
    expect(
      Object.values(stored?.feedback ?? {}).some(
        (f) => f.kind === "dislike" && f.opener === skippedOpener
      )
    ).toBe(true);
  });

  test("5. quick upward velocity flick (-48px in <80ms) commits below 68px threshold, and sustained dwell + shift-up records engagement", async ({
    page,
    isMobile,
  }) => {
    test.skip(!isMobile, "touch gesture physics run on the phone project");
    const { syncedEvents } = await setupMobilePage(page, {
      quickSkipMaxMs: 650,
      engageMinMs: 1_050,
    });

    // Quick flick immediately (< 650ms) -> commits shift-up & records quick-skip
    const first = (await page.locator(".topic .opener").innerText()).trim();
    await dispatchTouchDrag(page, { dy: -48, steps: 3, stepDelayMs: 8, lift: true });
    await expect(page.locator(".topic .opener")).not.toHaveText(first);
    await expect
      .poll(() => syncedEvents.filter((e) => e.kind === "dislike").length)
      .toBe(1);

    // Sustained visible dwell (>= 1050ms) then quick flick -> commits shift-up & records implicit like
    const second = (await page.locator(".topic .opener").innerText()).trim();
    await page.waitForTimeout(1_180);
    await dispatchTouchDrag(page, { dy: -48, steps: 3, stepDelayMs: 8, lift: true });
    await expect(page.locator(".topic .opener")).not.toHaveText(second);
    await expect
      .poll(() => syncedEvents.filter((e) => e.kind === "like").length)
      .toBe(1);

    const stored = await readStoredState(page);
    expect(
      Object.values(stored?.feedback ?? {}).some(
        (f) => f.kind === "dislike" && f.opener === first
      )
    ).toBe(true);
    expect(
      Object.values(stored?.feedback ?? {}).some(
        (f) => f.kind === "like" && f.opener === second
      )
    ).toBe(true);
  });

  test("6. downward drag (dy = +120) resists gently and snaps back at deck.at === 0, and navigates back without recording skip when deck.at > 0", async ({
    page,
    isMobile,
  }) => {
    test.skip(!isMobile, "touch gesture physics run on the phone project");
    const { syncedEvents } = await setupMobilePage(page, {
      quickSkipMaxMs: 0,
      engageMinMs: 60_000,
    });

    const first = (await page.locator(".topic .opener").innerText()).trim();
    // At deck.at === 0, downward drag resists <= 36px with underlay hidden and springs back
    await dispatchTouchDrag(page, { dy: 120, steps: 4, stepDelayMs: 16, lift: false });
    const midAtZero = await readDealTransform(page);
    expect(midAtZero.ty).toBeGreaterThan(0);
    expect(midAtZero.ty).toBeLessThanOrEqual(36.5);
    expect(midAtZero.angleDeg).toBe(0);
    const underlayAtZero = await page.evaluate(() => {
      const u = document.querySelector(".underlay-sheet");
      return u ? getComputedStyle(u).visibility : "missing";
    });
    expect(underlayAtZero).toBe("hidden");

    await page.evaluate(() => {
      const target = document.querySelector(".pick-card")!;
      const touch = { identifier: 1, target, clientX: 195, clientY: 560, pageX: 195, pageY: 560 };
      const ev = new Event("touchend", { bubbles: true, cancelable: true });
      Object.defineProperty(ev, "changedTouches", { value: [touch] });
      Object.defineProperty(ev, "touches", { value: [] });
      Object.defineProperty(ev, "targetTouches", { value: [] });
      target.dispatchEvent(ev);
    });
    await expect.poll(async () => Math.abs((await readDealTransform(page)).ty)).toBeLessThan(1);
    await expect(page.locator(".topic .opener")).toHaveText(first);

    // Shift up to second card, then drag downward (dy = +120) -> navigates back to first without recording skip!
    await dispatchTouchDrag(page, { dy: -120, steps: 4, stepDelayMs: 16, lift: true });
    await expect(page.locator(".topic .opener")).not.toHaveText(first);

    await dispatchTouchDrag(page, { startY: 340, dy: 120, steps: 4, stepDelayMs: 16, lift: true });
    await expect(page.locator(".topic .opener")).toHaveText(first);
    await expect.poll(async () => Math.abs((await readDealTransform(page)).ty)).toBeLessThan(1);
    expect(syncedEvents.filter((e) => e.kind !== "shown")).toHaveLength(0);
  });

  test("7. horizontal drag (dx = ±120, dy = 0) does NOT move sheet, reveal underlay, or switch cards", async ({
    page,
    isMobile,
  }) => {
    test.skip(!isMobile, "touch gesture physics run on the phone project");
    await setupMobilePage(page);

    const before = await page.locator(".topic .opener").innerText();
    for (const dx of [120, -120]) {
      await dispatchTouchDrag(page, { dx, dy: 0, steps: 4, stepDelayMs: 16, lift: false });
      const mid = await readDealTransform(page);
      expect(mid.tx).toBe(0);
      expect(mid.ty).toBe(0);
      expect(mid.edgeAlpha).toBe(0);
      const underlayVis = await page.evaluate(() => {
        const u = document.querySelector(".underlay-sheet");
        return u ? getComputedStyle(u).visibility : "missing";
      });
      expect(underlayVis).toBe("hidden");

      await page.evaluate(
        (endX: number) => {
          const target = document.querySelector(".pick-card")!;
          const touch = { identifier: 1, target, clientX: endX, clientY: 440, pageX: endX, pageY: 440 };
          const ev = new Event("touchend", { bubbles: true, cancelable: true });
          Object.defineProperty(ev, "changedTouches", { value: [touch] });
          Object.defineProperty(ev, "touches", { value: [] });
          Object.defineProperty(ev, "targetTouches", { value: [] });
          target.dispatchEvent(ev);
        },
        195 + dx
      );
      await expect(page.locator(".topic .opener")).toHaveText(before);
    }
  });

  test("8. edge-zone guard, active drag blocking keyboard shortcuts, multi-touch touchId isolation, and touchcancel cleanup", async ({
    page,
    isMobile,
  }) => {
    test.skip(!isMobile, "touch gesture physics run on the phone project");
    const { syncedEvents } = await setupMobilePage(page);

    const first = await page.locator(".topic .opener").innerText();

    // 1) 24px left & right edge-zone guard ignores vertical touch drags
    await dispatchTouchDrag(page, { startX: 8, dy: -120, steps: 4, stepDelayMs: 16, lift: false });
    expect((await readDealTransform(page)).ty).toBe(0);
    const width = await page.evaluate(() => window.innerWidth);
    await dispatchTouchDrag(page, {
      startX: width - 8,
      dy: -120,
      steps: 4,
      stepDelayMs: 16,
      lift: true,
    });
    expect((await readDealTransform(page)).ty).toBe(0);
    await expect(page.locator(".topic .opener")).toHaveText(first);

    // 2) Active vertical drag blocks keyboard shortcuts
    await dispatchTouchDrag(page, {
      dy: -54,
      steps: 4,
      stepDelayMs: 16,
      lift: false,
      touchId: 1,
    });
    expect((await readDealTransform(page)).ty).toBeLessThan(-35);

    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("Space");
    await expect(page.locator(".topic .opener")).toHaveText(first);
    expect((await readDealTransform(page)).ty).toBeLessThan(-35);
    expect(syncedEvents.filter((e) => e.kind !== "shown")).toHaveLength(0);

    // 3) Lifting an unrelated second finger (touchId = 2) must NOT terminate touchId = 1's drag
    await page.evaluate(() => {
      const target = document.querySelector(".pick-card");
      if (!target) return;
      const primary = {
        identifier: 1,
        target,
        clientX: 195,
        clientY: 386,
        pageX: 195,
        pageY: 386,
      };
      const secondary = {
        identifier: 2,
        target,
        clientX: 300,
        clientY: 420,
        pageX: 300,
        pageY: 420,
      };
      const ev = new Event("touchend", { bubbles: true, cancelable: true });
      Object.defineProperty(ev, "changedTouches", { value: [secondary] });
      Object.defineProperty(ev, "touches", { value: [primary] });
      Object.defineProperty(ev, "targetTouches", { value: [primary] });
      target.dispatchEvent(ev);
    });
    expect((await readDealTransform(page)).ty).toBeLessThan(-35);

    // 4) Cancelling touchId = 1 springs back cleanly and ignores trailing move/end from that touch
    await page.evaluate(() => {
      const target = document.querySelector(".pick-card");
      if (!target) return;
      const touch = {
        identifier: 1,
        target,
        clientX: 195,
        clientY: 280,
        pageX: 195,
        pageY: 280,
      };
      const cancelEv = new Event("touchcancel", { bubbles: true, cancelable: true });
      Object.defineProperty(cancelEv, "changedTouches", { value: [touch] });
      Object.defineProperty(cancelEv, "touches", { value: [] });
      Object.defineProperty(cancelEv, "targetTouches", { value: [] });
      target.dispatchEvent(cancelEv);

      const moveEv = new Event("touchmove", { bubbles: true, cancelable: true });
      Object.defineProperty(moveEv, "changedTouches", { value: [touch] });
      Object.defineProperty(moveEv, "touches", { value: [touch] });
      Object.defineProperty(moveEv, "targetTouches", { value: [touch] });
      target.dispatchEvent(moveEv);

      const endEv = new Event("touchend", { bubbles: true, cancelable: true });
      Object.defineProperty(endEv, "changedTouches", { value: [touch] });
      Object.defineProperty(endEv, "touches", { value: [] });
      Object.defineProperty(endEv, "targetTouches", { value: [] });
      target.dispatchEvent(endEv);
    });

    await expect.poll(async () => Math.abs((await readDealTransform(page)).ty)).toBeLessThan(1);
    await expect(page.locator(".topic .opener")).toHaveText(first);
    expect(syncedEvents.filter((e) => e.kind !== "shown")).toHaveLength(0);
  });
});

test.describe("Deck history cap & desktop mouse vertical drag", () => {
  test("9. shifting up at MAX_DECK_HISTORY = 40 on a 1-card pool settles .deal back to ty = 0 and opacity = 1 instead of stranding off-screen", async ({
    page,
    isMobile,
  }) => {
    const { syncedEvents } = await isolateTestState(page, { maxCards: 1 });
    const catalogReady = page.waitForResponse(
      (res) => res.url().includes("/api/catalog") && res.status() === 200
    );
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/");
    await catalogReady;
    await expect
      .poll(async () => (await readStoredState(page))?.catalog?.length ?? 0)
      .toBe(1);
    const soloOpener = await page.locator(".topic .opener").innerText();

    // Advance rapidly under reducedMotion (`EXIT_MS = 0`) to MAX_DECK_HISTORY = 40 (`deck.at === 39`, `shownKey === "39:<ref>"`).
    for (let i = 0; i < 40; i += 1) {
      await page.keyboard.press("ArrowDown");
      await page.evaluate(
        () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      );
    }

    // Re-enable full motion and execute the 41st shift-up (`currentKey` stays `"39:<ref>"`)!
    await page.emulateMedia({ reducedMotion: "no-preference" });
    if (isMobile) {
      await dispatchTouchDrag(page, { dy: -120, steps: 4, stepDelayMs: 16, lift: true });
    } else {
      await page.keyboard.press("ArrowDown");
    }

    await expect
      .poll(() => syncedEvents.filter((e) => e.kind === "dislike").length)
      .toBe(1);
    await expect(page.locator(".topic .opener")).toHaveText(soloOpener);
    await expect
      .poll(async () => Math.abs((await readDealTransform(page)).ty), { timeout: 3_000 })
      .toBeLessThan(1);
    await expect
      .poll(async () => (await readDealTransform(page)).opacity, { timeout: 3_000 })
      .toBeGreaterThan(0.95);
  });

  test("10. desktop mouse vertical upward drag follows 1:1 with zero tilt, commits shift-up, and downward mouse drag walks back", async ({
    page,
    isMobile,
  }) => {
    test.skip(isMobile, "desktop mouse pointer drag runs on the desktop project");
    const { syncedEvents } = await isolateTestState(page);
    const catalogReady = page.waitForResponse(
      (res) => res.url().includes("/api/catalog") && res.status() === 200
    );
    await page.goto("/");
    await catalogReady;

    const first = await page.locator(".topic .opener").innerText();
    const box = await page.locator(".pick-card").boundingBox();
    expect(box).not.toBeNull();
    const cx = box!.x + box!.width / 2;
    const cy = box!.y + box!.height / 2;

    await page.mouse.move(cx, cy);
    await page.mouse.down();
    await page.mouse.move(cx, cy - 56, { steps: 5 });

    const mid = await readDealTransform(page);
    expect(mid.ty).toBeLessThan(-35);
    expect(mid.tx).toBe(0);
    expect(mid.angleDeg).toBe(0);
    expect(mid.opacity).toBe(1);
    expect(mid.edgeAlpha).toBeGreaterThan(0.8);

    await page.mouse.move(cx, cy - 120, { steps: 4 });
    await page.mouse.up();

    await expect(page.locator(".topic .opener")).not.toHaveText(first);
    await expect.poll(() => syncedEvents.some((e) => e.kind === "dislike")).toBe(true);

    // Downward mouse drag walks back neutrally without status pills or stamps
    await page.mouse.move(cx, cy - 40);
    await page.mouse.down();
    await page.mouse.move(cx, cy + 90, { steps: 5 });
    await page.mouse.up();
    await expect(page.locator(".topic .opener")).toHaveText(first);
    await expect(page.locator(".topic .status-pill")).toHaveCount(0);
    await expect(page.locator(".swipe-stamp")).toHaveCount(0);
  });
});
