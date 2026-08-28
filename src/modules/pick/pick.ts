/**
 * Dealing one topic.
 *
 * This is the whole product in one function. Everything else — the shelf, the
 * people, the marks — exists so that this can hand you a sentence you would
 * actually say, in the two seconds before a silence becomes a Silence.
 *
 * ## Why it is weighted rather than random
 *
 * Uniform random over a few hundred topics fails in three specific ways, and all
 * three were worth code:
 *
 *  1. It repeats. Offering the same question to the same person a fortnight
 *     apart is worse than offering nothing, so anything marked used goes to
 *     sleep for {@link COOLDOWN_DAYS}.
 *  2. It ignores what you know works. A starred topic is one you have already
 *     judged good; it should come up more, not the same amount.
 *  3. It buries the personal ones. Six hundred shared topics and eleven written
 *     for the person in front of you means the eleven never surface, and those
 *     eleven are the reason this is a notebook rather than a card deck.
 *
 * The weights are multipliers rather than a sort, because a sort is a queue: it
 * would hand out the same highest-scoring topic every time until you used it.
 *
 * ## Why the cooldown is a weight and not a filter
 *
 * A hard filter empties a small notebook. Someone who has used all eleven of a
 * friend's topics this month would get "nothing to say" — which is precisely the
 * state the app exists to prevent. {@link RESTING_WEIGHT} makes a rested topic
 * twenty times less likely instead of impossible, so a thin pool degrades to
 * "you have seen this before" rather than to a blank card.
 */

import type { ModuleDef, TopicScope } from "../../core/modules.js";
import { daysSince } from "../../core/marks.js";
import type { Depth, TopicCard } from "../../types.js";
import type { PickView } from "./types.js";

/** How long a used topic stays out of rotation. Six weeks: long enough that a
 *  repeat feels like a callback rather than a rerun. */
export const COOLDOWN_DAYS = 45;

/**
 * The one dimension the picker offers.
 *
 * Not a rename of `depth` — a COARSENING of it, and the coarsening is the point.
 * Three buttons is three decisions, and the screen is held one-handed in the two
 * seconds before a pause becomes a silence; the only question the holder can
 * actually answer that fast is "do I want this light or do I want this real".
 * `depth` stays as it is in the content and on the CLI, because a writer sitting
 * at a laptop CAN tell medium from deep and the extra grade costs them nothing.
 */
export type Tone = "fun" | "real";

/** Which depths each tone draws. Every depth belongs to exactly one tone, so the
 *  two together are the whole shelf and no topic is unreachable. */
export const TONES: Record<Tone, Depth[]> = {
  fun: ["light"],
  real: ["medium", "deep"],
};

export const asTone = (value: string | null | undefined): Tone | undefined =>
  value === "fun" || value === "real" ? value : undefined;

/** Relative weights. Multiplied, so a starred personal topic is 6x a plain one. */
const STARRED_WEIGHT = 3;
const PERSONAL_WEIGHT = 2;
/** A recently-used topic's weight. Not zero — see the note above. */
const RESTING_WEIGHT = 0.05;

export interface DrawOptions {
  /** Refs already shown in this sitting, so "Next" moves on rather than
   *  re-rolling the same card. */
  exclude?: string[];
  /** Only deal topics of this weight. The CLI's grade; the page uses `tone`. */
  depth?: Depth;
  /** Only deal topics on this side of the one dimension the page offers.
   *  Ignored when `depth` names an exact grade — that is the finer answer. */
  tone?: Tone;
  /** Pin the randomness, for tests and for a shareable link. */
  seed?: number;
  now?: number;
}

/**
 * Asks every enabled module what it has for this scope, then deals one.
 *
 * The intersection in the middle is the whole of the cross-module protocol: any
 * module that owns the scope may narrow the shared packs (`scopePacks`), and
 * personal cards are never narrowed because the module that supplied them is by
 * definition the one that owns the scope.
 */
