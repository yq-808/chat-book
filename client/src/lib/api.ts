// Typed wrappers over the app's JSON API. One place that knows the routes
// there are, the IAP session-expiry convention, and the error shape, instead of
// bare fetches scattered through the page.

import type { ListenStatus, ListenSuggestResponse, PickView, Tone } from "./types";

const IAP_RELOAD_GUARD_KEY = "chatbook:iap-reload-at";
const IAP_RELOAD_COOLDOWN_MS = 15_000;

interface ApiFetchOptions extends RequestInit {
  /** When false, suppress automatic `window.location.reload()` on IAP 401 expiry. */
  reloadOn401?: boolean;
}

/**
 * Shared fetch wrapper for same-origin API calls.
 *
 * Always sends `X-Requested-With: XMLHttpRequest` so Google Identity-Aware
 * Proxy answers an expired session with a clean 401 instead of a cross-origin
 * redirect that `fetch` cannot follow on mobile Safari/Chrome. When a 401
 * arrives without a Basic-auth challenge header on foreground user actions,
 * reload once to re-trigger the edge Google sign-in.
 */
async function apiFetch(input: string, init: ApiFetchOptions = {}): Promise<Response> {
  const { reloadOn401 = true, ...fetchInit } = init;
  const headers = new Headers(fetchInit.headers);
  headers.set("x-requested-with", "XMLHttpRequest");

  const res = await fetch(input, { ...fetchInit, headers });

  if (reloadOn401 && res.status === 401 && !res.headers.get("www-authenticate")) {
    try {
      const last = Number(window.sessionStorage.getItem(IAP_RELOAD_GUARD_KEY) ?? "0");
      if (Date.now() - last > IAP_RELOAD_COOLDOWN_MS) {
        window.sessionStorage.setItem(IAP_RELOAD_GUARD_KEY, String(Date.now()));
        window.location.reload();
      }
    } catch {
      // sessionStorage may be blocked in strict private modes; fall through to error.
    }
  }

  return res;
}

/**
 * The message a failed request should carry.
 *
 * Every error route answers `{ error: "..." }`, and they are written FOR the
 * reader. Falls back to the status when the body is not JSON.
 */
async function failure(res: Response): Promise<Error> {
  const fallback = `${res.status} ${res.statusText}`;
  try {
    const body = (await res.json()) as { error?: unknown };
    return new Error(typeof body.error === "string" && body.error ? body.error : fallback);
  } catch {
    return new Error(fallback);
  }
}

export interface PickQuery {
  /** The one dimension the picker page offers. */
  tone?: Tone;
  /** Refs already seen this sitting, so "Next" moves on. */
  exclude?: string[];
}

/** Deal one topic. */
export async function getPick(query: PickQuery = {}): Promise<PickView> {
  const params = new URLSearchParams();
  if (query.tone) params.set("tone", query.tone);
  if (query.exclude?.length) params.set("exclude", query.exclude.join(","));
  const qs = params.toString();

  const res = await apiFetch(`/api/pick${qs ? `?${qs}` : ""}`);
  if (!res.ok) throw await failure(res);
  return (await res.json()) as PickView;
}

/**
 * Like a topic, or unlike it.
 *
 * The only mark there is — "Used it" and the six-week cooldown behind it were
 * removed. Nothing lists marks, so the answer is an acknowledgement and the
 * caller wants only that it landed: the like on the card has already moved.
 */
export async function setMark(
  ref: string,
  change: { liked: boolean }
): Promise<void> {
  const res = await apiFetch("/api/marks", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ref, ...change }),
  });
  if (!res.ok) throw await failure(res);
}

/** Check whether server-side ambient AI listening is configured and enabled. */
export async function getListenStatus(signal?: AbortSignal): Promise<ListenStatus> {
  const res = await apiFetch("/api/listen/status", { signal, reloadOn401: false });
  if (res.status === 404) {
    return { configured: false, models: [], maxAudioBytes: 0 };
  }
  if (!res.ok) throw await failure(res);
  return (await res.json()) as ListenStatus;
}

export interface ListenSuggestPayload {
  audioBase64: string;
  mimeType: string;
  tone?: Tone;
  recentOpeners?: string[];
  previousHeard?: string;
}

/** Send a short recorded window of the room and get next-topic suggestions. */
export async function suggestFromAudio(
  payload: ListenSuggestPayload,
  signal?: AbortSignal
): Promise<ListenSuggestResponse> {
  const res = await apiFetch("/api/listen/suggest", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal,
    reloadOn401: false,
  });
  if (!res.ok) throw await failure(res);
  return (await res.json()) as ListenSuggestResponse;
}
