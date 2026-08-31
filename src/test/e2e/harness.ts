/**
 * Seeds a throwaway object store from the committed fixture files.
 *
 * The fixtures under `__fixtures__/` are a complete store in the key space
 * `storage/local.ts` reads, so seeding is a straight copy — no transformation,
 * because nothing here ages. That is a real difference from the sibling project
 * this is modelled on, whose ledger fixture has to be rebased so its newest
 * reading looks recent; a conversation topic is as good in a year as it is today,
 * which is the whole reason the notebook is worth keeping.
 *
 * Every opener begins with `FIXTURE` so a spec asserting on one cannot
 * accidentally be satisfied by the real seeded content, and so a test run that
 * somehow reached the developer's own `data/` fails loudly rather than passing
 * on their notebook.
 *
 * No network is involved at all. Unlike the sibling project there is no page
 * that reads a live endpoint: the whole app is the store, so pointing `DATA_DIR`
 * at a temp directory is the entire fixture.
 */

import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const FIXTURES = fileURLToPath(new URL("./__fixtures__", import.meta.url));

/** The fixture directory, which is also the store's one content prefix. */
const PREFIXES = ["packs"];

/**
 * Anything that would send a read or a write somewhere real.
 *
 * Cleared rather than merely assumed absent: the test process inherits the
 * developer's shell, and a stray `export S3_BUCKET=…` is otherwise the
 * difference between a hermetic run and one that reads — and, when a spec taps a
 * like, WRITES — to real storage.
 *
 * `FIRESTORE_PROJECT` is here for exactly that reason and one more: the specs
 * tap the like, so a set variable would append a row of junk history to a real
 * database on every single run.
 */
const REMOTE_ENV = [
  "GCS_BUCKET",
  "S3_BUCKET",
  "S3_ENDPOINT",
  "S3_FORCE_PATH_STYLE",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "FIRESTORE_PROJECT",
  "FIRESTORE_DATABASE",
];

/** Writes the fixture store into `root` and returns it. */
async function seedStore(root: string): Promise<string> {
  for (const prefix of PREFIXES) {
    await mkdir(join(root, prefix), { recursive: true });
    const dir = join(FIXTURES, prefix);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith(".json"))) {
      await writeFile(join(root, prefix, file), await readFile(join(dir, file), "utf8"), "utf8");
    }
  }
  return root;
}

/** Creates a fresh temp store, seeds it, and points the process at it. */
export async function seedTempStore(): Promise<string> {
  const root = await seedStore(await mkdtemp(join(tmpdir(), "chat-book-e2e-")));
  for (const name of REMOTE_ENV) delete process.env[name];
  process.env.DATA_DIR = root;
  return root;
}

/** Where the built client lives — the server 404s every page without it. */
export const DIST_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "web",
  "dist"
);
