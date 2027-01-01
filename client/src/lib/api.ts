// Typed wrappers over the app's JSON API. One place that knows the routes
// there are, bounded poor-network timeouts, captive-portal detection, the IAP
// session-expiry convention, and the error shape, instead of bare fetches
// scattered through the page.

import type {
  CatalogResponse,
  Depth,
  FeedbackSyncEvent,
  ListenStatus,
  ListenSuggestResponse,
  MarkActionKind,
  Marks,
  PickView,
  Tone,
  UserPersonaPromptHint,
} from "./types";

const IAP_RELOAD_GUARD_KEY = "chatbook:iap-reload-at";
const IAP_RELOAD_COOLDOWN_MS = 15_000;
const MAX_RETRY_AFTER_MS = 60_000;

export const DEFAULT_API_TIMEOUTS = {
  getCatalog: 8_000,
  syncFeedback: 8_000,
  getListenStatus: 6_000,
  suggestFromAudio: 15_000,
  getPick: 6_000,
  setMark: 8_000,
} as const;

export type PoorNetworkReason =
  | "timeout"
  | "captive-portal"
  | "http-transient"
  | "network";

export class PoorNetworkError extends Error {
  readonly reason: PoorNetworkReason;
  readonly status?: number;
  readonly url?: string;
  readonly retryAfterMs?: number;

  constructor(
    message: string,
    opts: {
      reason: PoorNetworkReason;
      status?: number;
      url?: string;
      retryAfterMs?: number;
    }
  ) {
    super(message);
    this.name = "PoorNetworkError";
    this.reason = opts.reason;
    this.status = opts.status;
    this.url = opts.url;
    this.retryAfterMs = opts.retryAfterMs;
  }
}

export class NetworkTimeoutError extends PoorNetworkError {
  readonly timeoutMs: number;

  constructor(timeoutMs: number, url?: string) {
    super(`Request timed out after ${timeoutMs}ms${url ? ` (${url})` : ""}`, {
      reason: "timeout",
      url,
    });
    this.name = "NetworkTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

export class ApiHttpError extends Error {
  readonly status: number;
  readonly url: string;

  constructor(message: string, status: number, url: string) {
    super(message);
    this.name = "ApiHttpError";
    this.status = status;
    this.url = url;
  }
}

export interface ApiRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  keepalive?: boolean;
}

function normalizeOptions(
  options?: AbortSignal | ApiRequestOptions
): ApiRequestOptions {
  if (!options) return {};
  if (
    (typeof AbortSignal !== "undefined" && options instanceof AbortSignal) ||
    (typeof options === "object" &&
      "aborted" in options &&
      "addEventListener" in options)
  ) {
    return { signal: options as AbortSignal };
  }
  return options;
}

function createAbortError(reason?: unknown): unknown {
  if (isCallerAbortError(reason)) return reason;
  if (typeof DOMException !== "undefined") {
    return new DOMException("The operation was aborted.", "AbortError");
  }
  return Object.assign(new Error("The operation was aborted."), {
    name: "AbortError",
  });
}

export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs = Date.now()
): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;

  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.round(seconds * 1_000));
  }

  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, parsedDate - nowMs));
  }

  return undefined;
}

export function isCallerAbortError(err: unknown): boolean {
  if (err instanceof PoorNetworkError) return false;
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { name?: unknown }).name === "AbortError"
  );
}

export function isAuthError(err: unknown): boolean {
  if (!err || isCallerAbortError(err) || err instanceof PoorNetworkError) {
    return false;
  }
  if (typeof err === "object") {
    const status = (err as { status?: unknown }).status;
    if (status === 401 || status === 403) return true;
  }
  if (err instanceof Error) {
    return /^(?:401|403)\b/i.test(err.message) || /\biap session expired\b/i.test(err.message);
  }
  return false;
}

