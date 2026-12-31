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
  const text = await page.locator(".topic .opener").innerText();
  expect(text).toContain("FIXTURE");
  return text;
}

/**
 * Move through the deck.
 *
 * The keyboard, not a button: there are no Back/Next buttons any more, and
 * Playwright cannot express a drag that a real thumb would recognise. These
 * press the same `forward`/`back` the gesture ends in, so everything below this
 * line — the deck, the marks, the tone — is tested exactly as a thumb drives it.
 * What they do NOT cover is the gesture itself: the card following the finger,
 * the threshold when it lifts, the card that flies out and the one that arrives.
 * That part has to be checked on a phone.
 */
const next = (page: Page) => page.keyboard.press("ArrowDown");
const back = (page: Page) => page.keyboard.press("ArrowUp");

/** The card is dealt on load; the deck's position is not on screen anywhere, so
 *  "is there anything behind me" is asked by going back and seeing if it moved. */
async function atFirstCard(page: Page): Promise<boolean> {
  const before = await page.locator(".topic .opener").innerText();
  await back(page);
  return (await page.locator(".topic .opener").innerText()) === before;
}

/**
 * Forward, and wait for the card to have actually changed.
 *
 * At the end of the deck, forward is a REQUEST — the key press returns long
 * before the new card lands. Anything that then asks where the deck is has to
 * wait for it, or it reads the old card and concludes it never moved.
 */
async function nextLanded(page: Page): Promise<void> {
  const before = await page.locator(".topic .opener").innerText();
  await next(page);
  await expect(page.locator(".topic .opener")).not.toHaveText(before);
}

test("opening the app deals a card, with no interaction at all", async ({ page }) => {
  // The single most important behaviour in the product. A landing screen, a
  // "start" button or an empty state on arrival would each defeat the point.
  await page.goto("/");
  await expect(page.locator(".topic .opener")).toBeVisible();
  await opener(page);
});

test("the follow-ups are on screen with the opener, not behind a tap", async ({ page }) => {
  await page.goto("/");
  // Two fixture topics carry follow-ups in a pool of six, so this deals until one
  // comes up. `toPass` rather than a bare loop, because forward is a FETCH at the
  // end of the deck: twenty-five presses in a row are twenty-four the deck is too
  // busy to hear, and the spec then fails having barely moved.
  await expect(async () => {
    if ((await page.locator(".topic .next li").count()) > 0) return;
    await next(page);
    throw new Error("this card has no follow-ups; deal another");
  }).toPass({ timeout: 20_000 });
  await expect(page.locator(".topic .next li").first()).toBeVisible();
});

test("moving forward deals a different topic", async ({ page }) => {
  await page.goto("/");
  const first = await opener(page);
  await next(page);
  await expect(page.locator(".topic .opener")).not.toHaveText(first);
});

test("going back returns the card you just had, not another draw", async ({ page }) => {
  // The claim that makes this a feed rather than a re-roll button. Going back
  // must be the SAME card — a fresh draw that happened to differ would look
  // identical on any spec that only checked the text changed.
  await page.goto("/");
  const first = await opener(page);
  // `nextLanded`, not `next`: this is the end of the deck, so forward is a fetch
  // and reading the opener straight after the key press reads the OLD card.
  await nextLanded(page);
  const second = await opener(page);
  expect(second).not.toBe(first);

  await back(page);
  await expect(page.locator(".topic .opener")).toHaveText(first);

  // And forward again walks the deck rather than dealing over the top of it.
  await next(page);
  await expect(page.locator(".topic .opener")).toHaveText(second);
});

test("going back from the first card stays on it rather than dealing", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".topic .opener")).toBeVisible();
  expect(await atFirstCard(page)).toBe(true);
  await nextLanded(page);
  expect(await atFirstCard(page)).toBe(false);
});

test("the picker is a card, a swipe and one bottom strip — and nothing else", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".topic .opener")).toBeVisible();

  // Only the two tone buttons (Fun and Real) sit in the strip — zero Listen/Record
  // button, no Back/Next, no bottom bar, no scope controls: every one of those was
  // chrome around a card that is meant to be the whole of the screen.
  await expect(page.locator(".strip button")).toHaveCount(2);
  await expect(page.getByRole("button", { name: "Fun", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Real", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /listen|record|stop/i })).toHaveCount(0);
  await expect(page.locator(".pick-actions")).toHaveCount(0);
  await expect(page.locator("nav.bar")).toHaveCount(0);
  // And nowhere else to go. The shelf, the people and the list of likes were all
  // one link from here; the link went with the pages, and this is what stops it
  // growing back one destination at a time.
  await expect(page.locator("a")).toHaveCount(0);
});

test("a tone narrows the pool, and the two tones cover the whole shelf", async ({ page }) => {
  // Six shared topics across three fixture packs: three light, two medium, one
  // deep. Nobody is scoped, so the personal topics are correctly absent — the
  // picker draws from the whole shelf; only `pnpm pick --pack` narrows it.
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
  await expect(page.locator(".topic .opener")).toBeVisible();
});

test("changing the tone starts the deck again", async ({ page }) => {
  // The cards behind you were drawn under a question you are no longer asking,
  // so the deck is thrown away rather than added to: after the tone changes you
  // are at the FRONT of a new deck, with nothing behind you.
  await page.goto("/");
  await expect(page.locator(".topic .opener")).toBeVisible();
  await nextLanded(page);
  expect(await atFirstCard(page)).toBe(false);

  await page.getByRole("button", { name: "Real", exact: true }).click();
  await expect(page.locator(".pick-count")).toContainText("3 to choose from");
  expect(await atFirstCard(page)).toBe(true);
});

test("a like tapped on the picker survives going back to the card", async ({ page }) => {
  // Two claims in one pass, because the store is shared across the whole run and
  // both projects run every spec: a spec that toggled a like would race its own
  // twin, so this one only ever SETS.
  //
  // The second claim is the one the deck introduces. It holds each card as it
  // was DEALT, so a mark tapped on one has to be written back into the entry —
  // otherwise swiping back shows the like switched off, and the next tap
  // silently un-likes what you liked.
  await page.goto("/");
  const like = page.locator(".topic .like-btn");

  if ((await like.getAttribute("aria-pressed")) === "false") {
    // The like lights up optimistically, so waiting for the response — not the
    // label — is what makes this a real claim. See the note in `saved.spec.ts`.
    const saved = page.waitForResponse(
      (res) =>
        (res.url().includes("/api/feedback/sync") || res.url().includes("/api/marks")) &&
        res.request().method() === "POST"
    );
    await like.click();
    await saved;
  }
  await expect(like).toHaveAttribute("aria-pressed", "true");

  // `nextLanded`, not `next`: at the end of the deck forward is a request, and
  // going back before it lands leaves the deck to arrive a moment later on a
  // DIFFERENT card — whose like is correctly off, and whose off like reads
  // exactly like the bug this test is here to catch.
  await nextLanded(page);
  await back(page);
  await expect(page.locator(".topic .like-btn")).toHaveAttribute("aria-pressed", "true");
});
