/**
 * Shared CJK-aware opener normalization and Jaccard token similarity.
 *
 * Emits overlapping 2-character bigrams for CJK spans (Chinese, Japanese,
 * Korean) alongside stop-word-filtered word tokens for space-delimited scripts,
 * so near-duplicate dislike and cooldown matching works across languages.
 */

export const DISLIKE_SIMILARITY_THRESHOLD = 0.65;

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