export function isPoisonPillError(err: unknown): boolean {
  if (
    !err ||
    isCallerAbortError(err) ||
    err instanceof PoorNetworkError ||
    isAuthError(err)
  ) {
    return false;
  }
  if (typeof err === "object") {
    const status = (err as { status?: unknown }).status;
    if (
      typeof status === "number" &&
      status >= 400 &&
      status < 500 &&
      status !== 401 &&
      status !== 403 &&
      status !== 408 &&
      status !== 429
    ) {
      return true;
    }
  }
  if (err instanceof Error) {
    return /^(?:400|404|405|409|410|413|415|422)\b/.test(err.message);
  }
  return false;
}

export function isTransientNetworkError(err: unknown): boolean {
  if (!err || isCallerAbortError(err)) return false;
  if (err instanceof PoorNetworkError) return true;
  if (err instanceof TypeError) return true;

  if (typeof err === "object") {
    const status = (err as { status?: unknown }).status;
    if (
      typeof status === "number" &&
      (status === 408 || status === 429 || (status >= 500 && status <= 599))
    ) {
      return true;
    }
  }

  if (err instanceof Error) {
    const msg = err.message;
    if (
      /^(?:408|429|5\d\d)\b/i.test(msg) ||
      /\b(?:500|502|503|504|408|429)\b/.test(msg) ||
      /\b(?:network down|network error|failed to fetch|load failed|transient sync outage|timed? out|captive portal|econnreset|etimedout)\b/i.test(
        msg
      )
    ) {
      return true;
    }
  }

  return false;
}

interface ApiFetchOptions extends RequestInit {
  /** When true, allow automatic `window.location.reload()` on IAP 401 expiry (defaults to false). */
  reloadOn401?: boolean;
  /** Upper-bound request timeout in milliseconds (Safari-safe manual AbortController, covering headers + body). */
  timeoutMs?: number;
}

/**
 * Shared fetch + body-consumption wrapper for same-origin API calls.
 *
 * Always sends `X-Requested-With: XMLHttpRequest` and `redirect: "manual"` so
 * Google Identity-Aware Proxy or gateway redirects surface deterministically as
 * `401` (`ApiHttpError`) without CORS retry loops or unintended page reloads,
 * and keeps a Safari-safe `AbortController` timeout active across both response
 * headers and `res.json()` body reads so lie-fi sockets never hang mid-stream.
 */
async function apiRequest<T>(
  input: string,
  init: ApiFetchOptions,
  consume: (res: Response, url: string) => Promise<T>
): Promise<T> {
  const {
    reloadOn401 = false,
    timeoutMs,
    signal: callerSignal,
    ...fetchInit
  } = init;
  const headers = new Headers(fetchInit.headers);
  headers.set("x-requested-with", "XMLHttpRequest");

  if (callerSignal?.aborted) {
    throw createAbortError(callerSignal.reason);
  }

  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const onCallerAbort = (): void => {
    controller.abort(callerSignal?.reason);
  };

  if (callerSignal) {
    callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  }

  if (
    typeof timeoutMs === "number" &&
    Number.isFinite(timeoutMs) &&
    timeoutMs >= 0
  ) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }

  try {
    const res = await fetch(input, {
      ...fetchInit,
      redirect: "manual",
      headers,
      signal: controller.signal,
    });

    if (
      res.type === "opaqueredirect" ||
      (res.status >= 300 && res.status < 400)
    ) {
      throw new ApiHttpError("401 IAP redirect", 401, input);
    }

    if (
      reloadOn401 &&
      res.status === 401 &&
      !res.headers.get("www-authenticate")
    ) {
      try {
        const last = Number(
          window.sessionStorage.getItem(IAP_RELOAD_GUARD_KEY) ?? "0"
        );
        if (Date.now() - last > IAP_RELOAD_COOLDOWN_MS) {
          window.sessionStorage.setItem(
            IAP_RELOAD_GUARD_KEY,
            String(Date.now())
          );
          window.location.reload();
        }
      } catch {
        // sessionStorage may be blocked in strict private modes; fall through to error.
      }
    }

    return await consume(res, input);
  } catch (err) {
    if (timedOut) {
      throw new NetworkTimeoutError(timeoutMs ?? 0, input);
    }
    if (callerSignal?.aborted) {
      throw isCallerAbortError(err) ? err : createAbortError(callerSignal.reason);
    }
    throw err;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (callerSignal) {
      callerSignal.removeEventListener("abort", onCallerAbort);
    }
  }
}

