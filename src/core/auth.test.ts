/**
 * Who a request is from.
 *
 * The one claim worth a test here is a security claim: the identity header is
 * read ONLY behind IAP. Off-IAP nothing stops a caller sending it themselves, so
 * a build that trusted it everywhere would let any request write like history
 * under anybody's name — and would pass every other kind of check, because the
 * happy path is identical.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { requestUser } from "./auth.js";

const KEYS = ["IAP_ENABLED", "APP_PASSWORD", "APP_USER"] as const;

/** Runs `body` with exactly `env` set, and restores the shell's own values. */
function withEnv(env: Partial<Record<(typeof KEYS)[number], string>>, body: () => void): void {
  const saved = KEYS.map((key) => [key, process.env[key]] as const);
  try {
    for (const key of KEYS) delete process.env[key];
    for (const [key, value] of Object.entries(env)) process.env[key] = value;
    body();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("behind IAP, the issuer prefix is stripped off the email", () => {
  withEnv({ IAP_ENABLED: "true" }, () => {
    assert.equal(
      requestUser({ "x-goog-authenticated-user-email": "accounts.google.com:me@example.com" }),
      "me@example.com"
    );
  });
});

test("an unprefixed IAP header is taken as-is", () => {
  withEnv({ IAP_ENABLED: "true" }, () => {
    assert.equal(requestUser({ "x-goog-authenticated-user-email": "me@example.com" }), "me@example.com");
  });
});

test("WITHOUT IAP the header is ignored — it is forgeable", () => {
  // The whole security of `requestUser`. Nothing sits in front of the app to
  // sign this header, so a caller could set it to anyone.
  withEnv({ APP_PASSWORD: "s3cret", APP_USER: "holder" }, () => {
    assert.equal(
      requestUser({ "x-goog-authenticated-user-email": "accounts.google.com:someone@else.com" }),
      "holder"
    );
  });
});

test("behind IAP with no header, it falls back rather than inventing a name", () => {
  withEnv({ IAP_ENABLED: "true" }, () => {
    assert.equal(requestUser({}), "local");
  });
});

test("with a password set, the configured login is the user", () => {
  withEnv({ APP_PASSWORD: "s3cret", APP_USER: "holder" }, () => {
    assert.equal(requestUser({}), "holder");
  });
});

test("with no auth at all, the user is local", () => {
  // A laptop, where there is only one person anyway.
  withEnv({}, () => {
    assert.equal(requestUser({}), "local");
  });
});
