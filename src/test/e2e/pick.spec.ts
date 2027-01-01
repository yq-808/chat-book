/**
 * The front door: clean card surface, thumb-arc controls, tone strip, and
 * keyboard deck navigation.
 */

import { expect, test, type Page } from "@playwright/test";

async function opener(page: Page): Promise<string> {
  const text = await page.locator(".topic .opener").innerText();
  expect(text).toContain("FIXTURE");
  return text;
}

async function isolateServerMarks(page: Page): Promise<void> {
  await page.route("**/api/catalog", async (route) => {
    const response = await route.fetch();
    const json = (await response.json()) as {
      cards: Array<Record<string, unknown>>;
      generatedAt: string;
    };
    const cleanCards = json.cards.map((card) => ({
      ...card,
      liked: false,
      disliked: false,
      likedAt: undefined,
    }));
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        cards: cleanCards,
        marks: { liked: {}, disliked: {}, feedback: [] },
        generatedAt: json.generatedAt,
      }),
    });
  });

  await page.route("**/api/feedback/sync", async (route) => {
    const body = (route.request().postDataJSON() ?? { events: [] }) as {
      events?: unknown[];
    };
    const applied = Array.isArray(body.events) ? body.events.length : 0;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ok: true,
        applied,
        marks: { liked: {}, disliked: {}, feedback: [] },
      }),
    });
  });

  await page.route("**/api/marks", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ok: true,
        marks: { liked: {}, disliked: {}, feedback: [] },
      }),
    });
  });
}

const next = (page: Page) => page.keyboard.press("ArrowDown");
const back = (page: Page) => page.keyboard.press("ArrowUp");

async function nextLanded(page: Page): Promise<void> {
  const before = await page.locator(".topic .opener").innerText();
  await next(page);
  await expect(page.locator(".topic .opener")).not.toHaveText(before);
}

test("opening the app deals a card, with no interaction at all", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".topic .opener")).toBeVisible();
  await opener(page);
});

test("the follow-ups are on screen with the opener, not behind a tap", async ({ page }) => {
  await page.goto("/");
  await expect(async () => {
    if ((await page.locator(".topic .next li").count()) > 0) return;
    await next(page);
    throw new Error("this card has no follow-ups; deal another");
  }).toPass({ timeout: 20_000 });
  await expect(page.locator(".topic .next li").first()).toBeVisible();
});

test("renders an uncluttered card, 3 card-action buttons, 2 tone buttons, zero Listen button, and zero links", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator(".topic .opener")).toBeVisible();

  await expect(page.locator(".topic button")).toHaveCount(0);
  await expect(page.locator(".topic .like-btn")).toHaveCount(0);
  await expect(page.locator(".topic .dislike-btn")).toHaveCount(0);

  await expect(page.locator(".card-actions button")).toHaveCount(3);
  await expect(page.getByRole("button", { name: "Previous topic", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Pass on this topic", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Like this topic", exact: true })).toBeVisible();

  await expect(page.locator(".strip button")).toHaveCount(2);
  await expect(page.getByRole("button", { name: "Fun", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Real", exact: true })).toBeVisible();

  await expect(page.getByRole("button", { name: /listen|record|stop/i })).toHaveCount(0);
  await expect(page.locator("nav.bar")).toHaveCount(0);
  await expect(page.locator("a")).toHaveCount(0);
});

test("ArrowDown and ArrowUp walk deck history cleanly without dealing over history", async ({
  page,
}) => {
  await page.goto("/");
  const first = await opener(page);

  // Back at the front of the deck stays on the first card.
  await back(page);
  await expect(page.locator(".topic .opener")).toHaveText(first);

  await nextLanded(page);
  const second = await opener(page);
  expect(second).not.toBe(first);

  await back(page);
  await expect(page.locator(".topic .opener")).toHaveText(first);

  await next(page);
  await expect(page.locator(".topic .opener")).toHaveText(second);
});

test("ArrowRight likes + advances and ArrowUp preserves liked state idempotently", async ({
  page,
}) => {
  await isolateServerMarks(page);
  const catalogReady = page.waitForResponse(
    (res) => res.url().includes("/api/catalog") && res.status() === 200
  );
  await page.goto("/");
  await catalogReady;

  const first = await opener(page);
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".topic .opener")).not.toHaveText(first);

  await back(page);
  await expect(page.locator(".topic .opener")).toHaveText(first);
  await expect(
    page.getByRole("button", { name: "Like this topic", exact: true })
  ).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".topic .status-pill.liked")).toBeVisible();

  // Swiping/pressing ArrowRight a second time on the already-liked card stays liked!
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".topic .opener")).not.toHaveText(first);
  await back(page);
  await expect(page.locator(".topic .opener")).toHaveText(first);
  await expect(
    page.getByRole("button", { name: "Like this topic", exact: true })
  ).toHaveAttribute("aria-pressed", "true");
});

test("ArrowLeft passes + advances cleanly without polluting the shared store", async ({
  page,
}) => {
  await isolateServerMarks(page);
  const catalogReady = page.waitForResponse(
    (res) => res.url().includes("/api/catalog") && res.status() === 200
  );
  await page.goto("/");
  await catalogReady;

  const first = await opener(page);
  await page.keyboard.press("ArrowLeft");
  await expect(page.locator(".topic .opener")).not.toHaveText(first);
  await expect(page.locator(".pick-count")).toContainText("5 to choose from");

  await back(page);
  await expect(page.locator(".topic .opener")).toHaveText(first);
  await expect(
    page.getByRole("button", { name: "Pass on this topic", exact: true })
  ).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".topic .status-pill.passed")).toBeVisible();
});

test("Fun and Real narrow the pool, clear on re-tap, and restart deck history", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator(".pick-count")).toContainText("6 to choose from");

  await nextLanded(page);
  const backBtn = page.getByRole("button", { name: "Previous topic", exact: true });
  await expect(backBtn).toBeEnabled();

  const fun = page.getByRole("button", { name: "Fun", exact: true });
  const real = page.getByRole("button", { name: "Real", exact: true });

  await fun.click();
  await expect(fun).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".pick-count")).toContainText("3 to choose from");
  await expect(backBtn).toBeDisabled();

  await real.click();
  await expect(real).toHaveAttribute("aria-pressed", "true");
  await expect(fun).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator(".pick-count")).toContainText("3 to choose from");
  await expect(backBtn).toBeDisabled();

  await real.click();
  await expect(real).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator(".pick-count")).toContainText("6 to choose from");
});

test("Space activates a focused button while advancing neutrally when no button is focused", async ({
  page,
}) => {
  await page.goto("/");
  const first = await opener(page);

  await page.keyboard.press("Space");
  await expect(page.locator(".topic .opener")).not.toHaveText(first);

  const fun = page.getByRole("button", { name: "Fun", exact: true });
  await fun.focus();
  await page.keyboard.press("Space");
  await expect(fun).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".pick-count")).toContainText("3 to choose from");

  await page.keyboard.press("Space");
  await expect(fun).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator(".pick-count")).toContainText("6 to choose from");

  const afterClear = await opener(page);
  await nextLanded(page);

  const backBtn = page.getByRole("button", { name: "Previous topic", exact: true });
  await backBtn.focus();
  await page.keyboard.press("Space");
  await expect(page.locator(".topic .opener")).toHaveText(afterClear);
});
