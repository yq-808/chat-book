/**
 * Pure Tinder Left/Right horizontal swipe gesture specs.
 *
 * Verifies:
 *  1. 1:1 horizontal drag follow with tilt and `--like-alpha` / `--pass-alpha`
 *     stamp overlays on `.deal`, without committing before finger lifts.
 *  2. Short slow horizontal drag (including slow mid-range drags inside
 *     `[34px, 72px)` with `vx < 0.42`) snaps back cleanly to `tx = 0`.
 *  3. Swipe Right (`dx = +120`) flies right, records Like (`👍`), advances,
 *     returns via Back showing `aria-pressed="true"` + `Liked` pill, and repeat
 *     touch right-swipe stays liked without enqueuing duplicate sync events.
 *  4. Swipe Left (`dx = -120`) flies left, records Dislike (`👎`), advances, and
 *     suppresses the disliked card across subsequent draws (with isolated server
 *     routes so the shared E2E store stays clean).
 *  5. Quick velocity flick (`dx = ±48` in <80ms) commits both Like and Pass
 *     below the 72px distance threshold.
 *  6. 24px iOS Safari screen edge-zone guard ignores drags starting at `x = 8`
 *     or `innerWidth - 8`.
 *  7. Vertical drag (`dy = -120, dx = 0`) does not trigger a horizontal swipe.
 *  8. Active drag blocks concurrent keyboard shortcuts, ignores secondary
 *     multi-touch finger lifts (`Touch.identifier`), and cancels cleanly when an
 *     explicit action button is clicked without double-committing.
 *  9. At `MAX_DECK_HISTORY = 40` on a 1-card pool (`currentKey` unchanged after
 *     wrap deal), `commitSwipe` settles `.deal` cleanly back to `opacity: 1`.
 * 10. Desktop mouse pointer drag follows 1:1 and commits Like + advance cleanly.
 */

import { expect, test, type Page } from "@playwright/test";

// Narrow browser globals so `tsc -p tsconfig.typecheck.json` stays on `lib: ["ES2022"]`.
interface LocalElement {
  dispatchEvent(ev: object): boolean;
}
declare const document: {
  querySelector(selector: string): LocalElement | null;
};
declare const window: { innerWidth: number };
declare function getComputedStyle(el: LocalElement): {
  transform: string;
  opacity: string;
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
  angleDeg: number;
  opacity: number;
  likeAlpha: number;
  passAlpha: number;
}

interface SyncedEvent {
  ref?: string;
  kind?: string;
}

async function isolateServerMarks(
  page: Page,
  opts: { maxCards?: number } = {}
): Promise<{ syncedEvents: SyncedEvent[] }> {
  const syncedEvents: SyncedEvent[] = [];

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
        generatedAt: json.generatedAt,
      }),
    });
  });

  await page.route("**/api/feedback/sync", async (route) => {
    const body = (route.request().postDataJSON() ?? { events: [] }) as {
      events?: SyncedEvent[];
    };
    const events = Array.isArray(body.events) ? body.events : [];
    syncedEvents.push(...events);
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ok: true,
        applied: events.length,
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

  return { syncedEvents };
}

async function readDealTransform(page: Page): Promise<TransformReadout> {
  return page.evaluate(() => {
    const el = document.querySelector(".deal");
    if (!el) return { tx: 0, angleDeg: 0, opacity: 1, likeAlpha: 0, passAlpha: 0 };
    const cs = getComputedStyle(el);
    const t = cs.transform;
    let tx = 0;
    let angleDeg = 0;
    if (t && t !== "none") {
      const parts = t
        .slice(t.indexOf("(") + 1, t.lastIndexOf(")"))
        .split(",")
        .map((n) => Number(n.trim()));
      if (t.startsWith("matrix3d(") && parts.length >= 14) {
        tx = parts[12] ?? 0;
        angleDeg = Math.atan2(parts[1] ?? 0, parts[0] ?? 1) * (180 / Math.PI);
      } else if (parts.length >= 6) {
        tx = parts[4] ?? 0;
        angleDeg = Math.atan2(parts[1] ?? 0, parts[0] ?? 1) * (180 / Math.PI);
      }
    }
    const rawOpacity = cs.opacity.trim();
    return {
      tx,
      angleDeg,
      opacity: rawOpacity === "" ? 1 : Number(rawOpacity),
      likeAlpha: Number(cs.getPropertyValue("--like-alpha").trim() || "0"),
      passAlpha: Number(cs.getPropertyValue("--pass-alpha").trim() || "0"),
    };
  });
}

async function dispatchTouchDrag(
  page: Page,
  opts: {
    startX?: number;
    startY?: number;
    dx: number;
    dy?: number;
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
      startY: opts.startY ?? 400,
      dx: opts.dx,
      dy: opts.dy ?? 0,
      steps: opts.steps ?? 4,
      stepDelayMs: opts.stepDelayMs ?? 16,
      lift: opts.lift ?? true,
      touchId: opts.touchId ?? 1,
    }
  );
}

