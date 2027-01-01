import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import {
  ApiHttpError,
  NetworkTimeoutError,
  PoorNetworkError,
} from "../lib/api";
import {
  BUNDLED_FALLBACK_CATALOG,
  BUNDLED_REF_PREFIX,
  isBundledFallbackRef,
} from "./fallbackCatalog";
import {
  EMPTY_PERSONA,
  EXPLORATION_FLOOR_WEIGHT,
  inferUserPersona,
  scoreCardForPersona,
} from "./persona";
import {
  filterAmbientCards,
  isDislikedOrSimilar,
  isLikedInCooldown,
  LIKE_COOLDOWN_DRAWS,
  LIKE_COOLDOWN_MS,
  normalizeOpenerSignature,
  selectNextLocalCard,
  tokenSimilarity,
} from "./scheduler";
import {
  containsNonEnglishScript,
  createEmptyPersistedState,
  createStateStorage,
  isEnglishTopicCard,
  loadPersistedState,
  savePersistedState,
  STORAGE_KEY,
} from "./storage";
import { createChatBookStore, DEFAULT_COLD_START_GRACE_MS } from "./store";
import type { FeedbackRecord, StorageLike } from "./types";
import type { CatalogResponse, Depth, TopicCard } from "../lib/types";

function makeCard(
  ref: string,
  opener: string,
  depth: Depth = "medium",
  sourceId = "rescue",
  sourceTitle = "Rescue",
  tags?: string[]
): TopicCard {
  const id = ref.includes("/") ? ref.split("/")[1]! : ref;
  return {
    ref,
    sourceId,
    sourceTitle,
    sourceEmoji: "🛟",
    liked: false,
    topic: {
      id,
      opener,
      depth,
      followups: ["Anyone else?"],
      ...(tags ? { tags } : {}),
    },
  };
}

function createFakeBackingStorage(opts: { throwOnSetCount?: number } = {}) {
  const map = new Map<string, string>();
  let remainingThrows = opts.throwOnSetCount ?? 0;
  const backing: StorageLike = {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      if (remainingThrows > 0) {
        remainingThrows -= 1;
        throw new Error("QuotaExceededError");
      }
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
  return { map, backing };
}

describe("storage.ts — versioned localStorage persistence & resilience", () => {
  it("persists and reloads full v2 state cleanly while migrating legacy lastTone to null (B-P1-1)", () => {
    const { map, backing } = createFakeBackingStorage();
    const storage = createStateStorage(backing);
    const state = createEmptyPersistedState("2026-12-01T00:00:00.000Z");
    state.catalog = [makeCard("pack:rescue/1", "Anything good this week?", "light")];
    state.drawCounter = 5;
    state.lastTone = "fun";

    storage.save(state);
    const loaded = storage.load("2026-12-01T00:01:00.000Z");
    assert.equal(loaded.catalog.length, 1);
    assert.equal(loaded.catalog[0]?.ref, "pack:rescue/1");
    assert.equal(loaded.drawCounter, 5);
    assert.equal(loaded.lastTone, null);
    const persistedDisk = JSON.parse(map.get(STORAGE_KEY) ?? "{}") as { lastTone?: unknown };
    assert.equal(persistedDisk.lastTone, null);
  });

  it("recovers gracefully from corrupt JSON without throwing", () => {
    const { map, backing } = createFakeBackingStorage();
    map.set(STORAGE_KEY, "{not-valid-json!!!");
    const loaded = loadPersistedState(backing, "2026-12-01T00:00:00.000Z");
    assert.deepEqual(loaded.catalog, []);
    assert.equal(loaded.drawCounter, 0);
  });

  it("prunes history/aiBank on quota error, sheds catalog on tier-3 quota, and never shadows fresh fallback with stale target (A-P1-4)", () => {
    const { map, backing } = createFakeBackingStorage({ throwOnSetCount: 1 });
    const state = createEmptyPersistedState("2026-12-01T00:00:00.000Z");
    state.aiBank = Array.from({ length: 25 }, (_, i) =>
      makeCard(`ai:b-${i}`, `AI opener ${i}?`, "light", "ai-listen", "From chat")
    );
    savePersistedState(backing, state);
    const reloaded = loadPersistedState(backing);
    assert.equal(reloaded.aiBank.length, 8);
    assert.ok(map.has(STORAGE_KEY));

    // Tier-3 quota test: target fails twice (tier 1 & tier 2) and succeeds on tier 3 (sheds catalog, preserves feedback & pendingSync!)
    const { backing: tightBacking } = createFakeBackingStorage({ throwOnSetCount: 2 });
    const heavy = createEmptyPersistedState("2026-12-01T00:00:00.000Z");
    heavy.catalog = Array.from({ length: 30 }, (_, i) =>
      makeCard(`pack:rescue/h-${i}`, `Heavy opener ${i}?`, "light")
    );
    heavy.feedback["pack:rescue/h-0"] = {
      ref: "pack:rescue/h-0",
      kind: "like",
      at: "2026-12-01T00:00:00.000Z",
      signature: "heavy opener 0",
    };
    heavy.pendingSync.push({
      clientEventId: "ev-tight-1",
      ref: "pack:rescue/h-0",
      kind: "like",
      at: "2026-12-01T00:00:00.000Z",
      enqueuedAt: 1,
    });
    savePersistedState(tightBacking, heavy);
    const tightReloaded = loadPersistedState(tightBacking);
    assert.equal(tightReloaded.catalog.length, 0);
    assert.equal(tightReloaded.feedback["pack:rescue/h-0"]?.kind, "like");
    assert.equal(tightReloaded.pendingSync.length, 1);

    // Stale target must NEVER shadow newer in-memory fallback when target starts throwing after an earlier write
    let failWrites = false;
    const rawMap = new Map<string, string>();
    const flakyBacking: StorageLike = {
      getItem: (k) => rawMap.get(k) ?? null,
      setItem: (k, v) => {
        if (failWrites) throw new Error("QuotaExceededError");
        rawMap.set(k, v);
      },
      removeItem: (k) => {
        rawMap.delete(k);
      },
    };
    const wrapped = createStateStorage(flakyBacking);
    const oldState = createEmptyPersistedState("2026-12-01T00:00:00.000Z");
    oldState.drawCounter = 1;
    wrapped.save(oldState);
    assert.equal(wrapped.load().drawCounter, 1);

    failWrites = true;
    const freshState = createEmptyPersistedState("2026-12-01T00:05:00.000Z");
    freshState.drawCounter = 42;
    wrapped.save(freshState);
    // Must read 42 from in-memory fallback, NOT stale 1 from rawMap!
    assert.equal(wrapped.load().drawCounter, 42);

    // Completely blocked backing storage still runs via in-memory fallback without throwing
    const blocked: StorageLike = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("SecurityError");
      },
      removeItem: () => {
        throw new Error("SecurityError");
      },
    };
    const safe = createStateStorage(blocked);
    assert.doesNotThrow(() => savePersistedState(safe, state));
    assert.equal(safe.load().aiBank.length, 8);
  });
});

describe("persona.ts — cumulative 👍/👎 style inference & card scoring", () => {
  it("infers preferred depths, themes, avoided themes, recency weighting, and compact summary", () => {
    const catalog = [
      makeCard(
        "pack:hypotheticals/1",
        "If you could un-invent one thing overnight, what goes?",
        "light",
        "hypotheticals",
        "Hypotheticals",
        ["playful"]
      ),
      makeCard(
        "pack:hypotheticals/2",
        "Would you rather live a year anywhere in the world?",
        "light",
        "hypotheticals",
        "Hypotheticals"
      ),
      makeCard(
        "pack:work-life/1",
        "What would have to happen at work for you to leave?",
        "medium",
        "work-life",
        "Work"
      ),
    ];

    const history: FeedbackRecord[] = [
      {
        ref: "pack:hypotheticals/1",
        kind: "like",
        at: "2026-12-01T11:50:00.000Z",
        signature: normalizeOpenerSignature(catalog[0]!.topic.opener),
        opener: catalog[0]!.topic.opener,
        sourceId: "hypotheticals",
        sourceTitle: "Hypotheticals",
        depth: "light",
      },
      {
        ref: "pack:hypotheticals/2",
        kind: "like",
        at: "2026-12-01T11:55:00.000Z",
        signature: normalizeOpenerSignature(catalog[1]!.topic.opener),
        opener: catalog[1]!.topic.opener,
        sourceId: "hypotheticals",
        sourceTitle: "Hypotheticals",
        depth: "light",
      },
      {
        ref: "pack:work-life/1",
        kind: "dislike",
        at: "2026-12-01T11:58:00.000Z",
        signature: normalizeOpenerSignature(catalog[2]!.topic.opener),
        opener: catalog[2]!.topic.opener,
        sourceId: "work-life",
        sourceTitle: "Work",
        depth: "medium",
      },
    ];

    const persona = inferUserPersona(history, catalog, "2026-12-01T12:00:00.000Z");
    assert.equal(persona.totalLikes, 2);
    assert.equal(persona.totalDislikes, 1);
    assert.equal(persona.preferredDepths[0], "light");
    assert.ok(persona.preferredThemes.includes("Hypotheticals"));
    assert.ok(persona.avoidedThemes.includes("Work"));
    assert.ok(persona.summary && persona.summary.length <= 38);
    assert.match(persona.summary!, /Light & playful/);

    const likedScore = scoreCardForPersona(catalog[0]!, persona);
    const avoidedScore = scoreCardForPersona(catalog[2]!, persona);
    assert.ok(likedScore > avoidedScore);
    assert.equal(scoreCardForPersona(catalog[0]!, EMPTY_PERSONA), 1);
  });

  it("forwards styleTags & avoidedStyles in promptHint, supports Chinese/Japanese cues, and waits for >= 2 marks (B-P1-5, B-P2-2, B-P2-4)", () => {
    const singleEvent: FeedbackRecord[] = [
      {
        ref: "ai:one",
        kind: "like",
        at: "2026-12-01T11:55:00.000Z",
        signature: "周末你们最喜欢去哪家咖啡店",
        opener: "周末你们最喜欢去哪家咖啡店？",
        sourceId: "ai-listen",
        sourceTitle: "周末聊天",
        depth: "light",
      },
    ];
    const singlePersona = inferUserPersona(singleEvent, [], "2026-12-01T12:00:00.000Z");
    assert.equal(singlePersona.summary, null);
    assert.equal(singlePersona.promptHint, undefined);

    const multiEvents: FeedbackRecord[] = [
      ...singleEvent,
      {
        ref: "ai:two",
        kind: "like",
        at: "2026-12-01T11:56:00.000Z",
        signature: "周末大家平时点什么美食推荐",
        opener: "周末大家平时点什么美食推荐？",
        sourceId: "ai-listen",
        sourceTitle: "周末聊天",
        depth: "light",
      },
      {
        ref: "ai:dis-1",
        kind: "dislike",
        at: "2026-12-01T11:57:00.000Z",
        signature: "假如一觉醒来十年后你会选什么",
        opener: "假如一觉醒来十年后，你会选什么？",
        sourceId: "ai-listen",
        sourceTitle: "脑洞",
        depth: "light",
      },
      {
        ref: "ai:dis-2",
        kind: "dislike",
        at: "2026-12-01T11:58:00.000Z",
        signature: "もし十年後に戻れるなら",
        opener: "もし十年後に戻れるならどうする？",
        sourceId: "ai-listen",
        sourceTitle: "雑談",
        depth: "light",
      },
    ];

    const persona = inferUserPersona(multiEvents, [], "2026-12-01T12:00:00.000Z");
    assert.ok(persona.promptHint);
    assert.ok(persona.promptHint?.styleTags?.includes("Warm-ups"));
    assert.ok(persona.promptHint?.avoidedStyles?.includes("Hypotheticals"));
  });
});

