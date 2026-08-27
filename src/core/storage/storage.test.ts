/**
 * The local driver, over a throwaway directory.
 *
 * The S3 driver has no unit test of its own on purpose: everything in it that
 * could be wrong without a bucket present is the signing, which `sigv4.test.ts`
 * pins against AWS's published example. What remains is HTTP plumbing, and a
 * test of it against a fake would only assert that the fake was built to match
 * the code.
 *
 * What IS worth pinning here is the contract both drivers implement — because
 * the app is written against `ObjectStore`, not against a filesystem, and the
 * cases below are the ones where a driver could plausibly differ.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { GcsObjectStore } from "./gcs.js";
import { getStore, resetStore, storeLabel } from "./index.js";
import { LocalObjectStore } from "./local.js";
import { S3ObjectStore } from "./s3.js";

let root: string;
let store: LocalObjectStore;

before(async () => {
  root = await mkdtemp(join(tmpdir(), "chat-book-store-"));
  store = new LocalObjectStore(root);
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

test("round-trips a value", async () => {
  await store.put("packs/warm-ups.json", '{"title":"Warm-ups"}');
  assert.equal(await store.get("packs/warm-ups.json"), '{"title":"Warm-ups"}');
});

test("a missing key is null, not a throw", async () => {
  // The whole app leans on this: a bucket that has never been written to is the
  // normal first-run state, and every read path treats null as "nothing yet".
  assert.equal(await store.get("packs/nope.json"), null);
});

test("lists by prefix, sorted, and nothing outside it", async () => {
  await store.put("packs/a.json", "{}");
  await store.put("packs/b.json", "{}");
  await store.put("friends/sam.json", "{}");

  const packs = await store.list("packs/");
  assert.deepEqual(packs.includes("friends/sam.json"), false);
  assert.deepEqual(
    packs.filter((k) => k.endsWith(".json")).slice(0, 2),
    ["packs/a.json", "packs/b.json"]
  );
});

test("listing a prefix with nothing under it is empty, not an error", async () => {
  assert.deepEqual(await store.list("nothing/"), []);
});

test("keys nest into real directories", async () => {
  await store.put("marks/deep/nested/thing.json", "1");
  assert.equal(await store.get("marks/deep/nested/thing.json"), "1");
  assert.deepEqual(await store.list("marks/deep/"), ["marks/deep/nested/thing.json"]);
});

test("putIfAbsent creates once and refuses after", async () => {
  assert.equal(await store.putIfAbsent("lock/one", "first"), true);
  assert.equal(await store.putIfAbsent("lock/one", "second"), false);
  // The loser's body must not have landed — that is the whole property.
  assert.equal(await store.get("lock/one"), "first");
});

test("removing a key that is not there is not an error", async () => {
  await store.remove("never/existed");
  await store.put("temp/x", "x");
  await store.remove("temp/x");
  assert.equal(await store.get("temp/x"), null);
});

/* ---------------------------------------------------------------------------
 * Driver selection.
 *
 * Which bucket the app talks to is decided by environment variables alone, and
 * getting it wrong is not a visible failure: the wrong store answers every read
 * with "nothing there", which renders as an empty notebook rather than an
 * error. So the selector is pinned here even though it is only a few ifs.
 * ------------------------------------------------------------------------- */

const SELECTOR_ENV = [
  "GCS_BUCKET",
  "S3_BUCKET",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "DATA_DIR",
] as const;

/** Runs `body` with exactly `env` set among the selector's variables. */
async function withEnv(
  env: Partial<Record<(typeof SELECTOR_ENV)[number], string>>,
  body: () => void | Promise<void>
): Promise<void> {
  const saved = new Map(SELECTOR_ENV.map((k) => [k, process.env[k]]));
  for (const key of SELECTOR_ENV) delete process.env[key];
  Object.assign(process.env, env);
  resetStore();
  try {
    await body();
  } finally {
    for (const key of SELECTOR_ENV) delete process.env[key];
    for (const [key, value] of saved) if (value !== undefined) process.env[key] = value;
    resetStore();
  }
}

test("no bucket configured is the local filesystem", async () => {
  await withEnv({ DATA_DIR: root }, () => {
    assert.ok(getStore() instanceof LocalObjectStore);
    assert.match(storeLabel(), /^local /);
  });
});

test("GCS_BUCKET selects Cloud Storage, with no credentials needed", async () => {
  await withEnv({ GCS_BUCKET: "chat-book-data" }, () => {
    assert.ok(getStore() instanceof GcsObjectStore);
    assert.equal(storeLabel(), "gs://chat-book-data");
  });
});

test("S3_BUCKET selects S3", async () => {
  await withEnv(
    { S3_BUCKET: "chat-book-data", AWS_ACCESS_KEY_ID: "AKID", AWS_SECRET_ACCESS_KEY: "secret" },
    () => {
      assert.ok(getStore() instanceof S3ObjectStore);
      assert.equal(storeLabel(), "s3://chat-book-data");
    }
  );
});

test("S3_BUCKET without credentials throws at startup, not on the first read", async () => {
  await withEnv({ S3_BUCKET: "chat-book-data" }, () => {
    // A missing key is a 403 on every read, which renders as an empty notebook —
    // the one failure that looks exactly like success with nothing in it.
    assert.throws(() => getStore(), /AWS_ACCESS_KEY_ID/);
  });
});

test("two buckets is an error, never a silent preference", async () => {
  await withEnv(
    {
      GCS_BUCKET: "chat-book-data",
      S3_BUCKET: "chat-book-data",
      AWS_ACCESS_KEY_ID: "AKID",
      AWS_SECRET_ACCESS_KEY: "secret",
    },
    () => {
      assert.throws(() => getStore(), /both set/);
    }
  );
});
