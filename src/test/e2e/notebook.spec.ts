/** The shelf and an opened pack. */

import { expect, test } from "@playwright/test";

test("the shelf lists every pack with its count", async ({ page }) => {
  await page.goto("/notebook");
  await expect(page.locator(".tile")).toHaveCount(3);
  await expect(page.locator(".tile", { hasText: "Rescue" })).toContainText("3 topics");
});

test("opening a pack lists its topics without repeating the source", async ({ page }) => {
  await page.goto("/notebook");
  await page.locator(".tile", { hasText: "Rescue" }).click();

  await expect(page.locator(".opened h2")).toHaveText("Rescue");
  await expect(page.locator(".topic")).toHaveCount(3);
  // The source line is suppressed inside a pack — printing "Rescue" three times
  // down a page called Rescue is noise.
  await expect(page.locator(".topic .from .emoji")).toHaveCount(0);
});

test("a pack deals into the picker", async ({ page }) => {
  await page.goto("/pack?id=opinions");
  await page.getByRole("button", { name: "Deal from this pack" }).click();
  await expect(page.locator(".pick-count")).toContainText("2 to choose from");
});

test("a pack that does not exist says so", async ({ page }) => {
  await page.goto("/pack?id=missing");
  await expect(page.locator(".err")).toContainText('No pack "missing"');
});
