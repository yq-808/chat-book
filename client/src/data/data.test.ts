import assert from "node:assert/strict";
import { describe, it } from "node:test";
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
  createEmptyPersistedState,
  createStateStorage,
  loadPersistedState,
  savePersistedState,
  STORAGE_KEY,
} from "./storage";
import { createChatBookStore } from "./store";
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
  it("persists and reloads full v2 state cleanly", () => {
    const { backing } = createFakeBackingStorage();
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
    assert.equal(loaded.lastTone, "fun");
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

    // Warm-start transient 503 while browser is online keeps online=true (never wedges offline!) and keeps cached deck (A-P1-2)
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
    assert.equal(storeOutage.getSnapshot().online, true);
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
