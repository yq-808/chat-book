/**
 * Stars and the already-asked log.
 *
 * ## Why every write here is awaited explicitly
 *
 * Both controls are OPTIMISTIC: the star fills and the button reads "✓ Used" the
 * instant they are tapped, before the POST has landed. That is right for the
 * product — a control that waits 200ms to acknowledge a tap feels broken — but
 * it means the on-screen state is NOT evidence that anything was stored. A spec
 * that asserts the label and then navigates aborts the request in flight and
 * fails on the next page, intermittently, in a way that reads as a server bug.
 *
 * So each write waits for the actual `POST /api/marks` response. `waitForResponse`
 * is armed BEFORE the click, not after, or the response can land in the gap.
 */

import { expect, test, type Page } from "@playwright/test";

/** Clicks something that writes a mark, and waits for the write to land. */
async function clickAndSave(page: Page, click: () => Promise<void>): Promise<void> {
  const saved = page.waitForResponse(
    (res) => res.url().includes("/api/marks") && res.request().method() === "POST"
  );
  await click();
  await saved;
}

test("a star set on a pack page shows up on the saved page", async ({ page }) => {
  // Only ever SETS a star — the store is shared across the whole run, so a spec
  // that cleared one would race the same spec in the other project.
  await page.goto("/pack?id=opinions");
  const star = page.locator(".topic", { hasText: "overrated" }).locator(".star-btn");

  if ((await star.getAttribute("aria-pressed")) === "false") {
    await clickAndSave(page, () => star.click());
  }
  await expect(star).toHaveAttribute("aria-pressed", "true");

  await page.goto("/saved");
  const starred = page.locator("section", { has: page.locator("#starred-heading") });
  await expect(starred.locator(".topic", { hasText: "overrated" })).toBeVisible();
});

test("marking a topic used records it in the log", async ({ page }) => {
  // Whichever card is dealt, rather than a known one: the picker has no scope
  // control any more, so there is no way to ask it for a one-topic pool. The
  // opener is read off the screen and carried to the saved page instead.
  await page.goto("/");
  const opener = await page.locator(".topic.big .opener").innerText();
  const used = page.locator(".topic.big .used-btn");

  // Only ever SETS, like every other write in this file.
  if ((await used.getAttribute("aria-pressed")) === "false") {
    await clickAndSave(page, () => used.click());
  }
  await expect(used).toHaveAttribute("aria-pressed", "true");

  await page.goto("/saved");
  // Scoped to the section: a topic that is BOTH starred and already asked
  // appears in each list, and an unscoped locator matches two elements.
  const asked = page.locator("section", { has: page.locator("#asked-heading") });
  await expect(asked).toBeVisible();
  await expect(asked.locator(".topic", { hasText: opener })).toBeVisible();
});

test("a used topic reports when it was asked, without being re-fetched", async ({ page }) => {
  // The date appears because the tap is written back into the deck entry the
  // card came from — the same patch that keeps a star filled when you swipe
  // back to it. A reload would prove nothing here: with no scope, it deals a
  // different card.
  await page.goto("/");
  const used = page.locator(".topic.big .used-btn");
  if ((await used.getAttribute("aria-pressed")) === "false") {
    await clickAndSave(page, () => used.click());
  }
  // The single most useful line on a card after the sentence itself: it is what
  // stops you asking the same question twice.
  await expect(page.locator(".topic.big .from")).toContainText("asked");
});
