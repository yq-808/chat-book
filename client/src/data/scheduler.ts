// Pure topic scheduling with continuous, subtle, non-absolute taste and
// ambient-voice influence:
// - Soft dislike attenuation (`0.22x` exact, `0.48x` similar) rather than hard bans
// - Smooth like recovery curve (`0.18x` -> `1.42x`) rather than binary cliffs
// - Gentle literal-overlap divergence damping on seed cards (`0.78x`..`1.0x`)
//   so fresh topics branch away from what the table is already discussing
// - Unified probabilistic mixing of `aiBank` with recency decay & soft share cap
//   (`<= 20%` baseline, no fixed N-card voice block hijacking consecutive swipes)

import { EXPLORATION_FLOOR_WEIGHT, scoreCardForPersona } from "./persona";
import type {
  AmbientCue,
  FeedbackRecord,
  LikedCooldownEntry,
  UserStylePersona,
} from "./types";
import type { Depth, Tone, TopicCard } from "../lib/types";

export const LIKE_COOLDOWN_DRAWS = 8;
export const LIKE_COOLDOWN_MS = 20 * 60_000;
export const DISLIKE_SIMILARITY_THRESHOLD = 0.65;
export const DISLIKE_CARD_WEIGHT = 0.22;
export const SIMILAR_DISLIKE_WEIGHT = 0.48;
export const LIKED_FRESH_WEIGHT = 0.18;
export const LIKED_STEADY_WEIGHT = 1.42;
export const MAX_AMBIENT_POOL_SHARE = 0.2;
export const AI_CONSECUTIVE_DAMPING = 0.35;
export const AI_RECENCY_HALF_LIFE_MS = 25 * 60_000;
export const AMBIENT_CUE_HALF_LIFE_MS = 30 * 60_000;
export const AMBIENT_CUE_MAX_DAMPING = 0.22;
const CLOCK_SKEW_TOLERANCE_MS = 60_000;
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
        return msElapsed >= -CLOCK_SKEW_TOLERANCE_MS && msElapsed < maxMs;
      }
    }
    return false;
  }

  const drawsElapsed = drawCounter - entry.drawCountAtLike;
  const msElapsed = nowMs - entry.likedAt;

  return (
    drawsElapsed >= 0 &&
    msElapsed >= -CLOCK_SKEW_TOLERANCE_MS &&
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

/**
 * Returns a soft probabilistic dislike weight multiplier (never an absolute 0% ban):
 * - Exact disliked ref or normalized opener signature -> `DISLIKE_CARD_WEIGHT` (`0.22`)
 * - Near-duplicate opener (`>= 0.65` similarity) -> `SIMILAR_DISLIKE_WEIGHT` (`0.48`)
 * - Otherwise -> `1.0`
 */
export function dislikeWeightMultiplier(
  card: TopicCard,
  feedback: Record<string, FeedbackRecord>,
  catalog?: TopicCard[]
): number {
  if (card.disliked || feedback[card.ref]?.kind === "dislike") {
    return DISLIKE_CARD_WEIGHT;
  }

  const cardSig = normalizeOpenerSignature(card.topic.opener);
  let similarMatched = false;
  for (const entry of Object.values(feedback)) {
    if (entry.kind !== "dislike") continue;
    const resolvedOpener = resolveCatalogOpener(entry.ref, entry.opener, catalog);
    const entrySig =
      entry.signature && entry.signature !== entry.ref
        ? entry.signature
        : resolvedOpener
          ? normalizeOpenerSignature(resolvedOpener)
          : "";
    if (entrySig && cardSig && entrySig === cardSig) {
      return DISLIKE_CARD_WEIGHT;
    }

    const candidateText =
      resolvedOpener ?? (entry.signature !== entry.ref ? entry.signature : undefined);
    if (
      candidateText &&
      tokenSimilarity(card.topic.opener, candidateText) >=
        DISLIKE_SIMILARITY_THRESHOLD
    ) {
      similarMatched = true;
    }
  }
  return similarMatched ? SIMILAR_DISLIKE_WEIGHT : 1;
}

/**
 * Continuous smoothstep like weight curve (`0.18` right after liking -> `1.42`
 * steady-state once draws or time progress) — avoids harsh binary cliffs.
 */
export function likeWeightMultiplier(
  card: TopicCard,
  feedback: Record<string, FeedbackRecord>,
  cooldowns: Record<string, LikedCooldownEntry>,
  drawCounter: number,
  nowMs: number,
  opts: { cooldownDraws?: number; cooldownMs?: number } = {}
): number {
  const rec = feedback[card.ref];
  const isLiked = rec ? rec.kind === "like" : Boolean(card.liked);
  if (!isLiked) return 1;

  const maxDraws = Math.max(1, opts.cooldownDraws ?? LIKE_COOLDOWN_DRAWS);
  const maxMs = Math.max(1, opts.cooldownMs ?? LIKE_COOLDOWN_MS);
  const entry = cooldowns[card.ref];
  let progress = 1;

  if (entry) {
    const drawsElapsed = Math.max(0, drawCounter - entry.drawCountAtLike);
    const msElapsed = Math.max(0, nowMs - entry.likedAt);
    progress = Math.min(1, Math.max(drawsElapsed / maxDraws, msElapsed / maxMs));
  } else {
    const likedAtIso =
      card.likedAt ??
      (feedback[card.ref]?.kind === "like" ? feedback[card.ref]?.at : undefined);
    if (likedAtIso && likedAtIso !== LEGACY_EPOCH_ISO) {
      const likedMs = Date.parse(likedAtIso);
      if (Number.isFinite(likedMs)) {
        const msElapsed = nowMs - likedMs;
        if (msElapsed >= -CLOCK_SKEW_TOLERANCE_MS && msElapsed < maxMs) {
          progress = Math.max(0, msElapsed) / maxMs;
        }
      }
    }
  }

  const smooth = progress * progress * (3 - 2 * progress);
  return LIKED_FRESH_WEIGHT + smooth * (LIKED_STEADY_WEIGHT - LIKED_FRESH_WEIGHT);
}

/**
 * Gentle, time-decaying divergence damping (`0.78`..`1.0`) for seed cards
 * whose literal keywords overlap recent ambient room cues — quietly encourages
 * fresh, divergent territory instead of repeating what the table is already
 * discussing, without ever acting as a hard ban.
 */
export function ambientCueDivergenceMultiplier(
  card: TopicCard,
  ambientCues: readonly AmbientCue[] | undefined,
  nowMs: number
): number {
  if (!ambientCues || ambientCues.length === 0) return 1;
  const cardTokens = tokenizeOpener(
    `${card.topic.opener} ${card.sourceTitle ?? ""} ${(card.topic.tags ?? []).join(" ")}`
  );
  if (cardTokens.size === 0) return 1;

  let overlapScore = 0;
  for (const cue of ambientCues) {
    const cueMs = Date.parse(cue.at);
    if (!Number.isFinite(cueMs)) continue;
    const ageMs = Math.max(0, nowMs - cueMs);
    if (ageMs > 3 * 60 * 60_000) continue;
    const decay = Math.pow(0.5, ageMs / AMBIENT_CUE_HALF_LIFE_MS);
    const cueTokens = tokenizeOpener(cue.heard);
    if (cueTokens.size === 0) continue;

    let overlap = 0;
    for (const token of cueTokens) {
      if (cardTokens.has(token)) overlap += 1;
    }
    if (overlap > 0) {
      overlapScore += (overlap / Math.max(2, cueTokens.size)) * decay;
    }
  }
  if (overlapScore <= 0) return 1;
  return 1 - AMBIENT_CUE_MAX_DAMPING * Math.tanh(overlapScore * 2.5);
}

/** Smooth exponential recency factor (`0.2`..`1.0`) for an ambient AI card. */
export function aiCardRecencyFactor(
  ref: string,
  aiMeta: Record<string, string> | undefined,
  nowMs: number
): number {
  const iso = aiMeta?.[ref];
  if (!iso) return 0.75;
  const receivedMs = Date.parse(iso);
  if (!Number.isFinite(receivedMs)) return 0.75;
  const ageMs = Math.max(0, nowMs - receivedMs);
  return 0.2 + 0.8 * Math.pow(0.5, ageMs / AI_RECENCY_HALF_LIFE_MS);
}

export interface SelectNextLocalOptions {
  tone?: Tone | null;
  exclude?: Iterable<string>;
  currentRef?: string | null;
  feedback: Record<string, FeedbackRecord>;
  cooldowns: Record<string, LikedCooldownEntry>;
  /** Persisted per-user shown history (`ref -> ISO timestamp last shown`). */
  shown?: Record<string, string>;
  /** Persisted per-user shown opener signatures (`normalizedOpener -> ISO timestamp`). */
  shownOpeners?: Record<string, string>;
  persona: UserStylePersona;
  drawCounter: number;
  nowMs: number;
  lastSourceId?: string;
  aiBank?: TopicCard[];
  /** Arrival timestamps (`aiRef -> ISO timestamp`) for ambient recency decay. */
  aiMeta?: Record<string, string>;
  /** Rolling recent room cues (`heard` + timestamp) for gentle lateral-divergence damping. */
  ambientCues?: readonly AmbientCue[];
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
 * Selects the next card locally with zero network latency using continuous,
 * subtle probabilistic weighting across the notebook seed pool and ambient
 * `aiBank` (never hard-banning dislikes or forcing fixed blocks of voice cards):
 * 1. Filters by `tone` if set (`fun` -> `light`, `real` -> `medium` + `deep`).
 * 2. Keeps both `seedPool` and `aiPool` intact (softly weighting dislikes and
 *    fresh likes instead of deleting them).
 * 3. Honors sitting `exclude` memory and per-user `shown` anti-repeat memory
 *    independently per sub-pool (`preferUnshownOrOldest`).
 * 4. Weights cards with gentle `tanh`-smoothed persona drift (`0.65..1.45`),
 *    soft dislike attenuation (`0.22` / `0.48`), smooth like recovery (`0.18..1.42`),
 *    gentle decaying lateral-divergence damping on overlapping seed keywords
 *    (`0.78..1.0`), and a softly bounded, decaying ambient AI share (`<= 20%`
 *    baseline, damped back-to-back by `0.35x`).
 */
export function selectNextLocalCard(
  poolCards: TopicCard[],
  opts: SelectNextLocalOptions
): LocalDrawResult {
  const allowedDepths = opts.tone ? new Set<Depth>(TONE_DEPTHS[opts.tone]) : null;
  const aiBank = opts.aiBank ?? [];
  const lookupCatalog = opts.catalog ?? [...poolCards, ...aiBank];

  const seedPool = allowedDepths
    ? poolCards.filter((card) => allowedDepths.has(card.topic.depth))
    : poolCards;
  const seedSigs = new Set(
    seedPool
      .map((c) => normalizeOpenerSignature(c.topic.opener))
      .filter(Boolean)
  );
  const aiPool = aiBank.filter((aiCard) => {
    if (allowedDepths && !allowedDepths.has(aiCard.topic.depth)) return false;
    const sig = normalizeOpenerSignature(aiCard.topic.opener);
    if (sig && seedSigs.has(sig)) return false;
    return true;
  });

  const shelfPoolCount = poolCards.length > 0 ? seedPool.length : aiPool.length;
  if (seedPool.length === 0 && aiPool.length === 0) {
    return { card: null, pool: shelfPoolCount, wrapped: false };
  }

  const excluded = new Set(opts.exclude ?? []);
  if (opts.currentRef) {
    excluded.add(opts.currentRef);
  }
  const shown = opts.shown;
  const shownOpeners = opts.shownOpeners;
  const hasShownHistory =
    Boolean(shown && Object.keys(shown).length > 0) ||
    Boolean(shownOpeners && Object.keys(shownOpeners).length > 0);

  const lastShownMsOf = (card: TopicCard): number => {
    let ts = 0;
    const byRef = shown?.[card.ref];
    if (byRef) {
      const parsed = Date.parse(byRef);
      if (Number.isFinite(parsed)) ts = Math.max(ts, parsed);
    }
    const sig = normalizeOpenerSignature(card.topic.opener);
    const byOpener = sig ? shownOpeners?.[sig] : undefined;
    if (byOpener) {
      const parsed = Date.parse(byOpener);
      if (Number.isFinite(parsed)) ts = Math.max(ts, parsed);
    }
    return ts;
  };

  const preferUnshownOrOldest = (pool: TopicCard[]): TopicCard[] => {
    if (!hasShownHistory || pool.length <= 1) return pool;
    const neverShown = pool.filter((card) => lastShownMsOf(card) === 0);
    if (neverShown.length > 0) return neverShown;

    // Every eligible card in this sub-pool has been shown before: pick randomly
    // within the least-recently-shown bucket (oldest ~35%, minimum 3 cards).
    const ranked = [...pool].sort(
      (a, b) => lastShownMsOf(a) - lastShownMsOf(b)
    );
    const bucketSize = Math.min(
      ranked.length,
      Math.max(3, Math.ceil(ranked.length * 0.35))
    );
    return ranked.slice(0, bucketSize);
  };

  const withoutCurrent = (list: TopicCard[]) => {
    if (!opts.currentRef || list.length <= 1) return list;
    const filtered = list.filter((c) => c.ref !== opts.currentRef);
    return filtered.length > 0 ? filtered : list;
  };

  const unseenSeeds = seedPool.filter((card) => !excluded.has(card.ref));
  const unseenAi = aiPool.filter((card) => !excluded.has(card.ref));

  let wrapped = false;
  let seedScope: TopicCard[];
  let aiScope: TopicCard[];

  if (seedPool.length > 0) {
    // Wrap the seed pool independently when all seeds have entered `exclude`
    // so `seedTotal > 0` always holds and `aiBank` never takes over 100% of draws!
    if (unseenSeeds.length > 0) {
      seedScope = unseenSeeds;
    } else {
      wrapped = excluded.size > 0;
      seedScope = withoutCurrent(seedPool);
    }
    aiScope = unseenAi.length > 0 ? unseenAi : withoutCurrent(aiPool);
  } else {
    seedScope = [];
    if (unseenAi.length > 0) {
      aiScope = unseenAi;
    } else {
      wrapped = excluded.size > 0;
      aiScope = withoutCurrent(aiPool);
    }
  }

  if (opts.currentRef && seedScope.length + aiScope.length > 1) {
    const nonCurrentSeeds = seedScope.filter((c) => c.ref !== opts.currentRef);
    const nonCurrentAi = aiScope.filter((c) => c.ref !== opts.currentRef);
    if (nonCurrentSeeds.length + nonCurrentAi.length > 0) {
      seedScope = nonCurrentSeeds;
      aiScope = nonCurrentAi;
    }
  }

  const seedCandidates = preferUnshownOrOldest(seedScope);
  const aiCandidates = preferUnshownOrOldest(aiScope);

  const cardTasteWeight = (card: TopicCard): number => {
    const personaWeight = scoreCardForPersona(card, opts.persona);
    const dislikeWeight = dislikeWeightMultiplier(
      card,
      opts.feedback,
      lookupCatalog
    );
    const likeWeight = likeWeightMultiplier(
      card,
      opts.feedback,
      opts.cooldowns,
      opts.drawCounter,
      opts.nowMs,
      {
        cooldownDraws: opts.cooldownDraws,
        cooldownMs: opts.cooldownMs,
      }
    );
    const diversity =
      opts.lastSourceId && card.sourceId !== opts.lastSourceId ? 1.15 : 1;
    return personaWeight * dislikeWeight * likeWeight * diversity;
  };

  const seedWeights = seedCandidates.map(
    (card) =>
      cardTasteWeight(card) *
      ambientCueDivergenceMultiplier(card, opts.ambientCues, opts.nowMs)
  );
  const aiBaseWeights = aiCandidates.map((card) => cardTasteWeight(card));
  const aiRecencies = aiCandidates.map((card) =>
    aiCardRecencyFactor(card.ref, opts.aiMeta, opts.nowMs)
  );
  const rawAiWeights = aiCandidates.map(
    (_card, i) => aiBaseWeights[i]! * aiRecencies[i]!
  );

  let finalAiWeights = rawAiWeights;
  const seedTotal = seedWeights.reduce((sum, w) => sum + w, 0);
  const rawAiTotal = rawAiWeights.reduce((sum, w) => sum + w, 0);

  if (seedTotal > 0 && rawAiTotal > 0) {
    const avgRecency =
      aiRecencies.reduce((sum, r) => sum + r, 0) / aiRecencies.length;
    const meanSeedTaste = seedTotal / seedCandidates.length;
    const meanAiTaste =
      aiBaseWeights.reduce((sum, w) => sum + w, 0) / aiBaseWeights.length;
    const tasteRatio = Math.max(
      0.25,
      Math.min(1.25, meanSeedTaste > 0 ? meanAiTaste / meanSeedTaste : 1)
    );
    const countFactor = Math.min(1, aiCandidates.length / 3);
    const lastWasAi = Boolean(opts.currentRef?.startsWith("ai:"));
    const targetShare = Math.min(
      0.32,
      Math.max(
        0.02,
        MAX_AMBIENT_POOL_SHARE *
          avgRecency *
          countFactor *
          tasteRatio *
          (lastWasAi ? AI_CONSECUTIVE_DAMPING : 1)
      )
    );
    const desiredAiTotal = (seedTotal * targetShare) / (1 - targetShare);
    const scale = desiredAiTotal / rawAiTotal;
    finalAiWeights = rawAiWeights.map((w) => w * scale);
  }

  const candidates = [...seedCandidates, ...aiCandidates];
  const weights = [...seedWeights, ...finalAiWeights];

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
    roll -= weights[i]!;
    if (roll <= 0) {
      return { card: candidates[i]!, pool: shelfPoolCount, wrapped };
    }
  }
  return {
    card: candidates[candidates.length - 1] ?? null,
    pool: shelfPoolCount,
    wrapped,
  };
}

/**
 * Lightly deduplicates incoming ambient AI cards against exact disliked or
 * actively cooling openers (so the room never verbatim-echoes a card just
 * swiped away), while keeping mildly related angles for subtle soft-weighting.
 */
export function filterAmbientCards(
  cards: TopicCard[],
  feedback: Record<string, FeedbackRecord>,
  cooldowns: Record<string, LikedCooldownEntry>,
  drawCounter: number,
  nowMs: number,
  catalog?: TopicCard[]
): TopicCard[] {
  const exactDislikedSigs = new Set<string>();
  for (const entry of Object.values(feedback)) {
    if (entry.kind !== "dislike") continue;
    const opener = resolveCatalogOpener(entry.ref, entry.opener, catalog);
    const sig =
      entry.signature && entry.signature !== entry.ref
        ? entry.signature
        : opener
          ? normalizeOpenerSignature(opener)
          : "";
    if (sig) exactDislikedSigs.add(sig);
  }

  const exactCooldownSigs = new Set<string>();
  for (const entry of Object.values(cooldowns)) {
    if (!isLikedInCooldown(entry.ref, cooldowns, drawCounter, nowMs)) continue;
    const opener = resolveCatalogOpener(entry.ref, entry.opener, catalog);
    if (opener) {
      const sig = normalizeOpenerSignature(opener);
      if (sig) exactCooldownSigs.add(sig);
    }
  }

  return cards
    .filter((card) => {
      if (card.disliked || feedback[card.ref]?.kind === "dislike") return false;
      if (
        isLikedInCooldown(card.ref, cooldowns, drawCounter, nowMs, {
          likedAtIso: card.likedAt,
        })
      ) {
        return false;
      }
      const sig = normalizeOpenerSignature(card.topic.opener);
      if (sig && (exactDislikedSigs.has(sig) || exactCooldownSigs.has(sig))) {
        return false;
      }
      return true;
    })
    .map((card) => ({
      ...card,
      liked: feedback[card.ref]?.kind === "like" ? true : card.liked,
      disliked: false,
    }));
}
