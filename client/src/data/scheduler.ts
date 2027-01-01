// Pure topic scheduling, CJK-aware dislike similarity suppression, like
// resurfacing cooldown, aiBank mixing, and serendipitous exploration weighting.

import { EXPLORATION_FLOOR_WEIGHT, scoreCardForPersona } from "./persona";
import type {
  FeedbackRecord,
  LikedCooldownEntry,
  UserStylePersona,
} from "./types";
import type { Depth, Tone, TopicCard } from "../lib/types";

export const LIKE_COOLDOWN_DRAWS = 8;
export const LIKE_COOLDOWN_MS = 20 * 60_000;
export const DISLIKE_SIMILARITY_THRESHOLD = 0.65;
export { EXPLORATION_FLOOR_WEIGHT };

const LEGACY_EPOCH_ISO = "1970-01-01T00:00:00.000Z";

const TONE_DEPTHS: Record<Tone, Depth[]> = {
  fun: ["light"],
  real: ["medium", "deep"],
};

const CJK_CHAR_PATTERN =
  "[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}]";
const CJK_INTER_SPACE_RE = new RegExp(
  `(${CJK_CHAR_PATTERN})\\s+(?=${CJK_CHAR_PATTERN})`,
  "gu"
);
const CJK_SPAN_RE = new RegExp(`${CJK_CHAR_PATTERN}+`, "gu");

const STOP_WORDS = new Set([
  "the",
  "a",
  "an",
  "is",
  "are",
  "was",
  "were",
  "to",
  "of",
  "in",
  "on",
  "at",
  "for",
  "and",
  "or",
  "but",
  "with",
  "about",
  "that",
  "this",
  "it",
  "you",
  "your",
  "we",
  "our",
  "they",
  "what",
  "whats",
  "how",
  "why",
  "when",
  "if",
  "do",
  "does",
  "did",
  "would",
  "could",
  "should",
  "have",
  "has",
  "had",
  "be",
  "been",
  "being",
]);

