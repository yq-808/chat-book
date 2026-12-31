// Pure cumulative User Style Persona inference & card scoring.

import type { FeedbackRecord, UserStylePersona } from "./types";
import type { Depth, TopicCard } from "../lib/types";

export const EXPLORATION_FLOOR_WEIGHT = 0.55;
export const MIN_PERSONA_WEIGHT = 0.35;
export const MAX_PERSONA_WEIGHT = 2.2;

const SUMMARY_MAX_LEN = 38;
const DISLIKE_WEIGHT = 1.4;
const RECENCY_HALF_LIFE_MS = 14 * 24 * 60 * 60_000;

export const EMPTY_PERSONA: UserStylePersona = {
  totalLikes: 0,
  totalDislikes: 0,
  depthScores: { light: 0, medium: 0, deep: 0 },
  preferredDepths: [],
  preferredThemes: [],
  avoidedThemes: [],
  styleTags: [],
  summary: null,
  promptHint: undefined,
  updatedAt: "1970-01-01T00:00:00.000Z",
};

// Note: CJK branches are kept outside `\b...\b` because JS word boundaries
// only match ASCII word characters.
const OPENER_CUES: Array<[string, RegExp]> = [
  [
    "Hypotheticals",
    /\b(would you rather|if you could|if you had|imagine|un-invent|overnight|ten years ahead)\b|假如|如果可以|要是能|你会选|宁愿|一觉醒来|十年后|もし|もしも|だったら/i,
  ],
  [
    "Opinions",
    /\b(unpopular opinion|hot take|overrated|underrated|hill.*die on|disagree|standard advice)\b|被高估|被低估|小众观点|不同意|死磕|反常识|過大評価|過小評価|反対/i,
  ],
  [
    "Reflective",
    /\b(childhood|regret|proud|memory|changed your mind|learned|taught you|becoming)\b|小时候|童年|后悔|骄傲|记忆|改变主意|学会|成长|子供の頃|後悔|思い出/i,
  ],
  [
    "Playful",
    /\b(weird|funny|useless talent|guilty pleasure|silly|annoy|trivial)\b|奇怪|好笑|最搞笑|无用技能|尴尬|最离谱|吐槽|変な|面白い/i,
  ],
  [
    "Warm-ups",
    /\b(favorite|usual order|weekend|coffee|food|morning or night|photo|recommend)\b|最喜欢|平时点什么|周末|咖啡|美食|早起还是熬夜|照片|推荐|週末|コーヒー|おすすめ/i,
  ],
];

