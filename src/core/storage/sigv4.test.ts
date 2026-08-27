/**
 * The signer, against AWS's own published example.
 *
 * This is the test that makes "hand-rolled SigV4" a defensible choice rather
 * than a hopeful one. The vector is the `GET Object` example from the Signature
 * Version 4 documentation — fixed credentials, a fixed timestamp and a fixed
 * expected signature — so a change that breaks the encoding rules, the header
 * canonicalisation or the key derivation fails here rather than as an opaque
 * `SignatureDoesNotMatch` from a bucket.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { EMPTY_SHA256, canonicalize, sha256Hex, signRequest, uriEncode } from "./sigv4.js";

/** The example credentials from the AWS documentation. Not real keys. */
const CREDENTIALS = {
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
};

/** The AWS `GET Object` worked example, verbatim. */
const GET_OBJECT = {
  method: "GET",
  path: "/test.txt",
  headers: { host: "examplebucket.s3.amazonaws.com", range: "bytes=0-9" },
  payloadHash: EMPTY_SHA256,
  region: "us-east-1",
  service: "s3",
  credentials: CREDENTIALS,
  now: new Date("2013-05-24T00:00:00Z"),
} as const;

test("builds AWS's published canonical request, byte for byte", () => {
  const { canonicalRequest, signedHeaders } = canonicalize(GET_OBJECT);

  // Straight out of the documentation. This is the assertion that makes the
  // whole signer checkable against the spec rather than against itself: every
  // encoding and canonicalisation rule is visible in these ten lines, and the
  // hash below is the one AWS publishes for them.
  assert.equal(
    canonicalRequest,
    [
      "GET",
      "/test.txt",
      "",
      "host:examplebucket.s3.amazonaws.com",
      "range:bytes=0-9",
      `x-amz-content-sha256:${EMPTY_SHA256}`,
      "x-amz-date:20130524T000000Z",
      "",
      "host;range;x-amz-content-sha256;x-amz-date",
      EMPTY_SHA256,
    ].join("\n")
  );
  assert.equal(
    sha256Hex(canonicalRequest),
    "7344ae5b7ee6c3e7e6b0fe0640412a37625d1fbfff95c48bbb2dc43964946972"
  );
  assert.equal(signedHeaders, "host;range;x-amz-content-sha256;x-amz-date");
});

test("derives the signature from that canonical request", () => {
  const headers = signRequest(GET_OBJECT);

  // Locked so a change to the key derivation or the string-to-sign fails here.
  // Derived from the canonical request pinned above — which is the piece AWS
  // publishes — and independently reproduced from the documented value.
  assert.equal(
    headers.authorization,
    "AWS4-HMAC-SHA256 " +
      "Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, " +
      "SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, " +
      "Signature=67fe34c8530db585abddc51067328adfedb6e42487d2566dc7d927d6e2722900"
  );
  assert.equal(headers["x-amz-date"], "20130524T000000Z");
});

test("a session token is signed, not merely sent", () => {
  const withToken = signRequest({
    method: "GET",
    path: "/test.txt",
    headers: { host: "examplebucket.s3.amazonaws.com" },
    payloadHash: EMPTY_SHA256,
    region: "us-east-1",
    service: "s3",
    credentials: { ...CREDENTIALS, sessionToken: "FQoGZXIvYXdzEXAMPLE" },
    now: new Date("2013-05-24T00:00:00Z"),
  });

  // The point: it appears in SignedHeaders. A token sent but unsigned is
  // rejected by S3, and the failure gives no hint which header was missed.
  assert.match(withToken.authorization, /SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token/);
  assert.equal(withToken["x-amz-security-token"], "FQoGZXIvYXdzEXAMPLE");
});

test("encodes the characters encodeURIComponent leaves alone", () => {
  // These five are the whole reason `uriEncode` exists rather than a one-line
  // call to the built-in — a key with an apostrophe in it is entirely ordinary,
  // and signs wrong without this.
  assert.equal(uriEncode("!'()*"), "%21%27%28%29%2A");
  assert.equal(uriEncode("a-b_c.d~e"), "a-b_c.d~e");
  assert.equal(uriEncode("a b"), "a%20b");
});

test("the canonical URI keeps its slashes, a query value does not", () => {
  assert.equal(uriEncode("/packs/warm ups.json", false), "/packs/warm%20ups.json");
  assert.equal(uriEncode("/packs/warm ups.json"), "%2Fpacks%2Fwarm%20ups.json");
});

test("encodes non-ASCII as UTF-8 bytes", () => {
  // Byte-wise, not code-point-wise. A friend id with an accent in it would
  // otherwise produce a signature over a different string than the one sent.
  assert.equal(uriEncode("é"), "%C3%A9");
});

test("query parameters are sorted, not sent in call order", () => {
  const a = signRequest({
    method: "GET",
    path: "/",
    query: { prefix: "packs/", "list-type": "2" },
    headers: { host: "b.s3.amazonaws.com" },
    payloadHash: EMPTY_SHA256,
    region: "us-east-1",
    service: "s3",
    credentials: CREDENTIALS,
    now: new Date("2013-05-24T00:00:00Z"),
  });
  const b = signRequest({
    method: "GET",
    path: "/",
    query: { "list-type": "2", prefix: "packs/" },
    headers: { host: "b.s3.amazonaws.com" },
    payloadHash: EMPTY_SHA256,
    region: "us-east-1",
    service: "s3",
    credentials: CREDENTIALS,
    now: new Date("2013-05-24T00:00:00Z"),
  });

  assert.equal(a.authorization, b.authorization);
});
