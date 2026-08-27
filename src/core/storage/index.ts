/**
 * Storage driver selection.
 *
 * `GCS_BUCKET` set → that Cloud Storage bucket, on the Cloud Run service
 * account. `S3_BUCKET` set → that S3 (or S3-compatible) bucket, on a key pair.
 * Neither → the local filesystem under `data/`. This is the whole switch
 * between "deployed" and "running on a laptop"; nothing above this layer knows
 * which backend is live.
 *
 * `DATA_DIR` moves the local root off `data/`. It exists so a test can boot the
 * real server over a throwaway directory of fixture objects: the mark paths
 * WRITE, and pointing them at the developer's own `data/` would edit the real
 * notebook to run a test.
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { GcsObjectStore } from "./gcs.js";
import { LocalObjectStore } from "./local.js";
import { S3ObjectStore } from "./s3.js";
import type { ObjectStore } from "./types.js";

export type { ObjectStore } from "./types.js";

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const DATA_DIR = join(PROJECT_ROOT, "data");

let cached: ObjectStore | null = null;

/** The process-wide store, chosen once from the environment. */
export function getStore(): ObjectStore {
  if (cached) return cached;
  cached = createStore();
  return cached;
}

/** Drops the memoised store. For tests that repoint `DATA_DIR` mid-process. */
export function resetStore(): void {
  cached = null;
}

/** Whether this process is talking to a bucket, for the CLI to say so out loud. */
export function storeLabel(): string {
  const gcs = process.env.GCS_BUCKET?.trim();
  if (gcs) return `gs://${gcs}`;
  const s3 = process.env.S3_BUCKET?.trim();
  if (s3) return `s3://${s3}`;
  return `local ${process.env.DATA_DIR?.trim() || DATA_DIR}`;
}

function createStore(): ObjectStore {
  const gcsBucket = process.env.GCS_BUCKET?.trim();
  const s3Bucket = process.env.S3_BUCKET?.trim();

  // Two buckets is not a preference, it is a mistake — one of them holds the
  // marks you have been tapping and the other does not, and picking silently
  // would decide which of your two notebooks is the real one.
  if (gcsBucket && s3Bucket) {
    throw new Error(
      "GCS_BUCKET and S3_BUCKET are both set — set exactly one, so it is clear " +
        "which bucket holds the notebook."
    );
  }

  if (gcsBucket) return new GcsObjectStore(gcsBucket);
  if (!s3Bucket) return new LocalObjectStore(process.env.DATA_DIR?.trim() || DATA_DIR);

  const accessKeyId = process.env.AWS_ACCESS_KEY_ID?.trim();
  const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY?.trim();
  // Fail here rather than on the first request. A missing key produces a 403 on
  // every read, which reads on the page as an empty notebook — the one failure
  // that looks exactly like success with nothing in it.
  if (!accessKeyId || !secretAccessKey) {
    throw new Error(
      "S3_BUCKET is set but AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY are not — " +
        "the bucket would refuse every read and the notebook would render empty."
    );
  }

  const forced = process.env.S3_FORCE_PATH_STYLE?.trim();
  return new S3ObjectStore({
    bucket: s3Bucket,
    region: process.env.AWS_REGION?.trim() || "us-east-1",
    credentials: {
      accessKeyId,
      secretAccessKey,
      sessionToken: process.env.AWS_SESSION_TOKEN?.trim() || undefined,
    },
    endpoint: process.env.S3_ENDPOINT?.trim() || undefined,
    forcePathStyle: forced ? forced === "true" : undefined,
  });
}
