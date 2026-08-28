/**
 * The layout, on the screen it is actually used on.
 *
 * The default project here IS a phone, so every other spec already runs at
 * 390x844. What this file adds is the failures that pass every other kind of
 * check — a typecheck, a unit test and a screenshot-free assertion all report a
 * page as fine while it is quietly broken in each of these ways:
 *
 *  1. **The page scrolling sideways.** One `white-space: nowrap` on something
 *     without spaces in it is enough, and the symptom is that every page can be
 *     dragged a few pixels off its own left edge. Nobody files that bug; they
 *     just find the app slightly cheap-feeling.
 *  2. **The only control out of the thumb's reach.** The whole layout argument
 *     of this app is that what you tap is near the bottom of the screen. On the
 *     picker that is now the tone strip, and a refactor that moves it above the
 *     fold breaks the product without breaking a test — unless this one exists.
 *  3. **The picker scrolling at all.** It hands every vertical drag to the swipe
 *     handler (`touch-action: pan-x`), so anything that needed a scroll to reach
 *     would be unreachable by touch. This is the spec that fails when a new
 *     element pushes the page past the viewport.
 */

import { expect, test, type Page } from "@playwright/test";

/**
 * `document` and `window`, narrowed to what this file measures.
 *
 * Declared here rather than by widening the server's `lib`: `pnpm typecheck`
 * runs the server's config (`lib: ES2022`, no DOM) over the specs too, so that a
 * stray `document` in server code fails to compile. An `evaluate` callback runs
 * in the browser, where the compiler cannot follow it, so the globals it needs
 * are declared locally instead of turning the guardrail off for everyone.
 */
interface Measurable {
  scrollWidth: number;
  clientWidth: number;
  scrollHeight: number;
  clientHeight: number;
}
declare const document: { documentElement: Measurable };
declare const window: { innerHeight: number };

/** Every page the app serves. `/` is listed first and asserted differently: it
 *  is the only one with no bottom bar to wait for. */
const PAGES = ["/notebook", "/pack?id=rescue", "/friends", "/friend?id=sam", "/saved"];

/** How far past the viewport the document can be dragged. Zero is the only
 *  acceptable answer; 1px of slack is for sub-pixel layout rounding. */
const overflow = (page: Page): Promise<{ x: number; y: number }> =>
  page.evaluate(() => ({
    x: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    y: document.documentElement.scrollHeight - document.documentElement.clientHeight,
  }));

for (const path of PAGES) {
  test(`${path} does not scroll sideways`, async ({ page }) => {
    await page.goto(path);
    await expect(page.locator("nav.bar a").first()).toBeVisible();
    expect((await overflow(page)).x).toBeLessThanOrEqual(1);
  });
}

test("the picker does not scroll in EITHER direction", async ({ page, isMobile }) => {
  // Sideways for the same reason as every other page. Vertically because the
  // picker gives every vertical drag to the swipe handler, so a page that needed
  // scrolling would have content a thumb could never reach. That makes "it all
  // fits" a correctness claim here rather than a tidiness one.
  await page.goto("/");
  await expect(page.locator(".topic.big .opener")).toBeVisible();
  const over = await overflow(page);
  expect(over.x).toBeLessThanOrEqual(1);
  if (isMobile) expect(over.y).toBeLessThanOrEqual(1);
});

test("the picker carries no bottom bar", async ({ page }) => {
  // One screen, one job. The other four destinations are one link away at the
  // foot of the page, which is where you look for them: after the conversation.
  await page.goto("/");
  await expect(page.locator(".topic.big .opener")).toBeVisible();
  await expect(page.locator("nav.bar")).toHaveCount(0);
});

test("the bottom bar is reachable on every page", async ({ page }) => {
  await page.goto("/notebook");
  const bar = page.locator("nav.bar");
  await expect(bar).toBeVisible();
  await expect(bar.locator("a")).toHaveCount(4);
  await expect(bar.locator("a.active")).toHaveText(/Notebook/);
});

test("the picker's controls clear the 44px minimum", async ({ page }) => {
  await page.goto("/");
  // A miss costs more attention than the whole interaction was worth, because
  // you are looking at a person rather than at the screen. The two marks on the
  // card (the star, "Used it") are the known exceptions and are excluded on
  // purpose — see the note above `.used-btn` in `TopicCard.css`.
  for (const name of ["Fun", "Real"]) {
    const box = await page.getByRole("button", { name, exact: true }).boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(44);
  }
});

test("what you tap sits in the thumb's arc, not at the top", async ({ page, isMobile }) => {
  test.skip(!isMobile, "a mouse has no thumb; this is a phone-layout claim");

  // The tone strip is the only thing on the picker you tap at all now, so it is
  // the thing this claim is about. It used to be "Another", then Back/Next.
  await page.goto("/");
  const box = await page.getByRole("button", { name: "Fun", exact: true }).boundingBox();
  const height = await page.evaluate(() => window.innerHeight);
  // Below the halfway line, and on screen without scrolling. Both halves matter:
  // "below the middle" alone would pass for a control pushed off the bottom.
  expect(box!.y).toBeGreaterThan(height / 2);
  expect(box!.y + box!.height).toBeLessThanOrEqual(height);
});
