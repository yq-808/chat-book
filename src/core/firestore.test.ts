/**
 * The star history's wire format.
 *
 * Everything here is pure: the encoder and the URL builder, with no network.
 * What is NOT covered is the POST itself — that needs a Firestore, and the value
 * of faking one is low next to pinning the two things an edit actually gets
 * wrong: the shape Firestore accepts, and the switch that keeps this off.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { documentsUrl, encodeStar, historyEnabled } from "./firestore.js";

const AT = new Date("2026-08-30T09:15:00.000Z");

test("an event encodes into Firestore's typed-value format", () => {
  const { fields } = encodeStar({
    user: "someone@example.com",
    ref: "pack:warm-ups/coffee-order",
    starred: true,
    at: AT,
  });

  assert.deepEqual(fields.user, { stringValue: "someone@example.com" });
  assert.deepEqual(fields.ref, { stringValue: "pack:warm-ups/coffee-order" });
  assert.deepEqual(fields.starred, { booleanValue: true });
  assert.deepEqual(fields.at, { timestampValue: "2026-08-30T09:15:00.000Z" });
});

test("the pack and topic are split out, so a later query need not re-parse", () => {
  // Firestore cannot query a substring, so "which pack gets starred most" would
  // otherwise mean reading every document in the collection.
  const { fields } = encodeStar({
    user: "me",
    ref: "pack:warm-ups/coffee-order",
    starred: true,
    at: AT,
  });
  assert.deepEqual(fields.pack, { stringValue: "warm-ups" });
  assert.deepEqual(fields.topic, { stringValue: "coffee-order" });
});

test("a topic id containing a slash splits at the FIRST one", () => {
  // The same trap `core/refs.ts` exists to avoid: splitting at the last slash
  // silently files the event under the wrong topic.
  const { fields } = encodeStar({
    user: "me",
    ref: "pack:deep-cuts/work/first-job",
    starred: true,
    at: AT,
  });
  assert.deepEqual(fields.pack, { stringValue: "deep-cuts" });
  assert.deepEqual(fields.topic, { stringValue: "work/first-job" });
});

test("an un-star is recorded too, rather than being dropped", () => {
  // Changing your mind is history. A collection of stars-only would read as
  // though nothing had ever been taken back.
  const { fields } = encodeStar({ user: "me", ref: "pack:a/b", starred: false, at: AT });
  assert.deepEqual(fields.starred, { booleanValue: false });
});

test("an unparseable ref still records, with the raw string kept", () => {
  const { fields } = encodeStar({ user: "me", ref: "nonsense", starred: true, at: AT });
  assert.deepEqual(fields.ref, { stringValue: "nonsense" });
  assert.deepEqual(fields.pack, { stringValue: "" });
  assert.deepEqual(fields.topic, { stringValue: "" });
});

test("the database id defaults, and is escaped when named", () => {
  assert.equal(
    documentsUrl("my-project"),
    "https://firestore.googleapis.com/v1/projects/my-project/databases/(default)/documents/stars"
  );
  // "(default)" is the literal name of the unnamed database, and its parentheses
  // have to survive into the URL rather than being taken as path syntax.
  assert.ok(documentsUrl("p", "(default)").endsWith("/databases/(default)/documents/stars"));
  assert.ok(documentsUrl("p", "other db").includes("/databases/other%20db/"));
});

test("history is off unless a project is configured", () => {
  // The switch that keeps a laptop and the e2e run from writing anywhere real.
  const before = process.env.FIRESTORE_PROJECT;
  try {
    delete process.env.FIRESTORE_PROJECT;
    assert.equal(historyEnabled(), false);
    process.env.FIRESTORE_PROJECT = "   ";
    assert.equal(historyEnabled(), false);
    process.env.FIRESTORE_PROJECT = "my-project";
    assert.equal(historyEnabled(), true);
  } finally {
    if (before === undefined) delete process.env.FIRESTORE_PROJECT;
    else process.env.FIRESTORE_PROJECT = before;
  }
});