async function failure(res: Response, url: string): Promise<Error> {
  const fallback = `${res.status} ${res.statusText}`.trim();
  let msg = fallback;
  try {
    const ct = (res.headers.get("content-type") ?? "").toLowerCase();
    if (ct.includes("application/json")) {
      const body = (await res.json()) as { error?: unknown };
      if (typeof body?.error === "string" && body.error) {
        msg = body.error;
      }
    }
  } catch (err) {
    if (isCallerAbortError(err)) throw err;
    // Non-JSON or truncated error body; keep status fallback.
  }

  if (res.status === 408 || res.status === 429 || res.status >= 500) {
    const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
    return new PoorNetworkError(msg, {
      reason: "http-transient",
      status: res.status,
      url,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    });
  }

  return new ApiHttpError(msg, res.status, url);
}

async function readJson<T>(
  res: Response,
  url: string,
  validate?: (value: unknown) => value is T
): Promise<T> {
  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  if (res.redirected || !contentType.includes("application/json")) {
    throw new PoorNetworkError(`Unexpected non-JSON response from ${url}`, {
      reason: "captive-portal",
      status: res.status,
      url,
    });
  }

  let data: unknown;
  try {
    data = await res.json();
  } catch (err) {
    if (isCallerAbortError(err)) throw err;
    throw new PoorNetworkError(`Malformed JSON payload from ${url}`, {
      reason: "captive-portal",
      status: res.status,
      url,
    });
  }

  if (validate && !validate(data)) {
    throw new PoorNetworkError(`Malformed JSON payload from ${url}`, {
      reason: "captive-portal",
      status: res.status,
      url,
    });
  }

  return data as T;
}

function isCatalogResponse(value: unknown): value is CatalogResponse {
  if (value === null || typeof value !== "object") return false;
  const b = value as { cards?: unknown; marks?: unknown };
  return (
    Array.isArray(b.cards) && b.marks !== null && typeof b.marks === "object"
  );
}

function isSyncFeedbackResponse(
  value: unknown
): value is {
  ok: boolean;
  applied: number;
  marks: Marks;
  shown?: Record<string, string>;
  userKey?: string;
} {
  if (value === null || typeof value !== "object") return false;
  return typeof (value as { ok?: unknown }).ok === "boolean";
}

function isListenStatus(value: unknown): value is ListenStatus {
  if (value === null || typeof value !== "object") return false;
  return typeof (value as { configured?: unknown }).configured === "boolean";
}

function isListenSuggestResponse(
  value: unknown
): value is ListenSuggestResponse {
  if (value === null || typeof value !== "object") return false;
  return Array.isArray((value as { cards?: unknown }).cards);
}

function isPickView(value: unknown): value is PickView {
  return value !== null && typeof value === "object" && "card" in value;
}

export interface PickQuery {
  tone?: Tone;
  exclude?: string[];
}

/** Deal one topic (cold-start fallback; never reloads the page on 401). */
export async function getPick(
  query: PickQuery = {},
  options?: AbortSignal | ApiRequestOptions
): Promise<PickView> {
  const { signal, timeoutMs = DEFAULT_API_TIMEOUTS.getPick } =
    normalizeOptions(options);
  const params = new URLSearchParams();
  if (query.tone) params.set("tone", query.tone);
  if (query.exclude?.length) params.set("exclude", query.exclude.join(","));
  const qs = params.toString();
  const url = `/api/pick${qs ? `?${qs}` : ""}`;

  return apiRequest(
    url,
    { signal, timeoutMs, reloadOn401: false },
    async (res, u) => {
      if (!res.ok) throw await failure(res, u);
      return readJson<PickView>(res, u, isPickView);
    }
  );
}

