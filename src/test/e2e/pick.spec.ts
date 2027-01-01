/**
 * The front door: pure full-screen movable paper sheet, zero buttons/links/tags/small text,
 * single opener only (no follow-up lines), randomized non-repeating opens, and silent background
 * data updates across keyboard deck navigation.
 */

import { expect, test, type Page } from "@playwright/test";
import { isolateTestState } from "./helpers.js";

interface StoredState {
  feedback?: Record<string, { ref: string; kind: "like" | "dislike"; opener?: string }>;
  likedCooldowns?: Record<string, { ref: string; opener?: string }>;
  shown?: Record<string, string>;
}

async function opener(page: Page): Promise<string> {
  const text = await page.locator(".topic .opener").innerText();
  expect(text).toContain("FIXTURE");
  return text;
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

async function nextLanded(page: Page): Promise<void> {
  const before = await page.locator(".topic .opener").innerText();
  await page.keyboard.press("ArrowDown");
  await expect(page.locator(".topic .opener")).not.toHaveText(before);
}

test("opening the app deals an English full-screen paper sheet immediately with zero buttons, links, or small text", async ({
  page,
}) => {
  await isolateTestState(page);
  await page.goto("/");
  await expect(page.locator(".topic .opener")).toBeVisible();
  await opener(page);

  for (const sel of [
    "button",
    "a",
    "header",
    ".sub",
    "nav.bar",
    ".card-actions",
    ".strip",
    ".swipe-hint",
    ".pick-count",
    ".persona-bar",
    ".persona-reset",
    ".mic-hint",
    ".err",
    ".topic .from",
    ".topic .source",
    ".topic .status-pill",
    ".topic .ai-tag",
    ".topic .next",
    ".underlay-next",
  ]) {
    await expect(page.locator(sel)).toHaveCount(0);
  }
});

test("renders only the single opener with zero follow-up small lines across cards", async ({
  page,
}) => {
  await isolateTestState(page);
  await page.goto("/");
  await expect(page.locator(".topic .opener")).toBeVisible();
  for (let i = 0; i < 4; i += 1) {
    await expect(page.locator(".topic .next")).toHaveCount(0);
    await expect(page.locator(".underlay-next")).toHaveCount(0);
    await nextLanded(page);
  }
});

test("records shown topics per user, honors server-hydrated shown history, and deals non-repeating seed topics across reloads", async ({
  page,
}) => {
  // Pre-seed server `shown` for 2 of the 6 fixture refs to prove fresh-storage server hydration avoids them!
  const serverAlreadyShown = {
    "pack:opinions/hill": "2027-01-01T10:00:00.000Z",
    "pack:opinions/overrated": "2027-01-01T10:01:00.000Z",
  };
  await isolateTestState(page, { initialShown: serverAlreadyShown });
  const seenOpeners = new Set<string>();

  for (let open = 0; open < 4; open += 1) {
    const catalogReady = page.waitForResponse(
      (res) => res.url().includes("/api/catalog") && res.status() === 200
    );
    if (open === 0) {
      await page.goto("/");
    } else {
      await page.reload();
    }
    await catalogReady;
    const text = (await opener(page)).trim();
    expect(seenOpeners.has(text), `reload #${open + 1} repeated shown opener "${text}"`).toBe(
      false
    );
    seenOpeners.add(text);

    const stored = await readStoredState(page);
    expect(stored?.shown?.["pack:opinions/hill"]).toBe("2027-01-01T10:00:00.000Z");
    expect(stored?.shown?.["pack:opinions/overrated"]).toBe("2027-01-01T10:01:00.000Z");
    // Only the 4 never-shown fixture cards should appear across the first 4 opens!
    expect(text).not.toContain("pointless hill");
    expect(text).not.toContain("most overrated thing");
    expect(Object.keys(stored?.shown ?? {}).length).toBeGreaterThanOrEqual(open + 3);
  }
  expect(seenOpeners.size).toBe(4);
});

test("ArrowDown, ArrowUp, Backspace, and Space navigate deck history neutrally without recording feedback", async ({
  page,
}) => {
  const { syncedEvents } = await isolateTestState(page);
  const catalogReady = page.waitForResponse(
    (res) => res.url().includes("/api/catalog") && res.status() === 200
  );
  await page.goto("/");
  await catalogReady;

  const first = await opener(page);
  // Back at front of deck stays on first card.
  await page.keyboard.press("ArrowUp");
  await expect(page.locator(".topic .opener")).toHaveText(first);

  await nextLanded(page);
  const second = await opener(page);
  expect(second).not.toBe(first);

  await page.keyboard.press("ArrowUp");
  await expect(page.locator(".topic .opener")).toHaveText(first);

  await page.keyboard.press("Space");
  await expect(page.locator(".topic .opener")).toHaveText(second);

  await page.keyboard.press("Backspace");
  await expect(page.locator(".topic .opener")).toHaveText(first);

  const stored = await readStoredState(page);
  expect(Object.keys(stored?.feedback ?? {})).toHaveLength(0);
  expect(syncedEvents.filter((e) => e.kind !== "shown")).toHaveLength(0);
});

test("ArrowRight likes and advances idempotently in background state and sync", async ({
  page,
}) => {
  const { syncedEvents } = await isolateTestState(page);
  const catalogReady = page.waitForResponse(
    (res) => res.url().includes("/api/catalog") && res.status() === 200
  );
  await page.goto("/");
  await catalogReady;

  const likedOpener = (await opener(page)).trim();
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".topic .opener")).not.toHaveText(likedOpener);
  await expect.poll(() => syncedEvents.filter((e) => e.kind === "like").length).toBe(1);

  const stored = await readStoredState(page);
  expect(
    Object.values(stored?.feedback ?? {}).some(
      (f) => f.kind === "like" && f.opener === likedOpener
    )
  ).toBe(true);
  expect(
    Object.values(stored?.likedCooldowns ?? {}).some((c) => c.opener === likedOpener)
  ).toBe(true);

  await page.keyboard.press("ArrowUp");
  await expect(page.locator(".topic .opener")).toHaveText(likedOpener);
  await expect(page.locator(".topic .status-pill")).toHaveCount(0);

  // Repeat ArrowRight on the already-liked card stays liked without duplicate sync ops.
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".topic .opener")).not.toHaveText(likedOpener);
  expect(syncedEvents.filter((e) => e.kind === "like")).toHaveLength(1);
});

test("ArrowLeft passes, persists dislike silently, and moves cleanly through unseen cards", async ({
  page,
}) => {
  const { syncedEvents } = await isolateTestState(page);
  const catalogReady = page.waitForResponse(
    (res) => res.url().includes("/api/catalog") && res.status() === 200
  );
  await page.goto("/");
  await catalogReady;

  const dislikedOpener = (await opener(page)).trim();
  await page.keyboard.press("ArrowLeft");
  await expect(page.locator(".topic .opener")).not.toHaveText(dislikedOpener);
  await expect.poll(() => syncedEvents.filter((e) => e.kind === "dislike").length).toBe(1);

  const stored = await readStoredState(page);
  expect(
    Object.values(stored?.feedback ?? {}).some(
      (f) => f.kind === "dislike" && f.opener === dislikedOpener
    )
  ).toBe(true);

  for (let i = 0; i < 4; i += 1) {
    const current = (await page.locator(".topic .opener").innerText()).trim();
    expect(current).not.toBe(dislikedOpener);
    await page.keyboard.press("ArrowDown");
    await expect(page.locator(".topic .opener")).not.toHaveText(current);
  }
  expect((await page.locator(".topic .opener").innerText()).trim()).not.toBe(dislikedOpener);
});
