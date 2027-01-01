/**
 * The draw, marks normalization, feedback sync replay, security boundaries, and catalog hydration.
 */

import assert from "node:assert/strict";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { dropAllCaches } from "../../core/cache.js";
import {
  applyFeedback,
  applyFeedbackBatch,
  decorate,
  isValidRef,
  LEGACY_LIKE_AT,
  loadMarks,
  loadUserShown,
  MAX_AI_MARKS,
  MAX_FEEDBACK_ENTRIES,
  MAX_FUTURE_SKEW_MS,
  MAX_SHOWN_AI_REFS,
  MAX_SYNC_EVENTS,
  normalizeMarks,
  normalizeUserShown,
  recordUserShownBatch,
  userKeyOf,
} from "../../core/marks.js";
import type { ModuleDef } from "../../core/modules.js";
import type { TopicCard } from "../../types.js";
import { listenModule } from "../listen/module.js";
import { marksModule } from "../marks/module.js";
import { pickModule } from "./module.js";
import {
  draw,
  LIKE_COOLDOWN_MS,
  LIKED_FRESH_WEIGHT,
  mulberry32,
  weightOf,
} from "./pick.js";
import type { CatalogResponse } from "./types.js";

/** A card, with only the fields the draw actually looks at. */
function card(ref: string, over: Partial<TopicCard> = {}): TopicCard {
  const [sourceId, topicId] = ref.slice("pack:".length).split("/");
  return {
    ref,
    topic: { id: topicId, opener: `opener ${topicId}`, depth: "medium" },
    sourceId,
    sourceTitle: sourceId,
    liked: false,
    ...over,
  };
}

/** A module that contributes exactly what it is handed. */
const fake = (id: string, cards: TopicCard[]): ModuleDef => ({
  id,
  title: id,
  topics: async () => ({ cards }),
});

