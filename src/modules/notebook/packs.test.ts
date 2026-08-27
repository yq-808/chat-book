/**
 * Pack validation.
 *
 * These files are written by hand and uploaded out of band, so this is the layer
 * that decides what a typo does. The rule it encodes: reject anything that would
 * hand the holder a broken card mid-conversation, and forgive anything that is
 * only cosmetic.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { cardsOf, parsePack, parseTopic } from "./packs.js";

const minimal = JSON.stringify({
  title: "Warm-ups",
  topics: [{ id: "coffee", opener: "What's your order?" }],
});

test("takes the id from the key, not the body", () => {
  // The file's location is what every link points at. A body claiming a
  // different id would produce a pack that renders on the shelf and 404s when
  // opened.
  const pack = parsePack(JSON.stringify({ title: "X", id: "lies", topics: [] }), "real-id");
  assert.equal(pack.id, "real-id");
});

test("fills in what is only cosmetic", () => {
  const pack = parsePack(minimal, "warm-ups");
  assert.equal(pack.emoji, "📓");
  assert.equal(pack.blurb, "");
  // An unstated depth is "medium" rather than an error: it changes which chip
  // the topic answers to, and nothing else.
  assert.equal(pack.topics[0].depth, "medium");
});

test("a missing title falls back to the id rather than rendering blank", () => {
  const pack = parsePack(JSON.stringify({ topics: [] }), "deep-cuts");
  assert.equal(pack.title, "deep-cuts");
});

test("refuses a topic with no opener", () => {
  // The failure this exists for: a card that hands you nothing at the exact
  // moment you needed something. Worse than the pack not loading at all, which
  // is at least reported.
  assert.throws(
    () => parsePack(JSON.stringify({ topics: [{ id: "x" }] }), "p"),
    /no opener/
  );
  assert.throws(
    () => parsePack(JSON.stringify({ topics: [{ id: "x", opener: "   " }] }), "p"),
    /no opener/
  );
});

test("refuses duplicate topic ids", () => {
  // Two topics sharing an id share a star and a used-date, so marking one would
  // silently mark the other.
  assert.throws(
    () =>
      parsePack(
        JSON.stringify({ topics: [{ id: "x", opener: "a" }, { id: "x", opener: "b" }] }),
        "p"
      ),
    /duplicate topic id: x/
  );
});

test("refuses a file with no topics array", () => {
  assert.throws(() => parsePack(JSON.stringify({ title: "X" }), "p"), /no topics array/);
});

test("drops junk out of followups and tags rather than failing on it", () => {
  const topic = parseTopic(
    { id: "x", opener: "Q?", followups: ["a", "", null, "b"], tags: ["t", 3] },
    "topics[0]"
  );
  assert.deepEqual(topic.followups, ["a", "b"]);
  assert.deepEqual(topic.tags, ["t"]);
});

test("an unknown depth becomes medium instead of leaking through", () => {
  const topic = parseTopic({ id: "x", opener: "Q?", depth: "spicy" }, "topics[0]");
  assert.equal(topic.depth, "medium");
});

test("cards carry provenance the marks are keyed on", () => {
  const cards = cardsOf(parsePack(minimal, "warm-ups"));
  assert.equal(cards[0].ref, "pack:warm-ups/coffee");
  assert.equal(cards[0].sourceId, "warm-ups");
  assert.equal(cards[0].sourceTitle, "Warm-ups");
  assert.equal(cards[0].personal, false);
});