describe("scheduler.ts — dislike suppression, CJK similarity, like cooldown, aiBank mixing, and exploration floor", () => {
  it("suppresses exact ref, normalized signature, English Jaccard, and CJK near-duplicates (B-P1-1, B-P2-3)", () => {
    const dislikedOpener = "What is your biggest travel regret from last year?";
    const feedback: Record<string, FeedbackRecord> = {
      "pack:memory/regret": {
        ref: "pack:memory/regret",
        kind: "dislike",
        at: "2026-12-01T00:00:00.000Z",
        signature: normalizeOpenerSignature(dislikedOpener),
        opener: dislikedOpener,
      },
    };

    assert.equal(
      isDislikedOrSimilar(makeCard("pack:memory/regret", "Completely different words?"), feedback),
      true
    );
    assert.equal(
      isDislikedOrSimilar(
        makeCard("pack:other/same-sig", "  what is YOUR biggest travel regret from last year?! "),
        feedback
      ),
      true
    );
    const nearDuplicate = "What is your biggest travel regret from this year?";
    assert.ok(tokenSimilarity(dislikedOpener, nearDuplicate) >= 0.65);
    assert.equal(
      isDislikedOrSimilar(makeCard("ai:near-1", nearDuplicate), feedback),
      true
    );
    assert.equal(
      isDislikedOrSimilar(
        makeCard("pack:warm-ups/coffee", "What is your usual morning coffee order?"),
        feedback
      ),
      false
    );

    // Chinese CJK near-duplicate (1 word changed: 出门 -> 旅行, with or without comma)
    const zhDisliked = "大家最近有没有哪次出门，本来懒得动但去了之后特别值？";
    const zhNearDup = "大家最近有没有哪次旅行，本来懒得动但去了之后特别值？";
    const zhNoPunct = "大家最近有没有哪次旅行本来懒得动但去了之后特别值";
    const zhUnrelated = "你们平时早上上班一般喜欢喝冰美式还是热拿铁？";
    assert.ok(
      tokenSimilarity(zhDisliked, zhNearDup) >= 0.65,
      `expected CJK near-dup similarity >= 0.65, got ${tokenSimilarity(zhDisliked, zhNearDup)}`
    );
    assert.ok(tokenSimilarity(zhDisliked, zhNoPunct) >= 0.65);
    assert.ok(tokenSimilarity(zhDisliked, zhUnrelated) < 0.2);

    const zhFeedback: Record<string, FeedbackRecord> = {
      "ai:zh-1": {
        ref: "ai:zh-1",
        kind: "dislike",
        at: "2026-12-01T00:00:00.000Z",
        signature: normalizeOpenerSignature(zhDisliked),
        opener: zhDisliked,
      },
    };
    assert.equal(isDislikedOrSimilar(makeCard("ai:zh-2", zhNearDup), zhFeedback), true);
    assert.equal(isDislikedOrSimilar(makeCard("ai:zh-3", zhUnrelated), zhFeedback), false);

    // Catalog lookup fallback when older server mark lacks inline `opener` (B-P2-3)
    const catalogCard = makeCard("pack:old/1", zhDisliked);
    const strippedFeedback: Record<string, FeedbackRecord> = {
      "pack:old/1": {
        ref: "pack:old/1",
        kind: "dislike",
        at: "2026-12-01T00:00:00.000Z",
        signature: "pack:old/1",
      },
    };
    assert.equal(
      isDislikedOrSimilar(makeCard("ai:zh-4", zhNearDup), strippedFeedback, [catalogCard]),
      true
    );
  });

  it("pauses liked cards for N draws and time window, honors likedAtIso fallback, and filters echoing ambient AI cards (B-P1-3, B-P1-4)", () => {
    const t0 = Date.parse("2026-12-01T12:00:00.000Z");
    const cooldowns = {
      "pack:rescue/1": {
        ref: "pack:rescue/1",
        likedAt: t0,
        drawCountAtLike: 10,
        opener: "What is a small habit that quietly improved your week?",
      },
    };

    // Within both <8 draws and <20 minutes -> in cooldown
    assert.equal(isLikedInCooldown("pack:rescue/1", cooldowns, 13, t0 + 5 * 60_000), true);
    // Resurfaces after 8 draws even within 20 minutes
    assert.equal(
      isLikedInCooldown("pack:rescue/1", cooldowns, 10 + LIKE_COOLDOWN_DRAWS, t0 + 5 * 60_000),
      false
    );
    // Resurfaces after 20 minutes even within <8 draws
    assert.equal(
      isLikedInCooldown("pack:rescue/1", cooldowns, 12, t0 + LIKE_COOLDOWN_MS + 1_000),
      false
    );

    // Server `likedAtIso` fallback when cooldowns map has no local entry
    assert.equal(
      isLikedInCooldown("pack:remote/liked", {}, 0, t0 + 3 * 60_000, {
        likedAtIso: new Date(t0).toISOString(),
      }),
      true
    );

    // filterAmbientCards drops fresh `ai:<uuid>` cards repeating or closely rephrasing a cooling liked opener
    const ambientFiltered = filterAmbientCards(
      [
        makeCard(
          "ai:fresh-uuid-1",
          "What is a small habit that quietly improved your month?",
          "light",
          "ai-listen"
        ),
        makeCard(
          "ai:fresh-uuid-2",
          "Which fictional restaurant would you book tonight?",
          "light",
          "ai-listen"
        ),
      ],
      {},
      cooldowns,
      12,
      t0 + 2 * 60_000
    );
    assert.equal(ambientFiltered.length, 1);
    assert.equal(ambientFiltered[0]?.ref, "ai:fresh-uuid-2");
  });

  it("mixes eligible aiBank cards into offline local draws while keeping view.pool equal to notebook shelf count (Decision 3)", () => {
    const shelf = [
      makeCard("pack:warm/1", "Morning or night — which one are you really?", "light", "warm-ups", "Warm-ups"),
      makeCard("pack:warm/2", "What is your usual coffee order?", "light", "warm-ups", "Warm-ups"),
    ];
    const aiBank = [
      makeCard("ai:good-1", "If we booked a spontaneous train tonight, where to?", "light", "ai-listen", "Weekend trip"),
      makeCard("ai:bad-disliked", "Disliked AI topic that must stay suppressed?", "light", "ai-listen", "Skip"),
      makeCard("ai:wrong-depth", "Deep philosophical AI question?", "deep", "ai-listen", "Deep"),
    ];
    const feedback: Record<string, FeedbackRecord> = {
      "ai:bad-disliked": {
        ref: "ai:bad-disliked",
        kind: "dislike",
        at: "2026-12-01T12:00:00.000Z",
        signature: normalizeOpenerSignature(aiBank[1]!.topic.opener),
        opener: aiBank[1]!.topic.opener,
      },
    };

    let sawAiGood = false;
    let sawShelf = false;
    for (let seed = 0; seed < 80; seed++) {
      const res = selectNextLocalCard(shelf, {
        tone: "fun",
        aiBank,
        feedback,
        cooldowns: {},
        persona: EMPTY_PERSONA,
        drawCounter: seed,
        nowMs: Date.parse("2026-12-01T12:10:00.000Z"),
        seed,
      });
      // `pool` must remain 2 (the notebook shelf count), never 3!
      assert.equal(res.pool, 2);
      assert.notEqual(res.card?.ref, "ai:bad-disliked");
      assert.notEqual(res.card?.ref, "ai:wrong-depth");
      if (res.card?.ref === "ai:good-1") sawAiGood = true;
      if (res.card?.ref.startsWith("pack:")) sawShelf = true;
    }
    assert.equal(sawAiGood, true);
    assert.equal(sawShelf, true);
  });

  it("falls back when 100% of pool is disliked, filters ambient cards, and preserves serendipitous exploration floor", () => {
    const pool = [
      makeCard(
        "pack:hypo/1",
        "If you could un-invent one thing overnight, what goes?",
        "light",
        "hypotheticals",
        "Hypotheticals"
      ),
      makeCard(
        "pack:warm/1",
        "Morning or night — which one are you really?",
        "light",
        "warm-ups",
        "Warm-ups"
      ),
      makeCard(
        "pack:memory/1",
        "What was on your bedroom wall at fifteen?",
        "light",
        "memory-lane",
        "Memory lane"
      ),
    ];

    const history: FeedbackRecord[] = Array.from({ length: 6 }, (_, i) => ({
      ref: `pack:hypo/h-${i}`,
      kind: "like",
      at: "2026-12-01T11:55:00.000Z",
      signature: `if you could imagine thing ${i}`,
      opener: `If you could imagine superpower ${i}?`,
      sourceId: "hypotheticals",
      sourceTitle: "Hypotheticals",
      depth: "light",
    }));
    const persona = inferUserPersona(history, pool, "2026-12-01T12:00:00.000Z");
    assert.ok(EXPLORATION_FLOOR_WEIGHT >= 0.5);
    assert.ok(scoreCardForPersona(pool[1]!, persona) >= EXPLORATION_FLOOR_WEIGHT);
    assert.ok(scoreCardForPersona(pool[2]!, persona) >= EXPLORATION_FLOOR_WEIGHT);

    let divergentDraws = 0;
    for (let seed = 0; seed < 300; seed++) {
      const res = selectNextLocalCard(pool, {
        tone: "fun",
        feedback: {},
        cooldowns: {},
        persona,
        drawCounter: seed,
        nowMs: Date.parse("2026-12-01T12:00:00.000Z"),
        lastSourceId: "hypotheticals",
        seed,
      });
      if (res.card && res.card.sourceId !== "hypotheticals") {
        divergentDraws += 1;
      }
    }
    assert.ok(
      divergentDraws >= 60,
      `expected serendipitous exploration draws >= 60/300, got ${divergentDraws}`
    );

    const allDislikedFeedback: Record<string, FeedbackRecord> = {};
    for (const c of pool) {
      allDislikedFeedback[c.ref] = {
        ref: c.ref,
        kind: "dislike",
        at: "2026-12-01T12:00:00.000Z",
        signature: normalizeOpenerSignature(c.topic.opener),
        opener: c.topic.opener,
      };
    }
    const fallback = selectNextLocalCard(pool, {
      feedback: allDislikedFeedback,
      cooldowns: {},
      persona: EMPTY_PERSONA,
      drawCounter: 1,
      nowMs: Date.now(),
      seed: 1,
    });
    assert.ok(fallback.card);
    assert.equal(fallback.pool, 3);

    const filteredAmbient = filterAmbientCards(
      [
        makeCard("ai:1", "Morning or night — which one are you really?", "light", "ai-listen"),
        makeCard("ai:2", "Fresh table question nobody has heard yet?", "light", "ai-listen"),
      ],
      { "pack:warm/1": allDislikedFeedback["pack:warm/1"]! },
      {},
      1,
      Date.now()
    );
    assert.equal(filteredAmbient.length, 1);
    assert.equal(filteredAmbient[0]?.ref, "ai:2");
  });
});

