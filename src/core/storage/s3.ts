/**
 * S3-backed object store, spoken to directly over the REST API.
 *
 * No SDK — see `sigv4.ts` for why. What is left once signing is extracted is
 * five HTTP calls and one small piece of XML, which is genuinely all S3 is for
 * a key/value workload.
 *
 * ## Addressing
 *
 * Against real AWS this uses virtual-hosted style (`bucket.s3.region.amazonaws.com`),
 * which is the only style AWS still guarantees. Setting `S3_ENDPOINT` switches to
 * path style (`endpoint/bucket/key`) because that is what every S3-compatible
 * backend — MinIO, Cloudflare R2, Backblaze, a LocalStack in CI — actually
 * serves; `S3_FORCE_PATH_STYLE` overrides the choice either way.
 *
 * ## Credentials
 *
 * Static keys from the environment. Deliberately no instance-metadata or
 * container-credential chain: this app is designed to run on Cloud Run (see
 * `Dockerfile`), where there is no AWS metadata server to ask, so a chain would
 * be several hundred lines that can only ever fall through to these same two
 * variables. Give the key a policy scoped to this bucket and nothing else.
 */

import type { ObjectStore } from "./types.js";
import { EMPTY_SHA256, sha256Hex, signRequest, uriEncode, type Credentials } from "./sigv4.js";

/** How many times a request that failed for a retryable reason is re-sent. */
const ATTEMPTS = 3;

export interface S3Config {
  bucket: string;
  region: string;
  credentials: Credentials;
  /** A non-AWS S3 endpoint, e.g. `https://<account>.r2.cloudflarestorage.com`. */
  endpoint?: string;
  /** Force `endpoint/bucket/key` addressing. Defaults to true when `endpoint` is set. */
  forcePathStyle?: boolean;
}

export class S3ObjectStore implements ObjectStore {
  private readonly origin: string;
  private readonly pathPrefix: string;

  constructor(private readonly config: S3Config) {
    const pathStyle = config.forcePathStyle ?? Boolean(config.endpoint);
    const base =
      config.endpoint?.replace(/\/+$/, "") ??
      (pathStyle
        ? `https://s3.${config.region}.amazonaws.com`
        : `https://${config.bucket}.s3.${config.region}.amazonaws.com`);

    this.origin = base;
    // Path style puts the bucket in the path; virtual-hosted has it in the host
    // already, and repeating it there would address `bucket/bucket/key`.
    this.pathPrefix = pathStyle ? `/${config.bucket}` : "";
  }

  async put(key: string, body: string): Promise<void> {
    const res = await this.send("PUT", this.keyPath(key), {}, body, {
      "content-type": "application/json; charset=utf-8",
    });
    if (!res.ok) throw await s3Error("put", key, res);
  }

  /**
   * `If-None-Match: *` is S3's compare-and-swap — the bucket refuses the write
   * with 412 when the object already exists, rather than us reading first and
   * hoping nobody wrote in between.
   *
   * Supported by AWS S3 (since late 2024) and by R2. A backend that predates it
   * IGNORES the header and overwrites, which would turn this into a silent `put`
   * — so a caller that genuinely needs mutual exclusion must verify its backend
   * rather than trusting the return value. Nothing in this app does yet; the
   * method exists for interface parity.
   */
  async putIfAbsent(key: string, body: string): Promise<boolean> {
    const res = await this.send("PUT", this.keyPath(key), {}, body, {
      "content-type": "application/json; charset=utf-8",
      "if-none-match": "*",
    });
    if (res.status === 412 || res.status === 409) return false;
    if (!res.ok) throw await s3Error("putIfAbsent", key, res);
    return true;
  }

  async get(key: string): Promise<string | null> {
    const res = await this.send("GET", this.keyPath(key));
    if (res.status === 404) return null;
    if (!res.ok) throw await s3Error("get", key, res);
    return await res.text();
  }

  async remove(key: string): Promise<void> {
    const res = await this.send("DELETE", this.keyPath(key));
    // 204 is the success case; 404 means the caller already has what they wanted.
    if (res.status === 404 || res.ok) return;
    throw await s3Error("remove", key, res);
  }