async function withTempDataDir<T>(fn: () => Promise<T>): Promise<T> {
  const prev = process.env.DATA_DIR;
  const dir = await mkdtemp(join(tmpdir(), "chat-book-pick-test-"));
  process.env.DATA_DIR = dir;
  dropAllCaches();
  try {
    return await fn();
  } finally {
    dropAllCaches();
    if (prev === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prev;
    await rm(dir, { recursive: true, force: true });
  }
}

async function callRouteRaw(
  mod: ModuleDef,
  method: "GET" | "POST",
  pathWithQuery: string,
  rawPayload?: Buffer | string,
  modules: ModuleDef[] = [],
  reqHeaders: Record<string, string> = {}
): Promise<{ status: number; headers: Record<string, string>; json: unknown }> {
  const url = new URL(pathWithQuery, "http://localhost");
  const route = mod.routes?.find(
    (r) => r.method === method && r.paths.includes(url.pathname)
  );
  assert.ok(route, `Route ${method} ${url.pathname} not found`);

  const chunks =
    rawPayload === undefined
      ? []
      : [Buffer.isBuffer(rawPayload) ? rawPayload : Buffer.from(rawPayload, "utf8")];
  const req = Object.assign(Readable.from(chunks), {
    method,
    url: pathWithQuery,
    headers: reqHeaders,
  }) as unknown as IncomingMessage;

  let status = 200;
  let headers: Record<string, string> = {};
  let rawOut = "";
  const finishCallbacks: Array<() => void> = [];
  const res = {
    writeHead(code: number, hdrs?: Record<string, string>) {
      status = code;
      if (hdrs) headers = { ...headers, ...hdrs };
      return this;
    },
    once(ev: string, fn: () => void) {
      if (ev === "finish") finishCallbacks.push(fn);
      return this;
    },
    end(payload?: string) {
      if (payload) rawOut += payload;
      for (const fn of finishCallbacks) fn();
      return this;
    },
  } as unknown as ServerResponse;

  await route.handle({
    req,
    res,
    url,
    options: { port: 0 },
    modules,
  });

  return {
    status,
    headers,
    json: rawOut ? (JSON.parse(rawOut) as unknown) : null,
  };
}

async function callRoute(
  mod: ModuleDef,
  method: "GET" | "POST",
  pathWithQuery: string,
  body?: unknown,
  modules: ModuleDef[] = [],
  reqHeaders: Record<string, string> = {}
): Promise<{ status: number; json: unknown }> {
  const raw = body === undefined ? undefined : JSON.stringify(body);
  const res = await callRouteRaw(mod, method, pathWithQuery, raw, modules, reqHeaders);
  return { status: res.status, json: res.json };
}

test("draws from every module's contribution", async () => {
  const view = await draw(
    [fake("a", [card("pack:one/x")]), fake("b", [card("pack:two/y")])],
    {},
    { seed: 1 }
  );
  assert.equal(view.pool, 2);
  assert.ok(view.card);
});

test("a module with no topics() is simply not asked", async () => {
  const view = await draw(
    [{ id: "silent", title: "Silent" }, fake("a", [card("pack:one/x")])],
    {},
    { seed: 1 }
  );
  assert.equal(view.pool, 1);
});

test("excluded refs are not dealt again", async () => {
  const view = await draw(
    [fake("a", [card("pack:one/x"), card("pack:one/y")])],
    {},
    { seed: 1, exclude: ["pack:one/x"] }
  );
  assert.equal(view.card?.ref, "pack:one/y");
  assert.equal(view.wrapped, false);
});

test("an exhausted deck reshuffles rather than dealing nothing", async () => {
  const view = await draw(
    [fake("a", [card("pack:one/x")])],
    {},
    { seed: 1, exclude: ["pack:one/x"] }
  );
  assert.equal(view.card?.ref, "pack:one/x");
  assert.equal(view.wrapped, true);
});

test("depth filters the pool", async () => {
  const view = await draw(
    [
      fake("a", [
        card("pack:one/light", { topic: { id: "light", opener: "l", depth: "light" } }),
        card("pack:one/deep", { topic: { id: "deep", opener: "d", depth: "deep" } }),
      ]),
    ],
    {},
    { seed: 1, depth: "deep" }
  );
  assert.equal(view.pool, 1);
  assert.equal(view.card?.ref, "pack:one/deep");
});

test("tone groups depths, and the two tones between them are the whole shelf", async () => {
  const cards = [
    card("pack:one/light", { topic: { id: "light", opener: "l", depth: "light" } }),
    card("pack:one/medium", { topic: { id: "medium", opener: "m", depth: "medium" } }),
    card("pack:one/deep", { topic: { id: "deep", opener: "d", depth: "deep" } }),
  ];
  const module = fake("a", cards);

  const fun = await draw([module], {}, { seed: 1, tone: "fun" });
  const real = await draw([module], {}, { seed: 1, tone: "real" });

  assert.equal(fun.pool, 1);
  assert.equal(fun.card?.ref, "pack:one/light");
  assert.equal(real.pool, 2);
  assert.equal(fun.pool + real.pool, cards.length);
});

test("an exact depth beats a tone, so the CLI's finer grade still works", async () => {
  const view = await draw(
    [
      fake("a", [
        card("pack:one/medium", { topic: { id: "medium", opener: "m", depth: "medium" } }),
        card("pack:one/deep", { topic: { id: "deep", opener: "d", depth: "deep" } }),
      ]),
    ],
    {},
    { seed: 1, tone: "real", depth: "deep" }
  );
  assert.equal(view.pool, 1);
  assert.equal(view.card?.ref, "pack:one/deep");
});

test("an empty notebook deals null rather than throwing", async () => {
  const view = await draw([fake("a", [])], {}, { seed: 1 });
  assert.equal(view.card, null);
  assert.equal(view.pool, 0);
  assert.equal(view.wrapped, false);
});

test("a liked topic gently outweighs a plain one (non-absolute 1.5x)", () => {
  assert.equal(weightOf(card("pack:one/a")), 1);
  assert.equal(weightOf(card("pack:one/b", { liked: true })), 1.5);
});

test("the gentle weighting subtly biases the draw around ~60% (1.5 / 2.5)", async () => {
  const module = fake("a", [card("pack:one/plain"), card("pack:one/like", { liked: true })]);

  let like = 0;
  for (let seed = 0; seed < 3000; seed++) {
    const view = await draw([module], {}, { seed });
    if (view.card?.ref === "pack:one/like") like++;
  }
  const share = like / 3000;
  assert.ok(share > 0.55 && share < 0.65, `liked share was ${share.toFixed(3)}, expected ~0.60`);
});

test("the seeded RNG is deterministic and in range", () => {
  const a = mulberry32(42);
  const b = mulberry32(42);
  for (let i = 0; i < 50; i++) {
    const value = a();
    assert.equal(value, b());
    assert.ok(value >= 0 && value < 1);
  }
});

test("softly attenuates disliked cards and near-duplicate English/CJK openers on server draw without absolute 0% quarantine (B-P1-2)", async () => {
  const mod = fake("a", [
    card("pack:one/no", { disliked: true }),
    card("pack:one/yes", { disliked: false }),
  ]);

  let dislikedHits = 0;
  for (let seed = 0; seed < 1200; seed++) {
    const view = await draw([mod], {}, { seed });
    assert.equal(view.pool, 2);
    if (view.card?.ref === "pack:one/no") dislikedHits += 1;
  }
  const dislikedShare = dislikedHits / 1200;
  // Exact dislike weight is 0.22 vs 1.0 -> ~18% (soft attenuation, non-zero!)
  assert.ok(
    dislikedShare > 0.1 && dislikedShare < 0.26,
    `disliked share was ${dislikedShare.toFixed(3)}, expected ~0.18`
  );

  const allDisliked = fake("a", [
    card("pack:one/a", { disliked: true }),
    card("pack:one/b", { disliked: true }),
  ]);
  const fallback = await draw([allDisliked], {}, { seed: 7 });
  assert.equal(fallback.pool, 2);
  assert.ok(fallback.card);

  // Near-duplicate CJK opener gets gentle SIMILAR_DISLIKE_WEIGHT (0.48 vs 1.0 -> ~32%, non-zero).
  const zhMod = fake("zh", [
    card("pack:zh/trip", {
      topic: {
        id: "trip",
        opener: "大家最近有没有哪次旅行，本来懒得动但去了之后特别值？",
        depth: "light",
      },
    }),
    card("pack:zh/coffee", {
      topic: {
        id: "coffee",
        opener: "你们平时早上上班一般喜欢喝冰美式还是热拿铁？",
        depth: "light",
      },
    }),
  ]);
  const marks = normalizeMarks({
    disliked: { "ai:zh-disliked": "2026-12-01T00:00:00.000Z" },
    feedback: [
      {
        ref: "ai:zh-disliked",
        kind: "dislike",
        at: "2026-12-01T00:00:00.000Z",
        opener: "大家最近有没有哪次出门，本来懒得动但去了之后特别值？",
      },
    ],
  });
  let similarHits = 0;
  for (let seed = 0; seed < 1200; seed++) {
    const view = await draw([zhMod], {}, { seed, marks });
    assert.equal(view.pool, 2);
    if (view.card?.ref === "pack:zh/trip") similarHits += 1;
  }
  const similarShare = similarHits / 1200;
  assert.ok(
    similarShare > 0.24 && similarShare < 0.42,
    `similar-disliked share was ${similarShare.toFixed(3)}, expected ~0.32`
  );
});

test("smoothly ramps recently liked cards from resting weight up to gentle 1.5x lift over LIKE_COOLDOWN_MS", async () => {
  const now = Date.parse("2026-12-01T12:00:00.000Z");
  const freshIso = new Date(now - 60_000).toISOString();
  const midIso = new Date(now - LIKE_COOLDOWN_MS / 2).toISOString();
  const agedIso = new Date(now - LIKE_COOLDOWN_MS - 60_000).toISOString();

  const freshCard = card("pack:one/recent-like", { liked: true, likedAt: freshIso });
  const midCard = card("pack:one/mid-like", { liked: true, likedAt: midIso });
  const agedCard = card("pack:one/aged-like", { liked: true, likedAt: agedIso });

  // Continuous monotone ramp: fresh < mid < aged (no binary cliff!)
  const wFresh = weightOf(freshCard, now);
  const wMid = weightOf(midCard, now);
  const wAged = weightOf(agedCard, now);
  assert.ok(wFresh > 0.15 && wFresh < 0.35, `fresh like weight=${wFresh}`);
  assert.ok(wMid > wFresh && wMid < wAged, `mid like weight=${wMid}`);
  assert.equal(wAged, 1.5);

  const coolingMod = fake("a", [freshCard, card("pack:one/fresh-plain")]);
  let freshHits = 0;
  for (let seed = 0; seed < 1200; seed++) {
    const view = await draw([coolingMod], {}, { seed, now });
    if (view.card?.ref === "pack:one/recent-like") freshHits += 1;
  }
  const freshShare = freshHits / 1200;
  assert.ok(
    freshShare > 0.08 && freshShare < 0.28,
    `fresh liked share was ${freshShare.toFixed(3)}, expected ~0.17`
  );

  const agedMod = fake("a", [agedCard, card("pack:one/plain")]);
  let agedHits = 0;
  for (let seed = 0; seed < 1200; seed++) {
    const view = await draw([agedMod], {}, { seed, now });
    if (view.card?.ref === "pack:one/aged-like") agedHits += 1;
  }
  const share = agedHits / 1200;
  assert.ok(share > 0.55 && share < 0.65, `aged liked share was ${share.toFixed(3)}, expected ~0.60`);
});

test("normalizeMarks parses legacy liked arrays, bounds feedback & transient ai:* maps, and strictly validates refs (C-P0-2, C-P1-3)", () => {
  // C-P0-2: strict ref validation
  assert.equal(isValidRef("pack:warm-ups/coffee-order"), true);
  assert.equal(isValidRef("pack:memory-lane/2019/the-flat"), true);
  assert.equal(isValidRef("ai:batch1-1"), true);
  for (const invalid of [
    "pack:../../etc/passwd/x",
    "pack:rescue/../secret",
    "pack:rescue/trailing/",
    "pack:rescue//double",
    `pack:rescue/${"x".repeat(500)}`,
    " pack:rescue/one ",
    "pack:-bad-pack/one",
    "ai:bad/../ref",
  ]) {
    assert.equal(isValidRef(invalid), false, `expected ${invalid} to be rejected`);
  }

  const fromArray = normalizeMarks({ liked: ["pack:one/a", "pack:two/b"] });
  assert.equal(fromArray.liked["pack:one/a"], LEGACY_LIKE_AT);
  assert.equal(fromArray.liked["pack:two/b"], LEGACY_LIKE_AT);
  assert.deepEqual(fromArray.disliked, {});

  // C-P1-3: 260 transient `ai:*` marks get bounded to MAX_AI_MARKS (200) most recent
  const aiDisliked: Record<string, string> = {};
  for (let i = 0; i < MAX_AI_MARKS + 60; i++) {
    aiDisliked[`ai:ephemeral-${i}`] = new Date(
      Date.parse("2026-12-01T00:00:00.000Z") + i * 1_000
    ).toISOString();
  }

  const fromRecord = normalizeMarks({
    liked: { "pack:one/a": "2026-12-01T00:00:00.000Z" },
    disliked: {
      "pack:one/a": "2026-12-01T00:00:00.000Z", // mutually exclusive with liked
      "pack:one/b": "2026-12-01T00:05:00.000Z",
      ...aiDisliked,
    },
    feedback: Array.from({ length: MAX_FEEDBACK_ENTRIES + 15 }, (_, idx) => ({
      ref: `pack:one/t-${idx}`,
      kind: idx % 2 === 0 ? "like" : "dislike",
      at: "2026-12-01T00:00:00.000Z",
      opener: `Opener ${idx}?`,
    })),
  });

  assert.equal(fromRecord.liked["pack:one/a"], "2026-12-01T00:00:00.000Z");
  assert.equal(fromRecord.disliked["pack:one/a"], undefined);
  assert.equal(fromRecord.disliked["pack:one/b"], "2026-12-01T00:05:00.000Z");
  const keptAiCount = Object.keys(fromRecord.disliked).filter((k) =>
    k.startsWith("ai:")
  ).length;
  assert.equal(keptAiCount, MAX_AI_MARKS);
  assert.equal(fromRecord.disliked["ai:ephemeral-0"], undefined);
  assert.ok(fromRecord.disliked[`ai:ephemeral-${MAX_AI_MARKS + 59}`]);
  assert.equal(fromRecord.feedback.length, MAX_FEEDBACK_ENTRIES);

  const decorated = decorate(
    [card("pack:one/a"), card("pack:one/b"), card("pack:one/c")],
    fromRecord
  );
  assert.equal(decorated[0].liked, true);
  assert.equal(decorated[0].disliked, false);
  assert.equal(decorated[1].liked, false);
  assert.equal(decorated[1].disliked, true);
  assert.equal(decorated[2].liked, false);
  assert.equal(decorated[2].disliked, false);
});

test("POST /api/marks, POST /api/feedback/sync, and GET /api/catalog round-trip idempotently", async () => {
  await withTempDataDir(async () => {
    const legacyRes = await callRoute(marksModule, "POST", "/api/marks", {
      ref: "pack:rescue/one",
      liked: true,
    });
    assert.equal(legacyRes.status, 200);
    assert.ok((await loadMarks()).liked["pack:rescue/one"]);

    const richDislike = await callRoute(marksModule, "POST", "/api/marks", {
      ref: "pack:rescue/one",
      kind: "dislike",
      opener: "Anything on your mind?",
      sourceId: "rescue",
      sourceTitle: "Rescue",
      depth: "light",
      at: "2026-12-01T10:00:00.000Z",
    });
    assert.equal(richDislike.status, 200);
    const afterDislike = await loadMarks();
    assert.equal(afterDislike.liked["pack:rescue/one"], undefined);
    assert.equal(afterDislike.disliked["pack:rescue/one"], "2026-12-01T10:00:00.000Z");

    const events = [
      {
        clientEventId: "ev-1",
        ref: "pack:opinions/hill",
        kind: "like" as const,
        at: "2026-12-01T10:05:00.000Z",
        opener: "What hill would you die on?",
        depth: "medium" as const,
      },
      {
        clientEventId: "ev-2",
        ref: "ai:batch1-1",
        kind: "dislike" as const,
        at: "2026-12-01T10:06:00.000Z",
        opener: "AI topic to skip?",
        depth: "light" as const,
      },
      {
        clientEventId: "ev-stale",
        ref: "pack:rescue/one",
        kind: "like" as const,
        at: "2026-12-01T09:00:00.000Z",
      },
    ];

    const sync1 = await callRoute(marksModule, "POST", "/api/feedback/sync", { events });
    assert.equal(sync1.status, 200);
    assert.equal((sync1.json as { applied: number }).applied, 2);

    const sync2 = await callRoute(marksModule, "POST", "/api/feedback/sync", { events });
    assert.equal(sync2.status, 200);
    assert.equal((sync2.json as { applied: number }).applied, 0);

    const marks = await loadMarks();
    assert.ok(marks.liked["pack:opinions/hill"]);
    assert.ok(marks.disliked["ai:batch1-1"]);
    assert.ok(marks.disliked["pack:rescue/one"]);
    assert.equal(marks.liked["pack:rescue/one"], undefined);

    await applyFeedback({ ref: "pack:solo/only", kind: "like", at: "2026-12-01T10:10:00.000Z" });
    const batchDirect = await applyFeedbackBatch([
      {
        clientEventId: "ev-clear-solo",
        ref: "pack:solo/only",
        kind: "clear",
        at: "2026-12-01T10:11:00.000Z",
      },
    ]);
    assert.equal(batchDirect.applied, 1);
    assert.equal(batchDirect.marks.liked["pack:solo/only"], undefined);

    const fakeNotebook = fake("notebook", [
      card("pack:rescue/one"),
      card("pack:opinions/hill"),
    ]);
    const catRes = await callRoute(
      pickModule,
      "GET",
      "/api/catalog",
      undefined,
      [fakeNotebook]
    );
    assert.equal(catRes.status, 200);
    const catalog = catRes.json as CatalogResponse;
    assert.equal(catalog.cards.length, 2);
    assert.equal(catalog.cards[0].disliked, true);
    assert.equal(catalog.cards[1].liked, true);
    assert.ok(catalog.generatedAt);
  });
});

test("clamps future timestamps, tracks exact pack:* likeTransitions, and enforces HTTP route error boundaries (C-P1-4, C-P1-5, C-P2-2, C-P2-6)", async () => {
  await withTempDataDir(async () => {
    const baseNow = Date.parse("2026-12-15T12:00:00.000Z");

    // 1. Future timestamp (`2099-01-01`) gets clamped to `baseNow + MAX_FUTURE_SKEW_MS`
    // so a later legitimate sync event (`baseNow + 2 min`) is NOT locked out (C-P1-4)!
    const skewed = await applyFeedbackBatch(
      [
        {
          clientEventId: "ev-future-skew",
          ref: "pack:rescue/skewed",
          kind: "like",
          at: "2099-01-01T00:00:00.000Z",
        },
      ],
      baseNow
    );
    assert.equal(skewed.applied, 1);
    const clampedAt = Date.parse(skewed.marks.liked["pack:rescue/skewed"]!);
    assert.equal(clampedAt, baseNow + MAX_FUTURE_SKEW_MS);

    const laterNow = baseNow + 2 * 60_000;
    const followUp = await applyFeedbackBatch(
      [
        {
          clientEventId: "ev-after-skew",
          ref: "pack:rescue/skewed",
          kind: "dislike",
          at: new Date(laterNow).toISOString(),
        },
      ],
      laterNow
    );
    assert.equal(followUp.applied, 1);
    assert.equal(followUp.marks.liked["pack:rescue/skewed"], undefined);
    assert.ok(followUp.marks.disliked["pack:rescue/skewed"]);
    // Disliking a previously liked pack:* topic emits a `liked: false` transition (C-P1-5)!
    assert.equal(followUp.likeTransitions.length, 1);
    assert.equal(followUp.likeTransitions[0]?.ref, "pack:rescue/skewed");
    assert.equal(followUp.likeTransitions[0]?.liked, false);

    // Disliking an unliked pack:* topic or liking an ai:* topic emits NO Firestore likeTransition (C-P1-5)
    const unlikedDislike = await applyFeedback(
      { ref: "pack:rescue/never-liked", kind: "dislike" },
      laterNow
    );
    assert.equal(unlikedDislike.likeTransition, undefined);

    const aiLike = await applyFeedback(
      { ref: "ai:transient-1", kind: "like" },
      laterNow
    );
    assert.equal(aiLike.likeTransition, undefined);

    // 2. HTTP route boundaries: traversal ref -> 400, malformed JSON -> 400, >100 events -> 400, >maxBytes -> 413 with Connection: close
    const traversal = await callRoute(marksModule, "POST", "/api/marks", {
      ref: "pack:../../etc/passwd/x",
      kind: "like",
    });
    assert.equal(traversal.status, 400);

    const badJsonMarks = await callRouteRaw(
      marksModule,
      "POST",
      "/api/marks",
      "{bad-json"
    );
    assert.equal(badJsonMarks.status, 400);

    const tooManySync = await callRoute(marksModule, "POST", "/api/feedback/sync", {
      events: Array.from({ length: MAX_SYNC_EVENTS + 1 }, (_, i) => ({
        clientEventId: `e-${i}`,
        ref: "pack:rescue/one",
        kind: "like",
        at: "2026-12-01T00:00:00.000Z",
      })),
    });
    assert.equal(tooManySync.status, 400);

    const hugeMarks = await callRouteRaw(
      marksModule,
      "POST",
      "/api/marks",
      Buffer.alloc(40 * 1024, 0x61)
    );
    assert.equal(hugeMarks.status, 413);
    assert.equal(hugeMarks.headers.connection, "close");

    const badJsonListen = await callRouteRaw(
      listenModule,
      "POST",
      "/api/listen/suggest",
      "{not-json"
    );
    assert.equal(badJsonListen.status, 400);
  });
});

test("tracks per-user shown history with opaque userKey, isolates IAP users, and avoids repeats in draw()", async () => {
  await withTempDataDir(async () => {
    const prevIap = process.env.IAP_ENABLED;
    process.env.IAP_ENABLED = "true";
    try {
      const aliceEmail = "alice@example.test";
      const bobEmail = "bob@example.test";
      const aliceKey = userKeyOf(aliceEmail);
      const bobKey = userKeyOf(bobEmail);

      // Opaque 24-hex hash — never exposes raw email address.
      assert.match(aliceKey, /^[0-9a-f]{24}$/);
      assert.match(bobKey, /^[0-9a-f]{24}$/);
      assert.notEqual(aliceKey, bobKey);
      assert.equal(aliceKey.includes("alice"), false);

      const aliceHeaders = {
        "x-goog-authenticated-user-email": `accounts.google.com:${aliceEmail}`,
      };
      const bobHeaders = {
        "x-goog-authenticated-user-email": `accounts.google.com:${bobEmail}`,
      };

      const cards = Array.from({ length: 8 }, (_, i) => card(`pack:seed/t-${i}`));
      const fakeNotebook = fake("seed", cards);

      // Alice records two shown events + one like via POST /api/feedback/sync.
      const syncAlice = await callRoute(
        marksModule,
        "POST",
        "/api/feedback/sync",
        {
          events: [
            {
              clientEventId: "a-s1",
              ref: "pack:seed/t-0",
              kind: "shown",
              at: "2026-12-01T10:00:00.000Z",
            },
            {
              clientEventId: "a-s2",
              ref: "pack:seed/t-1",
              kind: "shown",
              at: "2026-12-01T10:01:00.000Z",
            },
            {
              clientEventId: "a-l1",
              ref: "pack:seed/t-2",
              kind: "like",
              at: "2026-12-01T10:02:00.000Z",
            },
          ],
        },
        [],
        aliceHeaders
      );
      assert.equal(syncAlice.status, 200);
      const syncJson = syncAlice.json as {
        ok: boolean;
        applied: number;
        shown: Record<string, string>;
        userKey: string;
      };
      assert.equal(syncJson.applied, 3);
      assert.equal(syncJson.userKey, aliceKey);
      assert.ok(syncJson.shown["pack:seed/t-0"]);
      assert.ok(syncJson.shown["pack:seed/t-1"]);

      // Replaying the same events is idempotent (applied === 0).
      const replay = await callRoute(
        marksModule,
        "POST",
        "/api/feedback/sync",
        {
          events: [
            {
              clientEventId: "a-s1",
              ref: "pack:seed/t-0",
              kind: "shown",
              at: "2026-12-01T10:00:00.000Z",
            },
          ],
        },
        [],
        aliceHeaders
      );
      assert.equal((replay.json as { applied: number }).applied, 0);

      // Bob's shown history is completely isolated from Alice's.
      const bobShown = await loadUserShown(bobEmail);
      assert.deepEqual(bobShown, {});
      await recordUserShownBatch(bobEmail, [
        {
          clientEventId: "b-s1",
          ref: "pack:seed/t-5",
          kind: "shown",
          at: "2026-12-01T10:05:00.000Z",
        },
      ]);

      // GET /api/catalog returns each user's own shown map + opaque userKey.
      const aliceCat = (
        await callRoute(pickModule, "GET", "/api/catalog", undefined, [fakeNotebook], aliceHeaders)
      ).json as CatalogResponse;
      const bobCat = (
        await callRoute(pickModule, "GET", "/api/catalog", undefined, [fakeNotebook], bobHeaders)
      ).json as CatalogResponse;

      assert.equal(aliceCat.userKey, aliceKey);
      assert.equal(bobCat.userKey, bobKey);
      assert.ok(aliceCat.shown?.["pack:seed/t-0"]);
      assert.equal(aliceCat.shown?.["pack:seed/t-5"], undefined);
      assert.ok(bobCat.shown?.["pack:seed/t-5"]);
      assert.equal(bobCat.shown?.["pack:seed/t-0"], undefined);

      // draw() prefers never-shown cards first across seeds.
      const shown6: Record<string, string> = {};
      for (let i = 0; i < 6; i += 1) {
        shown6[`pack:seed/t-${i}`] = new Date(
          Date.parse("2026-12-01T10:00:00.000Z") + i * 60_000
        ).toISOString();
      }
      const unshownPicks = new Set<string>();
      for (let seed = 0; seed < 40; seed += 1) {
        const view = await draw([fakeNotebook], {}, { seed, shown: shown6 });
        assert.ok(view.card);
        assert.equal(shown6[view.card.ref], undefined, `expected unshown card, got ${view.card.ref}`);
        unshownPicks.add(view.card.ref);
      }
      // Randomizes across both remaining unshown seed cards.
      assert.equal(unshownPicks.size, 2);

      // Once all 8 cards are shown, draw() rotates within the oldest ~35% bucket (min 3: t-0, t-1, t-2)
      // and avoids repeating the newest cards (t-3..t-7).
      const allShown: Record<string, string> = {};
      for (let i = 0; i < 8; i += 1) {
        allShown[`pack:seed/t-${i}`] = new Date(
          Date.parse("2026-12-01T10:00:00.000Z") + i * 60_000
        ).toISOString();
      }
      const oldestRefs = new Set(["pack:seed/t-0", "pack:seed/t-1", "pack:seed/t-2"]);
      for (let seed = 0; seed < 40; seed += 1) {
        const view = await draw([fakeNotebook], {}, { seed, shown: allShown });
        assert.ok(view.card);
        assert.equal(
          oldestRefs.has(view.card.ref),
          true,
          `expected oldest bucket draw after exhaustion, got ${view.card.ref}`
        );
      }

      // GET /api/pick HTTP route honors per-user shown history for Alice vs Bob (C-P1-4 #1).
      const smallCards = [card("pack:route/a"), card("pack:route/b")];
      const smallNotebook = fake("route", smallCards);
      await recordUserShownBatch(aliceEmail, [
        {
          clientEventId: "route-a-1",
          ref: "pack:route/a",
          kind: "shown",
          at: "2026-12-01T11:00:00.000Z",
        },
      ]);
      await recordUserShownBatch(bobEmail, [
        {
          clientEventId: "route-b-1",
          ref: "pack:route/b",
          kind: "shown",
          at: "2026-12-01T11:00:00.000Z",
        },
      ]);
      for (let seed = 0; seed < 10; seed += 1) {
        const alicePick = (
          await callRoute(
            pickModule,
            "GET",
            `/api/pick?seed=${seed}`,
            undefined,
            [smallNotebook],
            aliceHeaders
          )
        ).json as { card: TopicCard | null };
        const bobPick = (
          await callRoute(
            pickModule,
            "GET",
            `/api/pick?seed=${seed}`,
            undefined,
            [smallNotebook],
            bobHeaders
          )
        ).json as { card: TopicCard | null };
        assert.equal(alicePick.card?.ref, "pack:route/b");
        assert.equal(bobPick.card?.ref, "pack:route/a");
      }

      // Server recordUserShownBatch & normalizeUserShown: future clamp, monotonic timestamp
      // protection, MAX_SHOWN_AI_REFS cap, shown-only sync leaving marks untouched, and clock-skewed like (C-P1-4 #4, B-P2-1).
      const marksBeforeShownOnly = await loadMarks();
      const baseNow = Date.parse("2026-12-15T12:00:00.000Z");
      const futureBatch = await recordUserShownBatch(
        aliceEmail,
        [
          {
            clientEventId: "skew-1",
            ref: "pack:seed/skew",
            kind: "shown",
            at: "2099-01-01T00:00:00.000Z",
          },
        ],
        baseNow
      );
      assert.equal(futureBatch.applied, 1);
      assert.equal(
        Date.parse(futureBatch.shown["pack:seed/skew"]!),
        baseNow + MAX_FUTURE_SKEW_MS
      );

      // Older timestamp must NOT overwrite newer shown timestamp.
      const staleShown = await recordUserShownBatch(
        aliceEmail,
        [
          {
            clientEventId: "stale-1",
            ref: "pack:seed/skew",
            kind: "shown",
            at: "2026-12-15T11:00:00.000Z",
          },
        ],
        baseNow + 120_000
      );
      assert.equal(staleShown.applied, 0);
      assert.equal(
        Date.parse(staleShown.shown["pack:seed/skew"]!),
        baseNow + MAX_FUTURE_SKEW_MS
      );

      // Shown-only sync via HTTP route leaves marks/index.json untouched.
      const shownOnlyRes = await callRoute(
        marksModule,
        "POST",
        "/api/feedback/sync",
        {
          events: [
            {
              clientEventId: "shown-only-1",
              ref: "pack:seed/t-7",
              kind: "shown",
              at: "2026-12-15T12:00:00.000Z",
            },
          ],
        },
        [],
        aliceHeaders
      );
      assert.equal(shownOnlyRes.status, 200);
      assert.deepEqual(await loadMarks(), marksBeforeShownOnly);

      // normalizeUserShown caps transient ai:* entries to MAX_SHOWN_AI_REFS (200) keeping newest.
      const rawAiShown: Record<string, string> = {};
      for (let i = 0; i < MAX_SHOWN_AI_REFS + 50; i += 1) {
        rawAiShown[`ai:ephemeral-${i}`] = new Date(baseNow + i * 1_000).toISOString();
      }
      const normShown = normalizeUserShown({ shown: rawAiShown }, baseNow + 500_000);
      assert.equal(Object.keys(normShown.shown).length, MAX_SHOWN_AI_REFS);
      assert.equal(normShown.shown["ai:ephemeral-0"], undefined);
      assert.ok(normShown.shown[`ai:ephemeral-${MAX_SHOWN_AI_REFS + 49}`]);

      // Clock-skewed fresh like (-15s ahead of server now) stays at LIKED_FRESH_WEIGHT instead of jumping to 1.5x.
      const skewedLikeCard = card("pack:skew/like", {
        liked: true,
        likedAt: new Date(baseNow + 15_000).toISOString(),
      });
      assert.equal(weightOf(skewedLikeCard, baseNow), LIKED_FRESH_WEIGHT);
    } finally {
      if (prevIap === undefined) delete process.env.IAP_ENABLED;
      else process.env.IAP_ENABLED = prevIap;
    }
  });
});
