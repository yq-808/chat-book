/**
 * The front door: pure full-screen movable paper sheet, zero buttons/links/stamps/tags/small text,
 * single opener only (no follow-up lines), randomized non-repeating opens, neutral keyboard
 * navigation, and implicit visible-dwell background steering.
 */

import { expect, test, type Page } from "@playwright/test";
import { isolateTestState } from "./helpers.js";

interface StoredState {
  feedback?: Record<string, { ref: string; kind: "like" | "dislike"; opener?: string }>;
  likedCooldowns?: Record<string, { ref: string; opener?: string }>;
  shown?: Record<string, string>;
}

declare const document: {
  body: { textContent: string | null };
};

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

test("opening the app deals an English full-screen paper sheet immediately with zero buttons, links, stamps, or small text", async ({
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
    ".swipe-stamp",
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

  const hasThumbs = await page.evaluate(() => {
    const text = document.body.textContent ?? "";
    return text.includes("\u{1F44D}") || text.includes("\u{1F44E}");
  });
  expect(hasThumbs).toBe(false);
});

test("renders only the single opener with zero follow-up small lines across cards", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await isolateTestState(page);
  await page.goto("/");
  await expect(page.locator(".topic .opener")).toBeVisible();
  for (let i = 0; i < 4; i += 1) {
    await expect(page.locator(".topic .next")).toHaveCount(0);
    await expect(page.locator(".underlay-next")).toHaveCount(0);
    await expect(page.locator(".swipe-stamp")).toHaveCount(0);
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

test("ArrowDown, Space, and ArrowRight shift up to next sheet while ArrowUp, Backspace, and ArrowLeft navigate back neutrally", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const { syncedEvents } = await isolateTestState(page, {
    quickSkipMaxMs: 0,
    engageMinMs: 60_000,
  });
  const catalogReady = page.waitForResponse(
    (res) => res.url().includes("/api/catalog") && res.status() === 200
  );
  await page.goto("/");
  await catalogReady;

  const first = await opener(page);
  // Back keys at front of deck stay on first card.
  await page.keyboard.press("ArrowUp");
  await expect(page.locator(".topic .opener")).toHaveText(first);
  await page.keyboard.press("ArrowLeft");
  await expect(page.locator(".topic .opener")).toHaveText(first);

  await page.keyboard.press("ArrowDown");
  await expect(page.locator(".topic .opener")).not.toHaveText(first);
  const second = await opener(page);

  await page.keyboard.press("Space");
  await expect(page.locator(".topic .opener")).not.toHaveText(second);
  const third = await opener(page);

  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".topic .opener")).not.toHaveText(third);
  const fourth = await opener(page);
  expect(new Set([first, second, third, fourth]).size).toBe(4);

  await page.keyboard.press("ArrowUp");
  await expect(page.locator(".topic .opener")).toHaveText(third);

  await page.keyboard.press("Backspace");
  await expect(page.locator(".topic .opener")).toHaveText(second);

  await page.keyboard.press("ArrowLeft");
  await expect(page.locator(".topic .opener")).toHaveText(first);

  const stored = await readStoredState(page);
  expect(Object.keys(stored?.feedback ?? {})).toHaveLength(0);
  expect(syncedEvents.filter((e) => e.kind !== "shown")).toHaveLength(0);
});

test("records implicit quick-skip vs sustained visible dwell silently in background state and sync without explicit like/unlike UI", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const { syncedEvents } = await isolateTestState(page, {
    quickSkipMaxMs: 650,
    engageMinMs: 1_050,
    engageWithAudioMinMs: 750,
  });
  const catalogReady = page.waitForResponse(
    (res) => res.url().includes("/api/catalog") && res.status() === 200
  );
  await page.goto("/");
  await catalogReady;

  // 1) Quick-skip (< 650ms) records implicit soft-skip (`dislike`) silently.
  const skippedOpener = (await opener(page)).trim();
  await page.keyboard.press("ArrowDown");
  await expect(page.locator(".topic .opener")).not.toHaveText(skippedOpener);
  await expect.poll(() => syncedEvents.filter((e) => e.kind === "dislike").length).toBe(1);

  // 2) Sustained visible dwell (>= 1050ms) records implicit positive engagement (`like` + cooldown) silently.
  const engagedOpener = (await opener(page)).trim();
  await page.waitForTimeout(1_180);
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".topic .opener")).not.toHaveText(engagedOpener);
  await expect.poll(() => syncedEvents.filter((e) => e.kind === "like").length).toBe(1);

  const stored = await readStoredState(page);
  expect(
    Object.values(stored?.feedback ?? {}).some(
      (f) => f.kind === "dislike" && f.opener === skippedOpener
    )
  ).toBe(true);
  expect(
    Object.values(stored?.feedback ?? {}).some(
      (f) => f.kind === "like" && f.opener === engagedOpener
    )
  ).toBe(true);
  expect(
    Object.values(stored?.likedCooldowns ?? {}).some((c) => c.opener === engagedOpener)
  ).toBe(true);

  // 3) Walking back via ArrowLeft / ArrowUp shows zero status pill and never emits skip on the active card or historical revisit.
  const thirdOpener = (await opener(page)).trim();
  await page.keyboard.press("ArrowLeft");
  await expect(page.locator(".topic .opener")).toHaveText(engagedOpener);
  await expect(page.locator(".topic .status-pill")).toHaveCount(0);
  await expect(page.locator(".swipe-stamp")).toHaveCount(0);

  await page.keyboard.press("Space");
  await expect(page.locator(".topic .opener")).toHaveText(thirdOpener);
  expect(syncedEvents.filter((e) => e.kind === "dislike")).toHaveLength(1);
  expect(syncedEvents.filter((e) => e.kind === "like")).toHaveLength(1);
});
