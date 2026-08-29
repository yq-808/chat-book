/**
 * The CLI, spawned the way a user runs it.
 *
 * A real subprocess rather than a call into `main()`, because the thing most
 * likely to break here is argument PARSING, and that happens at module load off
 * `process.argv` — which an in-process call would have to fake, testing the fake.
 *
 * Every run points `DATA_DIR` at a seeded temp store so nothing reads the
 * developer's own notebook, and `S3_BUCKET` is cleared so nothing reaches a
 * bucket.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { after, before, test } from "node:test";

const run = promisify(execFile);
const ENTRY = join(dirname(fileURLToPath(import.meta.url)), "..", "index.ts");

let root: string;

before(async () => {
  root = await mkdtemp(join(tmpdir(), "chat-book-cli-"));
  await mkdir(join(root, "packs"), { recursive: true });
  await writeFile(
    join(root, "packs", "warm-ups.json"),
    JSON.stringify({
      title: "Warm-ups",
      emoji: "🌤",
      topics: [{ id: "only", opener: "THE ONLY TOPIC", depth: "light" }],
    })
  );
  await writeFile(
    join(root, "packs", "opinions.json"),
    JSON.stringify({
      title: "Opinions",
      emoji: "🔥",
      topics: [{ id: "other", opener: "THE OTHER TOPIC", depth: "medium" }],
    })
  );
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

/** Runs the CLI against the temp store. */
async function cli(...args: string[]): Promise<string> {
  const { stdout } = await run("node", ["--import", "tsx/esm", ENTRY, ...args], {
    env: { ...process.env, DATA_DIR: root, S3_BUCKET: "" },
  });
  return stdout;
}

test("prints usage listing every module's command", async () => {
  const out = await cli("help");
  for (const name of ["pick", "packs", "serve", "push"]) {
    assert.match(out, new RegExp(`\\b${name}\\b`), name);
  }
});

test("an unknown command exits non-zero", async () => {
  await assert.rejects(cli("nonsense"), (error: { code?: number }) => error.code === 1);
});

test("pick deals a topic from the store", async () => {
  const out = await cli("pick", "--pack", "warm-ups");
  assert.match(out, /THE ONLY TOPIC/);
});

test("--json prints the view rather than the prose", async () => {
  const view = JSON.parse(await cli("pick", "--json")) as { card: { ref: string } };
  assert.match(view.card.ref, /^pack:(warm-ups\/only|opinions\/other)$/);
});

test("a bare `--` does not swallow the flags after it", async () => {
  // `pnpm pick -- --pack warm-ups` forwards the separator verbatim, and
  // minimist's default sweeps everything after it into `_`. Without the filter
  // in `cli/index.ts` this parses no `pack` at all and silently draws from
  // everywhere — the flag appears to work and does nothing.
  const view = JSON.parse(await cli("pick", "--", "--pack", "warm-ups", "--json")) as {
    pool: number;
    scope: { pack?: string };
  };
  assert.equal(view.scope.pack, "warm-ups");
  assert.equal(view.pool, 1);
});

test("depth narrows the pool", async () => {
  const view = JSON.parse(await cli("pick", "--depth", "deep", "--json")) as {
    card: unknown;
    pool: number;
  };
  assert.equal(view.pool, 0);
  assert.equal(view.card, null);
});

test("packs lists the shelf", async () => {
  const out = await cli("packs");
  assert.match(out, /Warm-ups/);
  assert.match(out, /2 packs · 2 topics/);
});

test("push refuses without a bucket rather than silently doing nothing", async () => {
  await assert.rejects(cli("push"), (error: { stderr?: string }) =>
    /Neither GCS_BUCKET nor S3_BUCKET is set/.test(error.stderr ?? "")
  );
});