export function normalizeOpenerSignature(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function tokenizeOpener(text: string): Set<string> {
  const sig = normalizeOpenerSignature(text);
  const tokens = new Set<string>();
  if (!sig) return tokens;

  const cjkNormalized = sig.replace(CJK_INTER_SPACE_RE, "$1");
  for (const match of cjkNormalized.matchAll(CJK_SPAN_RE)) {
    const span = match[0];
    if (span.length === 1) {
      tokens.add(span);
    } else {
      for (let i = 0; i < span.length - 1; i++) {
        tokens.add(span.slice(i, i + 2));
      }
    }
  }

  const nonCjkWords = sig
    .replace(CJK_SPAN_RE, " ")
    .split(/\s+/)
    .filter(Boolean);
  const meaningful = nonCjkWords.filter(
    (w) => w.length > 1 && !STOP_WORDS.has(w)
  );
  if (meaningful.length > 0) {
    for (const w of meaningful) tokens.add(w);
  } else if (tokens.size === 0) {
    for (const w of nonCjkWords) tokens.add(w);
  }

  return tokens;
}

/** Jaccard token/bigram overlap in `[0, 1]`. */
export function tokenSimilarity(a: string, b: string): number {
  const setA = tokenizeOpener(a);
  const setB = tokenizeOpener(b);
  if (setA.size === 0 || setB.size === 0) return 0;

  let intersection = 0;
  for (const token of setA) {
    if (setB.has(token)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union > 0 ? intersection / union : 0;
}

function resolveCatalogOpener(
  ref: string,
  inlineOpener: string | undefined,
  catalog?: TopicCard[]
): string | undefined {
  if (inlineOpener && inlineOpener.trim()) return inlineOpener;
  return catalog?.find((c) => c.ref === ref)?.topic.opener;
}

/**
 * Returns true when `card` matches an active dislike by exact `ref`,
 * normalized opener signature, or `>= 0.65` Jaccard token/CJK-bigram similarity.
 */
export function isDislikedOrSimilar(
  card: TopicCard,
  feedback: Record<string, FeedbackRecord>,
  catalog?: TopicCard[]
): boolean {
  if (card.disliked || feedback[card.ref]?.kind === "dislike") return true;

  const cardSig = normalizeOpenerSignature(card.topic.opener);
  for (const entry of Object.values(feedback)) {
    if (entry.kind !== "dislike") continue;
    const resolvedOpener = resolveCatalogOpener(entry.ref, entry.opener, catalog);
    const entrySig =
      entry.signature && entry.signature !== entry.ref
        ? entry.signature
        : resolvedOpener
          ? normalizeOpenerSignature(resolvedOpener)
          : "";
    if (entrySig && cardSig && entrySig === cardSig) return true;

    const candidateText =
      resolvedOpener ?? (entry.signature !== entry.ref ? entry.signature : undefined);
    if (
      candidateText &&
      tokenSimilarity(card.topic.opener, candidateText) >=
        DISLIKE_SIMILARITY_THRESHOLD
    ) {
      return true;
    }
  }
  return false;
}

/**
 * A newly liked topic rests temporarily so it won't immediately repeat, then
 * resurfaces once `LIKE_COOLDOWN_DRAWS` draws OR `LIKE_COOLDOWN_MS` time elapses.
 */
export function isLikedInCooldown(
  ref: string,
  cooldowns: Record<string, LikedCooldownEntry>,
  drawCounter: number,
  nowMs: number,
  opts: { cooldownDraws?: number; cooldownMs?: number; likedAtIso?: string } = {}
): boolean {
  const maxDraws = opts.cooldownDraws ?? LIKE_COOLDOWN_DRAWS;
  const maxMs = opts.cooldownMs ?? LIKE_COOLDOWN_MS;
  const entry = cooldowns[ref];

  if (!entry) {
    if (opts.likedAtIso && opts.likedAtIso !== LEGACY_EPOCH_ISO) {
      const likedMs = Date.parse(opts.likedAtIso);
      if (Number.isFinite(likedMs)) {
        const msElapsed = nowMs - likedMs;
        return msElapsed >= 0 && msElapsed < maxMs;
      }
    }
    return false;
  }

  const drawsElapsed = drawCounter - entry.drawCountAtLike;
  const msElapsed = nowMs - entry.likedAt;

  return (
    drawsElapsed >= 0 &&
    msElapsed >= 0 &&
    drawsElapsed < maxDraws &&
    msElapsed < maxMs
  );
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface SelectNextLocalOptions {
  tone?: Tone | null;
  exclude?: Iterable<string>;
  currentRef?: string | null;
  feedback: Record<string, FeedbackRecord>;
  cooldowns: Record<string, LikedCooldownEntry>;
  persona: UserStylePersona;
  drawCounter: number;
  nowMs: number;
  lastSourceId?: string;
  aiBank?: TopicCard[];
  catalog?: TopicCard[];
  cooldownDraws?: number;
  cooldownMs?: number;
  seed?: number;
  random?: () => number;
}

export interface LocalDrawResult {
  card: TopicCard | null;
  pool: number;
  wrapped: boolean;
}

/**
 * Selects the next card locally with zero network latency:
 * 1. Filters by `tone` (`fun` -> `light`, `real` -> `medium` + `deep`).
 * 2. Excludes disliked & similar openers (falls back only if 100% of tone pool is disliked).
 * 3. Mixes eligible (non-disliked, non-cooldown) `aiBank` cards cleanly alongside
 *    `poolCards` while keeping `pool` consistent with the notebook shelf count.
 * 4. Pauses recently liked cards in cooldown (falls back only if all non-disliked are cooling).
 * 5. Honors sitting `exclude` memory (reshuffling cleanly with `wrapped: true` when exhausted).
 * 6. Weights by persona + aged-like boost + pack-diversity bonus while guaranteeing
 *    `EXPLORATION_FLOOR_WEIGHT` so fresh/divergent non-avoided packs always retain
 *    real discovery probability.
 */
export function selectNextLocalCard(
  poolCards: TopicCard[],
  opts: SelectNextLocalOptions
): LocalDrawResult {
  const allowedDepths = opts.tone ? new Set<Depth>(TONE_DEPTHS[opts.tone]) : null;
  const aiBank = opts.aiBank ?? [];
  const useAiAsPrimary = poolCards.length === 0 && aiBank.length > 0;
  const basePool = useAiAsPrimary ? aiBank : poolCards;
  const lookupCatalog = opts.catalog ?? [...poolCards, ...aiBank];

  const tonePool = allowedDepths
    ? basePool.filter((card) => allowedDepths.has(card.topic.depth))
    : basePool;

  const inCooldown = (card: TopicCard) =>
    isLikedInCooldown(card.ref, opts.cooldowns, opts.drawCounter, opts.nowMs, {
      cooldownDraws: opts.cooldownDraws,
      cooldownMs: opts.cooldownMs,
      likedAtIso:
        card.likedAt ??
        (opts.feedback[card.ref]?.kind === "like"
          ? opts.feedback[card.ref]?.at
          : undefined),
    });

  const nonDisliked = tonePool.filter(
    (card) => !isDislikedOrSimilar(card, opts.feedback, lookupCatalog)
  );
  const eligibleBase = nonDisliked.length > 0 ? nonDisliked : tonePool;
  const shelfPoolCount = eligibleBase.length;

  let eligibleAiExtra: TopicCard[] = [];
  if (!useAiAsPrimary && aiBank.length > 0) {
    const baseSigs = new Set(
      eligibleBase
        .map((c) => normalizeOpenerSignature(c.topic.opener))
        .filter(Boolean)
    );
    eligibleAiExtra = aiBank.filter((aiCard) => {
      if (allowedDepths && !allowedDepths.has(aiCard.topic.depth)) return false;
      if (isDislikedOrSimilar(aiCard, opts.feedback, lookupCatalog)) return false;
      if (inCooldown(aiCard)) return false;
      const sig = normalizeOpenerSignature(aiCard.topic.opener);
      if (sig && baseSigs.has(sig)) return false;
      return true;
    });
  }

  const eligible = [...eligibleBase, ...eligibleAiExtra];
  if (eligible.length === 0) {
    return { card: null, pool: shelfPoolCount, wrapped: false };
  }

  const excluded = new Set(opts.exclude ?? []);
  const unseen = eligible.filter((card) => !excluded.has(card.ref));
  const unseenReady = unseen.filter((card) => !inCooldown(card));

  let candidates: TopicCard[];
  let wrapped = false;

  if (unseenReady.length > 0) {
    candidates = unseenReady;
  } else if (unseen.length > 0) {
    candidates = unseen;
  } else {
    wrapped = excluded.size > 0 && eligible.length > 0;
    const ready = eligible.filter((card) => !inCooldown(card));
    const wrapPool = ready.length > 0 ? ready : eligible;
    const withoutCurrent = opts.currentRef
      ? wrapPool.filter((card) => card.ref !== opts.currentRef)
      : wrapPool;
    candidates = withoutCurrent.length > 0 ? withoutCurrent : wrapPool;
  }

  const avoidedLower = new Set(
    opts.persona.avoidedThemes.map((theme) => theme.toLowerCase())
  );

  const weights = candidates.map((card) => {
    let weight = scoreCardForPersona(card, opts.persona);
    const isLiked =
      card.liked || opts.feedback[card.ref]?.kind === "like";
    if (isLiked && !inCooldown(card)) {
      weight *= 1.8;
    }
    // Serendipitous pack-pivot bonus so draws naturally explore beyond the previous pack.
    if (opts.lastSourceId && card.sourceId !== opts.lastSourceId) {
      weight *= 1.22;
    }
    const isAvoidedTheme =
      avoidedLower.has((card.sourceTitle ?? "").toLowerCase()) ||
      avoidedLower.has(card.sourceId.toLowerCase());
    return isAvoidedTheme
      ? weight
      : Math.max(weight, EXPLORATION_FLOOR_WEIGHT);
  });

  const rng =
    opts.seed !== undefined
      ? mulberry32(opts.seed)
      : (opts.random ?? Math.random);
  const totalWeight = weights.reduce((sum, w) => sum + w, 0);
  if (totalWeight <= 0) {
    return {
      card: candidates[Math.floor(rng() * candidates.length)] ?? null,
      pool: shelfPoolCount,
      wrapped,
    };
  }

  let roll = rng() * totalWeight;
  for (let i = 0; i < candidates.length; i++) {
    roll -= weights[i];
    if (roll <= 0) {
      return { card: candidates[i], pool: shelfPoolCount, wrapped };
    }
  }
  return {
    card: candidates[candidates.length - 1] ?? null,
    pool: shelfPoolCount,
    wrapped,
  };
}

/**
 * Filters incoming ambient AI cards against disliked suppression and active
 * liked cooldowns (by exact ref, normalized signature, and CJK/English similarity).
 */
export function filterAmbientCards(
  cards: TopicCard[],
  feedback: Record<string, FeedbackRecord>,
  cooldowns: Record<string, LikedCooldownEntry>,
  drawCounter: number,
  nowMs: number,
  catalog?: TopicCard[]
): TopicCard[] {
  const activeCooldownOpeners: string[] = [];
  const activeCooldownSigs = new Set<string>();

  for (const entry of Object.values(cooldowns)) {
    if (!isLikedInCooldown(entry.ref, cooldowns, drawCounter, nowMs)) continue;
    const opener = resolveCatalogOpener(entry.ref, entry.opener, catalog);
    if (opener) {
      activeCooldownOpeners.push(opener);
      const sig = normalizeOpenerSignature(opener);
      if (sig) activeCooldownSigs.add(sig);
    }
  }

  const matchesCoolingOpener = (card: TopicCard): boolean => {
    if (activeCooldownOpeners.length === 0) return false;
    const sig = normalizeOpenerSignature(card.topic.opener);
    if (sig && activeCooldownSigs.has(sig)) return true;
    for (const cooling of activeCooldownOpeners) {
      if (
        tokenSimilarity(card.topic.opener, cooling) >=
        DISLIKE_SIMILARITY_THRESHOLD
      ) {
        return true;
      }
    }
    return false;
  };

  return cards
    .filter(
      (card) =>
        !isDislikedOrSimilar(card, feedback, catalog) &&
        !isLikedInCooldown(card.ref, cooldowns, drawCounter, nowMs, {
          likedAtIso: card.likedAt,
        }) &&
        !matchesCoolingOpener(card)
    )
    .map((card) => ({
      ...card,
      liked: feedback[card.ref]?.kind === "like" ? true : card.liked,
      disliked: false,
    }));
}
