// Versioned localStorage persistence for Chat Book v2 Data Layer.
//
// Handles corrupt JSON recovery, multi-tier quota-exceeded pruning, and
// automatic in-memory fallback when browser storage is unavailable or full.

import { EMPTY_PERSONA } from "./persona";
import type {
  AmbientCue,
  FeedbackRecord,
  LikedCooldownEntry,
  PendingFeedbackOp,
  PersistedStateV2,
  StorageLike,
  UserStylePersona,
} from "./types";
import type { Depth, TopicCard } from "../lib/types";

export const STORAGE_KEY = "chatbook:v2:state";
export const MAX_AI_BANK = 40;
export const MAX_AMBIENT_CUES = 10;
export const MAX_FEEDBACK_HISTORY = 200;
export const MAX_PENDING_SYNC = 300;
export const MAX_SHOWN_ENTRIES = 600;
export const MAX_PENDING_SHOWN = 150;

const NON_ENGLISH_SCRIPT_RE =
  /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}|\p{Script=Bopomofo}|\p{Script=Cyrillic}|\p{Script=Arabic}|\p{Script=Hebrew}|\p{Script=Devanagari}|\p{Script=Thai}|[\u3000-\u303F\uFF00-\uFFEF]/u;

export function containsNonEnglishScript(text: string): boolean {
  return NON_ENGLISH_SCRIPT_RE.test(text);
}

export function isEnglishTopicCard(card: TopicCard): boolean {
  if (containsNonEnglishScript(card.topic.opener)) return false;
  if ((card.topic.followups ?? []).some(containsNonEnglishScript)) return false;
  return true;
}

export function sanitizeEnglishCard(card: TopicCard): TopicCard {
  const cleanTitle = containsNonEnglishScript(card.sourceTitle);
  const cleanNote = Boolean(
    card.topic.note && containsNonEnglishScript(card.topic.note)
  );
  if (!cleanTitle && !cleanNote) return card;
  const nextTopic = { ...card.topic };
  if (cleanNote) {
    delete nextTopic.note;
  }
  return {
    ...card,
    ...(cleanTitle ? { sourceTitle: "From your chat" } : {}),
    topic: nextTopic,
  };
}

export function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

export function resolveDefaultStorage(): StorageLike {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      const probe = "__chatbook_probe__";
      window.localStorage.setItem(probe, "1");
      window.localStorage.removeItem(probe);
      return window.localStorage;
    }
  } catch {
    // Private browsing or sandboxed iframe blocked localStorage.
  }
  return createMemoryStorage();
}

export interface StateStorageHandle extends StorageLike {
  load(nowIso?: string): PersistedStateV2;
  save(state: PersistedStateV2): void;
  clear(): void;
}

export function isStateStorageHandle(
  storage: StorageLike | undefined
): storage is StateStorageHandle {
  return Boolean(
    storage &&
      typeof (storage as StateStorageHandle).load === "function" &&
      typeof (storage as StateStorageHandle).save === "function"
  );
}

export function createStateStorage(backing?: StorageLike): StateStorageHandle {
  if (isStateStorageHandle(backing)) return backing;
  const fallback = createMemoryStorage();
  const target = backing ?? resolveDefaultStorage();
  let backingHealthy = true;

  return {
    getItem(key) {
      if (!backingHealthy) {
        return fallback.getItem(key);
      }
      try {
        return target.getItem(key) ?? fallback.getItem(key);
      } catch {
        backingHealthy = false;
        return fallback.getItem(key);
      }
    },
    setItem(key, value) {
      fallback.setItem(key, value);
      try {
        target.setItem(key, value);
        backingHealthy = true;
      } catch (err) {
        backingHealthy = false;
        throw err;
      }
    },
    removeItem(key) {
      fallback.removeItem(key);
      try {
        target.removeItem(key);
      } catch {
        backingHealthy = false;
      }
    },
    load(nowIso?: string) {
      return loadPersistedState(this, nowIso);
    },
    save(state: PersistedStateV2) {
      savePersistedState(this, state);
    },
    clear() {
      this.removeItem(STORAGE_KEY);
    },
  };
}

export function createEmptyPersistedState(
  nowIso = new Date().toISOString()
): PersistedStateV2 {
  return {
    version: 2,
    catalog: [],
    aiBank: [],
    aiMeta: {},
    ambientCues: [],
    feedback: {},
    feedbackHistory: [],
    likedCooldowns: {},
    persona: { ...EMPTY_PERSONA, updatedAt: nowIso },
    pendingSync: [],
    shown: {},
    shownOpeners: {},
    pendingShown: [],
    drawCounter: 0,
    lastTone: null,
    updatedAt: nowIso,
  };
}