/** Hydrate the full topic catalog and server feedback marks in the background. */
export async function getCatalog(
  options?: AbortSignal | ApiRequestOptions
): Promise<CatalogResponse> {
  const { signal, timeoutMs = DEFAULT_API_TIMEOUTS.getCatalog } =
    normalizeOptions(options);
  const url = "/api/catalog";

  return apiRequest(
    url,
    { signal, timeoutMs, reloadOn401: false },
    async (res, u) => {
      if (!res.ok) throw await failure(res, u);
      return readJson<CatalogResponse>(res, u, isCatalogResponse);
    }
  );
}

export type MarkChange =
  | { liked: boolean }
  | {
      kind: MarkActionKind;
      opener?: string;
      sourceId?: string;
      sourceTitle?: string;
      depth?: Depth;
      tags?: string[];
      at?: string;
    };

/** Record a single feedback mark directly (legacy & rich format). */
export async function setMark(
  ref: string,
  change: MarkChange,
  options?: AbortSignal | ApiRequestOptions
): Promise<void> {
  const { signal, timeoutMs = DEFAULT_API_TIMEOUTS.setMark } =
    normalizeOptions(options);
  const url = "/api/marks";

  await apiRequest(
    url,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ref, ...change }),
      signal,
      timeoutMs,
      reloadOn401: true,
    },
    async (res, u) => {
      if (!res.ok) throw await failure(res, u);
    }
  );
}

/** Idempotently replay queued offline feedback operations in the background. */
export async function syncFeedback(
  events: FeedbackSyncEvent[],
  options?: AbortSignal | ApiRequestOptions
): Promise<{
  ok: boolean;
  applied: number;
  marks: Marks;
  shown?: Record<string, string>;
  userKey?: string;
}> {
  const {
    signal,
    timeoutMs = DEFAULT_API_TIMEOUTS.syncFeedback,
    keepalive,
  } = normalizeOptions(options);
  const url = "/api/feedback/sync";

  return apiRequest(
    url,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ events }),
      signal,
      timeoutMs,
      ...(keepalive ? { keepalive: true } : {}),
      reloadOn401: false,
    },
    async (res, u) => {
      if (!res.ok) throw await failure(res, u);
      return readJson(res, u, isSyncFeedbackResponse);
    }
  );
}

/** Check whether server-side ambient AI listening is configured and enabled. */
export async function getListenStatus(
  options?: AbortSignal | ApiRequestOptions
): Promise<ListenStatus> {
  const { signal, timeoutMs = DEFAULT_API_TIMEOUTS.getListenStatus } =
    normalizeOptions(options);
  const url = "/api/listen/status";

  return apiRequest(
    url,
    { signal, timeoutMs, reloadOn401: false },
    async (res, u) => {
      if (res.status === 404) {
        return { configured: false, models: [], maxAudioBytes: 0 };
      }
      if (!res.ok) throw await failure(res, u);
      return readJson<ListenStatus>(res, u, isListenStatus);
    }
  );
}

export interface ListenSuggestPayload {
  audioBase64: string;
  mimeType: string;
  tone?: Tone;
  recentOpeners?: string[];
  previousHeard?: string;
  dislikedOpeners?: string[];
  cooldownOpeners?: string[];
  userPersona?: UserPersonaPromptHint;
}

/** Send a short recorded window of the room and get next-topic suggestions. */
export async function suggestFromAudio(
  payload: ListenSuggestPayload,
  options?: AbortSignal | ApiRequestOptions
): Promise<ListenSuggestResponse> {
  const { signal, timeoutMs = DEFAULT_API_TIMEOUTS.suggestFromAudio } =
    normalizeOptions(options);
  const url = "/api/listen/suggest";

  return apiRequest(
    url,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal,
      timeoutMs,
      reloadOn401: false,
    },
    async (res, u) => {
      if (!res.ok) throw await failure(res, u);
      return readJson<ListenSuggestResponse>(res, u, isListenSuggestResponse);
    }
  );
}
