/**
 * Uploading the local notebook to the bucket.
 *
 * The content pipeline, for now, is: write the JSON on a laptop, look at it,
 * push it. There is no editor in the app and deliberately so — composing a good
 * opener is a slow, considered thing, and the app's job is the opposite (hand
 * you one instantly). Those are different tools, and conflating them would mean
 * building a text editor for a phone screen you are holding under a table.
 *
 * Copies rather than syncs: nothing is deleted from the bucket. Removing a pack
 * is a deliberate act against the bucket, not a side effect of it having
 * vanished from a laptop that might simply be a different laptop.
 *
 * `marks/` is deliberately skipped. Those are written by the deployed app as you
 * tap, so a laptop's copy is always the older one — pushing it would silently
 * un-star whatever you starred on your phone this week. Same reasoning as the
 * sibling project refusing to push its locally-captured readings.
 */

import { LocalObjectStore } from "../core/storage/local.js";
import { getStore, storeLabel } from "../core/storage/index.js";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Prefixes that are content, authored locally and pushed up. */
const CONTENT_PREFIXES = ["packs/", "friends/"];

export interface PushOptions {
  dryRun?: boolean;
}

export async function pushToBucket({ dryRun = false }: PushOptions = {}): Promise<void> {
  if (!process.env.GCS_BUCKET?.trim() && !process.env.S3_BUCKET?.trim()) {
    throw new Error(
      "Neither GCS_BUCKET nor S3_BUCKET is set — there is nowhere to push to. " +
        "Set one in .env (S3 also needs AWS_ACCESS_KEY_ID / " +
        "AWS_SECRET_ACCESS_KEY / AWS_REGION)."
    );
  }

  // The local store is built directly rather than through `getStore()`, which
  // has already resolved to the bucket. This is the one place in the app that
  // legitimately holds both at once.
  const local = new LocalObjectStore(
    process.env.DATA_DIR?.trim() || join(PROJECT_ROOT, "data")
  );
  const remote = getStore();

  console.log(`\n  ${dryRun ? "Would push" : "Pushing"} data/ -> ${storeLabel()}\n`);

  let pushed = 0;
  for (const prefix of CONTENT_PREFIXES) {
    const keys = (await local.list(prefix)).filter((k) => k.endsWith(".json"));
    for (const key of keys) {
      const body = await local.get(key);
      if (body === null) continue;
      // Parse before uploading. A file with a stray trailing comma renders as a
      // missing pack in production, and finding that out from a phone in a pub
      // is the worst possible time.
      try {
        JSON.parse(body);
      } catch (error) {
        throw new Error(`${key} is not valid JSON — ${(error as Error).message}`);
      }
      console.log(`    ${dryRun ? "·" : "↑"} ${key}  (${body.length} bytes)`);
      if (!dryRun) await remote.put(key, body);
      pushed++;
    }
  }

  if (pushed === 0) {
    console.log("    (nothing under packs/ or friends/ — run `pnpm seed` first)");
  }
  console.log(
    `\n  ${dryRun ? "Would push" : "Pushed"} ${pushed} file(s).` +
      (dryRun ? " Drop --dry to do it.\n" : " Add ?fresh=1 to a page to see them now.\n")
  );
}
