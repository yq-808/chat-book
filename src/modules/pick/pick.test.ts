/**
 * The draw.
 *
 * Tested against fake modules rather than the real ones, and against a seeded
 * RNG rather than `Math.random`, so every case here is about the ALGORITHM: what
 * gets into the pool, what gets weighted, and what happens when the pool runs
 * out. No store, no fixtures, no network.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModuleDef } from "../../core/modules.js";
import type { TopicCard } from "../../types.js";
import { COOLDOWN_DAYS, draw, mulberry32, weightOf } from "./pick.js";

const NOW = Date.parse("2026-08-27T12:00:00Z");

/** A card, with only the fields the draw actually looks at. */
function card(ref: string, over: Partial<TopicCard> = {}): TopicCard {
  const [sourceId, topicId] = ref.slice("pack:".length).split("/");
  return {
    ref,
    topic: { id: topicId, opener: `opener ${topicId}`, depth: "medium" },
    sourceId,
    sourceTitle: sourceId,
    starred: false,
    ...over,
  };
}

/** A module that contributes exactly what it is handed. */
const fake = (id: string, cards: TopicCard[]): ModuleDef => ({
  id,
  title: id,
  topics: async () => ({ cards }),
});

const daysAgo = (n: number): string =>
  new Date(NOW - n * 86_400_000).toISOString().slice(0, 10);

test("draws from every module's contribution", async () => {
  const view = await draw(
    [fake("a", [card("pack:one/x")]), fake("b", [card("pack:two/y")])],
    {},
    { seed: 1, now: NOW }
  );
  assert.equal(view.pool, 2);
  assert.ok(view.card);
});

test("a module with no topics() is simply not asked", async () => {
  const view = await draw(
    [{ id: "silent", title: "Silent" }, fake("a", [card("pack:one/x")])],
    {},
    { seed: 1, now: NOW }
  );
  assert.equal(view.pool, 1);
});

test("excluded refs are not dealt again", async () => {
  const view = await draw(
    [fake("a", [card("pack:one/x"), card("pack:one/y")])],
    {},
    { seed: 1, now: NOW, exclude: ["pack:one/x"] }
  );
  assert.equal(view.card?.ref, "pack:one/y");
  assert.equal(view.wrapped, false);
});

test("an exhausted deck reshuffles rather than dealing nothing", async () => {
  // The failure this prevents is the app going blank at the exact moment its
  // whole purpose is not to.
  const view = await draw(
    [fake("a", [card("pack:one/x")])],
    {},
    { seed: 1, now: NOW, exclude: ["pack:one/x"] }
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
    { seed: 1, now: NOW, depth: "deep" }
  );
  assert.equal(view.pool, 1);
  assert.equal(view.card?.ref, "pack:one/deep");
});

test("tone groups depths, and the two tones between them are the whole shelf", async () => {
  // The page offers two buttons over three grades, so the property that matters
  // is not which cards `fun` returns but that nothing falls between them: a
  // topic reachable under neither tone is a topic the phone can never deal.
  const cards = [
    card("pack:one/light", { topic: { id: "light", opener: "l", depth: "light" } }),
    card("pack:one/medium", { topic: { id: "medium", opener: "m", depth: "medium" } }),
    card("pack:one/deep", { topic: { id: "deep", opener: "d", depth: "deep" } }),
  ];
  const module = fake("a", cards);

  const fun = await draw([module], {}, { seed: 1, now: NOW, tone: "fun" });
  const real = await draw([module], {}, { seed: 1, now: NOW, tone: "real" });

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
    { seed: 1, now: NOW, tone: "real", depth: "deep" }
  );
  assert.equal(view.pool, 1);
  assert.equal(view.card?.ref, "pack:one/deep");
});

test("an empty notebook deals null rather than throwing", async () => {
  const view = await draw([fake("a", [])], {}, { seed: 1, now: NOW });
  assert.equal(view.card, null);
  assert.equal(view.pool, 0);
  // Not a reshuffle: there was nothing to shuffle. A wrap means "you have seen
  // everything", which is a different thing to say than "there is nothing".
  assert.equal(view.wrapped, false);
});

test("weights rank starred above plain, and rest the used", () => {
  const plain = weightOf(card("pack:one/a"), NOW);
  const starred = weightOf(card("pack:one/b", { starred: true }), NOW);
  const rested = weightOf(card("pack:one/e", { usedAt: daysAgo(3) }), NOW);

  assert.equal(plain, 1);
  assert.equal(starred, 3);
  // Rested, not excluded — a small notebook must still deal something.
  assert.ok(rested > 0 && rested < plain);
});

test("a topic comes back once the cooldown has passed", () => {
  const inside = weightOf(card("pack:one/a", { usedAt: daysAgo(COOLDOWN_DAYS - 1) }), NOW);
  const outside = weightOf(card("pack:one/a", { usedAt: daysAgo(COOLDOWN_DAYS + 1) }), NOW);
  assert.ok(inside < 1);
  assert.equal(outside, 1);
});

test("the weighting actually biases the draw, not just the numbers", async () => {
  // Three thousand draws over one starred card and one plain one. The starred
  // card is weighted 3:1, so anything near 50/50 means the weights are computed
  // and then ignored — which is exactly the bug a per-card unit test cannot
  // catch.
  const module = fake("a", [card("pack:one/plain"), card("pack:one/star", { starred: true })]);

  let star = 0;
  for (let seed = 0; seed < 3000; seed++) {
    const view = await draw([module], {}, { seed, now: NOW });
    if (view.card?.ref === "pack:one/star") star++;
  }
  const share = star / 3000;
  assert.ok(share > 0.7 && share < 0.8, `starred share was ${share.toFixed(3)}, expected ~0.75`);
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
