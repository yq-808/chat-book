import assert from "node:assert/strict";
import { test } from "node:test";
import { isSafeId, parseRef, refOf } from "./refs.js";

test("round-trips a reference", () => {
  const ref = refOf("pack", "warm-ups", "coffee-order");
  assert.equal(ref, "pack:warm-ups/coffee-order");
  assert.deepEqual(parseRef(ref), {
    kind: "pack",
    sourceId: "warm-ups",
    topicId: "coffee-order",
  });
});

test("a topic id containing a slash survives the round trip", () => {
  // The case the naive `split('/')` gets wrong. Nothing forbids a slash in a
  // topic id, and splitting on the LAST one silently mis-keys the mark — which
  // shows up as a star that will not stick, with no error anywhere.
  const ref = refOf("friend", "sam", "2019/the-flat");
  assert.deepEqual(parseRef(ref), {
    kind: "friend",
    sourceId: "sam",
    topicId: "2019/the-flat",
  });
});

test("rejects what is not a reference, rather than throwing", () => {
  // These arrive from query strings and from a marks file an older build wrote,
  // so a throw here would be a 500 on a page that should simply ignore them.
  for (const bad of ["", "pack", "pack:", "pack:sam", "nope:sam/x", "pack:/x", "pack:sam/"]) {
    assert.equal(parseRef(bad), null, bad);
  }
});

test("isSafeId admits ids and refuses traversal", () => {
  assert.equal(isSafeId("warm-ups"), true);
  assert.equal(isSafeId("sam"), true);
  assert.equal(isSafeId("a1-b2"), true);

  // Each of these would otherwise become part of a storage key.
  for (const bad of ["../marks/index", "a/b", "", "-leading", "a b", "a.json", "x".repeat(65)]) {
    assert.equal(isSafeId(bad), false, bad);
  }
});