function parseTimestampRecord(
  raw: unknown,
  maxEntries: number,
  skipNonEnglishKeys = false
): { map: Record<string, string>; migrated: boolean } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { map: {}, migrated: false };
  }
  const items: Array<{ key: string; at: string; ms: number; order: number }> = [];
  let migrated = false;
  let order = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!k || typeof v !== "string" || Number.isNaN(Date.parse(v))) {
      migrated = true;
      continue;
    }
    if (skipNonEnglishKeys && containsNonEnglishScript(k)) {
      migrated = true;
      continue;
    }
    items.push({ key: k, at: v, ms: Date.parse(v), order: order++ });
  }
  const kept =
    items.length > maxEntries
      ? [...items]
          .sort((a, b) => (a.ms !== b.ms ? a.ms - b.ms : a.order - b.order))
          .slice(-maxEntries)
      : items;
  if (kept.length !== items.length) migrated = true;
  const map: Record<string, string> = {};
  for (const item of kept) {
    map[item.key] = item.at;
  }
  return { map, migrated };
}

function boundTimestampMap(
  map: Record<string, string>,
  maxEntries: number
): Record<string, string> {
  const entries = Object.entries(map);
  if (entries.length <= maxEntries) return map;
  const sorted = entries
    .map(([key, at], order) => ({
      key,
      at,
      ms: Date.parse(at) || 0,
      order,
    }))
    .sort((a, b) => (a.ms !== b.ms ? a.ms - b.ms : a.order - b.order))
    .slice(-maxEntries);
  const out: Record<string, string> = {};
  for (const item of sorted) {
    out[item.key] = item.at;
  }
  return out;
}

function isTopicCard(value: unknown): value is TopicCard {
  if (!value || typeof value !== "object") return false;
  const rec = value as Record<string, unknown>;
  if (
    typeof rec.ref !== "string" ||
    typeof rec.sourceId !== "string" ||
    typeof rec.sourceTitle !== "string"
  ) {
    return false;
  }
  const topic = rec.topic as Record<string, unknown> | undefined;
  return Boolean(
    topic &&
      typeof topic === "object" &&
      typeof topic.id === "string" &&
      typeof topic.opener === "string"
  );
}

function isDepth(value: unknown): value is Depth {
  return value === "light" || value === "medium" || value === "deep";
}

function parseFeedbackRecord(value: unknown): FeedbackRecord | null {
  if (!value || typeof value !== "object") return null;
  const rec = value as Record<string, unknown>;
  if (
    typeof rec.ref !== "string" ||
    (rec.kind !== "like" && rec.kind !== "dislike") ||
    typeof rec.at !== "string"
  ) {
    return null;
  }
  return {
    ref: rec.ref,
    kind: rec.kind,
    at: rec.at,
    signature: typeof rec.signature === "string" ? rec.signature : rec.ref,
    ...(typeof rec.opener === "string" ? { opener: rec.opener } : {}),
    ...(typeof rec.sourceId === "string" ? { sourceId: rec.sourceId } : {}),
    ...(typeof rec.sourceTitle === "string" ? { sourceTitle: rec.sourceTitle } : {}),
    ...(isDepth(rec.depth) ? { depth: rec.depth } : {}),
    ...(Array.isArray(rec.tags)
      ? { tags: rec.tags.filter((t): t is string => typeof t === "string").slice(0, 8) }
      : {}),
  };
}

function migrateCards(raw: unknown): { cards: TopicCard[]; migrated: boolean } {
  if (!Array.isArray(raw)) return { cards: [], migrated: false };
  const valid = raw.filter(isTopicCard);
  const englishOnly = valid.filter(isEnglishTopicCard);
  let migrated = englishOnly.length !== valid.length;
  const sanitized = englishOnly.map((card) => {
    const clean = sanitizeEnglishCard(card);
    if (clean !== card) migrated = true;
    return clean;
  });
  return { cards: sanitized, migrated };
}

