/**
 * The front door.
 *
 * Assertions here never name a specific topic: the page deals at random, and a
 * spec that pinned one card would be pinning the RNG rather than the page. What
 * is asserted is the shape — that a card is there at all on arrival, that it
 * comes from the fixture store, and that the controls do what they say.
 */

import { expect, test, type Page } from "@playwright/test";

/** The opener currently on screen. Every fixture opener starts with FIXTURE, so
 *  a card sourced from anywhere else fails rather than passing quietly. */
async function opener(page: Page): Promise<string> {
  const text = await page.locator(".topic.big .opener").innerText();
  expect(text).toContain("FIXTURE");
  return text;
}

test("opening the app deals a card, with no interaction at all", async ({ page }) => {
  // The single most important behaviour in the product. A landing screen, a
  // "start" button or an empty state on arrival would each defeat the point.
  await page.goto("/");
  await expect(page.locator(".topic.big .opener")).toBeVisible();
  await opener(page);
});

test("the follow-ups are on screen with the opener, not behind a tap", async ({ page }) => {
  await page.goto("/?friend=sam");
  // Sam's own topic carries a follow-up; deal until it comes up, which it will
  // quickly — a personal topic is weighted 2x in a pool of four.
  for (let i = 0; i < 25; i++) {
    if ((await page.locator(".topic.big .next li").count()) > 0) break;
    await page.getByRole("button", { name: "Another" }).click();
  }
  await expect(page.locator(".topic.big .next li").first()).toBeVisible();
});

test("Another deals a different topic", async ({ page }) => {
  await page.goto("/");
  const first = await opener(page);
  await page.getByRole("button", { name: "Another" }).click();
  await expect(page.locator(".topic.big .opener")).not.toHaveText(first);
});

test("scoping to a friend shows their name and what to keep off", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: /Sam/ }).click();

  await expect(page.locator("header .sub")).toHaveText("with Sam");
  // The avoid list, above the card. This is the assertion that protects the one
  // feature whose absence does real damage.
  await expect(page.locator(".note")).toContainText("deposit");
});

test("a friend's scope narrows the pool to them and their packs", async ({ page }) => {
  await page.goto("/");
  // Six shared topics across three fixture packs.
  await expect(page.locator(".pick-count")).toContainText("6 to choose from");

  // Sam endorses `rescue` alone, so the pool becomes those three plus Sam's own
  // one — the shared `opinions` and `solo` topics drop out. That narrowing is
  // the cross-module scoping protocol working end to end: the friends module
  // named the packs, the notebook module supplied them, and neither imported
  // the other.
  await page.goto("/?friend=sam");
  await expect(page.locator(".pick-count")).toContainText("4 to choose from");
});

test("a friend who endorses no packs draws from the whole shelf", async ({ page }) => {
  // The other half of the same rule, and the one that is easy to get backwards:
  // an empty `packs` list means "no preference", NOT "endorses nothing". Kit
  // gets all six shared topics plus their own — a person with nothing configured
  // must not end up with a pool of one.
  await page.goto("/?friend=kit");
  await expect(page.locator(".pick-count")).toContainText("7 to choose from");
});

test("the scope survives a reload, because it is in the URL", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: /Sam/ }).click();
  await expect(page).toHaveURL(/friend=sam/);
  await page.reload();
  await expect(page.locator("header .sub")).toHaveText("with Sam");
});

test("a star tapped on the picker is still there after a reload", async ({ page }) => {
  // Deliberately only ever sets a star, never clears one: the store is shared
  // across the whole run, and a spec that toggled would race the same spec in
  // the other project.
  await page.goto("/?pack=solo"); // a one-topic pool, so the card is known
  const star = page.locator(".topic.big .star-btn");

  if ((await star.getAttribute("aria-pressed")) === "false") {
    // The star fills optimistically, so waiting for the response — not the
    // label — is what makes "still there after a reload" a real claim. See the
    // note at the top of `saved.spec.ts`.
    const saved = page.waitForResponse(
      (res) => res.url().includes("/api/marks") && res.request().method() === "POST"
    );
    await star.click();
    await saved;
  }
  await expect(star).toHaveAttribute("aria-pressed", "true");

  await page.reload();
  await expect(page.locator(".topic.big .star-btn")).toHaveAttribute("aria-pressed", "true");
});

test("depth narrows to matching topics", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Deep", exact: true }).click();
  // One deep topic in the fixture packs.
  await expect(page.locator(".pick-count")).toContainText("1 to choose from");
  await expect(page.locator(".topic.big .opener")).toContainText("changed your mind");
});

test("an impossible scope says so instead of showing a blank card", async ({ page }) => {
  await page.goto("/?pack=solo");
  await page.getByRole("button", { name: "Deep", exact: true }).click();
  await expect(page.locator(".empty")).toContainText("Nothing to deal");
});
