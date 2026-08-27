/**
 * The people you talk to, and what you have ready for each of them.
 *
 * One object per person at `friends/<id>.json`, uploaded the same way the packs
 * are. This is the half of the notebook that makes it a notebook rather than a
 * deck of conversation cards: the thing you actually meant to ask — whether the
 * flat sale went through, how the hospital appointment was — is specific to one
 * person, and it is exactly what will not come to mind while they are looking
 * at you.
 */

import { CACHE, cached } from "../../core/cache.js";
import { decorate, loadMarks } from "../../core/marks.js";
import { isSafeId, refOf } from "../../core/refs.js";
import { getStore } from "../../core/storage/index.js";
import { parseTopic } from "../notebook/packs.js";
import type { Friend, FriendSummary, TopicCard } from "../../types.js";
import type { FriendView, PeopleView } from "./types.js";

const PREFIX = "friends/";

/**
 * The one import that crosses a module boundary, and why it is allowed.
 *
 * `parseTopic` comes from `notebook/`, because a topic is the same shape
 * wherever it is stored and two copies of its validation would drift — one of
 * them would keep accepting a topic with no opener long after the other stopped.
 * It is a pure function over a type declared in `src/types.ts`, so it carries no
 * dependency on the notebook module's store access, its routes or its cache. The
 * rule this respects is "no module may depend on another module's DATA"; sharing
 * a validator for a shared type is not that.
 */

/** Every person in the store, plus the files that would not parse. */
export function loadFriends(): Promise<{ friends: Friend[]; problems: string[] }> {
  return cached(CACHE.friends, async () => {
    const store = getStore();
    const keys = (await store.list(PREFIX)).filter((k) => k.endsWith(".json"));

    const friends: Friend[] = [];
    const problems: string[] = [];

    const raws = await Promise.all(
      keys.map(async (key) => ({ key, raw: await store.get(key) }))
    );

    for (const { key, raw } of raws) {
      if (raw === null) continue;
      const id = key.slice(PREFIX.length, -".json".length);
      try {
        friends.push(parseFriend(raw, id));
      } catch (error) {
        problems.push(`${key}: ${(error as Error).message}`);
      }
    }

    friends.sort((a, b) => a.name.localeCompare(b.name));
    return { friends, problems };
  });
}

/** One person by id, or null when there is no such object. */
export function loadFriend(id: string): Promise<Friend | null> {
  if (!isSafeId(id)) return Promise.resolve(null);
  return cached(CACHE.friend(id), async () => {
    const raw = await getStore().get(`${PREFIX}${id}.json`);
    if (raw === null) return null;
    return parseFriend(raw, id);
  });
}

/** Validates one person file. `id` comes from the key, for the same reason a
 *  pack's does: the file's location is what the links point at. */
export function parseFriend(raw: string, id: string): Friend {
  const body = JSON.parse(raw) as Partial<Friend>;
  if (!body || typeof body !== "object") throw new Error("not an object");
  if (typeof body.name !== "string" || !body.name.trim()) throw new Error("no name");

  const topics = Array.isArray(body.topics)
    ? body.topics.map((topic, i) => parseTopic(topic, `topics[${i}]`))
    : [];

  const seen = new Set<string>();
  for (const topic of topics) {
    if (seen.has(topic.id)) throw new Error(`duplicate topic id: ${topic.id}`);
    seen.add(topic.id);
  }

  const strings = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];

  return {
    id,
    name: body.name.trim(),
    emoji: typeof body.emoji === "string" ? body.emoji : undefined,
    note: typeof body.note === "string" ? body.note : undefined,
    packs: strings(body.packs).filter(isSafeId),
    topics,
    avoid: strings(body.avoid),
  };
}

/** One person's own topics as cards, undecorated. */
export const cardsOf = (friend: Friend): TopicCard[] =>
  friend.topics.map((topic) => ({
    ref: refOf("friend", friend.id, topic.id),
    topic,
    sourceId: friend.id,
    sourceTitle: friend.name,
    sourceEmoji: friend.emoji,
    personal: true,
    starred: false,
  }));

/** The people list. */
export async function peopleView(): Promise<PeopleView> {
  const [{ friends, problems }, marks] = await Promise.all([loadFriends(), loadMarks()]);

  const summaries: FriendSummary[] = friends.map((friend) => {
    const dates = friend.topics
      .map((t) => marks.used[refOf("friend", friend.id, t.id)])
      .filter((d): d is string => Boolean(d))
      .sort();

    return {
      id: friend.id,
      name: friend.name,
      emoji: friend.emoji,
      note: friend.note,
      count: friend.topics.length,
      // Their own topics plus the shelf they draw from. Counting the packs
      // themselves would mean reading them, so `reach` reports what this module
      // can actually see: how many packs back them up, not how many topics.
      reach: friend.packs.length,
      lastUsed: dates.at(-1),
    };
  });

  return { friends: summaries, problems };
}

/** One person, opened, with marks applied. */
export async function friendView(id: string): Promise<FriendView | null> {
  const [friend, marks] = await Promise.all([loadFriend(id), loadMarks()]);
  if (!friend) return null;

  const cards = decorate(cardsOf(friend), marks);
  const dates = cards
    .map((c) => c.usedAt)
    .filter((d): d is string => Boolean(d))
    .sort();

  return {
    id: friend.id,
    name: friend.name,
    emoji: friend.emoji,
    note: friend.note,
    packs: friend.packs,
    avoid: friend.avoid ?? [],
    cards,
    lastUsed: dates.at(-1),
  };
}
