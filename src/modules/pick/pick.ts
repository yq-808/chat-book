/**
 * Dealing one topic.
 *
 * This is the whole product in one function. Everything else — the packs, the
 * marks — exists so that this can hand you a sentence a whole table would
 * actually answer, in the two seconds before a silence becomes a Silence.
 *
 * ## Why it is weighted rather than random
 *
 * Uniform random over a few hundred topics fails in two specific ways, and both
 * were worth code:
 *
 *  1. It repeats. Offering the same question to the same people a fortnight
 *     apart is worse than offering nothing, so anything marked used goes to
 *     sleep for {@link COOLDOWN_DAYS}.
 *  2. It ignores what you know works. A starred topic is one you have already
 *     judged good; it should come up more, not the same amount.
 *
 * The weights are multipliers rather than a sort, because a sort is a queue: it
 * would hand out the same highest-scoring topic every time until you used it.
 *
 * ## Why the cooldown is a weight and not a filter
 *
 * A hard filter empties a small notebook. Someone who has used most of a thin
 * pack this month would get "nothing to say" — which is precisely the state the
 * app exists to prevent. {@link RESTING_WEIGHT} makes a rested topic twenty
 * times less likely instead of impossible, so a thin pool degrades to "you have
 * seen this before" rather than to a blank card.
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

/** Relative weights. Multiplied together. */
const STARRED_WEIGHT = 3;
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
 * Asks every enabled module what it has, then deals one.
 *
 * The pool is gathered rather than read: a module that is switched off simply
 * does not answer, and there is no branch anywhere that knows a particular one
 * exists. Today only the notebook contributes, and this is still the shape,
 * because the alternative is `draw` importing the module it draws from.
 */
export async function draw(
  modules: ModuleDef[],
  scope: TopicScope,
  options: DrawOptions = {}
): Promise<PickView> {
  const pools = await Promise.all(
    modules.filter((m) => m.topics).map((m) => m.topics!(scope))
  );
  const all = pools.flatMap((pool) => pool.cards);

  const now = options.now ?? Date.now();

  // Null means "every depth". One set built once, so the two passes below cannot
  // drift into filtering differently — which would show a pool count taken from
  // one rule and a card drawn under the other.
  const depths = allowedDepths(options);
  const eligible = depths ? all.filter((card) => depths.has(card.topic.depth)) : all;

  const excluded = new Set(options.exclude ?? []);
  let candidates = eligible.filter((card) => !excluded.has(card.ref));

  // Everything has been seen this sitting. Rather than deal a blank, forget the
  // sitting and start the deck again — the alternative is the app going quiet at
  // the exact moment its whole purpose is not to.
  const wrapped = candidates.length === 0 && excluded.size > 0 && eligible.length > 0;
  if (wrapped) candidates = eligible;

  const weights = candidates.map((card) => weightOf(card, now));
  const resting = weights.filter((w) => w < 1).length;

  const random = options.seed === undefined ? Math.random : mulberry32(options.seed);
  const card = candidates.length > 0 ? pickWeighted(candidates, weights, random) : null;

  return {
    card,
    pool: candidates.length,
    resting,
    wrapped,
    scope: { pack: scope.pack, depth: options.depth, tone: options.tone },
  };
}

/** The depths a draw may deal, or null for all of them. An exact `depth` wins
 *  over a `tone`: it is the narrower answer, and only one caller sends it. */
function allowedDepths(options: DrawOptions): Set<Depth> | null {
  if (options.depth) return new Set([options.depth]);
  if (options.tone) return new Set(TONES[options.tone]);
  return null;
}

/** One card's relative likelihood. Exported for the test that pins the two
 *  effects against each other. */
export function weightOf(card: TopicCard, now = Date.now()): number {
  let weight = 1;
  if (card.starred) weight *= STARRED_WEIGHT;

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