  async list(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    let token: string | undefined;

    do {
      const query: Record<string, string> = {
        "list-type": "2",
        prefix,
        // Ask S3 to URL-encode the key names it returns. Without this a key
        // containing an XML metacharacter comes back entity-escaped and a key
        // containing a control character comes back malformed; with it every
        // key is a single decodeURIComponent away from the string we stored.
        "encoding-type": "url",
      };
      if (token) query["continuation-token"] = token;

      const res = await this.send("GET", `${this.pathPrefix}/`, query);
      if (!res.ok) throw await s3Error("list", prefix, res);

      const xml = await res.text();
      for (const raw of tagValues(xml, "Key")) keys.push(decodeURIComponent(raw));
      token =
        tagValues(xml, "IsTruncated")[0] === "true"
          ? tagValues(xml, "NextContinuationToken")[0]
          : undefined;
    } while (token);

    return keys.sort();
  }

  /** `/prefix/packs/warmups.json` — the request path for one object key. */
  private keyPath(key: string): string {
    return `${this.pathPrefix}/${key}`;
  }

  /**
   * Signs and sends one request, retrying the failures that are worth retrying.
   *
   * 5xx and 429 are S3 asking to be asked again — a throttle or a transient
   * partition — and a page load that gives up on the first one is a page that
   * reports an empty notebook for a reason that would have cleared itself. A
   * 4xx is not retried: the key is missing, or the signature is wrong, and
   * sending it twice more only makes the log confusing.
   *
   * Each attempt is signed FRESH rather than reusing the first signature: the
   * timestamp is part of what is signed, and a retry after a long backoff would
   * otherwise present a stamp outside the window S3 accepts.
   */
  private async send(
    method: string,
    path: string,
    query: Record<string, string> = {},
    body?: string,
    extraHeaders: Record<string, string> = {}
  ): Promise<Response> {
    const url = new URL(this.origin + uriEncode(path, false));
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);

    let lastError: unknown;
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      if (attempt > 0) await sleep(150 * 2 ** (attempt - 1));

      const headers = signRequest({
        method,
        path,
        query,
        headers: { host: url.host, ...extraHeaders },
        payloadHash: body === undefined ? EMPTY_SHA256 : sha256Hex(body),
        region: this.config.region,
        service: "s3",
        credentials: this.config.credentials,
      });

      let res: Response;
      try {
        res = await fetch(url, { method, headers, body });
      } catch (error) {
        // A dropped connection is the same class of problem as a 503.
        lastError = error;
        continue;
      }
      if (res.status < 500 && res.status !== 429) return res;
      // Drain the body so the socket can be reused rather than left half-read.
      lastError = await s3Error(method, path, res);
    }

    throw lastError instanceof Error
      ? lastError
      : new Error(`S3 ${method} ${path} failed: ${String(lastError)}`);
  }
}

/**
 * Every value of one non-nested XML tag, in document order.
 *
 * A regex rather than a parser because the shape being read is fixed and
 * flat: `ListObjectsV2` returns `<Key>` inside `<Contents>`, never nested and
 * never attributed. The `encoding-type=url` above is what makes this safe —
 * the values are percent-encoded, so no key can contain a `<` that would end
 * the match early.
 */
function tagValues(xml: string, tag: string): string[] {
  const out: string[] = [];
  const pattern = new RegExp(`<${tag}>([^<]*)</${tag}>`, "g");
  for (const match of xml.matchAll(pattern)) out.push(match[1]);
  return out;
}

/** Builds an error carrying S3's own explanation, which names the actual cause
 *  (`NoSuchBucket`, `SignatureDoesNotMatch`, `AccessDenied`) far better than the
 *  status line does. */
async function s3Error(op: string, key: string, res: Response): Promise<Error> {
  let detail = "";
  try {
    const body = await res.text();
    const code = tagValues(body, "Code")[0];
    const message = tagValues(body, "Message")[0];
    detail = code ? `: ${code}${message ? ` — ${message}` : ""}` : "";
  } catch {
    /* the status alone will have to do */
  }
  return new Error(`S3 ${op} ${key} failed (${res.status})${detail}`);
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));
