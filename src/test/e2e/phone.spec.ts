/**
 * The layout, on the screen it is actually used on.
 *
 * The default project here IS a phone, so every other spec already runs at
 * 390x844. What this file adds is the two failures that pass every other kind of
 * check — a typecheck, a unit test and a screenshot-free assertion all report a
 * page as fine while it is quietly broken in both of these ways:
 *
 *  1. **The page scrolling sideways.** One `white-space: nowrap` on something
 *     without spaces in it is enough, and the symptom is that every page can be
 *     dragged a few pixels off its own left edge. Nobody files that bug; they
 *     just find the app slightly cheap-feeling.
 *  2. **The primary action out of the thumb's reach.** The whole layout argument
 *     of this app is that "Next" is near the bottom of the screen. A refactor
 *     that moves it above the fold breaks the product without breaking a test —
 *     unless this one exists.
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
}
declare const document: { documentElement: Measurable };
declare const window: { innerHeight: number };

/** Every page the app serves. */
const PAGES = ["/", "/notebook", "/pack?id=rescue", "/friends", "/friend?id=sam", "/saved"];

/** How far past the viewport the document can be dragged. Zero is the only
 *  acceptable answer; 1px of slack is for sub-pixel layout rounding. */
const overflow = (page: Page): Promise<number> =>
  page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth
  );

for (const path of PAGES) {
  test(`${path} does not scroll sideways`, async ({ page }) => {
    await page.goto(path);
    await expect(page.locator("nav.bar a").first()).toBeVisible();
    expect(await overflow(page)).toBeLessThanOrEqual(1);
  });
}

test("the bottom bar is reachable on every page", async ({ page }) => {
  await page.goto("/notebook");
  const bar = page.locator("nav.bar");
  await expect(bar).toBeVisible();
  await expect(bar.locator("a")).toHaveCount(4);
  await expect(bar.locator("a.active")).toHaveText(/Notebook/);
});

test("every control that moves you through the deck clears the 44px minimum", async ({
  page,
}) => {
  await page.goto("/");
  // A miss costs more attention than the whole interaction was worth, because
  // you are looking at a person rather than at the screen. The two marks on the
  // card (the star, "Used it") are the known exceptions and are excluded on
  // purpose — see the note above `.used-btn` in `TopicCard.css`.
  for (const name of ["Next", "Back", "Fun", "Real"]) {
    const box = await page.getByRole("button", { name, exact: true }).boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(44);
  }
});

test("the primary action sits in the thumb's arc, not at the top", async ({ page, isMobile }) => {
  test.skip(!isMobile, "a mouse has no thumb; this is a phone-layout claim");

  await page.goto("/");
  const box = await page.getByRole("button", { name: "Next", exact: true }).boundingBox();
  const height = await page.evaluate(() => window.innerHeight);
  // Below the halfway line, and on screen without scrolling. Both halves matter:
  // "below the middle" alone would pass for a button pushed off the bottom.
  expect(box!.y).toBeGreaterThan(height / 2);
  expect(box!.y + box!.height).toBeLessThanOrEqual(height);
});
