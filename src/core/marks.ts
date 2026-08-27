/**
 * What you have starred, and what you have already used.
 *
 * Cross-cutting rather than a module's own business: three modules render marks
 * (the shelf counts them, the friends list dates them, the picker weights on
 * them) and one writes them. Putting the store shape here means the `marks`
 * module is only an HTTP surface over it, and none of the other three has to
 * import that module to show a filled-in star.
 *
 * ## Why one object rather than one per mark
 *
 * A key per mark would be race-free by construction, and is what the sibling
 * project does for its append-only ledger. It is the wrong shape here: the
 * picker weights EVERY candidate on its marks, so a per-mark layout turns one
 * page load into a `list` plus an unbounded fan-out of `get`s against a bucket.
 * One object is one round trip, and the whole file is a few kB even after years
 * of tapping.
 *
 * The cost is that a write is read-modify-write, so two of them racing lose one.
 * {@link writeQueue} serialises the writes this process makes, which covers the
 * case that actually happens — a double-tap, or a star and a "used" landing
 * together. It does NOT cover two instances writing at once; the app is
 * single-holder by design (see `core/auth.ts`), and the loss if it ever happened
 * is one star, recoverable by tapping it again.
 */

import { CACHE, cached, invalidatePrefix } from "./cache.js";
import { getStore } from "./storage/index.js";
import type { TopicCard, TopicRef } from "../types.js";

const KEY = "marks/index.json";

export interface Marks {
  /** Refs you have starred, newest first. */
  starred: TopicRef[];
  /** Ref -> ISO date it was last marked used. */
  used: Record<TopicRef, string>;
}

const EMPTY: Marks = { starred: [], used: {} };

/**
 * The current marks, cached.
 *
 * A missing object is an empty set, not an error: a fresh bucket has never been
 * written to, and refusing to render the notebook until someone has starred
 * something would be an odd way to open.
 */
export function loadMarks(): Promise<Marks> {
  return cached(CACHE.marks, async () => {
    const raw = await getStore().get(KEY);
    if (!raw) return EMPTY;
    try {
      const parsed = JSON.parse(raw) as Partial<Marks>;
      return {
        starred: Array.isArray(parsed.starred) ? parsed.starred : [],
        used: typeof parsed.used === "object" && parsed.used ? parsed.used : {},
      };
    } catch {
      // A corrupt marks file must not take the notebook down with it. The
      // topics are the content; the marks are a garnish on them.
      console.error(`[marks] ${KEY} is not valid JSON — starting from empty`);
      return EMPTY;
    }
  });
}

/** Serialises this process's writes; see the note at the top of the file. */
let writeQueue: Promise<unknown> = Promise.resolve();

/** Read, apply `change`, write, and return the result — one at a time. */
function update(change: (marks: Marks) => Marks): Promise<Marks> {
  const next = writeQueue.then(async () => {
    const current = await loadMarks();
    const updated = change(current);
    await getStore().put(KEY, JSON.stringify(updated, null, 2));
    // Every module's view of a mark is now stale, including the picker's
    // weighting. One prefix, cleared in one place.
    invalidatePrefix(CACHE.marks);
    return updated;
  });
  // Keep the chain alive past a failure: one rejected write must not wedge every
  // later one. The rejection still reaches THIS caller.
  writeQueue = next.catch(() => undefined);
  return next;
}

/** Stars or unstars one topic. */
export const setStarred = (ref: TopicRef, starred: boolean): Promise<Marks> =>
  update((marks) => ({
    ...marks,
    starred: starred
      ? [ref, ...marks.starred.filter((r) => r !== ref)]
      : marks.starred.filter((r) => r !== ref),
  }));

/**
 * Records that a topic was actually used, which is what stops the picker
 * offering it again next week.
 *
 * `at` is overridable so a test can assert on dated behaviour without waiting a
 * month for it, and so the CLI can backfill a conversation you had yesterday.
 */
export const setUsed = (ref: TopicRef, at: Date = new Date()): Promise<Marks> =>
  update((marks) => ({
    ...marks,
    used: { ...marks.used, [ref]: at.toISOString().slice(0, 10) },
  }));

/** Forgets that a topic was used — an undo for a mis-tap. */
export const clearUsed = (ref: TopicRef): Promise<Marks> =>
  update((marks) => {
    const used = { ...marks.used };
    delete used[ref];
    return { ...marks, used };
  });

/** Applies stars and dates to freshly-built cards. */
export function decorate(cards: TopicCard[], marks: Marks): TopicCard[] {
  const starred = new Set(marks.starred);
  return cards.map((card) => ({
    ...card,
    starred: starred.has(card.ref),
    usedAt: marks.used[card.ref],
  }));
}

/** Whole days since `isoDate`, or null when it is absent or unparseable. */
export function daysSince(isoDate: string | undefined, now = Date.now()): number | null {
  if (!isoDate) return null;
  const then = Date.parse(isoDate);
  if (Number.isNaN(then)) return null;
  return Math.floor((now - then) / 86_400_000);
}