describe("store.ts — offline-first snapshot store, race safety, cooldown hydration, and sync queue", () => {
  it("operates 100% offline from persisted catalog, queues 👍/👎, infers persona, and flushes on reconnect with retry", async () => {
    const { backing } = createFakeBackingStorage();
    const catalog = [
      makeCard("pack:rescue/1", "Anything from this week still on your mind?", "light", "rescue", "Rescue"),
      makeCard("pack:warm/2", "What is your usual coffee order?", "light", "warm-ups", "Warm-ups"),
      makeCard("pack:deep/3", "Who sees you most accurately?", "deep", "deep-cuts", "Deep cuts"),
    ];

    let catalogCalls = 0;
    let pickCalls = 0;
    let syncShouldFail = true;
    const syncedBatches: unknown[][] = [];

    const store1 = createChatBookStore({
      storage: backing,
      initialOnline: true,
      attachWindowEvents: false,
      getCatalog: async () => {
        catalogCalls += 1;
        return {
          cards: catalog,
          marks: { liked: {}, disliked: {}, feedback: [] },
          generatedAt: "2026-12-01T12:00:00.000Z",
        };
      },
      getPick: async () => {
        pickCalls += 1;
        return { card: catalog[0]!, pool: 3, wrapped: false, scope: {} };
      },
      syncFeedback: async (events) => {
        if (syncShouldFail) throw new Error("Network down");
        syncedBatches.push(events);
        return { ok: true, applied: events.length, marks: { liked: {}, disliked: {}, feedback: [] } };
      },
    });

    await store1.init();
    assert.equal(catalogCalls, 1);
    assert.equal(pickCalls, 0);
    assert.ok(store1.getSnapshot().deck.cards[0]?.card);
    store1.destroy();

    let offlineNetworkCalls = 0;
    const storeOffline = createChatBookStore({
      storage: backing,
      initialOnline: false,
      attachWindowEvents: false,
      getCatalog: async () => {
        offlineNetworkCalls += 1;
        throw new Error("Offline");
      },
      getPick: async () => {
        offlineNetworkCalls += 1;
        throw new Error("Offline");
      },
      syncFeedback: async (events) => {
        if (syncShouldFail) throw new Error("Transient sync outage");
        syncedBatches.push(events);
        return { ok: true, applied: events.length, marks: { liked: {}, disliked: {}, feedback: [] } };
      },
    });

    assert.equal(storeOffline.getSnapshot().online, false);
    assert.ok(storeOffline.getSnapshot().deck.cards[0]?.card);
    await storeOffline.init();
    assert.equal(offlineNetworkCalls, 0);

    const firstCard = storeOffline.getSnapshot().deck.cards[storeOffline.getSnapshot().deck.at]!.card!;
    const disRes = storeOffline.submitFeedback(firstCard, "dislike");
    assert.equal(disRes.nextKind, "dislike");
    assert.equal(disRes.shouldAdvance, true);

    await storeOffline.goForward();
    const secondCard = storeOffline.getSnapshot().deck.cards[storeOffline.getSnapshot().deck.at]!.card!;
    assert.notEqual(secondCard.ref, firstCard.ref);

    const likeRes = storeOffline.submitFeedback(secondCard, "like");
    assert.equal(likeRes.nextKind, "like");
    assert.equal(likeRes.shouldAdvance, false);
    assert.equal(storeOffline.getSnapshot().pendingSyncCount, 2);
    assert.ok(storeOffline.getSnapshot().persona.summary);

    const aiCtx = storeOffline.getAiContext();
    assert.deepEqual(aiCtx.dislikedOpeners, [firstCard.topic.opener]);
    assert.deepEqual(aiCtx.cooldownOpeners, [secondCard.topic.opener]);
    assert.ok(aiCtx.userPersona?.summary);

    storeOffline.setOnline(true);
    await storeOffline.flushPendingSync().catch(() => undefined);
    assert.equal(storeOffline.getSnapshot().pendingSyncCount, 2);

    syncShouldFail = false;
    await storeOffline.flushPendingSync();
    assert.equal(syncedBatches.length, 1);
    assert.equal(syncedBatches[0]?.length, 2);
    assert.equal(storeOffline.getSnapshot().pendingSyncCount, 0);

    // Warm-start transient 503 enters silent degraded state (online=false, single-flight reconnect scheduled) while keeping cached deck intact
    let hydrateRetries = 0;
    const storeOutage = createChatBookStore({
      storage: backing,
      initialOnline: true,
      attachWindowEvents: false,
      setTimer: (fn) => {
        hydrateRetries += 1;
        return setTimeout(fn, 60_000);
      },
      getCatalog: async () => {
        throw new Error("503 Service Unavailable");
      },
    });
    await storeOutage.init();
    assert.ok(storeOutage.getSnapshot().deck.cards[0]?.card);
    assert.equal(storeOutage.getSnapshot().error, null);
    assert.equal(storeOutage.getSnapshot().online, false);
    assert.equal(storeOutage.getSnapshot().connectivity, "degraded");
    assert.equal(hydrateRetries, 1);

    storeOffline.resetPersona();
    assert.equal(storeOffline.getSnapshot().persona.summary, null);
    storeOffline.destroy();
    storeOutage.destroy();
  });

  it("preserves fresh pack:* feedback tapped while init() fetchCatalog() is in flight even after flushPendingSync() drains pendingSync (A-P1-1) & hydrates server likedCooldowns (B-P1-3)", async () => {
    const { backing } = createFakeBackingStorage();
    const t0 = Date.parse("2026-12-01T12:00:00.000Z");
    const cards = [
      makeCard("pack:rescue/1", "First topic?", "light"),
      makeCard("pack:rescue/2", "Second recently liked on phone?", "light"),
    ];

    // Seed warm localStorage snapshot first
    const warmSeed = createEmptyPersistedState(new Date(t0).toISOString());
    warmSeed.catalog = cards;
    savePersistedState(backing, warmSeed);

    let resolveCatalog!: (res: CatalogResponse) => void;
    const slowCatalog = new Promise<CatalogResponse>((r) => {
      resolveCatalog = r;
    });

    const store = createChatBookStore({
      storage: backing,
      initialOnline: true,
      attachWindowEvents: false,
      now: () => t0,
      getCatalog: () => slowCatalog,
      syncFeedback: async (events) => ({
        ok: true,
        applied: events.length,
        marks: { liked: {}, disliked: {}, feedback: [] },
      }),
    });

    // Start slow init() fetchCatalog()
    const initPromise = store.init();

    // User taps 👍 on `pack:rescue/1`, which queues AND immediately flushes `pendingSync` to 0!
    store.submitFeedback(cards[0]!, "like");
    await store.flushPendingSync();
    assert.equal(store.getSnapshot().pendingSyncCount, 0);

    // Now the stale `GET /api/catalog` response resolves (without `pack:rescue/1` liked,
    // and with `pack:rescue/2` liked 2 minutes ago on another device).
    const twoMinAgoIso = new Date(t0 - 2 * 60_000).toISOString();
    resolveCatalog({
      cards,
      marks: {
        liked: { "pack:rescue/2": twoMinAgoIso },
        disliked: {},
        feedback: [
          {
            ref: "pack:rescue/2",
            kind: "like",
            at: twoMinAgoIso,
            signature: normalizeOpenerSignature(cards[1]!.topic.opener),
            opener: cards[1]!.topic.opener,
          },
        ],
      },
      generatedAt: new Date(t0).toISOString(),
    });
    await initPromise;

    // 1) `pack:rescue/1` fresh like was NOT wiped by stale catalog response (A-P1-1)!
    const reloaded = loadPersistedState(backing);
    assert.equal(reloaded.feedback["pack:rescue/1"]?.kind, "like");
    // 2) `pack:rescue/2` recent server like hydrated into `likedCooldowns` & `cooldownOpeners` (B-P1-3)!
    assert.ok(reloaded.likedCooldowns["pack:rescue/2"]);
    assert.ok(
      store.getAiContext().cooldownOpeners.includes(cards[1]!.topic.opener)
    );

    store.destroy();
  });

  it("setFeedback records like/dislike idempotently without toggling off or duplicating cooldowns/pendingSync on repeat swipes", async () => {
    const { backing } = createFakeBackingStorage();
    const cards = [
      makeCard("pack:idem/1", "What small habit unexpectedly improved your week?", "light", "idem", "Idem"),
      makeCard("pack:idem/2", "What opinion have you softened in the last year?", "medium", "idem", "Idem"),
      makeCard("pack:idem/3", "What place felt different the second time you visited?", "light", "idem", "Idem"),
    ];
    const syncedEvents: Array<{ ref: string; kind: string }> = [];
    let fakeNow = Date.parse("2026-12-01T12:00:00.000Z");

    const store = createChatBookStore({
      storage: backing,
      initialOnline: false,
      attachWindowEvents: false,
      now: () => fakeNow,
      getCatalog: async () => ({
        cards,
        marks: { liked: {}, disliked: {}, feedback: [] },
        generatedAt: "2026-12-01T12:00:00.000Z",
      }),
      syncFeedback: async (events) => {
        syncedEvents.push(...events.map((e) => ({ ref: e.ref, kind: e.kind })));
        return {
          ok: true,
          applied: events.length,
          marks: { liked: {}, disliked: {}, feedback: [] },
        };
      },
    });

    // Hydrate online first, then switch offline so pendingSync captures queued ops deterministically.
    store.setOnline(true);
    await store.init();
    store.setOnline(false);

    const snap0 = store.getSnapshot();
    const first = snap0.deck.cards[snap0.deck.at]?.card;
    assert.ok(first);

    // First right-swipe (Like) records like, sets cooldown, and queues 1 sync op.
    const r1 = store.setFeedback(first, "like");
    assert.equal(r1.nextKind, "like");
    const afterR1 = store.getSnapshot();
    assert.equal(afterR1.deck.cards[afterR1.deck.at]?.card?.liked, true);
    assert.equal(afterR1.pendingSyncCount, 1);

    const afterFirstLike = loadPersistedState(backing);
    const firstCooldown = afterFirstLike.likedCooldowns[first.ref];
    const firstHistoryAt = afterFirstLike.feedbackHistory.find(
      (entry) => entry.ref === first.ref
    )?.at;
    assert.ok(firstCooldown);
    assert.ok(firstHistoryAt);

    // Advance time & draw counter, return via Back, and repeat right-swipe:
    // must keep liked=true WITHOUT resetting cooldown, bumping feedbackHistory timestamp, or adding pendingSync ops!
    fakeNow += 60_000;
    await store.goForward();
    store.goBack();

    const r2 = store.setFeedback(first, "like");
    assert.equal(r2.nextKind, "like");
    const afterR2 = store.getSnapshot();
    assert.equal(afterR2.deck.cards[afterR2.deck.at]?.card?.liked, true);
    assert.equal(afterR2.pendingSyncCount, 1);

    const r3 = store.submitFeedback(first, "like", { idempotent: true });
    assert.equal(r3.nextKind, "like");

    const afterLike = loadPersistedState(backing);
    assert.equal(afterLike.feedback[first.ref]?.kind, "like");
    assert.equal(afterLike.likedCooldowns[first.ref]?.likedAt, firstCooldown.likedAt);
    assert.equal(
      afterLike.likedCooldowns[first.ref]?.drawCountAtLike,
      firstCooldown.drawCountAtLike
    );
    assert.equal(
      afterLike.feedbackHistory.find((entry) => entry.ref === first.ref)?.at,
      firstHistoryAt
    );
    assert.equal(afterLike.pendingSync.length, 1);

    // Left-swipe (Dislike) overrides like, clears cooldown, suppresses opener, and queues 1 dislike op.
    fakeNow += 30_000;
    const r4 = store.setFeedback(first, "dislike");
    assert.equal(r4.nextKind, "dislike");
    assert.equal(store.getSnapshot().pendingSyncCount, 2);

    fakeNow += 30_000;
    const r5 = store.setFeedback(first, "dislike");
    assert.equal(r5.nextKind, "dislike");
    // Repeat dislike also short-circuits cleanly without adding a 3rd pendingSync op!
    assert.equal(store.getSnapshot().pendingSyncCount, 2);

    const afterDislike = loadPersistedState(backing);
    assert.equal(afterDislike.feedback[first.ref]?.kind, "dislike");
    assert.equal(afterDislike.likedCooldowns[first.ref], undefined);
    assert.equal(afterDislike.pendingSync.length, 2);
    assert.ok(
      afterDislike.pendingSync.some((op) => op.ref === first.ref && op.kind === "dislike")
    );
    assert.ok(store.getAiContext().dislikedOpeners.includes(first.topic.opener));

    // Reconnecting flushes queued ops cleanly.
    store.setOnline(true);
    await store.flushPendingSync();
    assert.equal(store.getSnapshot().pendingSyncCount, 0);
    assert.equal(syncedEvents.length, 2);
    assert.equal(syncedEvents[0]?.kind, "like");
    assert.equal(syncedEvents[1]?.kind, "dislike");

    store.destroy();
  });
});

