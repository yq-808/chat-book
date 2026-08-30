/**
 * Dealing one topic.
 *
 * This is the whole product in one function. Everything else — the packs, the
 * marks — exists so that this can hand you a sentence a whole table would
 * actually answer, in the two seconds before a silence becomes a Silence.
 *
 * ## Why it is weighted rather than random
 *
 * Uniform random over a few hundred topics ignores the one thing you know: a
 * starred topic is one you have already judged good, so it should come up more,
 * not the same amount.
 *
 * The weight is a multiplier rather than a sort, because a sort is a queue: it
 * would hand out the same highest-scoring topic every time until you starred
 * something else.
 *
 * There was a second effect here — anything marked used slept for six weeks, so
 * a question would not reach the same people twice. It went with the "Used it"
 * mark. A repeat is now possible; what stops one WITHIN a sitting is `exclude`,
 * which is a different and much shorter memory.
 */

import type { ModuleDef, TopicScope } from "../../core/modules.js";
import type { Depth, TopicCard } from "../../types.js";
import type { PickView } from "./types.js";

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

/** How much more often a starred topic comes up. */
const STARRED_WEIGHT = 3;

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

  const weights = candidates.map(weightOf);

  const random = options.seed === undefined ? Math.random : mulberry32(options.seed);
  const card = candidates.length > 0 ? pickWeighted(candidates, weights, random) : null;

  return {
    card,
    pool: candidates.length,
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

/**
 * One card's relative likelihood.
 *
 * One effect left, so this is `card.starred ? 3 : 1` — kept as a named function
 * because it is where a second one would go, and because `pick.test.ts` pins the
 * ratio against the actual draw rather than against the arithmetic.
 *
 * It took a `now` until the cooldown was removed. That went with it, and so did
 * `DrawOptions.now`: a clock nothing reads is a parameter every future reader has
 * to check the emptiness of.
 */
export function weightOf(card: TopicCard): number {
  return card.starred ? STARRED_WEIGHT : 1;
}

/** Picks one index in proportion to its weight. */
function pickWeighted<T>(items: T[], weights: number[], random: () => number): T {
  const total = weights.reduce((sum, w) => sum + w, 0);
  // Every weight is at least 1, so this only fires if the list is empty — which
  // the caller has already ruled out.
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
