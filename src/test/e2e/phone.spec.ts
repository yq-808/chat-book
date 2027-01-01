/**
 * Full-screen movable writing-paper sheet layout & zero-chrome specs on
 * iPhone 14 (390x844), landscape phone (844x390 / 844x320), and Desktop Chrome (1280x800).
 *
 * Verifies:
 *  1. Zero horizontal or vertical document overflow (`x === 0`, `y === 0`).
 *  2. Pure zero-chrome DOM: zero `<button>`, zero `<a>`, zero `<header>`, zero
 *     topic labels/tags/pills, zero hints/counters/persona-bar/mic-hint/errors,
 *     `<meta name="theme-color">` matched to `--paper` (`#fffdf8` / `#1c1a16`),
 *     positive visible-DOM allowlist (`.topic .opener` only, `>= 24px` font-size
 *     floor), and icon-only drag stamps (`👍` / `👎`) hidden at rest (`opacity: 0`).
 *  3. `article.topic` fills the entire `100vw x 100dvh` viewport edge-to-edge
 *     with `border-radius: 0px`, `box-shadow: none`, and centered readable copy.
 *  4. Max-length (`220`-char opener, omitting follow-up lines) English cards
 *     never clip top or bottom across `390x844`, `1280x800`, `844x390`, and
 *     `844x320` landscape/short viewports (regression test for A-P1-1).
 */

import { expect, test, type Page } from "@playwright/test";
import { isolateTestState } from "./helpers.js";

// Narrow browser globals so `tsc -p tsconfig.typecheck.json` stays on `lib: ["ES2022"]`.
interface Measurable {
  scrollWidth: number;
  clientWidth: number;
  scrollHeight: number;
  clientHeight: number;
}
interface LocalChildNode {
  nodeType: number;
  nodeValue: string | null;
}
interface LocalRect {
  top: number;
  bottom: number;
  width: number;
  height: number;
}
interface LocalElement {
  id?: string;
  tagName: string;
  className: string;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  childNodes: ArrayLike<LocalChildNode>;
  getAttribute(name: string): string | null;
  getBoundingClientRect(): LocalRect;
  matches(selector: string): boolean;
  closest(selector: string): LocalElement | null;
}
declare const document: {
  documentElement: Measurable;
  body: {
    querySelectorAll(selector: string): ArrayLike<LocalElement>;
  };
  querySelector(selector: string): LocalElement | null;
};
declare const window: { innerWidth: number; innerHeight: number };
declare function getComputedStyle(el: LocalElement): {
  borderRadius: string;
  boxShadow: string;
  opacity: string;
  display: string;
  visibility: string;
  fontSize: string;
  overflowY: string;
};

const overflow = (page: Page): Promise<{ x: number; y: number }> =>
  page.evaluate(() => ({
    x: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    y: document.documentElement.scrollHeight - document.documentElement.clientHeight,
  }));

test("the full-screen writing paper sheet has 0px scroll overflow in EITHER direction", async ({
  page,
}) => {
  await isolateTestState(page);
  await page.goto("/");
  await expect(page.locator(".topic .opener")).toBeVisible();
  const over = await overflow(page);
  expect(over.x).toBe(0);
  expect(over.y).toBe(0);
});

