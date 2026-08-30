/**
 * Google Cloud Storage object store, hand-rolled against the JSON API.
 *
 * No @google-cloud/storage SDK — the project's rule is one runtime dependency,
 * and this is a handful of authenticated HTTPS calls, the same shape as the
 * hand-rolled SigV4 in `s3.ts`.
 *
 * Auth uses the Cloud Run runtime service account, via `core/gcp-token.ts` —
 * shared with the Firestore client, because one `cloud-platform`-scoped token
 * serves both.
 */

import { authHeader } from "../gcp-token.js";
import type { ObjectStore } from "./types.js";

const STORAGE_BASE = "https://storage.googleapis.com/storage/v1";
const UPLOAD_BASE = "https://storage.googleapis.com/upload/storage/v1";

interface ListResponse {
  items?: { name: string }[];
  nextPageToken?: string;
}

export class GcsObjectStore implements ObjectStore {
  constructor(private readonly bucket: string) {}

  async put(key: string, body: string): Promise<void> {
    const url = `${UPLOAD_BASE}/b/${this.bucket}/o?uploadType=media&name=${encodeURIComponent(
      key
    )}`;
    const response = await fetch(url, {
      method: "POST",
      headers: {
        ...(await authHeader()),
        "content-type": "application/json; charset=utf-8",
      },
      body,
    });
    if (!response.ok) {
      throw new Error(
        `GCS put ${key} failed (${response.status}): ${await safeText(response)}`
      );
    }
  }

  async get(key: string): Promise<string | null> {
    // The object name is a single path segment in the URL, so it must be fully
    // encoded — slashes and colons included.
    const url = `${STORAGE_BASE}/b/${this.bucket}/o/${encodeURIComponent(key)}?alt=media`;
    const response = await fetch(url, { headers: await authHeader() });
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new Error(
        `GCS get ${key} failed (${response.status}): ${await safeText(response)}`
      );
    }
    return await response.text();
  }

  async list(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    let pageToken: string | undefined;

    do {
      const url = new URL(`${STORAGE_BASE}/b/${this.bucket}/o`);
      url.searchParams.set("prefix", prefix);
      if (pageToken) url.searchParams.set("pageToken", pageToken);

      const response = await fetch(url, { headers: await authHeader() });
      if (!response.ok) {
        throw new Error(
          `GCS list ${prefix} failed (${response.status}): ${await safeText(response)}`
        );
      }
      const body = (await response.json()) as ListResponse;
      for (const item of body.items ?? []) keys.push(item.name);
      pageToken = body.nextPageToken;
    } while (pageToken);

    return keys.sort();
  }

  /**
   * `ifGenerationMatch=0` means "only if this object does not exist" — GCS's
   * own compare-and-swap, evaluated at the bucket rather than by us. 412 is the
   * bucket saying somebody else got there first.
   */
  async putIfAbsent(key: string, body: string): Promise<boolean> {
    const url =
      `${UPLOAD_BASE}/b/${this.bucket}/o?uploadType=media&ifGenerationMatch=0` +
      `&name=${encodeURIComponent(key)}`;
    const response = await fetch(url, {
      method: "POST",
      headers: {
        ...(await authHeader()),
        "content-type": "application/json; charset=utf-8",
      },
      body,
    });
    if (response.status === 412) return false;
    if (!response.ok) {
      throw new Error(
        `GCS putIfAbsent ${key} failed (${response.status}): ${await safeText(response)}`
      );
    }
    return true;
  }

  async remove(key: string): Promise<void> {
    const url = `${STORAGE_BASE}/b/${this.bucket}/o/${encodeURIComponent(key)}`;
    const response = await fetch(url, {
      method: "DELETE",
      headers: await authHeader(),
    });
    // Already gone is the outcome the caller wanted.
    if (response.status === 404) return;
    if (!response.ok) {
      throw new Error(
        `GCS remove ${key} failed (${response.status}): ${await safeText(response)}`
      );
    }
  }
}

/** Best-effort body read for error messages; never throws over the original. */
async function safeText(response: Response): Promise<string> {
  try {
    return (await response.text()).slice(0, 200);
  } catch {
    return "<no body>";
  }
}
