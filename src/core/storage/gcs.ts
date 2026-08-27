/**
 * Google Cloud Storage object store, hand-rolled against the JSON API.
 *
 * No @google-cloud/storage SDK — the project's rule is one runtime dependency,
 * and this is a handful of authenticated HTTPS calls, the same shape as the
 * hand-rolled SigV4 in `s3.ts`.
 *
 * Auth uses the Cloud Run runtime service account: the metadata server hands
 * out a short-lived OAuth token, cached until just before it expires. That only
 * exists where a metadata server does (Cloud Run, GCE), which is exactly where
 * `index.ts` picks this driver — on a laptop it never does, so the path is
 * never hit without a metadata server to answer it.
 */

import type { ObjectStore } from "./types.js";

const METADATA_TOKEN_URL =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";
const STORAGE_BASE = "https://storage.googleapis.com/storage/v1";
const UPLOAD_BASE = "https://storage.googleapis.com/upload/storage/v1";

interface TokenResponse {
  access_token: string;
  expires_in: number;
}

interface ListResponse {
  items?: { name: string }[];
  nextPageToken?: string;
}

export class GcsObjectStore implements ObjectStore {
  private token: { value: string; expiresAt: number } | null = null;

  constructor(private readonly bucket: string) {}

  /** A token from the metadata server, cached until ~1 minute before expiry so
   * a request never races the boundary.
   *
   * `GOOGLE_OAUTH_TOKEN` short-circuits it. That is how `pnpm push` reaches the
   * bucket from a laptop, where there is no metadata server to ask —
   * `scripts/deploy.sh --content` fills it from `gcloud auth print-access-token`.
   * Keeping the upload on this driver rather than shelling out to
   * `gcloud storage cp` is what preserves the parse-before-upload check in
   * `cli/push.ts`. */
  private async accessToken(): Promise<string> {
    const supplied = process.env.GOOGLE_OAUTH_TOKEN?.trim();
    if (supplied) return supplied;

    const now = Date.now();
    if (this.token && now < this.token.expiresAt) return this.token.value;

    const response = await fetch(METADATA_TOKEN_URL, {
      headers: { "Metadata-Flavor": "Google" },
    });
    if (!response.ok) {
      throw new Error(
        `Metadata token request failed (${response.status}). Not running on GCP?`
      );
    }
    const body = (await response.json()) as TokenResponse;
    this.token = {
      value: body.access_token,
      expiresAt: now + (body.expires_in - 60) * 1000,
    };
    return body.access_token;
  }

  private async authHeader(): Promise<{ Authorization: string }> {
    return { Authorization: `Bearer ${await this.accessToken()}` };
  }

  async put(key: string, body: string): Promise<void> {
    const url = `${UPLOAD_BASE}/b/${this.bucket}/o?uploadType=media&name=${encodeURIComponent(
      key
    )}`;
    const response = await fetch(url, {
      method: "POST",
      headers: {
        ...(await this.authHeader()),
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
    const response = await fetch(url, { headers: await this.authHeader() });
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

      const response = await fetch(url, { headers: await this.authHeader() });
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
        ...(await this.authHeader()),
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
      headers: await this.authHeader(),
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
