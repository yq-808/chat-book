/**
 * The front door.
 *
 * Assertions here never name a specific topic: the page deals at random, and a
 * spec that pinned one card would be pinning the RNG rather than the page. What
 * is asserted is the shape — that a card is there at all on arrival, that it
 * comes from the fixture store, and that the two controls do what they say.
 */

import { expect, test, type Page } from "@playwright/test";

/** The opener currently on screen. Every fixture opener starts with FIXTURE, so
 *  a card sourced from anywhere else fails rather than passing quietly. */
async function opener(page: Page): Promise<string> {
  const text = await page.locator(".topic.big .opener").innerText();
  expect(text).toContain("FIXTURE");
  return text;
}

const next = (page: Page) => page.getByRole("button", { name: "Next", exact: true }).click();
const back = (page: Page) => page.getByRole("button", { name: "Back", exact: true }).click();

test("opening the app deals a card, with no interaction at all", async ({ page }) => {
  // The single most important behaviour in the product. A landing screen, a
  // "start" button or an empty state on arrival would each defeat the point.
  await page.goto("/");
  await expect(page.locator(".topic.big .opener")).toBeVisible();
  await opener(page);
});

test("the follow-ups are on screen with the opener, not behind a tap", async ({ page }) => {
  await page.goto("/");
  // Two fixture topics carry follow-ups in a pool of six; deal until one comes up.
  for (let i = 0; i < 25; i++) {
    if ((await page.locator(".topic.big .next li").count()) > 0) break;
    await next(page);
  }
  await expect(page.locator(".topic.big .next li").first()).toBeVisible();
});

test("Next deals a different topic", async ({ page }) => {
  await page.goto("/");
  const first = await opener(page);
  await next(page);
  await expect(page.locator(".topic.big .opener")).not.toHaveText(first);
});

test("Back returns the card you just had, not another draw", async ({ page }) => {
  // The claim that makes this a feed rather than a re-roll button. Going back
  // must be the SAME card — a fresh draw that happened to differ would look
  // identical on any spec that only checked the text changed.
  await page.goto("/");
  const first = await opener(page);
  await next(page);
  const second = await opener(page);
  expect(second).not.toBe(first);

  await back(page);
  await expect(page.locator(".topic.big .opener")).toHaveText(first);

  // And forward again walks the deck rather than dealing over the top of it.
  await next(page);
  await expect(page.locator(".topic.big .opener")).toHaveText(second);
});

test("Back is dead on the first card, because there is nothing behind it", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".topic.big .opener")).toBeVisible();
  await expect(page.getByRole("button", { name: "Back", exact: true })).toBeDisabled();
  await next(page);
  await expect(page.getByRole("button", { name: "Back", exact: true })).toBeEnabled();
});

test("the picker offers one dimension and nothing else", async ({ page }) => {
  await page.goto("/");
  // Two tone buttons, Back, Next. Anything else here is a decision to make
  // before the app does the thing it exists to do.
  await expect(page.locator(".strip button")).toHaveCount(2);
  await expect(page.locator(".pick-actions button")).toHaveCount(2);
});

test("a tone narrows the pool, and the two tones cover the whole shelf", async ({ page }) => {
  // Six shared topics across three fixture packs: three light, two medium, one
  // deep. Nobody is scoped, so the personal topics are correctly absent — the
  // picker is the shared shelf now, and `pnpm pick --friend` is the other half.
  await page.goto("/");
  await expect(page.locator(".pick-count")).toContainText("6 to choose from");

  await page.getByRole("button", { name: "Fun", exact: true }).click();
  await expect(page.locator(".pick-count")).toContainText("3 to choose from");

  await page.getByRole("button", { name: "Real", exact: true }).click();
  // Three plus three is six: no topic falls between the two buttons, which is
  // the property that makes one dimension of two safe to ship over three grades.
  await expect(page.locator(".pick-count")).toContainText("3 to choose from");
});

test("tapping the tone you are already on clears it", async ({ page }) => {
  // How "either kind" stays reachable from two buttons, without a third that
  // says nothing.
  await page.goto("/");
  const fun = page.getByRole("button", { name: "Fun", exact: true });
  await fun.click();
  await expect(fun).toHaveAttribute("aria-pressed", "true");
  await fun.click();
  await expect(fun).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator(".topic.big .opener")).toBeVisible();
});

test("changing the tone starts the deck again", async ({ page }) => {
  // The cards behind you were drawn under a question you are no longer asking.
  await page.goto("/");
  await next(page);
  await expect(page.getByRole("button", { name: "Back", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "Real", exact: true }).click();
  await expect(page.getByRole("button", { name: "Back", exact: true })).toBeDisabled();
});

test("a star tapped on the picker survives going back to the card", async ({ page }) => {
  // Two claims in one pass, because the store is shared across the whole run and
  // both projects run every spec: a spec that toggled a star would race its own
  // twin, so this one only ever SETS.
  //
  // The second claim is the one the deck introduces. It holds each card as it
  // was DEALT, so a mark tapped on one has to be written back into the entry —
  // otherwise swiping back shows an empty star, and the next tap silently
  // un-stars what you starred.
  await page.goto("/");
  const star = page.locator(".topic.big .star-btn");

  if ((await star.getAttribute("aria-pressed")) === "false") {
    // The star fills optimistically, so waiting for the response — not the
    // label — is what makes this a real claim. See the note in `saved.spec.ts`.
    const saved = page.waitForResponse(
      (res) => res.url().includes("/api/marks") && res.request().method() === "POST"
    );
    await star.click();
    await saved;
  }
  await expect(star).toHaveAttribute("aria-pressed", "true");

  await next(page);
  await back(page);
  await expect(page.locator(".topic.big .star-btn")).toHaveAttribute("aria-pressed", "true");

  // No reload check here any more: with no scope control, a reload deals a
  // random card out of six rather than the one that was starred. That the mark
  // reached the store is `saved.spec.ts`'s claim, made against a page that lists
  // what was actually written.
});
