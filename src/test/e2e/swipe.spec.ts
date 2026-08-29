/**
 * The gesture.
 *
 * Playwright has no drag-with-a-finger, so these dispatch the touch events
 * themselves. Be clear about what that does and does not buy:
 *
 *  - It DOES pin the state machine in `Pick.tsx` — the card following the
 *    finger, nothing happening until the finger lifts, the threshold that
 *    separates a swipe from a tap that wandered, and the resistance at the front
 *    of the deck. All of that is the part most likely to be broken by an edit,
 *    and until this file existed none of it was covered at all.
 *  - It does NOT prove the gesture works on a phone. Synthesized events skip the
 *    browser's own arbitration, which is exactly where the real failure lives:
 *    without `touch-action: pan-x`, Safari decides a vertical drag belongs to the
 *    page, sends `touchcancel`, and none of these handlers ever run. Every
 *    assertion here would still pass. That one still has to be checked by hand.
 *
 * Phone project only: the desktop project has no touch support, and a swipe
 * asserted on a mouse-driven browser is a claim about nothing.
 */

import { expect, test, type Page } from "@playwright/test";

/**
 * The browser globals these tests reach for, declared locally.
 *
 * `pnpm typecheck` runs the SERVER's config (`lib: ES2022`, no DOM) over the
 * specs too, so that a stray `document` in server code fails to compile. An
 * `evaluate` callback runs in the browser, where the compiler cannot follow it,
 * so what it needs is declared here rather than by turning that guardrail off
 * for everyone. Same arrangement as `phone.spec.ts`.
 */
interface El {
  dispatchEvent(event: object): void;
}
declare const document: { querySelector(selector: string): El | null };
declare const getComputedStyle: (el: El) => { transform: string };
declare const requestAnimationFrame: (run: () => void) => void;
declare const Event: new (type: string, init: { bubbles: boolean; cancelable: boolean }) => object;

/** Where the card is, as the `ty` of its transform matrix. 0 when at rest. */
async function cardY(page: Page): Promise<number> {
  return page.evaluate(() => {
    const el = document.querySelector(".deal")!;
    const transform = getComputedStyle(el).transform;
    if (!transform || transform === "none") return 0;
    return Number(transform.slice(transform.indexOf("(") + 1, -1).split(",")[5]);
  });
}

const opener = (page: Page): Promise<string> => page.locator(".topic .opener").innerText();

/**
 * Drag the page by `dy`, in steps, optionally letting go at the end.
 *
 * A frame between the moves, because the handler writes the card's position
 * straight onto the element and the point of the test is to look at it there.
 */
async function drag(page: Page, dy: number, release = true): Promise<void> {
  await page.evaluate(
    async ({ dy, release }) => {
      const el = document.querySelector(".wrap.pick")!;
      const x = 190;
      const from = 500;
      const fire = (type: string, y: number) => {
        const touch = { identifier: 7, target: el, clientX: x, clientY: y, pageX: x, pageY: y };
        const event = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(event, "changedTouches", { value: [touch] });
        Object.defineProperty(event, "touches", { value: type === "touchend" ? [] : [touch] });
        el.dispatchEvent(event);
      };

      fire("touchstart", from);
      for (let step = 1; step <= 6; step++) {
        fire("touchmove", from + (dy * step) / 6);
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      }
      if (release) fire("touchend", from + dy);
    },
    { dy, release }
  );
}

test.beforeEach(async ({ page, isMobile }) => {
  test.skip(!isMobile, "there is no thumb on a desktop browser");
  await page.goto("/");
  await expect(page.locator(".topic .opener")).toBeVisible();
});

test("the card follows the finger, and nothing moves until it lifts", async ({ page }) => {
  // The whole feel of the app in one assertion. An earlier version fired the
  // move mid-drag, which read as the screen reacting to something you had not
  // finished doing — and took the card away with your thumb still on it.
  const first = await opener(page);

  await drag(page, -120, false);
  expect(await cardY(page)).toBeLessThan(-100);
  expect(await opener(page)).toBe(first);

  await drag(page, -120);
  await expect(page.locator(".topic .opener")).not.toHaveText(first);
});

test("a drag too small to count falls back instead of dealing", async ({ page }) => {
  // A tap that wandered is not a swipe. Turning those into card changes makes
  // the page feel like it is reacting to things you did not do.
  const first = await opener(page);
  await drag(page, -20);
  await expect.poll(() => cardY(page)).toBe(0);
  expect(await opener(page)).toBe(first);
});

test("swiping down returns the card you just had", async ({ page }) => {
  const first = await opener(page);
  await drag(page, -120);
  await expect(page.locator(".topic .opener")).not.toHaveText(first);

  await drag(page, 120);
  await expect(page.locator(".topic .opener")).toHaveText(first);
});

test("at the front of the deck, a downward drag resists rather than promising a move", async ({
  page,
}) => {
  // There is nothing behind the first card. The drag still moves — a gesture
  // that does nothing at all reads as a dead screen — but only a fraction of the
  // way, and letting go changes nothing.
  const first = await opener(page);

  await drag(page, 140, false);
  const y = await cardY(page);
  expect(y).toBeGreaterThan(0);
  expect(y).toBeLessThan(70);

  await drag(page, 140);
  await expect.poll(() => cardY(page)).toBe(0);
  expect(await opener(page)).toBe(first);
});
