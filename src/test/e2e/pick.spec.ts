/**
 * The front door: pure full-screen movable paper sheet, zero buttons/links/tags/small text,
 * visible follow-ups, and silent background data updates across keyboard deck navigation.
 */

import { expect, test, type Page } from "@playwright/test";

interface StoredState {
  feedback?: Record<string, { ref: string; kind: "like" | "dislike"; opener?: string }>;
  likedCooldowns?: Record<string, { ref: string; opener?: string }>;
}
interface SyncedEvent {
  ref?: string;
  kind?: string;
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

async function isolateServerMarks(page: Page): Promise<{ syncedEvents: SyncedEvent[] }> {
  const syncedEvents: SyncedEvent[] = [];
  await page.route("**/api/catalog", async (route) => {
    const response = await route.fetch();
    const json = (await response.json()) as {
      cards: Array<Record<string, unknown>>;
      generatedAt: string;
    };
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        cards: json.cards.map((c) => ({ ...c, liked: false, disliked: false, likedAt: undefined })),
        marks: { liked: {}, disliked: {}, feedback: [] },
        generatedAt: json.generatedAt,
      }),
    });
  });
  await page.route("**/api/feedback/sync", async (route) => {
    const body = (route.request().postDataJSON() ?? { events: [] }) as { events?: SyncedEvent[] };
    if (Array.isArray(body.events)) syncedEvents.push(...body.events);
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ok: true,
        applied: Array.isArray(body.events) ? body.events.length : 0,
        marks: { liked: {}, disliked: {}, feedback: [] },
      }),
    });
  });
  await page.route("**/api/marks", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: true, marks: { liked: {}, disliked: {}, feedback: [] } }),
    });
  });
  return { syncedEvents };
}

async function nextLanded(page: Page): Promise<void> {
  const before = await page.locator(".topic .opener").innerText();
  await page.keyboard.press("ArrowDown");
  await expect(page.locator(".topic .opener")).not.toHaveText(before);
}

test("opening the app deals an English full-screen paper sheet immediately with zero buttons, links, or small text", async ({
  page,
}) => {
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
  ]) {
    await expect(page.locator(sel)).toHaveCount(0);
  }
});

test("the follow-ups are on screen with the opener, not behind a tap", async ({ page }) => {
  await page.goto("/");
  await expect(async () => {
    if ((await page.locator(".topic .next li").count()) > 0) return;
    await page.keyboard.press("ArrowDown");
    throw new Error("this card has no follow-ups; deal another");
  }).toPass({ timeout: 20_000 });
  await expect(page.locator(".topic .next li").first()).toBeVisible();
});

test("ArrowDown, ArrowUp, Backspace, and Space navigate deck history neutrally without recording feedback", async ({
  page,
}) => {
  const { syncedEvents } = await isolateServerMarks(page);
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
  expect(syncedEvents).toHaveLength(0);
});

test("ArrowRight likes and advances idempotently in background state and sync", async ({
  page,
}) => {
  const { syncedEvents } = await isolateServerMarks(page);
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

test("ArrowLeft passes, persists dislike silently, and suppresses across subsequent draws", async ({
  page,
}) => {
  const { syncedEvents } = await isolateServerMarks(page);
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

  for (let i = 0; i < 8; i += 1) {
    const current = (await page.locator(".topic .opener").innerText()).trim();
    expect(current).not.toBe(dislikedOpener);
    await page.keyboard.press("ArrowDown");
    if (i < 3) {
      await expect(page.locator(".topic .opener")).not.toHaveText(current);
    } else {
      await page.waitForTimeout(50);
    }
  }
  expect((await page.locator(".topic .opener").innerText()).trim()).not.toBe(dislikedOpener);
});
