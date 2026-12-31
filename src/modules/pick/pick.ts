/**
 * Dealing one topic.
 *
 * Weighted draw over every enabled module's topic pool, respecting:
 * - Strong dislike exclusion by ref, normalized signature, and CJK/English
 *   near-duplicate similarity (falls back only if 100% of eligible cards are disliked)
 * - Recent-like resurfacing cooldown (`LIKE_COOLDOWN_MS`, falls back if pool would be empty)
 * - 3x weight boost for aged likes outside cooldown
 */

import type { Marks } from "../../core/marks.js";
import type { ModuleDef, TopicScope } from "../../core/modules.js";
import {
  DISLIKE_SIMILARITY_THRESHOLD,
  normalizeOpenerSignature,
  tokenSimilarity,
} from "../../core/similarity.js";
import type { Depth, TopicCard } from "../../types.js";
import type { PickView } from "./types.js";

export type Tone = "fun" | "real";

export const TONES: Record<Tone, Depth[]> = {
  fun: ["light"],
  real: ["medium", "deep"],
};

export const asTone = (value: string | null | undefined): Tone | undefined =>
  value === "fun" || value === "real" ? value : undefined;

/** How much more often an aged liked topic comes up. */
export const LIKED_WEIGHT = 3;

/** Cooldown window during which a freshly liked topic pauses before resurfacing. */
export const LIKE_COOLDOWN_MS = 20 * 60_000;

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
  /** Reference epoch ms for like cooldown checks; defaults to `Date.now()`. */
  now?: number;
  /** Optional feedback marks for signature & similarity dislike suppression. */
  marks?: Marks;
}

interface DislikedContext {
  refs: Set<string>;
  signatures: Set<string>;
  openers: string[];
}

function buildDislikedContext(all: TopicCard[], marks?: Marks): DislikedContext {
  const refs = new Set<string>();
  const signatures = new Set<string>();
  const openers: string[] = [];
  const byRef = new Map(all.map((c) => [c.ref, c]));

  const recordOpener = (opener?: string, signature?: string) => {
    if (signature && signature.trim() && !signature.startsWith("pack:") && !signature.startsWith("ai:")) {
      signatures.add(signature.trim());
    }
    if (!opener || !opener.trim()) return;
    openers.push(opener);
    const norm = normalizeOpenerSignature(opener);
    if (norm) signatures.add(norm);
  };

  for (const card of all) {
    if (card.disliked || Boolean(marks?.disliked[card.ref])) {
      refs.add(card.ref);
      recordOpener(card.topic.opener);
    }
  }

  if (marks) {
    for (const ref of Object.keys(marks.disliked)) {
      refs.add(ref);
      const card = byRef.get(ref);
      if (card) recordOpener(card.topic.opener);
    }
    for (const entry of marks.feedback) {
      if (entry.kind !== "dislike") continue;
      if (entry.ref in marks.liked) continue;
      refs.add(entry.ref);
      const opener = entry.opener ?? byRef.get(entry.ref)?.topic.opener;
      recordOpener(opener, entry.signature);
    }
  }

  return { refs, signatures, openers };
}

function isServerCardDislikedOrSimilar(
  card: TopicCard,
  ctx: DislikedContext
): boolean {
  if (card.disliked || ctx.refs.has(card.ref)) return true;
  if (ctx.signatures.size === 0 && ctx.openers.length === 0) return false;

  const cardSig = normalizeOpenerSignature(card.topic.opener);
  if (cardSig && ctx.signatures.has(cardSig)) return true;

  for (const dislikedOpener of ctx.openers) {
    if (
      tokenSimilarity(card.topic.opener, dislikedOpener) >=
      DISLIKE_SIMILARITY_THRESHOLD
    ) {
      return true;
    }
  }
  return false;
}

export function isCardInLikeCooldown(card: TopicCard, nowMs: number): boolean {
  if (!card.liked || !card.likedAt) return false;
  const likedMs = Date.parse(card.likedAt);
  if (Number.isNaN(likedMs)) return false;
  const elapsed = nowMs - likedMs;
  return elapsed >= 0 && elapsed < LIKE_COOLDOWN_MS;
}

export async function draw(
  modules: ModuleDef[],
  scope: TopicScope,
  options: DrawOptions = {}
): Promise<PickView> {
  const pools = await Promise.all(
    modules.filter((m) => m.topics).map((m) => m.topics!(scope))
  );
  const all = pools.flatMap((pool) => pool.cards);

  const depths = allowedDepths(options);
  const depthEligible = depths
    ? all.filter((card) => depths.has(card.topic.depth))
    : all;

  const scopeOut = {
    pack: scope.pack,
    depth: options.depth,
    tone: options.tone,
  };

  if (depthEligible.length === 0) {
    return { card: null, pool: 0, wrapped: false, scope: scopeOut };
  }

  // Strongly exclude disliked & near-duplicate cards; fall back only if 100% of eligible pool is disliked.
  const dislikedCtx = buildDislikedContext(all, options.marks);
  const nonDisliked = depthEligible.filter(
    (card) => !isServerCardDislikedOrSimilar(card, dislikedCtx)
  );
  const eligible = nonDisliked.length > 0 ? nonDisliked : depthEligible;

  const nowMs = options.now ?? Date.now();
  const excluded = new Set(options.exclude ?? []);
  const unseen = eligible.filter((card) => !excluded.has(card.ref));
  const unseenReady = unseen.filter((card) => !isCardInLikeCooldown(card, nowMs));

  let candidates: TopicCard[];
  let wrapped = false;

  if (unseenReady.length > 0) {
    candidates = unseenReady;
  } else if (unseen.length > 0) {
    // Only cooldown cards remain unseen — fall back rather than dealing empty.
    candidates = unseen;
  } else {
    wrapped = excluded.size > 0 && eligible.length > 0;
    const ready = eligible.filter((card) => !isCardInLikeCooldown(card, nowMs));
    candidates = ready.length > 0 ? ready : eligible;
  }

  const weights = candidates.map((card) => weightOf(card, nowMs));
  const random = options.seed === undefined ? Math.random : mulberry32(options.seed);
  const card = candidates.length > 0 ? pickWeighted(candidates, weights, random) : null;

  return {
    card,
    pool: eligible.length,
    wrapped,
    scope: scopeOut,
  };
}

function allowedDepths(options: DrawOptions): Set<Depth> | null {
  if (options.depth) return new Set([options.depth]);
  if (options.tone) return new Set(TONES[options.tone]);
  return null;
}

export function weightOf(card: TopicCard, nowMs?: number): number {
  if (!card.liked) return 1;
  if (nowMs !== undefined && isCardInLikeCooldown(card, nowMs)) return 1;
  return LIKED_WEIGHT;
}

function pickWeighted<T>(items: T[], weights: number[], random: () => number): T {
  const total = weights.reduce((sum, w) => sum + w, 0);
  if (total <= 0) return items[Math.floor(random() * items.length)];

  let roll = random() * total;
  for (let i = 0; i < items.length; i++) {
    roll -= weights[i];
    if (roll <= 0) return items[i];
  }
  return items[items.length - 1];
}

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