function extractOpenerCues(opener?: string): string[] {
  if (!opener) return [];
  return OPENER_CUES.filter(([, pattern]) => pattern.test(opener)).map(
    ([label]) => label
  );
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function truncateSummary(text: string): string {
  return text.length <= SUMMARY_MAX_LEN
    ? text
    : `${text.slice(0, SUMMARY_MAX_LEN - 1).trimEnd()}…`;
}

function addScore(map: Map<string, number>, rawKey: string, delta: number): void {
  const key = rawKey.trim();
  if (!key) return;
  map.set(key, (map.get(key) ?? 0) + delta);
}

export function inferUserPersona(
  feedbackHistory: FeedbackRecord[],
  catalog: TopicCard[],
  nowIso = new Date().toISOString()
): UserStylePersona {
  if (feedbackHistory.length === 0) {
    return { ...EMPTY_PERSONA, updatedAt: nowIso };
  }

  const nowMs = Date.parse(nowIso) || Date.now();
  const byRef = new Map(catalog.map((card) => [card.ref, card]));
  const depthScores: Record<Depth, number> = { light: 0, medium: 0, deep: 0 };
  const themeScores = new Map<string, number>();
  const styleScores = new Map<string, number>();

  let totalLikes = 0;
  let totalDislikes = 0;

  for (const entry of feedbackHistory) {
    const card = byRef.get(entry.ref);
    const ts = Date.parse(entry.at);
    const recency = Number.isNaN(ts)
      ? 0.75
      : 0.4 + 0.6 * Math.pow(0.5, Math.max(0, nowMs - ts) / RECENCY_HALF_LIFE_MS);
    const signed = (entry.kind === "like" ? 1 : -DISLIKE_WEIGHT) * recency;

    if (entry.kind === "like") totalLikes += 1;
    else totalDislikes += 1;

    const depth = entry.depth ?? card?.topic.depth;
    if (depth) depthScores[depth] += signed;

    const sourceId = entry.sourceId ?? card?.sourceId ?? "";
    const theme = entry.sourceTitle ?? card?.sourceTitle ?? sourceId;
    if (theme && sourceId !== "ai-listen") {
      addScore(themeScores, theme, signed);
    }

    for (const tag of entry.tags ?? card?.topic.tags ?? []) {
      addScore(styleScores, tag, signed * 0.75);
    }
    for (const cue of extractOpenerCues(entry.opener ?? card?.topic.opener)) {
      addScore(styleScores, cue, signed);
    }
  }

  const preferredDepths = (["light", "medium", "deep"] as Depth[])
    .filter((d) => depthScores[d] > 0.2)
    .sort((a, b) => depthScores[b] - depthScores[a]);

  const preferredThemes = [...themeScores.entries()]
    .filter(([, score]) => score > 0.3)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([theme]) => theme);

  const avoidedThemes = [...themeScores.entries()]
    .filter(([, score]) => score < -0.45)
    .sort((a, b) => a[1] - b[1])
    .slice(0, 5)
    .map(([theme]) => theme);

  const styleTags = [...styleScores.entries()]
    .filter(([, score]) => score > 0.3)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([tag]) => tag);

  const avoidedStyles = [...styleScores.entries()]
    .filter(([, score]) => score < -0.55)
    .sort((a, b) => a[1] - b[1])
    .slice(0, 4)
    .map(([tag]) => tag);

  const hasEnoughSignal = totalLikes + totalDislikes >= 2;
  let summary: string | null = null;
  if (hasEnoughSignal) {
    if (totalLikes === 0) {
      const target = (avoidedStyles[0] ?? avoidedThemes[0] ?? "heavy repeats").toLowerCase();
      summary = truncateSummary(`Fewer ${target}`);
    } else {
      const lead =
        preferredDepths[0] === "light"
          ? "Light & playful"
          : preferredDepths[0] === "deep"
            ? "Thoughtful & deep"
            : preferredDepths[0] === "medium"
              ? "Warm & candid"
              : "Balanced mix";
      const accent = styleTags[0] ?? preferredThemes[0];
      summary = truncateSummary(
        accent && accent.toLowerCase() !== lead.toLowerCase()
          ? `${lead} · ${accent}`
          : lead
      );
    }
  }

  const hintCandidate = hasEnoughSignal
    ? {
        ...(summary ? { summary } : {}),
        ...(preferredDepths.length > 0 ? { preferredDepths } : {}),
        ...(preferredThemes.length > 0 ? { preferredThemes } : {}),
        ...(avoidedThemes.length > 0 ? { avoidedThemes } : {}),
        ...(styleTags.length > 0 ? { styleTags } : {}),
        ...(avoidedStyles.length > 0 ? { avoidedStyles } : {}),
      }
    : {};
  const promptHint =
    Object.keys(hintCandidate).length > 0 ? hintCandidate : undefined;

  return {
    totalLikes,
    totalDislikes,
    depthScores,
    preferredDepths,
    preferredThemes,
    avoidedThemes,
    styleTags,
    summary,
    promptHint,
    updatedAt: nowIso,
  };
}

/**
 * Computes a bounded persona weight multiplier (`0.35`..`2.2`) while keeping a
 * serendipitous exploration floor (`>= 0.55`) on non-avoided themes so ranking
 * never collapses onto a single repeated category.
 */
export function scoreCardForPersona(
  card: TopicCard,
  persona: UserStylePersona
): number {
  if (persona.totalLikes + persona.totalDislikes === 0) return 1;

  let weight = 1 + clamp((persona.depthScores[card.topic.depth] ?? 0) * 0.16, -0.32, 0.5);

  const titleLower = (card.sourceTitle ?? card.sourceId).toLowerCase();
  const idLower = card.sourceId.toLowerCase();
  const isAvoided = persona.avoidedThemes.some((theme) => {
    const t = theme.toLowerCase();
    return t === titleLower || t === idLower;
  });
  const isPreferred = persona.preferredThemes.some((theme) => {
    const t = theme.toLowerCase();
    return t === titleLower || t === idLower;
  });

  if (isAvoided) weight -= 0.48;
  else if (isPreferred) weight += 0.32;

  const styleSet = new Set(persona.styleTags.map((t) => t.toLowerCase()));
  const avoidedStyleSet = new Set(
    (persona.promptHint?.avoidedStyles ?? []).map((t) => t.toLowerCase())
  );
  const cardCues = [
    ...(card.topic.tags ?? []),
    ...extractOpenerCues(card.topic.opener),
  ];
  const cueMatches = cardCues.filter((c) => styleSet.has(c.toLowerCase())).length;
  const avoidedCueMatches = cardCues.filter((c) =>
    avoidedStyleSet.has(c.toLowerCase())
  ).length;
  weight += Math.min(0.42, cueMatches * 0.2);
  weight -= Math.min(0.36, avoidedCueMatches * 0.2);

  const bounded = clamp(weight, MIN_PERSONA_WEIGHT, MAX_PERSONA_WEIGHT);
  return isAvoided || avoidedCueMatches > 0
    ? bounded
    : Math.max(bounded, EXPLORATION_FLOOR_WEIGHT);
}