export function loadPersistedState(
  storage: StorageLike,
  nowIso = new Date().toISOString()
): PersistedStateV2 {
  let raw: string | null = null;
  try {
    raw = storage.getItem(STORAGE_KEY);
  } catch {
    return createEmptyPersistedState(nowIso);
  }
  if (!raw) return createEmptyPersistedState(nowIso);

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return createEmptyPersistedState(nowIso);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return createEmptyPersistedState(nowIso);
  }

  const rec = parsed as Record<string, unknown>;
  let migrated = false;
  const feedback: Record<string, FeedbackRecord> = {};
  if (rec.feedback && typeof rec.feedback === "object" && !Array.isArray(rec.feedback)) {
    for (const [k, v] of Object.entries(rec.feedback as Record<string, unknown>)) {
      const clean = parseFeedbackRecord(v);
      if (clean) feedback[k] = clean;
    }
  }

  const likedCooldowns: Record<string, LikedCooldownEntry> = {};
  if (
    rec.likedCooldowns &&
    typeof rec.likedCooldowns === "object" &&
    !Array.isArray(rec.likedCooldowns)
  ) {
    for (const [ref, v] of Object.entries(rec.likedCooldowns as Record<string, unknown>)) {
      const entry = v as Record<string, unknown> | null;
      if (
        entry &&
        typeof entry === "object" &&
        typeof entry.likedAt === "number" &&
        typeof entry.drawCountAtLike === "number"
      ) {
        if (typeof entry.opener === "string" && containsNonEnglishScript(entry.opener)) {
          migrated = true;
          continue;
        }
        likedCooldowns[ref] = {
          ref,
          likedAt: entry.likedAt,
          drawCountAtLike: entry.drawCountAtLike,
          ...(typeof entry.opener === "string" ? { opener: entry.opener } : {}),
        };
      }
    }
  }

  const rawPersona = (
    rec.persona && typeof rec.persona === "object" ? rec.persona : {}
  ) as Record<string, unknown>;
  const ds = (
    rawPersona.depthScores && typeof rawPersona.depthScores === "object"
      ? rawPersona.depthScores
      : {}
  ) as Record<string, unknown>;

  const parseScoreMap = (raw: unknown): Record<string, number> | undefined => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (k && typeof v === "number" && Number.isFinite(v)) {
        out[k] = v;
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  };
  const parsedThemeScores = parseScoreMap(rawPersona.themeScores);
  const parsedStyleScores = parseScoreMap(rawPersona.styleScores);

  const persona: UserStylePersona = {
    totalLikes: typeof rawPersona.totalLikes === "number" ? rawPersona.totalLikes : 0,
    totalDislikes:
      typeof rawPersona.totalDislikes === "number" ? rawPersona.totalDislikes : 0,
    depthScores: {
      light: typeof ds.light === "number" ? ds.light : 0,
      medium: typeof ds.medium === "number" ? ds.medium : 0,
      deep: typeof ds.deep === "number" ? ds.deep : 0,
    },
    ...(parsedThemeScores ? { themeScores: parsedThemeScores } : {}),
    ...(parsedStyleScores ? { styleScores: parsedStyleScores } : {}),
    preferredDepths: Array.isArray(rawPersona.preferredDepths)
      ? rawPersona.preferredDepths.filter(isDepth)
      : [],
    preferredThemes: Array.isArray(rawPersona.preferredThemes)
      ? rawPersona.preferredThemes.filter((t): t is string => typeof t === "string")
      : [],
    avoidedThemes: Array.isArray(rawPersona.avoidedThemes)
      ? rawPersona.avoidedThemes.filter((t): t is string => typeof t === "string")
      : [],
    styleTags: Array.isArray(rawPersona.styleTags)
      ? rawPersona.styleTags.filter((t): t is string => typeof t === "string")
      : [],
    summary: typeof rawPersona.summary === "string" ? rawPersona.summary : null,
    promptHint:
      rawPersona.promptHint && typeof rawPersona.promptHint === "object"
        ? (rawPersona.promptHint as UserStylePersona["promptHint"])
        : undefined,
    updatedAt: typeof rawPersona.updatedAt === "string" ? rawPersona.updatedAt : nowIso,
  };

  const pendingSync = Array.isArray(rec.pendingSync)
    ? rec.pendingSync
        .filter((item): item is PendingFeedbackOp => {
          if (!item || typeof item !== "object") return false;
          const op = item as Record<string, unknown>;
          if (typeof op.ref === "string" && op.ref.startsWith("builtin:")) {
            migrated = true;
            return false;
          }
          return (
            typeof op.clientEventId === "string" &&
            typeof op.ref === "string" &&
            (op.kind === "like" || op.kind === "dislike" || op.kind === "clear") &&
            typeof op.at === "string"
          );
        })
        .slice(-MAX_PENDING_SYNC)
    : [];

  const catalogResult = migrateCards(rec.catalog);
  const aiBankResult = migrateCards(rec.aiBank);
  const aiMetaResult = parseTimestampRecord(rec.aiMeta, MAX_AI_BANK * 2);
  const shownResult = parseTimestampRecord(rec.shown, MAX_SHOWN_ENTRIES);
  const shownOpenersResult = parseTimestampRecord(
    rec.shownOpeners,
    MAX_SHOWN_ENTRIES,
    true
  );
  const ambientCues: AmbientCue[] = Array.isArray(rec.ambientCues)
    ? rec.ambientCues
        .filter((item): item is AmbientCue => {
          if (!item || typeof item !== "object") return false;
          const cue = item as Record<string, unknown>;
          if (
            typeof cue.heard !== "string" ||
            !cue.heard.trim() ||
            typeof cue.at !== "string" ||
            Number.isNaN(Date.parse(cue.at))
          ) {
            return false;
          }
          if (containsNonEnglishScript(cue.heard)) {
            migrated = true;
            return false;
          }
          return true;
        })
        .slice(-MAX_AMBIENT_CUES)
    : [];
  if (
    catalogResult.migrated ||
    aiBankResult.migrated ||
    aiMetaResult.migrated ||
    shownResult.migrated ||
    shownOpenersResult.migrated
  ) {
    migrated = true;
  }
  if (rec.lastTone !== null && rec.lastTone !== undefined) {
    migrated = true;
  }

  const pendingShown = Array.isArray(rec.pendingShown)
    ? rec.pendingShown
        .filter((item): item is PendingFeedbackOp => {
          if (!item || typeof item !== "object") return false;
          const op = item as Record<string, unknown>;
          if (typeof op.ref === "string" && op.ref.startsWith("builtin:")) {
            migrated = true;
            return false;
          }
          return (
            typeof op.clientEventId === "string" &&
            typeof op.ref === "string" &&
            op.kind === "shown" &&
            typeof op.at === "string"
          );
        })
        .slice(-MAX_PENDING_SHOWN)
    : [];

  const userKey =
    typeof rec.userKey === "string" && /^[a-f0-9]{8,64}$/i.test(rec.userKey)
      ? rec.userKey
      : undefined;

  const state: PersistedStateV2 = {
    version: 2,
    catalog: catalogResult.cards,
    aiBank: aiBankResult.cards.slice(-MAX_AI_BANK),
    aiMeta: aiMetaResult.map,
    ambientCues,
    feedback,
    feedbackHistory: Array.isArray(rec.feedbackHistory)
      ? rec.feedbackHistory
          .map(parseFeedbackRecord)
          .filter((x): x is FeedbackRecord => x !== null)
          .slice(-MAX_FEEDBACK_HISTORY)
      : [],
    likedCooldowns,
    persona,
    pendingSync,
    shown: shownResult.map,
    shownOpeners: shownOpenersResult.map,
    pendingShown,
    ...(userKey ? { userKey } : {}),
    drawCounter:
      typeof rec.drawCounter === "number" && rec.drawCounter >= 0 ? rec.drawCounter : 0,
    lastTone: null,
    updatedAt: typeof rec.updatedAt === "string" ? rec.updatedAt : nowIso,
  };

  if (migrated) {
    try {
      savePersistedState(storage, state);
    } catch {
      // Ignore write errors during opportunistic migration.
    }
  }

  return state;
}

