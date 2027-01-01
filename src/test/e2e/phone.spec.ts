/**
 * Phone layout & thumb-arc ergonomics on iPhone 14 (390x844).
 *
 * Verifies:
 *  1. Zero horizontal or vertical document overflow (`overflow.x <= 1`, `overflow.y <= 1`).
 *  2. One screen only: zero nav bar, zero Listen button, zero `<a>` links, zero cramped
 *     buttons inside `TopicCard`.
 *  3. Every interactive control (`Previous topic`, `Pass on this topic`, `Like this topic`,
 *     `Fun`, `Real`) clears the 44px touch-target minimum (`>= 52px` on `Pass` & `Like`).
 *  4. All 5 controls sit comfortably in the bottom thumb arc (`y > innerHeight / 2` and
 *     `y + height <= innerHeight`).
 */

import { expect, test, type Page } from "@playwright/test";

// Narrow browser globals so `tsc -p tsconfig.typecheck.json` stays on `lib: ["ES2022"]`.
interface Measurable {
  scrollWidth: number;
  clientWidth: number;
  scrollHeight: number;
  clientHeight: number;
}
declare const document: { documentElement: Measurable };
declare const window: { innerHeight: number };

const overflow = (page: Page): Promise<{ x: number; y: number }> =>
  page.evaluate(() => ({
    x: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    y: document.documentElement.scrollHeight - document.documentElement.clientHeight,
  }));

const BOTTOM_CONTROLS = [
  { name: "Previous topic", min: 44 },
  { name: "Pass on this topic", min: 52 },
  { name: "Like this topic", min: 52 },
  { name: "Fun", min: 44 },
  { name: "Real", min: 44 },
];

test("the picker does not scroll in EITHER direction", async ({ page, isMobile }) => {
  await page.goto("/");
  await expect(page.locator(".topic .opener")).toBeVisible();
  const over = await overflow(page);
  expect(over.x).toBeLessThanOrEqual(1);
  if (isMobile) expect(over.y).toBeLessThanOrEqual(1);
});

test("the app is one screen: clean card, thumb-arc controls, no bar, and nowhere to navigate to", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator(".topic .opener")).toBeVisible();
  await expect(page.locator(".topic button")).toHaveCount(0);
  await expect(page.locator(".card-actions button")).toHaveCount(3);
  await expect(page.locator(".strip button")).toHaveCount(2);
  await expect(page.getByRole("button", { name: /listen|record|stop/i })).toHaveCount(0);
  await expect(page.locator("nav.bar")).toHaveCount(0);
  await expect(page.locator("a")).toHaveCount(0);
});

test("every picker control clears the 44px minimum", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".topic .opener")).toBeVisible();

  for (const { name, min } of BOTTOM_CONTROLS) {
    const box = await page.getByRole("button", { name, exact: true }).boundingBox();
    expect(box, `${name} boundingBox`).not.toBeNull();
    expect(box!.width, `${name} width`).toBeGreaterThanOrEqual(min);
    expect(box!.height, `${name} height`).toBeGreaterThanOrEqual(min);
  }
});

test("what you tap sits in the thumb's arc, not at the top", async ({ page, isMobile }) => {
  test.skip(!isMobile, "a mouse has no thumb; this is a phone-layout claim");

  await page.goto("/");
  await expect(page.locator(".topic .opener")).toBeVisible();
  const height = await page.evaluate(() => window.innerHeight);

  for (const { name } of BOTTOM_CONTROLS) {
    const box = await page.getByRole("button", { name, exact: true }).boundingBox();
    expect(box, `${name} boundingBox`).not.toBeNull();
    expect(box!.y, `${name} sits below halfway line`).toBeGreaterThan(height / 2);
    expect(box!.y + box!.height, `${name} fits on screen`).toBeLessThanOrEqual(height);
  }
});
