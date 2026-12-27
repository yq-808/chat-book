/**
 * Audio-listening AI suggestions in the browser.
 *
 * Stubs `getUserMedia` + `MediaRecorder` in the page and intercepts
 * `POST /api/listen/suggest` so the suite proves the real recording -> upload ->
 * AI-deck -> swipe-through -> back-to-notebook flow without touching a mic or
 * the network.
 */

import { expect, test, type Page } from "@playwright/test";

interface Measurable {
  scrollWidth: number;
  clientWidth: number;
  scrollHeight: number;
  clientHeight: number;
}
declare const document: { documentElement: Measurable };

/** Installs a deterministic fake mic + MediaRecorder into the page. */
async function installFakeRecorder(page: Page, mode: "ok" | "denied" = "ok"): Promise<void> {
  await page.addInitScript((recorderMode: string) => {
    const globalObj = globalThis as unknown as Record<string, unknown>;
    const nav = globalObj.navigator as Record<string, unknown>;

    Object.defineProperty(nav, "mediaDevices", {
      configurable: true,
      value: {
        async getUserMedia() {
          if (recorderMode === "denied") {
            const err = new Error("Permission denied");
            err.name = "NotAllowedError";
            throw err;
          }
          return {
            getTracks() {
              return [{ stop() {} }];
            },
          };
        },
      },
    });

    class FakeMediaRecorder {
      static isTypeSupported(mime: string) {
        return mime === "audio/webm";
      }
      state = "inactive";
      mimeType = "audio/webm";
      ondataavailable: ((event: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      onerror: (() => void) | null = null;

      start() {
        this.state = "recording";
      }

      stop() {
        this.state = "inactive";
        const bytes = new Uint8Array(400);
        bytes.fill(42);
        const blob = new Blob([bytes], { type: this.mimeType });
        this.ondataavailable?.({ data: blob });
        this.onstop?.();
      }
    }

    globalObj.MediaRecorder = FakeMediaRecorder;
  }, mode);
}

test("listening records audio, deals AI next-topic cards into the deck, and preserves history", async ({
  page,
  isMobile,
}) => {
  await installFakeRecorder(page, "ok");

  let capturedHeader = "";
  let capturedMime = "";
  await page.route("**/api/listen/suggest", async (route) => {
    const req = route.request();
    capturedHeader = (await req.headerValue("x-requested-with")) ?? "";
    const payload = req.postDataJSON() as { mimeType?: string; audioBase64?: string };
    capturedMime = payload.mimeType ?? "";
    expect((payload.audioBase64 ?? "").length).toBeGreaterThan(100);

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        heard: "Weekend Japan trip & work burnout",
        language: "en",
        quiet: false,
        model: "gemini-3.5-flash-lite",
        cards: [
          {
            ref: "ai:test-1",
            sourceId: "ai-listen",
            sourceTitle: "Weekend Japan trip & work burnout",
            sourceEmoji: "✨",
            liked: false,
            topic: {
              id: "test-1",
              opener: "If you had four unplanned days in Japan next week, what is the first meal you would track down?",
              followups: [
                "Would anyone else pick a quiet town over Tokyo?",
                "What trip actually left you more rested than when you left?",
              ],
              depth: "light",
              note: "1 / 2",
            },
          },
          {
            ref: "ai:test-2",
            sourceId: "ai-listen",
            sourceTitle: "Weekend Japan trip & work burnout",
            sourceEmoji: "✨",
            liked: false,
            topic: {
              id: "test-2",
              opener: "What is the earliest tiny sign that tells you it is time to take a break?",
              followups: [
                "Do you notice it yourself or does someone close point it out?",
                "Anyone found a low-effort reset that actually works?",
              ],
              depth: "medium",
              note: "2 / 2",
            },
          },
        ],
      }),
    });
  });

  await page.goto("/");
  await expect(page.locator(".topic .opener")).toBeVisible();
  const initialOpener = await page.locator(".topic .opener").innerText();
  expect(initialOpener).toContain("FIXTURE");

  const listenBtn = page.getByRole("button", { name: "Listen", exact: true });
  await listenBtn.click();
  const stopBtn = page.getByRole("button", { name: "Stop listening", exact: true });
  await expect(stopBtn).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".pick-count")).toContainText("Listening");

  // Wait past the 1s minimum clip threshold before stopping.
  await page.waitForTimeout(1150);
  await stopBtn.click();

  // First AI suggestion lands right on screen with its heard context and badge.
  await expect(page.locator(".topic .opener")).toContainText("four unplanned days in Japan");
  await expect(page.locator(".topic .from")).toContainText("Weekend Japan trip & work burnout");
  await expect(page.locator(".topic .ai-tag")).toHaveText("1 / 2");
  await expect(page.locator(".topic .like-btn")).toHaveCount(0);
  await expect(page.locator(".pick-count")).toContainText("From your chat");

  // Verify X-Requested-With header (IAP mobile expiry safety) and MIME passed.
  expect(capturedHeader).toBe("XMLHttpRequest");
  expect(capturedMime).toBe("audio/webm");

  // Still zero overflow on phone even with an AI card on screen.
  const over = await page.evaluate(() => ({
    x: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    y: document.documentElement.scrollHeight - document.documentElement.clientHeight,
  }));
  expect(over.x).toBeLessThanOrEqual(1);
  if (isMobile) expect(over.y).toBeLessThanOrEqual(1);

  // Move forward to suggestion #2, then back to #1, then back to the notebook card.
  await page.keyboard.press("ArrowDown");
  await expect(page.locator(".topic .opener")).toContainText("earliest tiny sign");
  await expect(page.locator(".topic .ai-tag")).toHaveText("2 / 2");

  await page.keyboard.press("ArrowUp");
  await expect(page.locator(".topic .opener")).toContainText("four unplanned days in Japan");

  await page.keyboard.press("ArrowUp");
  await expect(page.locator(".topic .opener")).toHaveText(initialOpener);
});

test("microphone denial shows a clear message without losing the card", async ({ page }) => {
  await installFakeRecorder(page, "denied");
  await page.goto("/");
  await expect(page.locator(".topic .opener")).toBeVisible();
  const initialOpener = await page.locator(".topic .opener").innerText();

  await page.getByRole("button", { name: "Listen", exact: true }).click();
  await expect(page.locator(".err")).toContainText("Allow microphone access");
  await expect(page.locator(".topic .opener")).toHaveText(initialOpener);
});