export function savePersistedState(
  storage: StorageLike,
  state: PersistedStateV2
): void {
  const bounded: PersistedStateV2 = {
    ...state,
    version: 2,
    aiBank: state.aiBank.slice(-MAX_AI_BANK),
    aiMeta: boundTimestampMap(state.aiMeta, MAX_AI_BANK * 2),
    ambientCues: state.ambientCues.slice(-MAX_AMBIENT_CUES),
    feedbackHistory: state.feedbackHistory.slice(-MAX_FEEDBACK_HISTORY),
    pendingSync: state.pendingSync.slice(-MAX_PENDING_SYNC),
    shown: boundTimestampMap(state.shown, MAX_SHOWN_ENTRIES),
    shownOpeners: boundTimestampMap(state.shownOpeners, MAX_SHOWN_ENTRIES),
    pendingShown: state.pendingShown.slice(-MAX_PENDING_SHOWN),
  };

  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(bounded));
    return;
  } catch {
    // Tier 2: prune non-critical aiBank & feedbackHistory on QuotaExceededError.
  }

  const pruned: PersistedStateV2 = {
    ...bounded,
    aiBank: bounded.aiBank.slice(-8),
    aiMeta: boundTimestampMap(bounded.aiMeta, 16),
    ambientCues: bounded.ambientCues.slice(-4),
    feedbackHistory: bounded.feedbackHistory.slice(-40),
    shown: boundTimestampMap(bounded.shown, 200),
    shownOpeners: boundTimestampMap(bounded.shownOpeners, 200),
    pendingShown: bounded.pendingShown.slice(-40),
  };
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(pruned));
    return;
  } catch {
    // Tier 3: shed cached catalog/aiBank/feedbackHistory so critical feedback,
    // pendingSync queue, cooldowns, shown history, and persona still persist.
  }

  const minimal: PersistedStateV2 = {
    ...bounded,
    catalog: [],
    aiBank: [],
    aiMeta: {},
    ambientCues: [],
    feedbackHistory: [],
    shown: boundTimestampMap(bounded.shown, 120),
    shownOpeners: {},
    pendingShown: bounded.pendingShown.slice(-20),
  };
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(minimal));
    return;
  } catch {
    // Backing store is completely blocked rather than merely short on quota:
    // keep the pruned snapshot inside createStateStorage's in-memory fallback.
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify(pruned));
    } catch {
      // Ignore final rethrow from blocked backing storage.
    }
  }
}
