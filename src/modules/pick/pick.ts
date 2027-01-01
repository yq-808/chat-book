/**
 * Dealing one topic.
 *
 * Weighted draw over every enabled module's topic pool with continuous,
 * non-absolute taste influence:
 * - Soft dislike attenuation (`DISLIKE_CARD_WEIGHT` exact, `SIMILAR_DISLIKE_WEIGHT`
 *   near-duplicate) instead of hard quarantine
 * - Smooth like weight recovery curve (`LIKED_FRESH_WEIGHT` -> `LIKED_WEIGHT`
 *   over `LIKE_COOLDOWN_MS`) instead of binary cliffs
 * - Per-user anti-repeat `shown` ordering (never-shown first, then oldest ~35%)
 */

import { MAX_FUTURE_SKEW_MS, type Marks } from "../../core/marks.js";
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

/** Subtle steady-state lift for an aged liked topic (non-absolute). */
export const LIKED_WEIGHT = 1.5;

/** Gentle resting weight immediately after liking before smoothly ramping up. */
export const LIKED_FRESH_WEIGHT = 0.2;

/** Soft attenuation for an exact disliked topic (lower probability, never 0%). */
export const DISLIKE_CARD_WEIGHT = 0.22;

/** Soft attenuation for a topic phrased similarly to a disliked one. */
export const SIMILAR_DISLIKE_WEIGHT = 0.48;

/** Recovery window over which a freshly liked topic ramps smoothly to `LIKED_WEIGHT`. */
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
  /** Optional per-user shown history (`ref -> ISO timestamp`) to avoid repeats across sessions. */
  shown?: Record<string, string>;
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

function serverDislikeWeight(card: TopicCard, ctx: DislikedContext): number {
  if (card.disliked || ctx.refs.has(card.ref)) return DISLIKE_CARD_WEIGHT;
  if (ctx.signatures.size === 0 && ctx.openers.length === 0) return 1;

  const cardSig = normalizeOpenerSignature(card.topic.opener);
  if (cardSig && ctx.signatures.has(cardSig)) return DISLIKE_CARD_WEIGHT;

  for (const dislikedOpener of ctx.openers) {
    if (
      tokenSimilarity(card.topic.opener, dislikedOpener) >=
      DISLIKE_SIMILARITY_THRESHOLD
    ) {
      return SIMILAR_DISLIKE_WEIGHT;
    }
  }
  return 1;
}

export function isCardInLikeCooldown(card: TopicCard, nowMs: number): boolean {
  if (!card.liked || !card.likedAt) return false;
  const likedMs = Date.parse(card.likedAt);
  if (Number.isNaN(likedMs)) return false;
  const elapsed = nowMs - likedMs;
  if (elapsed < -MAX_FUTURE_SKEW_MS) return false;
  return Math.max(0, elapsed) < LIKE_COOLDOWN_MS;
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
  const eligible = depths
    ? all.filter((card) => depths.has(card.topic.depth))
    : all;

  const scopeOut = {
    pack: scope.pack,
    depth: options.depth,
    tone: options.tone,
  };

  if (eligible.length === 0) {
    return { card: null, pool: 0, wrapped: false, scope: scopeOut };
  }

  const dislikedCtx = buildDislikedContext(all, options.marks);
  const nowMs = options.now ?? Date.now();
  const excluded = new Set(options.exclude ?? []);
  const unseen = eligible.filter((card) => !excluded.has(card.ref));

  const preferUnshownOrOldest = (pool: TopicCard[]): TopicCard[] => {
    const shown = options.shown;
    if (!shown || Object.keys(shown).length === 0 || pool.length <= 1) {
      return pool;
    }
    const neverShown = pool.filter((card) => !shown[card.ref]);
    if (neverShown.length > 0) return neverShown;

    // All eligible cards were shown before: prefer the least-recently-shown
    // bucket (oldest ~35%, minimum 3 cards) so recent topics stay at the back.
    const ranked = [...pool].sort((a, b) => {
      const aMs = Date.parse(shown[a.ref] ?? "") || 0;
      const bMs = Date.parse(shown[b.ref] ?? "") || 0;
      return aMs - bMs;
    });
    const bucketSize = Math.min(
      ranked.length,
      Math.max(3, Math.ceil(ranked.length * 0.35))
    );
    return ranked.slice(0, bucketSize);
  };

  let candidates: TopicCard[];
  let wrapped = false;

  if (unseen.length > 0) {
    candidates = preferUnshownOrOldest(unseen);
  } else {
    wrapped = excluded.size > 0 && eligible.length > 0;
    candidates = preferUnshownOrOldest(eligible);
  }

  const weights = candidates.map(
    (card) => weightOf(card, nowMs) * serverDislikeWeight(card, dislikedCtx)
  );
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
  if (nowMs === undefined || !card.likedAt) return LIKED_WEIGHT;
  const likedMs = Date.parse(card.likedAt);
  if (Number.isNaN(likedMs)) return LIKED_WEIGHT;
  const elapsed = nowMs - likedMs;
  if (elapsed < -MAX_FUTURE_SKEW_MS || elapsed >= LIKE_COOLDOWN_MS) {
    return LIKED_WEIGHT;
  }
  const p = Math.max(0, elapsed) / LIKE_COOLDOWN_MS;
  const smooth = p * p * (3 - 2 * p);
  return LIKED_FRESH_WEIGHT + smooth * (LIKED_WEIGHT - LIKED_FRESH_WEIGHT);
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