test("the app renders a pure full-screen paper sheet with zero buttons, links, tags, hints, or small text and paper-matched theme-color", async ({
  page,
}) => {
  await isolateTestState(page);
  await page.goto("/");
  await expect(page.locator(".topic .opener")).toBeVisible();

  await expect(page.locator("button")).toHaveCount(0);
  await expect(page.locator("a")).toHaveCount(0);
  await expect(page.locator("header")).toHaveCount(0);
  await expect(page.locator(".sub")).toHaveCount(0);
  await expect(page.locator("nav.bar")).toHaveCount(0);
  await expect(page.locator(".card-actions")).toHaveCount(0);
  await expect(page.locator(".strip")).toHaveCount(0);
  await expect(page.locator(".swipe-hint")).toHaveCount(0);
  await expect(page.locator(".pick-count")).toHaveCount(0);
  await expect(page.locator(".persona-bar")).toHaveCount(0);
  await expect(page.locator(".persona-reset")).toHaveCount(0);
  await expect(page.locator(".mic-hint")).toHaveCount(0);
  await expect(page.locator(".err")).toHaveCount(0);
  await expect(page.locator(".topic .from")).toHaveCount(0);
  await expect(page.locator(".topic .source")).toHaveCount(0);
  await expect(page.locator(".topic .status-pill")).toHaveCount(0);
  await expect(page.locator(".topic .ai-tag")).toHaveCount(0);
  await expect(page.locator(".topic .next")).toHaveCount(0);
  await expect(page.locator(".underlay-next")).toHaveCount(0);
  await expect(
    page.locator('[role="button"], [role="link"], input, select, textarea, small')
  ).toHaveCount(0);

  // <meta name="theme-color"> blends seamlessly with --paper in light and dark modes (Locked Decision 1 / A-P2-3).
  const themeColors = await page.evaluate(() => {
    const light = document
      .querySelector('meta[name="theme-color"][media="(prefers-color-scheme: light)"]')
      ?.getAttribute("content");
    const dark = document
      .querySelector('meta[name="theme-color"][media="(prefers-color-scheme: dark)"]')
      ?.getAttribute("content");
    return { light, dark };
  });
  expect(themeColors).toEqual({ light: "#fffdf8", dark: "#1c1a16" });

  // Drag stamps are icon-only and hidden at rest.
  await expect(page.locator(".swipe-stamp.like")).toHaveText("👍");
  await expect(page.locator(".swipe-stamp.pass")).toHaveText("👎");
  await expect(page.locator(".swipe-stamp.like")).toHaveCSS("opacity", "0");
  await expect(page.locator(".swipe-stamp.pass")).toHaveCSS("opacity", "0");

  // Positive visible-DOM allowlist (`.topic .opener` only) & >= 24px font-size floor (C-P2-5).
  const domAudit = await page.evaluate(() => {
    const violations: string[] = [];
    const nodes = document.body.querySelectorAll("*");
    for (let i = 0; i < nodes.length; i += 1) {
      const el = nodes[i]!;
      let hasDirectText = false;
      for (let j = 0; j < el.childNodes.length; j += 1) {
        const child = el.childNodes[j]!;
        if (child.nodeType === 3 && (child.nodeValue ?? "").trim().length > 0) {
          hasDirectText = true;
          break;
        }
      }
      if (!hasDirectText) continue;

      if (el.matches(".sr-only") || el.closest(".sr-only")) {
        const rect = el.getBoundingClientRect();
        if (rect.width > 1 || rect.height > 1) {
          violations.push(`sr-only leaked size ${rect.width}x${rect.height}`);
        }
        continue;
      }

      const cs = getComputedStyle(el);
      if (el.matches(".swipe-stamp") || el.closest(".swipe-stamp")) {
        if (Number(cs.opacity) !== 0) {
          violations.push(`swipe-stamp visible at rest (opacity=${cs.opacity})`);
        }
        continue;
      }
      if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) {
        continue;
      }

      const allowed = el.matches(".topic .opener");
      if (!allowed) {
        violations.push(`unexpected visible text element <${el.tagName.toLowerCase()} class="${el.className}">`);
        continue;
      }
      const fontPx = Number.parseFloat(cs.fontSize);
      if (!(fontPx >= 24)) {
        violations.push(`small text ${cs.fontSize} on <${el.tagName.toLowerCase()}>`);
      }
    }
    return violations;
  });
  expect(domAudit).toEqual([]);
});

