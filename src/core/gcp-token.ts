/**
 * An access token for the Google APIs this app talks to.
 *
 * Two callers now — `storage/gcs.ts` for the bucket and `firestore.ts` for the
 * star history — which is why this is a file rather than a private method on the
 * storage driver, where it used to live. One cache serves both: the Cloud Run
 * runtime service account's token is `cloud-platform`-scoped, so the same string
 * authenticates Storage and Firestore alike.
 *
 * The token comes from the metadata server, which only exists where GCP is
 * (Cloud Run, GCE). That is exactly where the callers are selected, so the path
 * is never hit without a metadata server to answer it.
 */

const METADATA_TOKEN_URL =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";

interface TokenResponse {
  access_token: string;
  expires_in: number;
}

let cached: { value: string; expiresAt: number } | null = null;

/**
 * A token, cached until ~1 minute before expiry so a request never races the
 * boundary.
 *
 * `GOOGLE_OAUTH_TOKEN` short-circuits it. That is how `pnpm push` reaches the
 * bucket from a laptop, where there is no metadata server to ask —
 * `scripts/deploy.sh --content` fills it from `gcloud auth print-access-token`.
 * Keeping the upload on the storage driver rather than shelling out to
 * `gcloud storage cp` is what preserves the parse-before-upload check in
 * `cli/push.ts`.
 */
export async function accessToken(): Promise<string> {
  const supplied = process.env.GOOGLE_OAUTH_TOKEN?.trim();
  if (supplied) return supplied;

  const now = Date.now();
  if (cached && now < cached.expiresAt) return cached.value;

  const response = await fetch(METADATA_TOKEN_URL, {
    headers: { "Metadata-Flavor": "Google" },
  });
  if (!response.ok) {
    throw new Error(
      `Metadata token request failed (${response.status}). Not running on GCP?`
    );
  }
  const body = (await response.json()) as TokenResponse;
  cached = { value: body.access_token, expiresAt: now + (body.expires_in - 60) * 1000 };
  return body.access_token;
}

/** Drops the memoised token. For tests. */
export function resetToken(): void {
  cached = null;
}

/** The `Authorization` header both callers send. */
export async function authHeader(): Promise<{ Authorization: string }> {
  return { Authorization: `Bearer ${await accessToken()}` };
}
