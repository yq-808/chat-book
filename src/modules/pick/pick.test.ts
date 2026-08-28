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
  const [kind, rest] = ref.split(":");
  const [sourceId, topicId] = rest.split("/");
  return {
    ref,
    topic: { id: topicId, opener: `opener ${topicId}`, depth: "medium" },
    sourceId,
    sourceTitle: sourceId,
    personal: kind === "friend",
    starred: false,
    ...over,
  };
}

/** A module that contributes exactly what it is handed. */
function fake(id: string, pool: Parameters<NonNullable<ModuleDef["topics"]>> extends never ? never : {
  cards: TopicCard[];
  scopePacks?: string[];
  scopeLabel?: string;
  avoid?: string[];
}): ModuleDef {
  return { id, title: id, topics: async () => pool };
}

const daysAgo = (n: number): string =>
  new Date(NOW - n * 86_400_000).toISOString().slice(0, 10);

test("draws from every module's contribution", async () => {
  const view = await draw(
    [
      fake("a", { cards: [card("pack:one/x")] }),
      fake("b", { cards: [card("pack:two/y")] }),
    ],
    {},
    { seed: 1, now: NOW }
  );
  assert.equal(view.pool, 2);
  assert.ok(view.card);
});

test("a module with no topics() is simply not asked", async () => {
  const view = await draw(
    [{ id: "silent", title: "Silent" }, fake("a", { cards: [card("pack:one/x")] })],
    {},
    { seed: 1, now: NOW }
  );
  assert.equal(view.pool, 1);
});

test("scopePacks narrows the shared packs but never the personal ones", async () => {
  // The cross-module protocol, in one assertion. The friends module endorses
  // `one`; the notebook module offers both packs; `two` must not survive, and
  // the personal card must, because the module that supplied it owns the scope.
  const view = await draw(
    [
      fake("friends", {
        cards: [card("friend:sam/personal")],
        scopePacks: ["one"],
        scopeLabel: "Sam",
      }),
      fake("notebook", { cards: [card("pack:one/keep"), card("pack:two/drop")] }),
    ],
    { friend: "sam" },
    { seed: 1, now: NOW }
  );

  assert.equal(view.pool, 2);
  assert.equal(view.scope.label, "Sam");
});

test("no scopePacks anywhere means everything is eligible", async () => {
  // The property that makes switching the friends module off correct by
  // construction rather than by a special case: nobody narrows, so nothing is
  // narrowed.
  const view = await draw(
    [fake("notebook", { cards: [card("pack:one/a"), card("pack:two/b")] })],
    {},
    { seed: 1, now: NOW }
  );
  assert.equal(view.pool, 2);
});

test("an empty scopePacks array really does endorse nothing", async () => {
  const view = await draw(
    [
      fake("friends", { cards: [card("friend:sam/only")], scopePacks: [] }),
      fake("notebook", { cards: [card("pack:one/a")] }),
    ],
    { friend: "sam" },
    { seed: 1, now: NOW }
  );
  assert.equal(view.pool, 1);
  assert.equal(view.card?.ref, "friend:sam/only");
});

test("excluded refs are not dealt again", async () => {
  const view = await draw(
    [fake("a", { cards: [card("pack:one/x"), card("pack:one/y")] })],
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
    [fake("a", { cards: [card("pack:one/x")] })],
    {},
    { seed: 1, now: NOW, exclude: ["pack:one/x"] }
  );
  assert.equal(view.card?.ref, "pack:one/x");
  assert.equal(view.wrapped, true);
});

test("depth filters the pool", async () => {
  const view = await draw(
    [
      fake("a", {
        cards: [
          card("pack:one/light", { topic: { id: "light", opener: "l", depth: "light" } }),
          card("pack:one/deep", { topic: { id: "deep", opener: "d", depth: "deep" } }),
        ],
      }),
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
  const module = fake("a", { cards });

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
      fake("a", {
        cards: [
          card("pack:one/medium", { topic: { id: "medium", opener: "m", depth: "medium" } }),
          card("pack:one/deep", { topic: { id: "deep", opener: "d", depth: "deep" } }),
        ],
      }),
    ],
    {},
    { seed: 1, now: NOW, tone: "real", depth: "deep" }
  );
  assert.equal(view.pool, 1);
  assert.equal(view.card?.ref, "pack:one/deep");
});

test("an empty notebook deals null rather than throwing", async () => {
  const view = await draw([fake("a", { cards: [] })], {}, { seed: 1, now: NOW });
  assert.equal(view.card, null);
  assert.equal(view.pool, 0);
});

test("avoid lists are gathered from every contributing module", async () => {
  const view = await draw(
    [
      fake("friends", { cards: [card("friend:sam/x")], avoid: ["the deposit"] }),
      fake("notebook", { cards: [card("pack:one/y")] }),
    ],
    { friend: "sam" },
    { seed: 1, now: NOW }
  );
  assert.deepEqual(view.avoid, ["the deposit"]);
});

test("weights rank starred and personal above plain, and rest the used", () => {
  const plain = weightOf(card("pack:one/a"), NOW);
  const starred = weightOf(card("pack:one/b", { starred: true }), NOW);
  const personal = weightOf(card("friend:sam/c"), NOW);
  const both = weightOf(card("friend:sam/d", { starred: true }), NOW);
  const rested = weightOf(card("pack:one/e", { usedAt: daysAgo(3) }), NOW);

  assert.equal(plain, 1);
  assert.equal(starred, 3);
  assert.equal(personal, 2);
  assert.equal(both, 6);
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
  // Ten thousand draws over one starred card and one plain one. The starred card
  // is weighted 3:1, so anything near 50/50 means the weights are computed and
  // then ignored — which is exactly the bug a per-card unit test cannot catch.
  const cards = [card("pack:one/plain"), card("pack:one/star", { starred: true })];
  const module = fake("a", { cards });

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
