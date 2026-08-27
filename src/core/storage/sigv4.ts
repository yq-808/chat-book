/**
 * AWS Signature Version 4, by hand.
 *
 * There is no `@aws-sdk/client-s3` here for the same reason the rest of this
 * repo has no framework: the production image installs exactly one runtime
 * dependency (minimist), and reaching a bucket is a signed HTTPS request, not a
 * platform. The SDK is ~15MB of transitive tree to produce the four header
 * values below.
 *
 * The algorithm is fully specified and does not move — it has been unchanged
 * since 2012 — so "hand-rolled" here means "implemented from the spec", not
 * "approximated". `sigv4.test.ts` pins it against AWS's own published example,
 * which is the part that makes that claim checkable rather than hopeful.
 *
 * Signing is separated from the S3 driver so it can be tested with no network
 * and no bucket, and so the one genuinely subtle piece — the encoding rules —
 * sits in one place. Two of them bite:
 *
 *   - The canonical URI is percent-encoded ONCE for S3 (every other service
 *     encodes twice), and `/` inside an object key is left alone.
 *   - `encodeURIComponent` is not the right encoder: it leaves `!'()*` intact,
 *     and AWS wants them escaped. A key with an apostrophe in it — which is to
 *     say a perfectly ordinary key — signs wrong without {@link uriEncode}.
 */

import { createHash, createHmac } from "node:crypto";

export interface Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  /** Set when the credentials came from STS (a role, not a long-lived user). */
  sessionToken?: string;
}

export interface SignInput {
  method: string;
  /** The object path, un-encoded: `/packs/warm ups.json`. */
  path: string;
  /** Query parameters, un-encoded. */
  query?: Record<string, string>;
  /** Request headers. Must include `host`; must NOT include the signing headers. */
  headers: Record<string, string>;
  /** Hex SHA-256 of the request body. {@link EMPTY_SHA256} for a bodyless call. */
  payloadHash: string;
  region: string;
  service: string;
  credentials: Credentials;
  /** Overridable so a test can pin the timestamp the signature is derived from. */
  now?: Date;
}

/** SHA-256 of the empty string — the payload hash of every GET and DELETE. */
export const EMPTY_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export const sha256Hex = (body: string | Buffer): string =>
  createHash("sha256").update(body).digest("hex");

/**
 * AWS's percent-encoding: unreserved characters pass, everything else becomes
 * %XX in upper case. Encodes byte by byte, so a non-ASCII key (an emoji in a
 * friend's id, say) encodes its UTF-8 bytes rather than its code points.
 *
 * `encodeSlash: false` is for the canonical URI, where `/` separates path
 * segments and must survive.
 */
export function uriEncode(input: string, encodeSlash = true): string {
  let out = "";
  for (const byte of Buffer.from(input, "utf8")) {
    const ch = String.fromCharCode(byte);
    if (/[A-Za-z0-9\-._~]/.test(ch)) out += ch;
    else if (ch === "/" && !encodeSlash) out += "/";
    else out += "%" + byte.toString(16).toUpperCase().padStart(2, "0");
  }
  return out;
}

/** `20130524T000000Z` and `20130524` — the two stamps the signature is built on. */
function stamps(now: Date): { amzDate: string; dateStamp: string } {
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return { amzDate, dateStamp: amzDate.slice(0, 8) };
}

const hmac = (key: Buffer | string, data: string): Buffer =>
  createHmac("sha256", key).update(data, "utf8").digest();

/** The four-step key derivation: secret → date → region → service → request. */
function signingKey(
  secret: string,
  dateStamp: string,
  region: string,
  service: string
): Buffer {
  const kDate = hmac(`AWS4${secret}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  return hmac(kService, "aws4_request");
}

/**
 * The signing headers, and the canonical request built from them.
 *
 * Split out of {@link signRequest} so a test can assert the canonical request
 * DIRECTLY. That matters more than it looks: the canonical request is the piece
 * AWS publishes a hash of in its worked examples, so pinning it proves the
 * encoding and canonicalisation rules against the specification itself rather
 * than against whatever this file happened to produce the day it was written.
 */
export function canonicalize(input: SignInput): {
  canonicalRequest: string;
  signedHeaders: string;
  headers: Record<string, string>;
  amzDate: string;
  dateStamp: string;
} {
  const { amzDate, dateStamp } = stamps(input.now ?? new Date());

  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.headers)) {
    headers[name.toLowerCase()] = value;
  }
  headers["x-amz-date"] = amzDate;
  headers["x-amz-content-sha256"] = input.payloadHash;
  if (input.credentials.sessionToken) {
    headers["x-amz-security-token"] = input.credentials.sessionToken;
  }

  // Canonical headers: sorted by name, values trimmed and inner runs of
  // whitespace collapsed to one space.
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names
    .map((n) => `${n}:${headers[n].trim().replace(/\s+/g, " ")}\n`)
    .join("");
  const signedHeaders = names.join(";");

  // Canonical query: sorted by encoded name, then by encoded value.
  const canonicalQuery = Object.entries(input.query ?? {})
    .map(([k, v]) => [uriEncode(k), uriEncode(v)] as const)
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");

  const canonicalRequest = [
    input.method,
    uriEncode(input.path, false),
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    input.payloadHash,
  ].join("\n");

  return { canonicalRequest, signedHeaders, headers, amzDate, dateStamp };
}

/**
 * Returns the headers to send: the caller's own, plus `x-amz-date`,
 * `x-amz-content-sha256`, `authorization`, and the session token when there is
 * one.
 *
 * Header names come back lower-cased, which is what they are signed as — sending
 * a differently-cased copy of one alongside would be a second header of the same
 * name and a guaranteed `SignatureDoesNotMatch`.
 */
export function signRequest(input: SignInput): Record<string, string> {
  const { credentials: creds, region, service } = input;
  const { canonicalRequest, signedHeaders, headers, amzDate, dateStamp } =
    canonicalize(input);

  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const signature = createHmac(
    "sha256",
    signingKey(creds.secretAccessKey, dateStamp, region, service)
  )
    .update(stringToSign, "utf8")
    .digest("hex");

  headers["authorization"] =
    `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return headers;
}