describe("English-only topic unification & localStorage migration", () => {
  it("containsNonEnglishScript and isEnglishTopicCard allow English punctuation/emojis and reject CJK/Cyrillic", () => {
    assert.equal(containsNonEnglishScript("What’s one small win — really… ✨🛟"), false);
    assert.equal(containsNonEnglishScript("大家最近有没有哪次出门？"), true);
    assert.equal(containsNonEnglishScript("週末はどこに行きたい？"), true);
    assert.equal(containsNonEnglishScript("주말에 뭐 할 거예요?"), true);
    assert.equal(containsNonEnglishScript("Что нового на этой неделе?"), true);

    assert.equal(
      isEnglishTopicCard(
        makeCard(
          "ai:en-1",
          "Something small that’s gone right lately — anyone got one?",
          "light",
          "ai-listen",
          "From your chat"
        )
      ),
      true
    );
    assert.equal(
      isEnglishTopicCard(
        makeCard("ai:zh-1", "最近有什么开心的小事吗？", "light", "ai-listen", "聊天")
      ),
      false
    );
  });

  it("loadPersistedState and createChatBookStore purge legacy CJK ai:* cards in place and deal an English card immediately", () => {
    const { map, backing } = createFakeBackingStorage();
    const legacyState = createEmptyPersistedState("2026-12-01T00:00:00.000Z");
    legacyState.catalog = [
      makeCard("pack:rescue/en-1", "What's a small win from this week?", "light"),
    ];
    legacyState.aiBank = [
      makeCard("ai:legacy-zh", "大家最近最想吃什么？", "light", "ai-listen", "周末聚餐"),
      makeCard("ai:legacy-ja", "最近いちばん笑ったことは？", "light", "ai-listen", "雑談"),
      makeCard(
        "ai:valid-en",
        "What's a tiny upgrade that improved your mornings?",
        "light",
        "ai-listen",
        "周末聊天"
      ),
    ];
    map.set(STORAGE_KEY, JSON.stringify(legacyState));

    const loaded = loadPersistedState(backing);
    assert.deepEqual(
      loaded.aiBank.map((c) => c.ref),
      ["ai:valid-en"]
    );
    assert.equal(loaded.aiBank[0]?.sourceTitle, "From your chat");

    const rewritten = JSON.parse(map.get(STORAGE_KEY) ?? "{}") as {
      aiBank?: Array<{ ref: string; sourceTitle: string }>;
    };
    assert.deepEqual(
      rewritten.aiBank?.map((c) => c.ref),
      ["ai:valid-en"]
    );
    assert.equal(rewritten.aiBank?.[0]?.sourceTitle, "From your chat");

    // Seed raw un-migrated JSON again and verify createChatBookStore deals an English card immediately
    map.set(STORAGE_KEY, JSON.stringify(legacyState));
    const store = createChatBookStore({
      storage: backing,
      initialOnline: false,
      attachWindowEvents: false,
    });
    const snap = store.getSnapshot();
    const active = snap.deck.at >= 0 ? snap.deck.cards[snap.deck.at]?.card : null;
    assert.ok(active);
    assert.equal(containsNonEnglishScript(active.topic.opener), false);
    store.destroy();
  });

  it("store.ingestAmbientSuggestions drops non-English CJK cards while accepting English cards", () => {
    const { backing } = createFakeBackingStorage();
    const store = createChatBookStore({
      storage: backing,
      initialOnline: false,
      attachWindowEvents: false,
    });

    const res = store.ingestAmbientSuggestions({
      heard: "movies",
      language: "zh",
      quiet: false,
      model: "gemini-3.5-flash-lite",
      cards: [
        makeCard("ai:incoming-zh", "你最近看过什么好电影？", "light", "ai-listen", "电影"),
        makeCard(
          "ai:incoming-en",
          "What's a movie you'd happily rewatch right now?",
          "light",
          "ai-listen",
          "电影"
        ),
      ],
    });

    assert.equal(res.addedCount, 1);
    const saved = loadPersistedState(backing);
    assert.deepEqual(
      saved.aiBank.map((c) => c.ref),
      ["ai:incoming-en"]
    );
    assert.equal(saved.aiBank[0]?.sourceTitle, "From your chat");
    store.destroy();
  });

  it("migrates stale persisted lastTone ('fun' / 'real') to null so upgraded zero-button users draw across all depths (B-P1-1)", async () => {
    const { map, backing } = createFakeBackingStorage();
    const legacyState = createEmptyPersistedState("2026-12-01T00:00:00.000Z");
    legacyState.lastTone = "fun";
    legacyState.catalog = [
      makeCard("pack:rescue/light-1", "What is a small win from today?", "light"),
      makeCard("pack:rescue/med-1", "What habit took you years to unlearn?", "medium"),
      makeCard("pack:rescue/deep-1", "Who knows the version of you that rarely speaks up?", "deep"),
    ];
    map.set(STORAGE_KEY, JSON.stringify(legacyState));

    const store = createChatBookStore({
      storage: backing,
      initialOnline: false,
      attachWindowEvents: false,
    });
    assert.equal(store.getSnapshot().tone, null);

    const seenDepths = new Set<Depth>();
    const initial = store.getSnapshot().deck.cards[store.getSnapshot().deck.at]?.card;
    if (initial) seenDepths.add(initial.topic.depth);
    for (let i = 0; i < 12; i += 1) {
      await store.goForward();
      const c = store.getSnapshot().deck.cards[store.getSnapshot().deck.at]?.card;
      if (c) seenDepths.add(c.topic.depth);
    }
    assert.equal(seenDepths.has("light"), true);
    assert.equal(seenDepths.has("medium"), true);
    assert.equal(seenDepths.has("deep"), true);
    assert.equal(loadPersistedState(backing).lastTone, null);
    store.destroy();
  });

  it("strips CJK openers from getAiContext and likedCooldowns hydration, guards cold-cache /api/pick, sanitizes CJK topic.note, and preserves English back-history in purgeNonEnglishFromDeck (B-P2-1..3)", async () => {
    const { map, backing } = createFakeBackingStorage();
    const t0 = Date.parse("2026-12-01T12:00:00.000Z");
    const en0 = makeCard("pack:rescue/en-0", "What tiny habit changed your mornings?", "light");
    const en1 = makeCard("pack:rescue/en-1", "What place felt better the second time?", "medium");
    const en2WithCjkNote = makeCard("pack:rescue/en-2", "What opinion did you quietly retire?", "deep", "rescue", "周末聊天");
    en2WithCjkNote.topic.note = "备注：中文";

    const legacy = createEmptyPersistedState(new Date(t0).toISOString());
    legacy.catalog = [en0, en1, en2WithCjkNote];
    legacy.feedback = {
      "ai:old-zh-dis": {
        ref: "ai:old-zh-dis",
        kind: "dislike",
        at: new Date(t0 - 60_000).toISOString(),
        signature: "周末去哪玩",
        opener: "周末去哪玩？",
      },
      "pack:rescue/en-0": {
        ref: "pack:rescue/en-0",
        kind: "dislike",
        at: new Date(t0 - 30_000).toISOString(),
        signature: normalizeOpenerSignature(en0.topic.opener),
        opener: en0.topic.opener,
      },
      "pack:rescue/en-1": {
        ref: "pack:rescue/en-1",
        kind: "like",
        at: new Date(t0 - 20_000).toISOString(),
        signature: "旧中文标题",
        opener: "大家平时最喜欢喝什么？",
      },
    };
    legacy.feedbackHistory = [
      legacy.feedback["ai:old-zh-dis"]!,
      legacy.feedback["pack:rescue/en-0"]!,
      legacy.feedback["pack:rescue/en-1"]!,
    ];
    legacy.likedCooldowns = {
      "ai:old-zh-like": {
        ref: "ai:old-zh-like",
        likedAt: t0 - 10_000,
        drawCountAtLike: 0,
        opener: "最近有什么好看的剧？",
      },
    };
    map.set(STORAGE_KEY, JSON.stringify(legacy));

    const migrated = loadPersistedState(backing, new Date(t0).toISOString());
    assert.equal(migrated.likedCooldowns["ai:old-zh-like"], undefined);
    const migratedEn2 = migrated.catalog.find((c) => c.ref === "pack:rescue/en-2");
    assert.equal(migratedEn2?.sourceTitle, "From your chat");
    assert.equal(migratedEn2?.topic.note, undefined);

    // Re-seed raw legacy state and run store.init() with recent server liked timestamp for pack:rescue/en-1
    map.set(STORAGE_KEY, JSON.stringify(legacy));
    const store = createChatBookStore({
      storage: backing,
      initialOnline: true,
      attachWindowEvents: false,
      now: () => t0,
      getCatalog: async () => ({
        cards: [en0, en1],
        marks: {
          liked: { "pack:rescue/en-1": new Date(t0 - 60_000).toISOString() },
          disliked: { "pack:rescue/en-0": new Date(t0 - 30_000).toISOString() },
          feedback: [
            {
              ref: "pack:rescue/en-1",
              kind: "like",
              at: new Date(t0 - 60_000).toISOString(),
              signature: "旧中文标题",
              opener: "大家平时最喜欢喝什么？",
            },
            legacy.feedback["pack:rescue/en-0"]!,
          ],
        },
        generatedAt: new Date(t0).toISOString(),
      }),
      syncFeedback: async (events) => ({
        ok: true,
        applied: events.length,
        marks: { liked: {}, disliked: {}, feedback: [] },
      }),
    });
    await store.init();

    const ctx = store.getAiContext();
    assert.deepEqual(ctx.dislikedOpeners, [en0.topic.opener]);
    // Server feedback had CJK opener for pack:rescue/en-1, so cooldown hydration falls back to English catalog opener!
    assert.deepEqual(ctx.cooldownOpeners, [en1.topic.opener]);
    assert.equal(
      [...ctx.recentOpeners, ...ctx.dislikedOpeners, ...ctx.cooldownOpeners].some(
        containsNonEnglishScript
      ),
      false
    );

    // Advance so deck holds 2+ English history cards, simulate an active non-English card in deck, and trigger patchAllCards()
    await store.goForward();
    await store.goForward();
    const beforePurge = store.getSnapshot().deck;
    assert.equal(beforePurge.cards.length, 3);
    const firstRef = beforePurge.cards[0]?.card?.ref;
    const secondRef = beforePurge.cards[1]?.card?.ref;
    // Replace active deck slot with an isolated non-English card and trigger patchAllCards via submitFeedback
    beforePurge.cards[2]!.card = makeCard(
      "ai:transient-cjk",
      "突然冒出来的中文问题？",
      "light",
      "ai-listen",
      "聊天"
    );
    store.submitFeedback(en1, "dislike");

    const afterPurge = store.getSnapshot().deck;
    assert.equal(afterPurge.cards.length, 3);
    assert.equal(afterPurge.cards[0]?.card?.ref, firstRef);
    assert.equal(afterPurge.cards[1]?.card?.ref, secondRef);
    assert.equal(
      containsNonEnglishScript(afterPurge.cards[afterPurge.at]?.card?.topic.opener ?? ""),
      false
    );
    store.destroy();

    // Cold-cache /api/pick fallback drops CJK card and sanitizes CJK sourceTitle / note when fallbackCatalog is empty (B-P2-2)
    const { backing: coldBacking } = createFakeBackingStorage();
    let pickCall = 0;
    const coldStore = createChatBookStore({
      storage: coldBacking,
      initialOnline: true,
      attachWindowEvents: false,
      fallbackCatalog: [],
      getCatalog: async () => {
        throw new Error("400 catalog disabled");
      },
      getPick: async () => {
        pickCall += 1;
        if (pickCall === 1) {
          return {
            card: makeCard("ai:cjk-pick", "为什么返回了中文？", "light", "ai-listen", "聊天"),
            pool: 1,
            wrapped: false,
            scope: {},
          };
        }
        const c = makeCard("pack:rescue/en-pick", "What always makes a long train ride better?", "light", "rescue", "火车聊天");
        c.topic.note = "中文备注";
        return { card: c, pool: 1, wrapped: false, scope: {} };
      },
    });
    await coldStore.init();
    assert.equal(coldStore.getSnapshot().deck.cards[0]?.card, null);
    await coldStore.drawNext();
    const picked = coldStore.getSnapshot().deck.cards[coldStore.getSnapshot().deck.at]?.card;
    assert.equal(picked?.ref, "pack:rescue/en-pick");
    assert.equal(picked?.sourceTitle, "From your chat");
    assert.equal(picked?.topic.note, undefined);
    coldStore.destroy();
  });
});

