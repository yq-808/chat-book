/**
 * Access control for the notebook.
 *
 * Three mutually exclusive modes, chosen by environment:
 *
 *   - **IAP** (`IAP_ENABLED=true`) — Identity-Aware Proxy sits in front of the
 *     service and does the Google sign-in at the edge; the app only accepts
 *     requests IAP forwarded (they carry `x-goog-iap-jwt-assertion`).
 *   - **Password** (`APP_PASSWORD` set, no IAP) — HTTP Basic over the whole site.
 *   - **Open** (neither) — no auth, for local development on a laptop.
 *
 * Worth being clear about why a notebook of chat topics is behind a login at
 * all: it holds your private conversation packs, personal notes on topics, and
 * the likes, dislikes, and style profile recorded from real conversations.
 * That is more revealing than most things people bother to protect.
 *
 * Comparisons run through `timingSafeEqual` over SHA-256 digests, so neither the
 * value nor its length leaks through response timing.
 */

import type { IncomingHttpHeaders } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";

/** Whether Identity-Aware Proxy fronts this service. */
export function iapEnabled(): boolean {
  return process.env.IAP_ENABLED?.trim() === "true";
}

/**
 * True when the request was forwarded by IAP.
 *
 * IAP injects `x-goog-iap-jwt-assertion` on every request it passes through.
 * Because the service is locked to IAP-only ingress (only the IAP service agent
 * holds `run.invoker`), nothing else can reach the container to forge it.
 */
export function checkIapForwarded(headers: IncomingHttpHeaders): boolean {
  return typeof headers["x-goog-iap-jwt-assertion"] === "string";
}

/**
 * Who is making this request, for the like history to record.
 *
 * The identity is IAP's: it signs the caller in at the edge with Google and
 * forwards `x-goog-authenticated-user-email`, which arrives prefixed with the
 * issuer — `accounts.google.com:someone@example.com`.
 *
 * The header is read ONLY when IAP is on, and that restriction is the whole
 * security of this function. Without IAP in front, nothing stops a caller
 * setting the header themselves, so trusting it off-IAP would mean any request
 * could write history under any name. Off-IAP the answer comes from the
 * configured login instead, and `"local"` when there is not one — which is a
 * laptop, where there is only one person anyway.
 */
export function requestUser(headers: IncomingHttpHeaders): string {
  if (iapEnabled()) {
    const raw = headers["x-goog-authenticated-user-email"];
    if (typeof raw === "string" && raw) {
      const colon = raw.indexOf(":");
      const email = colon === -1 ? raw : raw.slice(colon + 1);
      if (email) return email;
    }
  }
  return appCredentials()?.user ?? "local";
}

/** Constant-time string equality that also hides length differences. */
function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

export interface AppCredentials {
  user: string;
  password: string;
}

/** The configured login, or null when no password is set (auth off). */
export function appCredentials(): AppCredentials | null {
  const password = process.env.APP_PASSWORD?.trim();
  if (!password) return null;
  return { user: process.env.APP_USER?.trim() || "me", password };
}

/**
 * Checks an incoming `Authorization` header against the configured login.
 * Returns true when auth is disabled (no password configured).
 */
export function checkBasicAuth(header: string | undefined): boolean {
  const creds = appCredentials();
  if (!creds) return true; // auth disabled

  if (!header?.startsWith("Basic ")) return false;
  let decoded: string;
  try {
    decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
  } catch {
    return false;
  }

  const sep = decoded.indexOf(":");
  if (sep === -1) return false;
  const user = decoded.slice(0, sep);
  const password = decoded.slice(sep + 1);

  // Evaluate both halves regardless of the first result — no early return, so a
  // wrong username and a wrong password take the same time.
  const userOk = safeEqual(user, creds.user);
  const passOk = safeEqual(password, creds.password);
  return userOk && passOk;
}

/**
 * Guards against deploying an open notebook. On Cloud Run (`K_SERVICE` set)
 * either IAP or a password must be in force; refuse to start with neither
 * rather than publishing a notebook that records what you have said to whom.
 */
export function assertServerSecure(): void {
  if (process.env.K_SERVICE && !iapEnabled() && !appCredentials()) {
    throw new Error(
      "Refusing to start on Cloud Run without auth — set IAP_ENABLED=true " +
        "(behind Identity-Aware Proxy) or APP_PASSWORD, else the notebook " +
        "(and everyone named in it) would be publicly readable."
    );
  }
}
