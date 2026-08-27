/**
 * A tiny in-memory TTL cache for the store reads behind every page.
 *
 * This is a multi-page app: every navigation re-hits the JSON API, and the
 * notebook lives in a bucket — so `/` and `/notebook` and `/friends` would each
 * pay a round trip to S3 for the same set of objects. That is the difference
 * between a card appearing instantly and a card appearing after a beat, and the
 * whole premise of this app is that the beat is the problem.
 *
 * It caches the *promise*, not the resolved value, so concurrent requests for
 * the same key share one in-flight read rather than each starting their own. A
 * rejected promise is evicted immediately, so a transient failure never sticks
 * for the whole window.
 *
 * In-process only — a module-level Map. Nothing is persisted.
 */

/** The default window. Packs are uploaded ahead of time and change rarely, so
 *  this can be generous; anything that WRITES invalidates its own key anyway. */
const DEFAULT_TTL_MS = 10 * 60 * 1000;

interface Entry {
  promise: Promise<unknown>;
  /** Epoch ms after which this entry is stale and must be recomputed. */
  expires: number;
}

const store = new Map<string, Entry>();

/**
 * Returns the cached promise for `key` when it is still fresh, otherwise runs
 * `produce`, caches its promise for `ttlMs`, and returns it. A rejection evicts
 * the entry so the next call retries rather than serving a stuck failure.
 */
export function cached<T>(
  key: string,
  produce: () => Promise<T>,
  ttlMs: number = DEFAULT_TTL_MS
): Promise<T> {
  const hit = store.get(key);
  if (hit && hit.expires > Date.now()) return hit.promise as Promise<T>;

  const promise = produce();
  const entry: Entry = { promise, expires: Date.now() + ttlMs };
  store.set(key, entry);
  // Don't let a failure stick for the whole window. Only evict if this exact
  // entry is still current — a later successful write must not be clobbered.
  promise.catch(() => {
    if (store.get(key) === entry) store.delete(key);
  });
  return promise;
}

/** Drops every cached read — the escape hatch behind `?fresh=1`, and what a
 *  freshly-uploaded pack needs to become visible without a redeploy. */
export function dropAllCaches(): void {
  store.clear();
}

/** Drops one key so the next read recomputes. */
export function invalidate(key: string): void {
  store.delete(key);
}

/** Drops every key beginning with `prefix`. */
export function invalidatePrefix(prefix: string): void {
  for (const key of store.keys()) {
    if (key.startsWith(prefix)) store.delete(key);
  }
}

/**
 * The cache key namespace, in one place.
 *
 * Shared rather than module-private for one reason: starring a topic changes
 * what the notebook shelf shows (its starred count), what the friends list
 * shows, and what the picker weights — three modules, one write. A module
 * reaching into a sibling to clear its cache would be a dependency; agreeing on
 * the key namespace here is not.
 */
export const CACHE = {
  packs: "packs:",
  pack: (id: string): string => `packs:one:${id}`,
  friends: "friends:",
  friend: (id: string): string => `friends:one:${id}`,
  marks: "marks:",
} as const;