test.describe("Tinder horizontal swipe gestures", () => {
  let syncedEvents: SyncedEvent[] = [];

  test.beforeEach(async ({ page, isMobile }) => {
    test.skip(!isMobile, "touch swipe gestures are verified on the phone project");
    ({ syncedEvents } = await isolateServerMarks(page));
    const catalogReady = page.waitForResponse(
      (res) => res.url().includes("/api/catalog") && res.status() === 200
    );
    await page.goto("/");
    await catalogReady;
    await expect(page.locator(".topic .opener")).toBeVisible();
  });

  test("1. follows horizontal drag 1:1 with tilt and stamps without committing before lift", async ({
    page,
  }) => {
    const before = await page.locator(".topic .opener").innerText();

    await dispatchTouchDrag(page, { dx: 54, steps: 4, stepDelayMs: 20, lift: false });
    const right = await readDealTransform(page);
    expect(right.tx).toBeGreaterThan(35);
    expect(right.angleDeg).toBeGreaterThan(0);
    expect(right.likeAlpha).toBeGreaterThan(0.4);
    expect(right.passAlpha).toBe(0);
    await expect(page.locator(".topic .opener")).toHaveText(before);

    await page.evaluate(() => {
      const target = document.querySelector(".pick-card");
      if (!target) return;
      const touch = {
        identifier: 1,
        target,
        clientX: 195,
        clientY: 400,
        pageX: 195,
        pageY: 400,
      };
      const ev = new Event("touchcancel", { bubbles: true, cancelable: true });
      Object.defineProperty(ev, "changedTouches", { value: [touch] });
      Object.defineProperty(ev, "touches", { value: [] });
      Object.defineProperty(ev, "targetTouches", { value: [] });
      target.dispatchEvent(ev);
    });
    await expect.poll(async () => Math.abs((await readDealTransform(page)).tx)).toBeLessThan(1);

    await dispatchTouchDrag(page, { dx: -54, steps: 4, stepDelayMs: 20, lift: false });
    const left = await readDealTransform(page);
    expect(left.tx).toBeLessThan(-35);
    expect(left.angleDeg).toBeLessThan(0);
    expect(left.passAlpha).toBeGreaterThan(0.4);
    expect(left.likeAlpha).toBe(0);
    await expect(page.locator(".topic .opener")).toHaveText(before);
  });

  test("2. short and mid-range slow horizontal drags below commit threshold snap back cleanly", async ({
    page,
  }) => {
    const before = await page.locator(".topic .opener").innerText();
    await dispatchTouchDrag(page, { dx: 28, steps: 4, stepDelayMs: 55, lift: true });
    await expect.poll(async () => Math.abs((await readDealTransform(page)).tx)).toBeLessThan(1);
    await expect(page.locator(".topic .opener")).toHaveText(before);

    // Slow drag inside [34px, 72px) with vx < 0.42 also snaps back rather than flick-committing.
    await dispatchTouchDrag(page, { dx: 50, steps: 4, stepDelayMs: 65, lift: true });
    await expect.poll(async () => Math.abs((await readDealTransform(page)).tx)).toBeLessThan(1);
    await expect(page.locator(".topic .opener")).toHaveText(before);
  });

  test("3. swipe right (+120px) likes card, advances, Back shows it liked, and repeat swipe right skips duplicate sync", async ({
    page,
  }) => {
    const likedOpener = await page.locator(".topic .opener").innerText();
    await dispatchTouchDrag(page, { dx: 120, steps: 4, stepDelayMs: 16, lift: true });
    await expect(page.locator(".topic .opener")).not.toHaveText(likedOpener);
    await expect
      .poll(() => syncedEvents.filter((e) => e.kind === "like").length)
      .toBe(1);

    await page.getByRole("button", { name: "Previous topic", exact: true }).click();
    await expect(page.locator(".topic .opener")).toHaveText(likedOpener);
    await expect(
      page.getByRole("button", { name: "Like this topic", exact: true })
    ).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".topic .status-pill.liked")).toBeVisible();

    // Repeat touch right-swipe on the already-liked card stays liked and emits zero duplicate sync ops.
    await dispatchTouchDrag(page, { dx: 120, steps: 4, stepDelayMs: 16, lift: true });
    await expect(page.locator(".topic .opener")).not.toHaveText(likedOpener);
    await page.getByRole("button", { name: "Previous topic", exact: true }).click();
    await expect(page.locator(".topic .opener")).toHaveText(likedOpener);
    await expect(page.locator(".topic .status-pill.liked")).toBeVisible();
    expect(syncedEvents.filter((e) => e.kind === "like").length).toBe(1);
  });

  test("4. swipe left (-120px) dislikes card, advances, and suppresses it across subsequent draws", async ({
    page,
  }) => {
    const dislikedOpener = (await page.locator(".topic .opener").innerText()).trim();
    await dispatchTouchDrag(page, { dx: -120, steps: 4, stepDelayMs: 16, lift: true });
    await expect(page.locator(".topic .opener")).not.toHaveText(dislikedOpener);
    await expect(page.locator(".pick-count")).toContainText("5 to choose from");

    for (let i = 0; i < 8; i += 1) {
      const current = (await page.locator(".topic .opener").innerText()).trim();
      expect(current).not.toBe(dislikedOpener);
      await page.keyboard.press("ArrowDown");
      if (i < 3) {
        // Before wrapping the 5-card non-disliked pool, every unseen draw is guaranteed distinct.
        await expect(page.locator(".topic .opener")).not.toHaveText(current);
      } else {
        await page.waitForTimeout(50);
      }
    }
    expect((await page.locator(".topic .opener").innerText()).trim()).not.toBe(dislikedOpener);
  });

  test("5. quick velocity flicks (±48px in <80ms) commit both Like and Pass below the 72px distance threshold", async ({
    page,
  }) => {
    const first = await page.locator(".topic .opener").innerText();
    await dispatchTouchDrag(page, { dx: 48, steps: 3, stepDelayMs: 8, lift: true });
    await expect(page.locator(".topic .opener")).not.toHaveText(first);

    await page.getByRole("button", { name: "Previous topic", exact: true }).click();
    await expect(page.locator(".topic .opener")).toHaveText(first);
    await expect(
      page.getByRole("button", { name: "Like this topic", exact: true })
    ).toHaveAttribute("aria-pressed", "true");

    await page.keyboard.press("ArrowDown");
    await expect(page.locator(".topic .opener")).not.toHaveText(first);
    const second = await page.locator(".topic .opener").innerText();

    await dispatchTouchDrag(page, { dx: -48, steps: 3, stepDelayMs: 8, lift: true });
    await expect(page.locator(".topic .opener")).not.toHaveText(second);
    await expect(page.locator(".pick-count")).toContainText("5 to choose from");
  });

  test("6. edge-zone guard ignores horizontal drags starting within 24px of viewport edges", async ({
    page,
  }) => {
    const before = await page.locator(".topic .opener").innerText();
    await dispatchTouchDrag(page, {
      startX: 8,
      dx: 120,
      steps: 4,
      stepDelayMs: 16,
      lift: false,
    });
    const mid = await readDealTransform(page);
    expect(mid.tx).toBe(0);
    expect(mid.likeAlpha).toBe(0);
    await expect(page.locator(".topic .opener")).toHaveText(before);

    const width = await page.evaluate(() => window.innerWidth);
    await dispatchTouchDrag(page, {
      startX: width - 8,
      dx: -120,
      steps: 4,
      stepDelayMs: 16,
      lift: true,
    });
    expect((await readDealTransform(page)).tx).toBe(0);
    await expect(page.locator(".topic .opener")).toHaveText(before);
  });

  test("7. vertical drag (dy = -120, dx = 0) does not trigger a horizontal swipe", async ({
    page,
  }) => {
    const before = await page.locator(".topic .opener").innerText();
    await dispatchTouchDrag(page, { dx: 0, dy: -120, steps: 4, stepDelayMs: 16, lift: true });
    const after = await readDealTransform(page);
    expect(after.tx).toBe(0);
    expect(after.likeAlpha).toBe(0);
    expect(after.passAlpha).toBe(0);
    await expect(page.locator(".topic .opener")).toHaveText(before);
  });

  test("8. active drag blocks keyboard shortcuts, ignores secondary touchId lifts, and cancels cleanly on explicit button click", async ({
    page,
  }) => {
    const first = await page.locator(".topic .opener").innerText();

    await dispatchTouchDrag(page, {
      dx: 54,
      steps: 4,
      stepDelayMs: 16,
      lift: false,
      touchId: 1,
    });
    expect((await readDealTransform(page)).tx).toBeGreaterThan(35);

    // Keyboard shortcuts must no-op while a drag is active.
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("Space");
    await expect(page.locator(".topic .opener")).toHaveText(first);
    expect((await readDealTransform(page)).tx).toBeGreaterThan(35);

    // Lifting an unrelated second finger (touchId = 2) must NOT terminate touchId = 1's drag.
    await page.evaluate(() => {
      const target = document.querySelector(".pick-card");
      if (!target) return;
      const primary = {
        identifier: 1,
        target,
        clientX: 249,
        clientY: 400,
        pageX: 249,
        pageY: 400,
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
    expect((await readDealTransform(page)).tx).toBeGreaterThan(35);

    // Clicking an explicit action button cancels the active drag cleanly and commits immediately.
    await page.getByRole("button", { name: "Like this topic", exact: true }).click();

    // Trailing move/end from the cancelled touch must be ignored without clobbering or double-committing.
    await page.evaluate(() => {
      const target = document.querySelector(".pick-card");
      if (!target) return;
      const touch = {
        identifier: 1,
        target,
        clientX: 330,
        clientY: 400,
        pageX: 330,
        pageY: 400,
      };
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

    await expect(page.locator(".topic .opener")).not.toHaveText(first);
    const second = await page.locator(".topic .opener").innerText();
    await expect.poll(async () => Math.abs((await readDealTransform(page)).tx)).toBeLessThan(1);
    await expect.poll(async () => (await readDealTransform(page)).opacity).toBeGreaterThan(0.95);
    await expect(page.locator(".topic .opener")).toHaveText(second);
    expect(syncedEvents.filter((e) => e.kind === "like").length).toBe(1);
  });
});

test.describe("Deck history cap & desktop mouse pointer drag", () => {
  test("9. swiping at MAX_DECK_HISTORY = 40 on a 1-card pool settles .deal back to opacity 1 instead of stranding off-screen", async ({
    page,
    isMobile,
  }) => {
    await isolateServerMarks(page, { maxCards: 1 });
    const catalogReady = page.waitForResponse(
      (res) => res.url().includes("/api/catalog") && res.status() === 200
    );
    await page.goto("/");
    await catalogReady;
    await expect(page.locator(".pick-count")).toContainText("1 to choose from");
    const soloOpener = await page.locator(".topic .opener").innerText();

    // Advance to MAX_DECK_HISTORY = 40 (`deck.at === 39`, `shownKey === "39:<ref>"`).
    for (let i = 0; i < 40; i += 1) {
      await page.keyboard.press("ArrowDown");
    }
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        )
    );

    if (isMobile) {
      await dispatchTouchDrag(page, { dx: 120, steps: 4, stepDelayMs: 16, lift: true });
    } else {
      await page.keyboard.press("ArrowRight");
    }

    await expect(page.locator(".topic .status-pill.liked")).toBeVisible();
    await expect(page.locator(".topic .opener")).toHaveText(soloOpener);
    await expect
      .poll(async () => (await readDealTransform(page)).opacity, { timeout: 3_000 })
      .toBeGreaterThan(0.95);
    await expect
      .poll(async () => Math.abs((await readDealTransform(page)).tx), { timeout: 3_000 })
      .toBeLessThan(1);
  });

  test("10. desktop mouse pointer drag follows 1:1 with tilt and commits Like + advance", async ({
    page,
    isMobile,
  }) => {
    test.skip(isMobile, "desktop mouse pointer drag runs on the desktop project");
    const { syncedEvents } = await isolateServerMarks(page);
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
    await page.mouse.move(cx + 56, cy, { steps: 5 });

    const mid = await readDealTransform(page);
    expect(mid.tx).toBeGreaterThan(35);
    expect(mid.angleDeg).toBeGreaterThan(0);
    expect(mid.likeAlpha).toBeGreaterThan(0.4);

    await page.mouse.move(cx + 120, cy, { steps: 4 });
    await page.mouse.up();

    await expect(page.locator(".topic .opener")).not.toHaveText(first);
    await page.getByRole("button", { name: "Previous topic", exact: true }).click();
    await expect(page.locator(".topic .opener")).toHaveText(first);
    await expect(page.locator(".topic .status-pill.liked")).toBeVisible();
    await expect.poll(() => syncedEvents.some((e) => e.kind === "like")).toBe(true);
  });
});
