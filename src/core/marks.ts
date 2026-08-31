/**
 * What you have liked.
 *
 * Cross-cutting rather than a module's own business: two modules render marks
 * (the picker weights on them, `chat-book packs` counts them) and one writes
 * them. Putting the store shape here means the `marks` module is only an HTTP
 * surface over it, and neither of the other two has to import that module to
 * show a like that is already on.
 *
 * There used to be a second mark — "Used it", which rested a topic for six weeks
 * so the same question would not reach the same people twice. It and the
 * cooldown it drove were removed; the like is the only mark there is. A `used`
 * key still sits in the stored object from before, and is simply not read — the
 * next write drops it, which is the whole of the migration.
 *
 * The like was called a star until it was not, and that rename reaches the
 * stored file: the deployed object still says `starred`. {@link loadMarks}
 * reads that key when `liked` is absent, and the next write puts it back under
 * the new name. Without the fallback the rename is silent data loss — the file
 * is the live record of what the holder has actually tapped, and `pnpm push`
 * deliberately cannot restore it from a laptop.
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
 * case that actually happens — a double-tap on the like, or two likes landing
 * together. It does NOT cover two instances writing at once; the app is
 * single-holder by design (see `core/auth.ts`), and the loss if it ever happened
 * is one like, recoverable by tapping it again.
 */

import { CACHE, cached, invalidatePrefix } from "./cache.js";
import { getStore } from "./storage/index.js";
import type { TopicCard, TopicRef } from "../types.js";

const KEY = "marks/index.json";

export interface Marks {
  /** Refs you have liked, newest first. */
  liked: TopicRef[];
}

const EMPTY: Marks = { liked: [] };

/**
 * The current marks, cached.
 *
 * A missing object is an empty set, not an error: a fresh bucket has never been
 * written to, and refusing to render the notebook until someone has liked
 * something would be an odd way to open.
 */
export function loadMarks(): Promise<Marks> {
  return cached(CACHE.marks, async () => {
    const raw = await getStore().get(KEY);
    if (!raw) return EMPTY;
    try {
      const parsed = JSON.parse(raw) as Partial<Marks> & { starred?: TopicRef[] };
      // `starred` is what this key was called before the like was a like. Read,
      // never written — see the note at the top of the file.
      const liked = parsed.liked ?? parsed.starred;
      return { liked: Array.isArray(liked) ? liked : [] };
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

/** Likes or unlikes one topic. */
export const setLiked = (ref: TopicRef, liked: boolean): Promise<Marks> =>
  update((marks) => ({
    ...marks,
    liked: liked
      ? [ref, ...marks.liked.filter((r) => r !== ref)]
      : marks.liked.filter((r) => r !== ref),
  }));

/** Applies likes to freshly-built cards. */
export function decorate(cards: TopicCard[], marks: Marks): TopicCard[] {
  const liked = new Set(marks.liked);
  return cards.map((card) => ({ ...card, liked: liked.has(card.ref) }));
}
