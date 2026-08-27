/** The people list and one person's page. */

import { expect, test } from "@playwright/test";

test("everyone is listed, alphabetically", async ({ page }) => {
  await page.goto("/friends");
  await expect(page.locator(".person")).toHaveCount(2);
  await expect(page.locator(".person").first()).toContainText("Kit");
});

test("a person's page leads with what to keep off", async ({ page }) => {
  await page.goto("/friends");
  await page.locator(".person", { hasText: "Sam" }).click();

  await expect(page.locator(".opened h2")).toHaveText("Sam");
  await expect(page.locator(".note")).toContainText("deposit");
  // Their own topic, and the pack they draw from resolved to its title rather
  // than left as an id.
  await expect(page.locator(".topic")).toHaveCount(1);
  await expect(page.locator(".strip .chip")).toContainText("Rescue");
});

test("Pick for <name> opens the picker already scoped", async ({ page }) => {
  await page.goto("/friend?id=sam");
  await page.getByRole("button", { name: "Pick for Sam" }).click();
  await expect(page).toHaveURL(/friend=sam/);
  await expect(page.locator("header .sub")).toHaveText("with Sam");
});

test("someone who is not in the notebook says so", async ({ page }) => {
  await page.goto("/friend?id=nobody");
  await expect(page.locator(".err")).toContainText('No one called "nobody"');
});