test("article.topic fills the full viewport edge-to-edge with zero card border-radius or box-shadow and centered text", async ({
  page,
}) => {
  await isolateTestState(page);
  await page.goto("/");
  const topic = page.locator("article.topic");
  const opener = topic.locator(".opener");
  await expect(opener).toBeVisible();

  const { innerWidth, innerHeight, borderRadius, boxShadow } = await page.evaluate(() => {
    const el = document.querySelector("article.topic");
    const cs = el ? getComputedStyle(el) : { borderRadius: "", boxShadow: "" };
    return {
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      borderRadius: cs.borderRadius,
      boxShadow: cs.boxShadow,
    };
  });

  const sheetBox = await topic.boundingBox();
  expect(sheetBox, "article.topic boundingBox").not.toBeNull();
  expect(Math.abs(sheetBox!.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(sheetBox!.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(sheetBox!.width - innerWidth)).toBeLessThanOrEqual(1);
  expect(Math.abs(sheetBox!.height - innerHeight)).toBeLessThanOrEqual(1);
  expect(borderRadius).toBe("0px");
  expect(boxShadow).toBe("none");

  const openerBox = await opener.boundingBox();
  expect(openerBox, ".topic .opener boundingBox").not.toBeNull();
  expect(openerBox!.x).toBeGreaterThanOrEqual(20);
  expect(openerBox!.x + openerBox!.width).toBeLessThanOrEqual(innerWidth - 20);
  expect(Math.abs(openerBox!.y + openerBox!.height / 2 - innerHeight / 2)).toBeLessThan(140);
});

test("max-length 220-char opener never clips top or bottom across 390x844, 1280x800, 844x390, and 844x320 landscape viewports and omits follow-up lines (A-P1-1)", async ({
  page,
}) => {
  const maxOpener =
    "When a dinner conversation suddenly goes quiet and everyone glances around the table, what is a small unexpected story or recent habit that reliably gets everyone talking without putting one shy person on the hot seat?";
  const followup1 =
    "Has anyone noticed the opposite happening when someone tries way too hard to steer the whole table at once?";
  const followup2 =
    "Does that change completely depending on whether you are out at a noisy pub or sitting around late at home?";
  expect(maxOpener.length).toBeLessThanOrEqual(220);
  expect(maxOpener.length).toBeGreaterThanOrEqual(210);

  await isolateTestState(page);
  await page.route("**/api/catalog", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        cards: [
          {
            ref: "pack:fixture/max-len",
            sourceId: "fixture",
            sourceTitle: "Fixture",
            sourceEmoji: "🛟",
            liked: false,
            topic: {
              id: "max-len",
              opener: maxOpener,
              followups: [followup1, followup2],
              depth: "medium",
            },
          },
        ],
        marks: { liked: {}, disliked: {}, feedback: [] },
        shown: {},
        userKey: "e2e000000000000000000001",
        generatedAt: "2026-12-01T12:00:00.000Z",
      }),
    });
  });

  await page.setViewportSize({ width: 390, height: 844 });
  const catalogReady = page.waitForResponse(
    (res) => res.url().includes("/api/catalog") && res.status() === 200
  );
  await page.goto("/");
  await catalogReady;
  await expect(page.locator(".topic .opener")).toHaveText(maxOpener);
  await expect(page.locator(".topic .next")).toHaveCount(0);

  for (const vp of [
    { width: 390, height: 844, expectedFontPx: 25 },
    { width: 1280, height: 800, expectedFontPx: 30 },
    { width: 844, height: 390, expectedFontPx: 25 },
    { width: 844, height: 320, expectedFontPx: 25 },
  ]) {
    await page.setViewportSize({ width: vp.width, height: vp.height });

    const docOver = await overflow(page);
    expect(docOver.x, `${vp.width}x${vp.height} doc overflow x`).toBe(0);
    expect(docOver.y, `${vp.width}x${vp.height} doc overflow y`).toBe(0);

    const metrics = await page.evaluate(() => {
      const topicEl = document.querySelector("article.topic")!;
      const openerEl = document.querySelector(".topic .opener")!;
      topicEl.scrollTop = 0;
      const sheetRect = topicEl.getBoundingClientRect();
      const openerRectTop = openerEl.getBoundingClientRect().top;
      const topicCs = getComputedStyle(topicEl);
      const openerFontPx = Number.parseFloat(getComputedStyle(openerEl).fontSize);

      topicEl.scrollTop = topicEl.scrollHeight;
      const openerBottomAfterScroll = openerEl.getBoundingClientRect().bottom;
      topicEl.scrollTop = 0;

      return {
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        sheetWidth: sheetRect.width,
        sheetHeight: sheetRect.height,
        overflowY: topicCs.overflowY,
        openerFontPx,
        openerRectTop,
        openerBottomAfterScroll,
      };
    });

    expect(Math.abs(metrics.sheetWidth - vp.width)).toBeLessThanOrEqual(1);
    expect(Math.abs(metrics.sheetHeight - vp.height)).toBeLessThanOrEqual(1);
    expect(metrics.overflowY).toBe("auto");
    expect(metrics.openerFontPx).toBe(vp.expectedFontPx);
    // Top of .opener must NEVER clip above viewport top.
    expect(metrics.openerRectTop).toBeGreaterThanOrEqual(24);
    // Bottom of .opener must fit cleanly inside .topic.
    expect(metrics.openerBottomAfterScroll).toBeLessThanOrEqual(vp.height + 1);
  }
});
