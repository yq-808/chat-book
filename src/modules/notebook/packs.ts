/**
 * Reading the shared packs out of the store.
 *
 * A pack is one object at `packs/<id>.json`, uploaded ahead of time (see
 * `scripts/` and `pnpm push`). Nothing here writes one: the packs are content,
 * authored elsewhere, and the app's job is to hand you one topic out of them at
 * the moment you need it.
 */

import { CACHE, cached } from "../../core/cache.js";
import { decorate, loadMarks } from "../../core/marks.js";
import { isSafeId, refOf } from "../../core/refs.js";
import { getStore } from "../../core/storage/index.js";
import type { Pack, PackSummary, Topic, TopicCard } from "../../types.js";
import type { PackView, ShelfView } from "./types.js";

const PREFIX = "packs/";

/** Every pack in the store, plus the files that would not parse. */
export function loadPacks(): Promise<{ packs: Pack[]; problems: string[] }> {
  return cached(CACHE.packs, async () => {
    const store = getStore();
    const keys = (await store.list(PREFIX)).filter((k) => k.endsWith(".json"));

    const packs: Pack[] = [];
    const problems: string[] = [];

    // Read in parallel: a dozen packs against a bucket is a dozen round trips,
    // and doing them in sequence is the difference between one latency and
    // twelve of them stacked.
    const raws = await Promise.all(
      keys.map(async (key) => ({ key, raw: await store.get(key) }))
    );

    for (const { key, raw } of raws) {
      if (raw === null) continue; // listed then deleted — nothing to report
      const id = key.slice(PREFIX.length, -".json".length);
      try {
        packs.push(parsePack(raw, id));
      } catch (error) {
        problems.push(`${key}: ${(error as Error).message}`);
      }
    }

    packs.sort((a, b) => a.title.localeCompare(b.title));
    return { packs, problems };
  });
}

/** One pack by id, or null when there is no such object. */
export function loadPack(id: string): Promise<Pack | null> {
  if (!isSafeId(id)) return Promise.resolve(null);
  return cached(CACHE.pack(id), async () => {
    const raw = await getStore().get(`${PREFIX}${id}.json`);
    if (raw === null) return null;
    return parsePack(raw, id);
  });
}

/**
 * Validates one pack file.
 *
 * Strict about the two fields the app cannot work without — an id and a topic
 * with something to say — and forgiving about the rest, because these files are
 * written by a person. A missing emoji is a blank tile; a missing `opener` is a
 * card that hands you nothing at the exact moment you needed something, which is
 * worse than the pack not loading at all.
 *
 * `id` comes from the KEY rather than the body: the file's location is what the
 * links point at, and a body claiming a different id would produce a pack that
 * renders but cannot be opened.
 */
export function parsePack(raw: string, id: string): Pack {
  const body = JSON.parse(raw) as Partial<Pack>;
  if (!body || typeof body !== "object") throw new Error("not an object");
  if (!Array.isArray(body.topics)) throw new Error("no topics array");

  const topics = body.topics.map((topic, i) => parseTopic(topic, `topics[${i}]`));
  const seen = new Set<string>();
  for (const topic of topics) {
    // Two topics sharing an id share a star and a used-date, so one would
    // silently mark the other.
    if (seen.has(topic.id)) throw new Error(`duplicate topic id: ${topic.id}`);
    seen.add(topic.id);
  }

  return {
    id,
    title: typeof body.title === "string" && body.title ? body.title : id,
    blurb: typeof body.blurb === "string" ? body.blurb : "",
    emoji: typeof body.emoji === "string" && body.emoji ? body.emoji : "📓",
    topics,
  };
}

/** Validates one topic. Shared with the friends module, which stores the same
 *  shape inside a different file. */
export function parseTopic(input: unknown, where: string): Topic {
  const topic = input as Partial<Topic>;
  if (!topic || typeof topic !== "object") throw new Error(`${where}: not an object`);
  if (typeof topic.id !== "string" || !topic.id) throw new Error(`${where}: no id`);
  if (typeof topic.opener !== "string" || !topic.opener.trim()) {
    throw new Error(`${where} (${topic.id}): no opener`);
  }

  const depth =
    topic.depth === "light" || topic.depth === "medium" || topic.depth === "deep"
      ? topic.depth
      : "medium";

  return {
    id: topic.id,
    opener: topic.opener.trim(),
    followups: Array.isArray(topic.followups)
      ? topic.followups.filter((f): f is string => typeof f === "string" && !!f.trim())
      : undefined,
    depth,
    tags: Array.isArray(topic.tags)
      ? topic.tags.filter((t): t is string => typeof t === "string")
      : undefined,
    note: typeof topic.note === "string" ? topic.note : undefined,
  };
}

/** One pack's topics as cards, undecorated. */
export const cardsOf = (pack: Pack): TopicCard[] =>
  pack.topics.map((topic) => ({
    ref: refOf("pack", pack.id, topic.id),
    topic,
    sourceId: pack.id,
    sourceTitle: pack.title,
    sourceEmoji: pack.emoji,
    personal: false,
    starred: false,
  }));

/** Every pack topic in the store, marks applied. The picker's contribution. */
export async function allPackCards(): Promise<TopicCard[]> {
  const [{ packs }, marks] = await Promise.all([loadPacks(), loadMarks()]);
  return decorate(packs.flatMap(cardsOf), marks);
}

/** The shelf. */
export async function shelfView(): Promise<ShelfView> {
  const [{ packs, problems }, marks] = await Promise.all([loadPacks(), loadMarks()]);
  const starred = new Set(marks.starred);

  const summaries: PackSummary[] = packs.map((pack) => ({
    id: pack.id,
    title: pack.title,
    blurb: pack.blurb,
    emoji: pack.emoji,
    count: pack.topics.length,
    starred: pack.topics.filter((t) => starred.has(refOf("pack", pack.id, t.id))).length,
  }));

  return { packs: summaries, problems };
}

/** One pack, opened, with marks applied. */
export async function packView(id: string): Promise<PackView | null> {
  const [pack, marks] = await Promise.all([loadPack(id), loadMarks()]);
  if (!pack) return null;
  return {
    id: pack.id,
    title: pack.title,
    blurb: pack.blurb,
    emoji: pack.emoji,
    cards: decorate(cardsOf(pack), marks),
  };
}