describe("poor-network resilience, bundled fallback, single-flight auto-reconnect & durable outbox", () => {
  const emptyMarks = () => ({ liked: {}, disliked: {}, feedback: [] });
  const delay = (ms: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, ms));

  function makeFakeEventTarget() {
    const listeners = new Map<string, Set<() => void>>();
    return {
      addEventListener(type: string, cb: () => void) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(cb);
      },
      removeEventListener(type: string, cb: () => void) {
        listeners.get(type)?.delete(cb);
      },
      dispatch(type: string) {
        for (const cb of [...(listeners.get(type) ?? [])]) cb();
      },
    };
  }

  it("keeps bundled fallback starter catalog 100% English with builtin refs and full depth coverage", () => {
    assert.ok(BUNDLED_FALLBACK_CATALOG.length >= 10);
    const refs = new Set<string>();
    const depths = new Set<string>();
    for (const card of BUNDLED_FALLBACK_CATALOG) {
      assert.equal(isBundledFallbackRef(card.ref), true);
      assert.equal(card.ref.startsWith(BUNDLED_REF_PREFIX), true);
      assert.equal(refs.has(card.ref), false, `duplicate ref: ${card.ref}`);
      refs.add(card.ref);
      assert.equal(isEnglishTopicCard(card), true, `non-English: ${card.ref}`);
      assert.equal(containsNonEnglishScript(card.topic.opener), false);
      assert.equal(containsNonEnglishScript(card.sourceTitle), false);
      if (card.topic.note) {
        assert.equal(containsNonEnglishScript(card.topic.note), false);
      }
      assert.ok(
        Array.isArray(card.topic.followups) && card.topic.followups.length >= 1
      );
      for (const f of card.topic.followups ?? []) {
        assert.equal(containsNonEnglishScript(f), false);
      }
      depths.add(card.topic.depth);
    }
    assert.equal(depths.has("light"), true);
    assert.equal(depths.has("medium"), true);
    assert.equal(depths.has("deep"), true);
  });

  it("deals an English builtin starter card + pre-staged peekCard synchronously in 0ms on offline cold start", () => {
    const { backing } = createFakeBackingStorage();
    const store = createChatBookStore({
      storage: backing,
      initialOnline: false,
      attachWindowEvents: false,
      getCatalog: async () => {
        throw new Error("should not fetch offline");
      },
    });
    const snap = store.getSnapshot();
    assert.equal(snap.waiting, false);
    assert.equal(snap.error, null);
    assert.equal(snap.online, false);
    assert.equal(snap.connectivity, "degraded");
    const card = snap.deck.cards[snap.deck.at]?.card ?? null;
    assert.ok(card !== null);
    assert.equal(isBundledFallbackRef(card.ref), true);
    assert.equal(isEnglishTopicCard(card), true);
    assert.ok(snap.peekCard !== null);
    assert.notEqual(snap.peekCard.ref, card.ref);
    store.destroy();
  });

  it("deals fallback after coldStartGraceMs on hanging network, skips builtin pendingSync, promotes peekCard deterministically, and merges live catalog without snapping", async () => {
    const { backing } = createFakeBackingStorage();
    let resolveCatalog!: (v: CatalogResponse) => void;
    const liveA = makeCard(
      "pack:live/a",
      "What small ritual makes mornings noticeably better?",
      "light",
      "live",
      "Everyday"
    );
    const liveB = makeCard(
      "pack:live/b",
      "What opinion did you quietly soften recently?",
      "medium",
      "live",
      "Everyday"
    );
    const synced: unknown[] = [];

    const store = createChatBookStore({
      storage: backing,
      initialOnline: true,
      attachWindowEvents: false,
      coldStartGraceMs: 35,
      reconnectBaseMs: 500,
      reconnectMaxMs: 2_000,
      reconnectJitter: 0,
      getCatalog: () =>
        new Promise((r) => {
          resolveCatalog = r;
        }),
      syncFeedback: async (events) => {
        synced.push(events);
        return { ok: true, applied: events.length, marks: emptyMarks() };
      },
    });

    const initPromise = store.init();
    assert.equal(store.getSnapshot().waiting, true);
    await delay(70);

    const fbSnap = store.getSnapshot();
    assert.equal(fbSnap.waiting, false);
    assert.equal(fbSnap.error, null);
    const starter1 = fbSnap.deck.cards[fbSnap.deck.at]?.card ?? null;
    assert.ok(starter1 !== null && isBundledFallbackRef(starter1.ref));
    const expectedPeekRef = fbSnap.peekCard?.ref ?? null;
    assert.ok(expectedPeekRef !== null);

    // Feedback on builtin:* updates local state & persona without adding to pendingSync.
    store.setFeedback(starter1, "like");
    await delay(10);
    assert.equal(store.getSnapshot().pendingSyncCount, 0);
    assert.equal(synced.length, 0);

    // Advancing promotes the exact pre-staged peekCard!
    await store.goForward();
    const starter2 =
      store.getSnapshot().deck.cards[store.getSnapshot().deck.at]?.card ?? null;
    assert.ok(starter2 !== null && isBundledFallbackRef(starter2.ref));
    assert.equal(starter2.ref, expectedPeekRef);

    store.setFeedback(starter2, "dislike");
    await delay(10);
    assert.equal(store.getSnapshot().pendingSyncCount, 0);
    assert.ok(store.getSnapshot().persona.summary !== null);

    const activeBefore = starter2.ref;
    resolveCatalog({
      cards: [liveA, liveB],
      marks: emptyMarks(),
      generatedAt: "2027-01-01T00:00:00Z",
    });
    await initPromise;
    await delay(15);

    const after = store.getSnapshot();
    assert.equal(
      after.deck.cards[after.deck.at]?.card?.ref ?? null,
      activeBefore,
      "hydrating /api/catalog must never snap the card the user is currently reading"
    );
    assert.equal(after.online, true);
    assert.equal(after.connectivity, "online");
    assert.equal(after.catalogSize, 2);
    // Builtin feedback survives mergeServerMarks!
    assert.equal(loadPersistedState(backing).feedback[starter1.ref]?.kind, "like");
    assert.equal(loadPersistedState(backing).feedback[starter2.ref]?.kind, "dislike");

    // Next draw pulls a real live pack:* card whose feedback DOES enqueue & sync!
    await store.goForward();
    const liveCard =
      store.getSnapshot().deck.cards[store.getSnapshot().deck.at]?.card ?? null;
    assert.ok(liveCard !== null && !isBundledFallbackRef(liveCard.ref));
    store.setFeedback(liveCard, "like");
    await delay(20);
    assert.equal(synced.length >= 1, true);
    store.destroy();
  });

  it("handles lie-fi failures with exponential backoff reconnect probes, coalesced wake triggers, keepalive hide-flush, poison-pill isolation, auth_paused, and reportNetworkDegraded()", async () => {
    const g = globalThis as unknown as {
      window?: unknown;
      document?: unknown;
    };
    const prevWin = g.window;
    const prevDoc = g.document;
    const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const fakeWin = makeFakeEventTarget();
    const fakeDoc = Object.assign(makeFakeEventTarget(), {
      hidden: false,
      visibilityState: "visible",
    });
    const fakeConn = makeFakeEventTarget();
    g.window = fakeWin;
    g.document = fakeDoc;
    Object.defineProperty(globalThis, "navigator", {
      value: { onLine: true, connection: fakeConn },
      configurable: true,
      writable: true,
    });

    const { backing } = createFakeBackingStorage();
    const c1 = makeCard(
      "pack:net/1",
      "What place feels different at night?",
      "light",
      "net",
      "Places"
    );
    const c2 = makeCard(
      "pack:net/2",
      "What song brings back a vivid memory?",
      "medium",
      "net",
      "Music"
    );
    const c3 = makeCard(
      "pack:net/3",
      "What small rule makes life easier?",
      "light",
      "net",
      "Rules"
    );
    let catalogCalls = 0;
    let catalogMode: "ok" | "timeout" | "captive" | "401" = "ok";
    let syncMode: "ok" | "503" | "401" | "poisonFirst" = "ok";
    const syncedRefs: string[] = [];
    const keepaliveFlags: boolean[] = [];

    const store = createChatBookStore({
      storage: backing,
      initialOnline: true,
      attachWindowEvents: true,
      reconnectBaseMs: 35,
      reconnectMaxMs: 120,
      reconnectJitter: 0,
      probeDebounceMs: 15,
      getCatalog: async () => {
        catalogCalls += 1;
        if (catalogMode === "timeout") {
          throw new NetworkTimeoutError(8_000, "/api/catalog");
        }
        if (catalogMode === "captive") {
          throw new PoorNetworkError("Captive HTML login", {
            reason: "captive-portal",
            status: 200,
            url: "/api/catalog",
          });
        }
        if (catalogMode === "401") {
          throw new ApiHttpError("IAP session expired", 401, "/api/catalog");
        }
        return {
          cards: [c1, c2, c3],
          marks: emptyMarks(),
          generatedAt: "2027-01-01T00:00:00Z",
        };
      },
      syncFeedback: async (events, options) => {
        const isKa =
          Boolean(options && "keepalive" in options && options.keepalive);
        keepaliveFlags.push(isKa);
        if (syncMode === "503") {
          throw new PoorNetworkError("503 Service Unavailable", {
            reason: "http-transient",
            status: 503,
            url: "/api/feedback/sync",
          });
        }
        if (syncMode === "401") {
          throw new ApiHttpError("IAP session expired", 401, "/api/feedback/sync");
        }
        if (syncMode === "poisonFirst" && events.some((e) => e.ref === "pack:bad/poison")) {
          throw new ApiHttpError("422 Invalid ref", 422, "/api/feedback/sync");
        }
        for (const e of events) syncedRefs.push(e.ref);
        return { ok: true, applied: events.length, marks: emptyMarks() };
      },
    });

    try {
      await store.init();
      const first = store.getSnapshot().deck.cards[0]?.card ?? null;
      assert.ok(first !== null);

      // 1) Lie-fi sync failure while navigator.onLine === true flips online=false & probes on exponential backoff.
      syncMode = "503";
      catalogMode = "captive";
      store.setFeedback(first, "like");
      await delay(20);
      assert.equal(store.getSnapshot().online, false);
      assert.equal(store.getSnapshot().connectivity, "degraded");
      assert.equal(store.getSnapshot().error, null);
      assert.equal(store.getSnapshot().pendingSyncCount, 1);

      const beforeBackoff = catalogCalls;
      await delay(110);
      assert.ok(catalogCalls > beforeBackoff);
      assert.equal(store.getSnapshot().online, false);

      // 2) Coalesced wake signals (visibilitychange + pageshow + online firing together) run 1 single-flight probe & flush pendingSync.
      catalogMode = "ok";
      syncMode = "ok";
      const beforeWake = catalogCalls;
      fakeDoc.hidden = false;
      fakeDoc.dispatch("visibilitychange");
      fakeWin.dispatch("pageshow");
      await delay(50);
      assert.equal(catalogCalls - beforeWake, 1);
      assert.equal(store.getSnapshot().online, true);
      assert.equal(store.getSnapshot().connectivity, "online");
      assert.equal(store.getSnapshot().pendingSyncCount, 0);
      assert.ok(syncedRefs.includes(first.ref));

      // 3) Ambient reportNetworkDegraded() unifies connectivity and recovers on navigator.connection change.
      catalogMode = "timeout";
      store.reportNetworkDegraded();
      assert.equal(store.getSnapshot().online, false);
      catalogMode = "ok";
      fakeConn.dispatch("change");
      await delay(50);
      assert.equal(store.getSnapshot().online, true);

      // 4) 401 on sync enters auth_paused without dropping pendingSync or spinning retry timers.
      await store.goForward();
      const second =
        store.getSnapshot().deck.cards[store.getSnapshot().deck.at]?.card ??
        null;
      assert.ok(second !== null);
      syncMode = "401";
      store.setFeedback(second, "like");
      await delay(25);
      assert.equal(store.getSnapshot().connectivity, "auth_paused");
      assert.equal(store.getSnapshot().online, false);
      assert.equal(store.getSnapshot().pendingSyncCount, 1);
      const callsWhileAuthPaused = catalogCalls;
      await delay(90);
      assert.equal(catalogCalls, callsWhileAuthPaused);

      // Wake signal after re-auth restores online & flushes preserved outbox!
      syncMode = "ok";
      fakeWin.dispatch("pageshow");
      await delay(50);
      assert.equal(store.getSnapshot().connectivity, "online");
      assert.equal(store.getSnapshot().pendingSyncCount, 0);

      // 5) Poison-pill 422 item in pendingSync is isolated & dropped without blocking subsequent valid swipes.
      const savedPoison = loadPersistedState(backing);
      savedPoison.pendingSync.push(
        {
          clientEventId: "ev-poison",
          ref: "pack:bad/poison",
          kind: "like",
          at: "2027-01-01T00:01:00.000Z",
          enqueuedAt: 1,
        },
        {
          clientEventId: "ev-valid-3",
          ref: c3.ref,
          kind: "like",
          at: "2027-01-01T00:01:01.000Z",
          enqueuedAt: 2,
        }
      );
      savePersistedState(backing, savedPoison);

      const storePoison = createChatBookStore({
        storage: backing,
        initialOnline: true,
        attachWindowEvents: true,
        getCatalog: async () => ({
          cards: [c1, c2, c3],
          marks: emptyMarks(),
          generatedAt: "2027-01-01T00:00:00Z",
        }),
        syncFeedback: async (events, options) => {
          const isKa =
            Boolean(options && "keepalive" in options && options.keepalive);
          keepaliveFlags.push(isKa);
          if (events.some((e) => e.ref === "pack:bad/poison")) {
            throw new ApiHttpError("422 Invalid ref", 422, "/api/feedback/sync");
          }
          for (const e of events) syncedRefs.push(e.ref);
          return { ok: true, applied: events.length, marks: emptyMarks() };
        },
      });
      syncMode = "poisonFirst";
      await storePoison.init();
      await delay(30);
      assert.equal(storePoison.getSnapshot().pendingSyncCount, 0);
      assert.ok(syncedRefs.includes(c3.ref));

      // 6) Keepalive hide-flush on visibilitychange(hidden) + pagehide sends deduped keepalive:true POST.
      storePoison.setOnline(false);
      storePoison.setFeedback(c1, "dislike");
      assert.equal(storePoison.getSnapshot().pendingSyncCount, 1);
      // Put store online without auto-draining by seeding pendingSync directly while online:
      const rawBeforeHide = loadPersistedState(backing);
      assert.equal(rawBeforeHide.pendingSync.length, 1);
      const storeHide = createChatBookStore({
        storage: backing,
        initialOnline: true,
        attachWindowEvents: true,
        getCatalog: () => new Promise(() => {}), // keep init pending while user locks phone
        syncFeedback: async (events, options) => {
          const isKa =
            Boolean(options && "keepalive" in options && options.keepalive);
          keepaliveFlags.push(isKa);
          for (const e of events) syncedRefs.push(e.ref);
          return { ok: true, applied: events.length, marks: emptyMarks() };
        },
      });
      void storeHide.init();
      keepaliveFlags.length = 0;
      fakeDoc.hidden = true;
      fakeDoc.dispatch("visibilitychange");
      fakeWin.dispatch("pagehide");
      await delay(25);
      assert.deepEqual(keepaliveFlags, [true]);
      assert.equal(storeHide.getSnapshot().pendingSyncCount, 0);

      storePoison.destroy();
      storeHide.destroy();
    } finally {
      store.destroy();
      if (prevWin === undefined) delete g.window;
      else g.window = prevWin;
      if (prevDoc === undefined) delete g.document;
      else g.document = prevDoc;
      if (prevNavDesc) {
        Object.defineProperty(globalThis, "navigator", prevNavDesc);
      } else {
        Reflect.deleteProperty(globalThis, "navigator");
      }
    }
  });

  it("sw.js (chat-book-shell-v3): evicts v2, preserves bare fetch(req) on navigate, serves 1.2s fast-timeout cached shell + background waitUntil revalidation, and blocks captive-portal cache poisoning", async () => {
    const swPath = fileURLToPath(new URL("../../public/sw.js", import.meta.url));
    const swCode = readFileSync(swPath, "utf8");

    const storeMap = new Map<string, Map<string, Response>>();
    storeMap.set("chat-book-shell-v2", new Map([["/", new Response("old-v2")]]));

    const normalizeKey = (k: unknown): string => {
      if (typeof k === "string") {
        return k.startsWith("http") ? new URL(k).pathname : k;
      }
      const req = k as { url: string };
      return new URL(req.url).pathname;
    };

    const cachesMock = {
      async open(name: string) {
        let bucket = storeMap.get(name);
        if (!bucket) {
          bucket = new Map();
          storeMap.set(name, bucket);
        }
        return {
          async match(key: unknown) {
            const found = bucket.get(normalizeKey(key));
            return found ? found.clone() : undefined;
          },
          async put(key: unknown, res: Response) {
            bucket.set(normalizeKey(key), res.clone());
          },
        };
      },
      async keys() {
        return [...storeMap.keys()];
      },
      async delete(name: string) {
        return storeMap.delete(name);
      },
    };

    const makeAuthenticHtml = (versionTag: string) => {
      const res = new Response(
        `<!doctype html><title>Chat Book</title><div id="app">${versionTag}</div><script src="/assets/index-1.js"></script>`,
        {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }
      );
      Object.defineProperty(res, "type", { value: "basic" });
      return res;
    };

    let fetchHandler: (
      input: unknown,
      init?: RequestInit
    ) => Promise<Response> = async (input) => {
      const u = typeof input === "string" ? input : (input as { url: string }).url;
      if (u.includes("/assets/")) {
        const asset = new Response("console.log(1);", {
          status: 200,
          headers: { "content-type": "application/javascript" },
        });
        Object.defineProperty(asset, "type", { value: "basic" });
        return asset;
      }
      return makeAuthenticHtml("v1-precache");
    };

    //Fake timer scheduler so 1200ms SW navigation timeout tests run in <5ms!
    let nowMs = 0;
    let timerIdSeq = 1;
    const timers = new Map<number, { due: number; fn: () => void }>();
    const setTimerSw = (fn: () => void, ms = 0): number => {
      const id = timerIdSeq++;
      timers.set(id, { due: nowMs + Math.max(0, ms), fn });
      return id;
    };
    const clearTimerSw = (id: number): void => {
      timers.delete(id);
    };
    const advanceTimers = async (deltaMs: number): Promise<void> => {
      nowMs += deltaMs;
      const ready = [...timers.entries()]
        .filter(([, entry]) => entry.due <= nowMs)
        .sort((a, b) => a[1].due - b[1].due);
      for (const [id, entry] of ready) {
        if (!timers.has(id)) continue;
        timers.delete(id);
        entry.fn();
        await Promise.resolve();
      }
    };

    const listeners = new Map<string, Array<(ev: unknown) => void>>();
    const selfObj = {
      location: { origin: "https://chat.example.test" },
      skipWaiting: () => Promise.resolve(),
      clients: { claim: () => Promise.resolve() },
      addEventListener(type: string, fn: (ev: unknown) => void) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
    };

    const strictFetch = async (input: unknown, init?: RequestInit): Promise<Response> => {
      // Enforce WHATWG Fetch rule: passing non-undefined RequestInit with a `mode: "navigate"` Request throws TypeError!
      if (
        typeof input === "object" &&
        input !== null &&
        (input as { mode?: string }).mode === "navigate" &&
        init !== undefined
      ) {
        throw new TypeError(
          "Cannot construct a Request with a Request object that has mode 'navigate' and a non-empty RequestInit."
        );
      }
      return fetchHandler(input, init);
    };

    const ctx = vm.createContext({
      self: selfObj,
      caches: cachesMock,
      fetch: strictFetch,
      URL,
      Response,
      AbortController,
      setTimeout: setTimerSw,
      clearTimeout: clearTimerSw,
    });
    vm.runInContext(swCode, ctx);

    // 1) Install precaches `/` and `/assets/index-1.js`; activate evicts `chat-book-shell-v2`.
    const installWaits: Promise<unknown>[] = [];
    for (const fn of listeners.get("install") ?? []) {
      fn({ waitUntil: (p: Promise<unknown>) => installWaits.push(p) });
    }
    await Promise.all(installWaits);

    const activateWaits: Promise<unknown>[] = [];
    for (const fn of listeners.get("activate") ?? []) {
      fn({ waitUntil: (p: Promise<unknown>) => activateWaits.push(p) });
    }
    await Promise.all(activateWaits);

    assert.equal(storeMap.has("chat-book-shell-v2"), false);
    assert.equal(storeMap.has("chat-book-shell-v3"), true);

    const dispatchSwFetch = (
      url: string,
      mode = "cors"
    ): { responded: Promise<Response> | null; waits: Promise<unknown>[] } => {
      let responded: Promise<Response> | null = null;
      const waits: Promise<unknown>[] = [];
      const event = {
        request: { method: "GET", url, mode },
        respondWith(p: Promise<Response>) {
          responded = p;
        },
        waitUntil(p: Promise<unknown>) {
          waits.push(p);
        },
      };
      for (const fn of listeners.get("fetch") ?? []) fn(event);
      return { responded, waits };
    };

    // 2) `/api/*`, `/sw.js`, `/__gcp_iap/*`, and `?gcp-iap-mode=*` bypass SW completely.
    for (const bypass of [
      "https://chat.example.test/api/catalog",
      "https://chat.example.test/sw.js",
      "https://chat.example.test/__gcp_iap/session_refresher",
      "https://chat.example.test/?gcp-iap-mode=AUTHENTICATE",
    ]) {
      assert.equal(dispatchSwFetch(bypass, "navigate").responded, null);
    }

    // 3) Slow navigation (>1200ms) returns cached v1 immediately at 1200ms while waitUntil refreshes cache to v2!
    let resolveSlowNav!: (res: Response) => void;
    fetchHandler = () =>
      new Promise<Response>((r) => {
        resolveSlowNav = r;
      });
    const slowNav = dispatchSwFetch("https://chat.example.test/", "navigate");
    assert.ok(slowNav.responded);
    await delay(5);
    await advanceTimers(1_250);
    const fastFallbackRes = await slowNav.responded!;
    assert.match(await fastFallbackRes.text(), /v1-precache/);

    // Now the slow in-flight network navigation finishes with updated v2 HTML in background waitUntil!
    resolveSlowNav(makeAuthenticHtml("v2-revalidated"));
    await Promise.all(slowNav.waits);
    const refreshed = await (await cachesMock.open("chat-book-shell-v3")).match("/");
    assert.ok(refreshed);
    assert.match(await refreshed.text(), /v2-revalidated/);

    // 4) Captive-portal `200 text/html` neither overwrites cached `/` nor replaces cached `/` response!
    fetchHandler = async () => {
      const portal = new Response("<html><body>Hotel Captive Portal Login</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
      Object.defineProperty(portal, "type", { value: "basic" });
      return portal;
    };
    const portalNav = dispatchSwFetch("https://chat.example.test/", "navigate");
    const portalOut = await portalNav.responded!;
    assert.match(await portalOut.text(), /v2-revalidated/);
    const stillClean = await (await cachesMock.open("chat-book-shell-v3")).match("/");
    assert.match(await stillClean!.text(), /v2-revalidated/);

    // 5) Fast IAP `opaqueredirect` passes through immediately without overwriting cache.
    fetchHandler = async () => {
      const iapRedirect = new Response(null, { status: 200 });
      Object.defineProperty(iapRedirect, "type", { value: "opaqueredirect" });
      return iapRedirect;
    };
    const iapNav = dispatchSwFetch("https://chat.example.test/", "navigate");
    const iapOut = await iapNav.responded!;
    assert.equal(iapOut.type, "opaqueredirect");

    // 6) First-visit captive portal with empty cache does NOT poison CACHE_NAME; offline first-visit returns 503 (C-P2-2).
    storeMap.get("chat-book-shell-v3")?.clear();
    const v3Cache = await cachesMock.open("chat-book-shell-v3");
    fetchHandler = async () => {
      const portal = new Response("<html><body>Hotel Login</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
      Object.defineProperty(portal, "type", { value: "basic" });
      return portal;
    };
    const firstVisitPortal = dispatchSwFetch("https://chat.example.test/", "navigate");
    await firstVisitPortal.responded!;
    assert.equal(await v3Cache.match("/"), undefined);

    fetchHandler = async () => {
      throw new TypeError("offline");
    };
    const firstVisitOffline = dispatchSwFetch("https://chat.example.test/", "navigate");
    assert.equal((await firstVisitOffline.responded!).status, 503);

    // 7) /assets/index-1.js returning 200 text/html captive portal is rejected by MIME check and NOT cached (A-P1-2).
    fetchHandler = async () => {
      const spoofedJs = new Response("<html><body>Captive Login</body></html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
      Object.defineProperty(spoofedJs, "type", { value: "basic" });
      return spoofedJs;
    };
    const badAsset = dispatchSwFetch("https://chat.example.test/assets/index-1.js", "cors");
    await badAsset.responded!;
    assert.equal(await v3Cache.match("/assets/index-1.js"), undefined);

    // 8) Background `/` revalidation precaches new `/assets/index-2.js` before committing `"/"`, and aborts `"/"` commit if bundle fails/returns HTML (A-P1-3).
    const makeHtmlWithBundle = (tag: string, bundlePath: string) => {
      const res = new Response(
        `<!doctype html><title>Chat Book</title><div id="app">${tag}</div><script type="module" src="${bundlePath}"></script>`,
        { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }
      );
      Object.defineProperty(res, "type", { value: "basic" });
      return res;
    };
    const resolvePathname = (input: unknown): string => {
      const raw = typeof input === "string" ? input : (input as { url: string }).url;
      return raw.startsWith("http") ? new URL(raw).pathname : raw;
    };

    fetchHandler = async (input) => {
      if (resolvePathname(input) === "/assets/index-2.js") {
        const html = new Response("<html>captive</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
        Object.defineProperty(html, "type", { value: "basic" });
        return html;
      }
      return makeHtmlWithBundle("should-not-commit", "/assets/index-2.js");
    };
    const badReval = dispatchSwFetch("https://chat.example.test/", "navigate");
    await badReval.responded!;
    await Promise.all(badReval.waits);
    assert.equal(await v3Cache.match("/"), undefined);
    assert.equal(await v3Cache.match("/assets/index-2.js"), undefined);

    fetchHandler = async (input) => {
      if (resolvePathname(input) === "/assets/index-2.js") {
        const js = new Response("console.log('v2');", {
          status: 200,
          headers: { "content-type": "text/javascript; charset=utf-8" },
        });
        Object.defineProperty(js, "type", { value: "basic" });
        return js;
      }
      return makeHtmlWithBundle("committed-v2", "/assets/index-2.js");
    };
    const goodReval = dispatchSwFetch("https://chat.example.test/", "navigate");
    await goodReval.responded!;
    await Promise.all(goodReval.waits);
    assert.ok(await v3Cache.match("/assets/index-2.js"));
    const cachedHtml = await v3Cache.match("/");
    assert.ok(cachedHtml);
    assert.match(await cachedHtml.text(), /committed-v2/);
  });

  it("Round 1 store regressions: 250ms cold-start grace (A-P1-4), ai:* sessionSeen + currentRef no-self-repeat (A-P1-5), online wake probe (A-P1-6), standalone keepalive hide-flush (A-P1-7/A-P2-6), reportAuthPaused (A-P1-8), English persona filter (B-P2-4), and Full-Jitter floor (C-P2-2)", async () => {
    // A-P1-4: DEFAULT_COLD_START_GRACE_MS === 250 deals builtin:* at 250ms while /api/catalog hangs.
    assert.equal(DEFAULT_COLD_START_GRACE_MS, 250);
    const graceTimers: Array<{ id: number; fn: () => void; ms: number }> = [];
    let graceSeq = 1;
    const { backing: coldBacking } = createFakeBackingStorage();
    const graceStore = createChatBookStore({
      storage: coldBacking,
      initialOnline: true,
      attachWindowEvents: false,
      getCatalog: () => new Promise(() => {}),
      setTimer: (fn, ms) => {
        const id = graceSeq++;
        graceTimers.push({ id, fn, ms });
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (id) => {
        const idx = graceTimers.findIndex((t) => t.id === (id as unknown as number));
        if (idx >= 0) graceTimers.splice(idx, 1);
      },
    });
    void graceStore.init();
    assert.equal(graceStore.getSnapshot().waiting, true);
    const graceTimer = graceTimers.find((t) => t.ms === DEFAULT_COLD_START_GRACE_MS);
    assert.ok(graceTimer, "expected 250ms cold-start grace timer");
    graceTimer.fn();
    const graceSnap = graceStore.getSnapshot();
    assert.equal(graceSnap.waiting, false);
    const graceCard = graceSnap.deck.cards[graceSnap.deck.at]?.card ?? null;
    assert.ok(graceCard && isBundledFallbackRef(graceCard.ref));
    graceStore.destroy();

    // A-P1-5 / C-P1-2: ingestAmbientSuggestions adds active ai:p1 to sessionSeen and never self-repeats on peekCard or goForward.
    const { backing: aiBacking } = createFakeBackingStorage();
    let rngIdx = 0;
    const rngVals = [0.05, 0.25, 0.5, 0.75, 0.92, 0.12, 0.63, 0.88];
    const aiStore = createChatBookStore({
      storage: aiBacking,
      initialOnline: true,
      attachWindowEvents: false,
      random: () => rngVals[rngIdx++ % rngVals.length]!,
      getCatalog: async () => ({
        cards: [
          makeCard("pack:rescue/1", "Pack opener one?", "light"),
          makeCard("pack:rescue/2", "Pack opener two?", "light"),
        ],
        marks: emptyMarks(),
        generatedAt: "2027-01-01T00:00:00Z",
      }),
    });
    await aiStore.init();
    const ingested = aiStore.ingestAmbientSuggestions({
      heard: "Weekend",
      language: "en",
      quiet: false,
      model: "gemini-3.5-flash-lite",
      cards: [makeCard("ai:p1", "AI tailored suggestion?", "light", "ai-listen", "Weekend")],
    });
    assert.equal(ingested.advanced, true);
    assert.equal(
      aiStore.getSnapshot().deck.cards[aiStore.getSnapshot().deck.at]?.card?.ref,
      "ai:p1"
    );
    for (let i = 0; i < 40; i += 1) {
      const snapBefore = aiStore.getSnapshot();
      const activeRef = snapBefore.deck.cards[snapBefore.deck.at]?.card?.ref;
      assert.ok(activeRef);
      assert.notEqual(snapBefore.peekCard?.ref, activeRef, `peekCard self-repeated ${activeRef}`);
      await aiStore.goForward();
      const snapAfter = aiStore.getSnapshot();
      const nextRef = snapAfter.deck.cards[snapAfter.deck.at]?.card?.ref;
      assert.notEqual(nextRef, activeRef, `goForward self-repeated ${activeRef} on draw ${i}`);
    }
    aiStore.destroy();

    // A-P1-6, A-P1-7, A-P2-6 & A-P1-8: window 'online' probes /api/catalog before online=true;
    // standalone keepalive hide-flush bypasses stuck non-keepalive flush even while degraded; reportAuthPaused enters auth_paused.
    const g = globalThis as unknown as { window?: unknown; document?: unknown };
    const prevWin = g.window;
    const prevDoc = g.document;
    const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const fakeWin = makeFakeEventTarget();
    const fakeDoc = Object.assign(makeFakeEventTarget(), { hidden: false, visibilityState: "visible" });
    g.window = fakeWin;
    g.document = fakeDoc;
    Object.defineProperty(globalThis, "navigator", {
      value: { onLine: true },
      configurable: true,
      writable: true,
    });

    try {
      const { backing: netBacking } = createFakeBackingStorage();
      let probeShouldFail = true;
      let catalogProbes = 0;
      const syncCalls: Array<{ keepalive: boolean; refs: string[] }> = [];
      let releaseStuckSync!: () => void;

      const netStore = createChatBookStore({
        storage: netBacking,
        initialOnline: true,
        attachWindowEvents: true,
        probeDebounceMs: 10,
        reconnectBaseMs: 5_000,
        reconnectJitter: 0,
        getCatalog: async () => {
          catalogProbes += 1;
          if (catalogProbes > 1 && probeShouldFail) {
            throw new PoorNetworkError("Captive Wi-Fi", {
              reason: "captive-portal",
              status: 200,
              url: "/api/catalog",
            });
          }
          return {
            cards: [
              makeCard("pack:net/a", "First topic?", "light"),
              makeCard("pack:net/b", "Second topic?", "medium"),
            ],
            marks: emptyMarks(),
            generatedAt: "2027-01-01T00:00:00Z",
          };
        },
        syncFeedback: async (events, options) => {
          const isKa = Boolean(options && "keepalive" in options && options.keepalive);
          syncCalls.push({ keepalive: isKa, refs: events.map((e) => e.ref) });
          if (!isKa) {
            await new Promise<void>((r) => {
              releaseStuckSync = r;
            });
          }
          return { ok: true, applied: events.length, marks: emptyMarks() };
        },
      });
      await netStore.init();
      assert.equal(catalogProbes, 1);

      // Start a slow/stuck non-keepalive sync, then degrade connectivity & lock phone -> standalone keepalive fires immediately!
      const firstCard = netStore.getSnapshot().deck.cards[0]!.card!;
      netStore.setFeedback(firstCard, "like");
      await delay(5);
      assert.equal(syncCalls.length, 1);
      assert.equal(syncCalls[0]?.keepalive, false);

      netStore.reportNetworkDegraded();
      assert.equal(netStore.getSnapshot().connectivity, "degraded");
      fakeDoc.hidden = true;
      fakeDoc.dispatch("visibilitychange");
      await delay(15);
      assert.equal(syncCalls.length, 2);
      assert.equal(syncCalls[1]?.keepalive, true);
      assert.equal(netStore.getSnapshot().pendingSyncCount, 0);
      releaseStuckSync?.();
      await delay(5);

      // Browser 'offline' then 'online' behind captive portal keeps online === false until /api/catalog succeeds (A-P1-6)!
      fakeDoc.hidden = false;
      fakeWin.dispatch("offline");
      assert.equal(netStore.getSnapshot().online, false);
      probeShouldFail = true;
      fakeWin.dispatch("online");
      fakeDoc.dispatch("visibilitychange");
      fakeWin.dispatch("pageshow");
      assert.equal(netStore.getSnapshot().online, false);
      await delay(25);
      // Coalesced into 1 probe, and stayed degraded because captive portal failed!
      assert.equal(catalogProbes, 2);
      assert.equal(netStore.getSnapshot().online, false);
      assert.equal(netStore.getSnapshot().connectivity, "degraded");

      probeShouldFail = false;
      fakeWin.dispatch("online");
      await delay(25);
      assert.equal(catalogProbes, 3);
      assert.equal(netStore.getSnapshot().online, true);
      assert.equal(netStore.getSnapshot().connectivity, "online");

      // A-P1-8: reportAuthPaused transitions immediately to auth_paused with online=false.
      netStore.reportAuthPaused();
      assert.equal(netStore.getSnapshot().connectivity, "auth_paused");
      assert.equal(netStore.getSnapshot().online, false);
      netStore.destroy();
    } finally {
      if (prevWin === undefined) delete g.window;
      else g.window = prevWin;
      if (prevDoc === undefined) delete g.document;
      else g.document = prevDoc;
      if (prevNavDesc) Object.defineProperty(globalThis, "navigator", prevNavDesc);
      else Reflect.deleteProperty(globalThis, "navigator");
    }

    // B-P2-4: getAiContext strips legacy non-English/CJK sourceTitle & tags from userPersona.
    const { backing: cjkPersonaBacking } = createFakeBackingStorage();
    const cjkSeed = createEmptyPersistedState("2027-01-01T00:00:00.000Z");
    cjkSeed.catalog = [makeCard("pack:en/1", "What small win made your week?", "light", "hypo", "Hypotheticals")];
    cjkSeed.feedbackHistory = [
      {
        ref: "pack:legacy/zh-theme",
        kind: "like",
        at: "2027-01-01T00:00:00.000Z",
        signature: "legacy 1",
        opener: "If you could teleport anywhere tonight?",
        sourceId: "legacy-pack",
        sourceTitle: "旅行话题",
        depth: "light",
        tags: ["温暖", "Playful"],
      },
      {
        ref: "pack:en/1",
        kind: "like",
        at: "2027-01-01T00:01:00.000Z",
        signature: "what small win made your week",
        opener: "What small win made your week?",
        sourceId: "hypo",
        sourceTitle: "Hypotheticals",
        depth: "light",
        tags: ["Playful"],
      },
      {
        ref: "pack:legacy/zh-avoid",
        kind: "dislike",
        at: "2027-01-01T00:02:00.000Z",
        signature: "legacy 2",
        opener: "Standard work status question?",
        sourceId: "legacy-avoid",
        sourceTitle: "职场政治",
        depth: "medium",
        tags: ["无聊"],
      },
    ];
    savePersistedState(cjkPersonaBacking, cjkSeed);
    const personaStore = createChatBookStore({
      storage: cjkPersonaBacking,
      initialOnline: false,
      attachWindowEvents: false,
    });
    const aiCtx = personaStore.getAiContext();
    assert.ok(aiCtx.userPersona);
    assert.equal(containsNonEnglishScript(aiCtx.userPersona?.summary ?? ""), false);
    assert.deepEqual(aiCtx.userPersona?.preferredThemes, ["Hypotheticals"]);
    assert.equal(aiCtx.userPersona?.avoidedThemes, undefined);
    assert.equal(
      (aiCtx.userPersona?.styleTags ?? []).some(containsNonEnglishScript),
      false
    );
    assert.equal(
      (aiCtx.userPersona?.avoidedStyles ?? []).some(containsNonEnglishScript),
      false
    );
    personaStore.destroy();

    // C-P2-2: reconnectJitter=1 enforces [min(200, 0.2*cap), cap] floor and Retry-After + [0..999ms] jitter.
    const scheduledDelays: number[] = [];
    const rngSeq = [0, 0.999999, 0.5];
    let rPos = 0;
    const { backing: jitterBacking } = createFakeBackingStorage();
    const jitterStore = createChatBookStore({
      storage: jitterBacking,
      initialOnline: true,
      attachWindowEvents: false,
      reconnectBaseMs: 3_000,
      reconnectMaxMs: 60_000,
      reconnectJitter: 1,
      random: () => rngSeq[rPos++ % rngSeq.length]!,
      setTimer: (_fn, ms) => {
        scheduledDelays.push(ms);
        return scheduledDelays.length as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: () => {},
    });
    jitterStore.reportNetworkDegraded();
    assert.equal(scheduledDelays[0], 200); // random() === 0 hits exact 200ms safety floor (never 0ms!)
    jitterStore.setOnline(true);
    jitterStore.reportNetworkDegraded();
    assert.equal(scheduledDelays[1], 3_000); // random() -> upper bound capDelay = 3_000ms
    jitterStore.setOnline(true);
    jitterStore.reportNetworkDegraded(5_000);
    assert.equal(scheduledDelays[2], 5_500); // Retry-After 5000ms + floor(0.5 * 1000) = 5500ms
    jitterStore.destroy();
  });
});
