/**
 * Unit tests for the audio-listening AI suggestion module.
 *
 * Covers MIME normalization, payload validation, free-tier model waterfall,
 * structured output parsing, non-retryable auth/audio errors, upstream abort
 * propagation, and prompt sanitization rules — all hermetic with a stubbed `fetch`.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildListenPrompt,
  configuredModels,
  DEFAULT_FREE_TIER_MODELS,
  ListenUpstreamError,
  MAX_AUDIO_BYTES,
  normalizeAudioMimeType,
  parseModelSuggestions,
  sanitizePreviousHeard,
  sanitizeRecentOpeners,
  suggestFromAudio,
  validateAudioInput,
} from "./gemini.js";

const SAMPLE_AUDIO = Buffer.alloc(512, 7).toString("base64");

test("normalizes browser codec-qualified audio MIME strings", () => {
  assert.equal(normalizeAudioMimeType("audio/webm;codecs=opus"), "audio/webm");
  assert.equal(normalizeAudioMimeType("audio/mp4; codecs=mp4a.40.2"), "audio/mp4");
  assert.equal(normalizeAudioMimeType("audio/x-m4a"), "audio/mp4");
  assert.equal(normalizeAudioMimeType("video/webm;codecs=opus"), "audio/webm");
  assert.equal(normalizeAudioMimeType("audio/wav"), "audio/wav");
  assert.equal(normalizeAudioMimeType("text/plain"), null);
  assert.equal(normalizeAudioMimeType(""), null);
});

test("validates base64 audio payloads, data URLs, and size bounds", () => {
  const ok = validateAudioInput(SAMPLE_AUDIO, "audio/webm;codecs=opus");
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.mimeType, "audio/webm");
    assert.equal(ok.bytes, 512);
  }

  const fromDataUrl = validateAudioInput(`data:audio/mp4;base64,${SAMPLE_AUDIO}`, "");
  assert.equal(fromDataUrl.ok, true);
  if (fromDataUrl.ok) assert.equal(fromDataUrl.mimeType, "audio/mp4");

  const tooShort = validateAudioInput(Buffer.from("hi").toString("base64"), "audio/wav");
  assert.equal(tooShort.ok, false);
  if (!tooShort.ok) assert.equal(tooShort.status, 400);

  const tooBig = validateAudioInput(
    Buffer.alloc(MAX_AUDIO_BYTES + 128, 1).toString("base64"),
    "audio/wav"
  );
  assert.equal(tooBig.ok, false);
  if (!tooBig.ok) assert.equal(tooBig.status, 413);

  const badBase64 = validateAudioInput("not!base64!!!", "audio/wav");
  assert.equal(badBase64.ok, false);
  if (!badBase64.ok) assert.equal(badBase64.status, 400);
});

test("configuredModels uses free-tier defaults and respects GEMINI_MODELS override", () => {
  assert.deepEqual(configuredModels({}), [...DEFAULT_FREE_TIER_MODELS]);
  assert.deepEqual(
    configuredModels({ GEMINI_MODELS: "models/gemini-3.5-flash-lite, gemini-3.1-flash-lite" }),
    ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"]
  );
});

test("buildListenPrompt embeds tone preference, continuity context, and sanitizes inputs", () => {
  const prompt = buildListenPrompt("fun", ["Already asked this one?"], "Weekend hiking plans");
  assert.match(prompt, /FUN/);
  assert.match(prompt, /Already asked this one\?/);
  assert.match(prompt, /Weekend hiking plans/);
  assert.match(prompt, /Match the language spoken/);

  assert.equal(sanitizePreviousHeard("  Coffee   tasting \n talk "), "Coffee tasting talk");
  assert.equal(sanitizePreviousHeard('Say "hello"\n"world"'), "Say hello world");
  assert.equal(sanitizePreviousHeard("   "), undefined);
  assert.equal(sanitizePreviousHeard(42), undefined);
  assert.equal(sanitizePreviousHeard("a".repeat(200))?.length, 120);

  const openers = sanitizeRecentOpeners(["  first \n opener  ", "x".repeat(400), "", 123]);
  assert.equal(openers.length, 2);
  assert.equal(openers[0], "first opener");
  assert.equal(openers[1]?.length, 240);
});

test("parseModelSuggestions converts valid JSON into Chat Book TopicCards", () => {
  const raw = JSON.stringify({
    heard: "Weekend Japan trip & work burnout",
    language: "en",
    quiet: false,
    suggestions: [
      {
        opener: "If you had four unplanned days in Japan next week, what's the very first thing you'd eat?",
        followups: ["Would anyone else pick a city or the countryside?", "What's a trip that actually recharged you?"],
        depth: "light",
      },
      {
        opener: "What's the smallest sign that tells you it's time to book a break?",
        followups: ["Do people notice it themselves or does someone else point it out?", "Ever ignored it too long?"],
        depth: "medium",
      },
    ],
  });

  const parsed = parseModelSuggestions(raw, "gemini-3.5-flash-lite", () => "abc12345");
  assert.ok(parsed);
  assert.equal(parsed.heard, "Weekend Japan trip & work burnout");
  assert.equal(parsed.model, "gemini-3.5-flash-lite");
  assert.equal(parsed.quiet, false);
  assert.equal(parsed.cards.length, 2);
  assert.equal(parsed.cards[0].ref, "ai:abc12345-1");
  assert.equal(parsed.cards[0].sourceEmoji, "✨");
  assert.equal(parsed.cards[0].sourceTitle, "Weekend Japan trip & work burnout");
  assert.equal(parsed.cards[0].topic.note, "1 / 2");
  assert.equal(parsed.cards[1].topic.note, "2 / 2");
});

test("suggestFromAudio rejects cleanly when GEMINI_API_KEY is unset", async () => {
  await assert.rejects(
    suggestFromAudio(
      { audioBase64: SAMPLE_AUDIO, mimeType: "audio/webm" },
      { env: {} }
    ),
    (err: unknown) => err instanceof ListenUpstreamError && err.status === 503
  );
});

test("suggestFromAudio waterfalls past 503 and truncated JSON to the next free-tier model", async () => {
  const calledModels: string[] = [];
  let capturedKeyHeader = "";
  let capturedUrl = "";

  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    capturedUrl = url;
    const match = /\/models\/([^:]+):generateContent/.exec(url);
    calledModels.push(match?.[1] ?? "unknown");
    const headers = init?.headers as Record<string, string>;
    capturedKeyHeader = headers["x-goog-api-key"] ?? "";

    if (calledModels.length === 1) {
      return new Response(
        JSON.stringify({ error: { code: 503, message: "High demand", status: "UNAVAILABLE" } }),
        { status: 503, headers: { "content-type": "application/json" } }
      );
    }
    if (calledModels.length === 2) {
      // Simulate truncated JSON from a thinking model.
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: '{"heard": "truncated' }] } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                { thought: true, text: "thinking..." },
                {
                  text: JSON.stringify({
                    heard: "刚聊到周末爬山",
                    language: "zh",
                    quiet: false,
                    suggestions: [
                      {
                        opener: "大家最近有没有哪次出门，本来懒得动但去了之后特别值？",
                        followups: ["有没有刚好相反、去了就后悔的？", "你们更喜欢提前规划还是说走就走？"],
                        depth: "light",
                      },
                    ],
                  }),
                },
              ],
            },
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  };

  const result = await suggestFromAudio(
    { audioBase64: SAMPLE_AUDIO, mimeType: "audio/webm", tone: "fun" },
    {
      env: { GEMINI_API_KEY: "test-secret-key" },
      fetchImpl: fakeFetch,
      idFactory: () => "deadbeef",
    }
  );

  assert.deepEqual(calledModels, [
    "gemini-3.5-flash-lite",
    "gemini-3.5-flash",
    "gemini-3.1-flash-lite",
  ]);
  assert.equal(capturedKeyHeader, "test-secret-key");
  // API key must never appear in the URL query string.
  assert.equal(capturedUrl.includes("test-secret-key"), false);
  assert.equal(result.model, "gemini-3.1-flash-lite");
  assert.equal(result.language, "zh");
  assert.equal(result.cards[0].ref, "ai:deadbeef-1");
});

test("suggestFromAudio fails fast on invalid key without leaking the key string", async () => {
  const fakeFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({ error: { code: 403, message: "API key invalid", status: "PERMISSION_DENIED" } }),
      { status: 403 }
    );

  await assert.rejects(
    suggestFromAudio(
      { audioBase64: SAMPLE_AUDIO, mimeType: "audio/wav" },
      { env: { GEMINI_API_KEY: "super-secret-xyz" }, fetchImpl: fakeFetch }
    ),
    (err: unknown) =>
      err instanceof ListenUpstreamError &&
      err.status === 502 &&
      !err.message.includes("super-secret-xyz")
  );
});

test("suggestFromAudio sanitizes network fetch errors and aborts immediately on caller signal", async () => {
  const sensitiveFetch: typeof fetch = async () => {
    throw new Error("connect ECONNREFUSED internal-proxy.local:8443 token=secret-123");
  };

  await assert.rejects(
    suggestFromAudio(
      { audioBase64: SAMPLE_AUDIO, mimeType: "audio/wav" },
      {
        env: { GEMINI_API_KEY: "k", GEMINI_MODELS: "gemini-3.5-flash-lite" },
        fetchImpl: sensitiveFetch,
      }
    ),
    (err: unknown) =>
      err instanceof ListenUpstreamError &&
      err.status === 503 &&
      err.message.includes("network error") &&
      !err.message.includes("internal-proxy") &&
      !err.message.includes("secret-123")
  );

  const callerAbort = new AbortController();
  let calls = 0;
  const abortableFetch: typeof fetch = async (_input, init) => {
    calls += 1;
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener(
        "abort",
        () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
        { once: true }
      );
      callerAbort.abort();
    });
  };

  await assert.rejects(
    suggestFromAudio(
      { audioBase64: SAMPLE_AUDIO, mimeType: "audio/wav" },
      {
        env: { GEMINI_API_KEY: "k" },
        fetchImpl: abortableFetch,
        signal: callerAbort.signal,
      }
    ),
    (err: unknown) => err instanceof ListenUpstreamError && err.status === 499
  );
  // Must stop immediately instead of waterfalling across the remaining models.
  assert.equal(calls, 1);
});