export async function draw(
  modules: ModuleDef[],
  scope: TopicScope,
  options: DrawOptions = {}
): Promise<PickView> {
  const pools = await Promise.all(
    modules.filter((m) => m.topics).map((m) => m.topics!(scope))
  );

  // Undefined stays undefined — "nobody had an opinion, so use everything".
  const endorsed = pools.some((p) => p.scopePacks)
    ? new Set(pools.flatMap((p) => p.scopePacks ?? []))
    : null;

  const scopeLabel = pools.find((p) => p.scopeLabel)?.scopeLabel;
  const avoid = pools.flatMap((p) => p.avoid ?? []);

  const excluded = new Set(options.exclude ?? []);
  const now = options.now ?? Date.now();

  // Null means "every depth". One set built once, so the two loops below cannot
  // drift into filtering differently — which would show a pool count taken from
  // one rule and a card drawn under the other.
  const depths = allowedDepths(options);

  const candidates: TopicCard[] = [];
  for (const pool of pools) {
    for (const card of pool.cards) {
      if (excluded.has(card.ref)) continue;
      if (depths && !depths.has(card.topic.depth)) continue;
      if (!card.personal && endorsed && !endorsed.has(card.sourceId)) continue;
      candidates.push(card);
    }
  }

  // Everything has been seen this sitting. Rather than deal a blank, forget the
  // sitting and start the deck again — the alternative is the app going quiet at
  // the exact moment its whole purpose is not to.
  let wrapped = false;
  if (candidates.length === 0 && excluded.size > 0) {
    wrapped = true;
    for (const pool of pools) {
      for (const card of pool.cards) {
        if (depths && !depths.has(card.topic.depth)) continue;
        if (!card.personal && endorsed && !endorsed.has(card.sourceId)) continue;
        candidates.push(card);
      }
    }
  }

  const weights = candidates.map((card) => weightOf(card, now));
  const resting = weights.filter((w) => w < 1).length;

  const random = options.seed === undefined ? Math.random : mulberry32(options.seed);
  const card = candidates.length > 0 ? pickWeighted(candidates, weights, random) : null;

  return {
    card,
    pool: candidates.length,
    resting,
    wrapped,
    scope: {
      friend: scope.friend,
      pack: scope.pack,
      depth: options.depth,
      tone: options.tone,
      label: scopeLabel,
    },
    avoid,
  };
}

/** The depths a draw may deal, or null for all of them. An exact `depth` wins
 *  over a `tone`: it is the narrower answer, and only one caller sends it. */
function allowedDepths(options: DrawOptions): Set<Depth> | null {
  if (options.depth) return new Set([options.depth]);
  if (options.tone) return new Set(TONES[options.tone]);
  return null;
}

/** One card's relative likelihood. Exported for the test that pins the ordering
 *  of the three effects against each other. */
export function weightOf(card: TopicCard, now = Date.now()): number {
  let weight = 1;
  if (card.starred) weight *= STARRED_WEIGHT;
  if (card.personal) weight *= PERSONAL_WEIGHT;

  const days = daysSince(card.usedAt, now);
  if (days !== null && days < COOLDOWN_DAYS) weight *= RESTING_WEIGHT;

  return weight;
}

/** Picks one index in proportion to its weight. */
function pickWeighted<T>(items: T[], weights: number[], random: () => number): T {
  const total = weights.reduce((sum, w) => sum + w, 0);
  // Every candidate resting at 0.05 still sums above zero, so this only fires if
  // the list is empty — which the caller has already ruled out.
  if (total <= 0) return items[Math.floor(random() * items.length)];

  let roll = random() * total;
  for (let i = 0; i < items.length; i++) {
    roll -= weights[i];
    if (roll <= 0) return items[i];
  }
  // Floating-point drift on the last step; the final item is the right answer.
  return items[items.length - 1];
}

/**
 * mulberry32 — a small, fast, well-distributed 32-bit PRNG.
 *
 * Here so `?seed=` gives a repeatable draw: a test can assert which card comes
 * up without stubbing `Math.random` globally, and a link can be shared that
 * deals the same topic to both people looking at it.
 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
