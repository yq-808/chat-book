/**
 * Topic feedback marks: likes, dislikes, bounded feedback history, and
 * idempotent offline sync replay.
 *
 * Stored as one JSON object at `marks/index.json`, serialised in-process by
 * `writeQueue`. Backward-compatible with both legacy `{ liked: string[] }`
 * files and `{ liked: Record<string, string> }` timestamp maps.
 */

import { createHash } from "node:crypto";
import { CACHE, cached, invalidatePrefix } from "./cache.js";
import { isSafeId, parseRef } from "./refs.js";
import { normalizeOpenerSignature } from "./similarity.js";
import { getStore } from "./storage/index.js";
import type { Depth, TopicCard, TopicRef } from "../types.js";

const KEY = "marks/index.json";
const MAX_REF_LENGTH = 180;
const MAX_TOPIC_ID_LENGTH = 120;
const AI_REF_RE = /^ai:[A-Za-z0-9._-]{1,120}$/;
const TOPIC_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const VALID_DEPTHS = new Set<Depth>(["light", "medium", "deep"]);

export const LEGACY_LIKE_AT = "1970-01-01T00:00:00.000Z";
export const MAX_FEEDBACK_ENTRIES = 200;
export const MAX_AI_MARKS = 200;
export const MAX_PACK_MARKS = 2_000;
export const MAX_SYNC_EVENTS = 100;
export const MAX_PROCESSED_EVENT_IDS = 200;
export const MAX_FUTURE_SKEW_MS = 60_000;

export { normalizeOpenerSignature };

export type FeedbackKind = "like" | "dislike";
export type MarkActionKind = FeedbackKind | "clear";
export type SyncEventKind = MarkActionKind | "shown";

export interface FeedbackEntry {
  ref: TopicRef;
  kind: FeedbackKind;
  at: string;
  signature: string;
  opener?: string;
  sourceId?: string;
  sourceTitle?: string;
  depth?: Depth;
  tags?: string[];
}

export interface FeedbackSyncEvent {
  clientEventId: string;
  ref: TopicRef;
  kind: SyncEventKind;
  at: string;
  opener?: string;
  sourceId?: string;
  sourceTitle?: string;
  depth?: Depth;
  tags?: string[];
}

export interface UserShownState {
  shown: Record<TopicRef, string>;
  processedEventIds?: string[];
}

export interface FeedbackInput {
  ref: TopicRef;
  kind: MarkActionKind;
  at?: string;
  opener?: string;
  sourceId?: string;
  sourceTitle?: string;
  depth?: Depth;
  tags?: string[];
}

export interface LikeTransition {
  ref: TopicRef;
  liked: boolean;
  at: string;
}

export interface Marks {
  liked: Record<TopicRef, string>;
  disliked: Record<TopicRef, string>;
  feedback: FeedbackEntry[];
  processedEventIds?: string[];
}

export const EMPTY_MARKS: Marks = {
  liked: {},
  disliked: {},
  feedback: [],
};

let writeQueue: Promise<unknown> = Promise.resolve();

/**
 * Strictly validates `pack:<sourceId>/<topicId>` and `ai:<id>` references.
 * Rejects path traversal (`..`, `//`), invalid pack ids, whitespace/control
 * characters, and oversized keys while keeping slash-containing topicIds valid.
 */
export function isValidRef(ref: unknown): ref is TopicRef {
  if (typeof ref !== "string") return false;
  if (ref.length === 0 || ref.length > MAX_REF_LENGTH) return false;
  if (ref.trim() !== ref) return false;
  if (AI_REF_RE.test(ref)) return true;

  const parsed = parseRef(ref);
  if (!parsed) return false;
  if (!isSafeId(parsed.sourceId)) return false;
  const { topicId } = parsed;
  if (topicId.length === 0 || topicId.length > MAX_TOPIC_ID_LENGTH) return false;
  if (!TOPIC_ID_RE.test(topicId)) return false;
  if (topicId.includes("..") || topicId.includes("//") || topicId.endsWith("/")) {
    return false;
  }
  return true;
}

export function clampIsoTimestamp(
  value: unknown,
  fallback: string,
  nowMs = Date.now()
): string {
  if (typeof value !== "string") return fallback;
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return fallback;
  const clamped = Math.min(parsed, nowMs + MAX_FUTURE_SKEW_MS);
  return new Date(clamped).toISOString();
}

function parseTimestampMs(iso: string | undefined): number {
  if (!iso) return -Infinity;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? -Infinity : ms;
}

function cleanText(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/[\r\n\t]+/g, " ").trim().slice(0, maxLen);
  return cleaned || undefined;
}

function cleanDepth(value: unknown): Depth | undefined {
  return typeof value === "string" && VALID_DEPTHS.has(value as Depth)
    ? (value as Depth)
    : undefined;
}

function cleanTags(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const tag = cleanText(item, 32);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= 8) break;
  }
  return out.length > 0 ? out : undefined;
}

function boundMarkMaps(
  rawLiked: Record<TopicRef, string>,
  rawDisliked: Record<TopicRef, string>
): { liked: Record<TopicRef, string>; disliked: Record<TopicRef, string> } {
  type TaggedMark = {
    ref: TopicRef;
    at: string;
    ms: number;
    kind: FeedbackKind;
    order: number;
  };
  const aiItems: TaggedMark[] = [];
  const packItems: TaggedMark[] = [];
  let order = 0;

  for (const [ref, at] of Object.entries(rawLiked)) {
    const item: TaggedMark = {
      ref,
      at,
      ms: parseTimestampMs(at),
      kind: "like",
      order: order++,
    };
    if (ref.startsWith("ai:")) aiItems.push(item);
    else packItems.push(item);
  }
  for (const [ref, at] of Object.entries(rawDisliked)) {
    if (ref in rawLiked) continue;
    const item: TaggedMark = {
      ref,
      at,
      ms: parseTimestampMs(at),
      kind: "dislike",
      order: order++,
    };
    if (ref.startsWith("ai:")) aiItems.push(item);
    else packItems.push(item);
  }

  const keepTop = (items: TaggedMark[], cap: number): Set<TopicRef> => {
    if (items.length <= cap) return new Set(items.map((x) => x.ref));
    const sorted = [...items].sort((a, b) =>
      a.ms !== b.ms ? a.ms - b.ms : a.order - b.order
    );
    return new Set(sorted.slice(-cap).map((x) => x.ref));
  };

  const keptAi = keepTop(aiItems, MAX_AI_MARKS);
  const keptPack = keepTop(packItems, MAX_PACK_MARKS);
  const shouldKeep = (ref: TopicRef) =>
    ref.startsWith("ai:") ? keptAi.has(ref) : keptPack.has(ref);

  const liked: Record<TopicRef, string> = {};
  const disliked: Record<TopicRef, string> = {};
  for (const [ref, at] of Object.entries(rawLiked)) {
    if (shouldKeep(ref)) liked[ref] = at;
  }
  for (const [ref, at] of Object.entries(rawDisliked)) {
    if (!(ref in liked) && shouldKeep(ref)) disliked[ref] = at;
  }
  return { liked, disliked };
}

export function normalizeMarks(raw: unknown, nowMs = Date.now()): Marks {
  if (!raw || typeof raw !== "object") {
    return { liked: {}, disliked: {}, feedback: [] };
  }

  const rec = raw as Record<string, unknown>;
  const rawLiked: Record<TopicRef, string> = {};
  const rawDisliked: Record<TopicRef, string> = {};

  if (Array.isArray(rec.liked)) {
    for (const ref of rec.liked) {
      if (isValidRef(ref)) {
        rawLiked[ref] = LEGACY_LIKE_AT;
      }
    }
  } else if (rec.liked && typeof rec.liked === "object") {
    for (const [ref, ts] of Object.entries(rec.liked as Record<string, unknown>)) {
      if (isValidRef(ref)) {
        rawLiked[ref] = clampIsoTimestamp(ts, LEGACY_LIKE_AT, nowMs);
      }
    }
  }

  if (rec.disliked && typeof rec.disliked === "object" && !Array.isArray(rec.disliked)) {
    for (const [ref, ts] of Object.entries(rec.disliked as Record<string, unknown>)) {
      if (isValidRef(ref) && !(ref in rawLiked)) {
        rawDisliked[ref] = clampIsoTimestamp(ts, LEGACY_LIKE_AT, nowMs);
      }
    }
  }

  const { liked, disliked } = boundMarkMaps(rawLiked, rawDisliked);

  const feedback: FeedbackEntry[] = [];
  if (Array.isArray(rec.feedback)) {
    for (const item of rec.feedback) {
      if (!item || typeof item !== "object") continue;
      const entry = item as Record<string, unknown>;
      if (!isValidRef(entry.ref)) continue;
      const kind = entry.kind;
      if (kind !== "like" && kind !== "dislike") continue;
      const opener = cleanText(entry.opener, 280);
      const sourceId = cleanText(entry.sourceId, 80);
      const sourceTitle = cleanText(entry.sourceTitle, 100);
      const depth = cleanDepth(entry.depth);
      const tags = cleanTags(entry.tags);
      const fallbackSig = opener
        ? normalizeOpenerSignature(opener).slice(0, 280)
        : entry.ref.slice(0, 280);
      const signature = cleanText(entry.signature, 280) ?? (fallbackSig || entry.ref);
      feedback.push({
        ref: entry.ref,
        kind,
        at: clampIsoTimestamp(entry.at, LEGACY_LIKE_AT, nowMs),
        signature,
        ...(opener ? { opener } : {}),
        ...(sourceId ? { sourceId } : {}),
        ...(sourceTitle ? { sourceTitle } : {}),
        ...(depth ? { depth } : {}),
        ...(tags ? { tags } : {}),
      });
    }
  }

  const processedEventIds = Array.isArray(rec.processedEventIds)
    ? rec.processedEventIds
        .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        .slice(-MAX_PROCESSED_EVENT_IDS)
    : undefined;

  return {
    liked,
    disliked,
    feedback: feedback.slice(-MAX_FEEDBACK_ENTRIES),
    ...(processedEventIds && processedEventIds.length > 0 ? { processedEventIds } : {}),
  };
}

function cloneMarks(marks: Marks): Marks {
  return {
    liked: { ...marks.liked },
    disliked: { ...marks.disliked },
    feedback: marks.feedback.map((e) => ({
      ...e,
      ...(e.tags ? { tags: [...e.tags] } : {}),
    })),
    ...(marks.processedEventIds ? { processedEventIds: [...marks.processedEventIds] } : {}),
  };
}

function latestRefTimestampMs(marks: Marks, ref: TopicRef): number {
  let max = Math.max(
    parseTimestampMs(marks.liked[ref]),
    parseTimestampMs(marks.disliked[ref])
  );
  for (const entry of marks.feedback) {
    if (entry.ref === ref) {
      max = Math.max(max, parseTimestampMs(entry.at));
    }
  }
  return max;
}

function applyMutation(
  marks: Marks,
  input: FeedbackInput,
  enforceOrder: boolean,
  nowMs: number
): { changed: boolean; at: string; likeTransition?: boolean } {
  const defaultIso = new Date(nowMs).toISOString();
  const at = clampIsoTimestamp(input.at, defaultIso, nowMs);
  if (enforceOrder && latestRefTimestampMs(marks, input.ref) > parseTimestampMs(at)) {
    return { changed: false, at };
  }

  const wasLiked = Boolean(marks.liked[input.ref]);
  marks.feedback = marks.feedback.filter((entry) => entry.ref !== input.ref);

  if (input.kind === "clear") {
    delete marks.liked[input.ref];
    delete marks.disliked[input.ref];
  } else if (input.kind === "like") {
    marks.liked[input.ref] = at;
    delete marks.disliked[input.ref];
  } else {
    marks.disliked[input.ref] = at;
    delete marks.liked[input.ref];
  }

  const nowLiked = Boolean(marks.liked[input.ref]);
  const isPackRef = parseRef(input.ref) !== null;
  const likeTransition =
    isPackRef && wasLiked !== nowLiked ? nowLiked : undefined;

  if (input.kind === "clear") {
    return {
      changed: true,
      at,
      ...(likeTransition !== undefined ? { likeTransition } : {}),
    };
  }

  const opener = cleanText(input.opener, 280);
  const sourceId = cleanText(input.sourceId, 80);
  const sourceTitle = cleanText(input.sourceTitle, 100);
  const depth = cleanDepth(input.depth);
  const tags = cleanTags(input.tags);
  const signature = opener
    ? normalizeOpenerSignature(opener).slice(0, 280) || input.ref
    : input.ref.slice(0, 280);

  marks.feedback.push({
    ref: input.ref,
    kind: input.kind,
    at,
    signature,
    ...(opener ? { opener } : {}),
    ...(sourceId ? { sourceId } : {}),
    ...(sourceTitle ? { sourceTitle } : {}),
    ...(depth ? { depth } : {}),
    ...(tags ? { tags } : {}),
  });

  if (marks.feedback.length > MAX_FEEDBACK_ENTRIES) {
    marks.feedback = marks.feedback.slice(-MAX_FEEDBACK_ENTRIES);
  }
  return {
    changed: true,
    at,
    ...(likeTransition !== undefined ? { likeTransition } : {}),
  };
}

async function readStoredMarks(nowMs = Date.now()): Promise<Marks> {
  const raw = await getStore().get(KEY);
  if (!raw) return { liked: {}, disliked: {}, feedback: [] };
  try {
    return normalizeMarks(JSON.parse(raw) as unknown, nowMs);
  } catch {
    console.error(`[marks] ${KEY} is not valid JSON — starting from empty`);
    return { liked: {}, disliked: {}, feedback: [] };
  }
}

async function saveStoredMarks(marks: Marks, nowMs = Date.now()): Promise<Marks> {
  const normalized = normalizeMarks(marks, nowMs);
  await getStore().put(KEY, JSON.stringify(normalized, null, 2));
  invalidatePrefix(CACHE.marks);
  return cloneMarks(normalized);
}

function enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
  const next = writeQueue.then(fn);
  writeQueue = next.catch(() => undefined);
  return next;
}

export async function loadMarks(): Promise<Marks> {
  const loaded = await cached(CACHE.marks, () => readStoredMarks());
  return cloneMarks(loaded);
}

export async function applyFeedback(
  input: FeedbackInput,
  nowMs = Date.now()
): Promise<{
  marks: Marks;
  at: string;
  kind: MarkActionKind;
  likeTransition?: boolean;
}> {
  if (!isValidRef(input.ref)) {
    throw new Error(`Invalid ref: ${String(input.ref)}`);
  }
  const at = clampIsoTimestamp(input.at, new Date(nowMs).toISOString(), nowMs);
  let likeTransition: boolean | undefined;
  const marks = await enqueueWrite(async () => {
    const current = await readStoredMarks(nowMs);
    const outcome = applyMutation(current, { ...input, at }, false, nowMs);
    likeTransition = outcome.likeTransition;
    return saveStoredMarks(current, nowMs);
  });
  return {
    marks,
    at,
    kind: input.kind,
    ...(likeTransition !== undefined ? { likeTransition } : {}),
  };
}

/** Backward-compatible helper that likes or clears a single topic ref. */
export async function setLiked(
  ref: TopicRef,
  liked: boolean,
  at?: string
): Promise<Marks> {
  const result = await applyFeedback({
    ref,
    kind: liked ? "like" : "clear",
    at,
  });
  return result.marks;
}

/** Idempotently replays queued offline feedback events ordered by clamped timestamp. */
export async function applyFeedbackBatch(
  events: FeedbackSyncEvent[],
  nowMs = Date.now()
): Promise<{
  applied: number;
  appliedEvents: FeedbackSyncEvent[];
  likeTransitions: LikeTransition[];
  marks: Marks;
}> {
  const fallbackIso = new Date(nowMs).toISOString();
  const bounded = events.slice(0, MAX_SYNC_EVENTS).map((ev) => ({
    ...ev,
    at: clampIsoTimestamp(ev.at, fallbackIso, nowMs),
  }));
  const sorted = [...bounded].sort(
    (a, b) => parseTimestampMs(a.at) - parseTimestampMs(b.at)
  );

  return enqueueWrite(async () => {
    const current = await readStoredMarks(nowMs);
    const seen = new Set(current.processedEventIds ?? []);
    const orderedIds = [...(current.processedEventIds ?? [])];
    let applied = 0;
    const appliedEvents: FeedbackSyncEvent[] = [];
    const likeTransitions: LikeTransition[] = [];

    for (const ev of sorted) {
      const id = cleanText(ev.clientEventId, 128);
      if (!id || seen.has(id)) continue;
      if (!isValidRef(ev.ref)) continue;
      if (ev.kind !== "like" && ev.kind !== "dislike" && ev.kind !== "clear") {
        continue;
      }

      const outcome = applyMutation(
        current,
        { ...ev, kind: ev.kind },
        true,
        nowMs
      );
      seen.add(id);
      orderedIds.push(id);
      if (outcome.changed) {
        applied += 1;
        appliedEvents.push(ev);
        if (outcome.likeTransition !== undefined) {
          likeTransitions.push({
            ref: ev.ref,
            liked: outcome.likeTransition,
            at: outcome.at,
          });
        }
      }
    }

    if (orderedIds.length !== (current.processedEventIds?.length ?? 0)) {
      current.processedEventIds = orderedIds.slice(-MAX_PROCESSED_EVENT_IDS);
      const saved = await saveStoredMarks(current, nowMs);
      return { applied, appliedEvents, likeTransitions, marks: saved };
    }

    return {
      applied,
      appliedEvents,
      likeTransitions,
      marks: cloneMarks(current),
    };
  });
}

/** Applies liked/disliked flags and likedAt timestamp to freshly-built cards. */
export function decorate(cards: TopicCard[], marks: Marks): TopicCard[] {
  return cards.map((card) => {
    const likedAt = marks.liked[card.ref];
    const disliked = Boolean(marks.disliked[card.ref]);
    return {
      ...card,
      liked: Boolean(likedAt),
      disliked,
      ...(likedAt ? { likedAt } : {}),
    };
  });
}

export const MAX_SHOWN_PACK_REFS = 2_000;
export const MAX_SHOWN_AI_REFS = 200;
export const MAX_PROCESSED_SHOWN_IDS = 300;

/**
 * Deterministic opaque per-user key (24 hex chars) derived from the
 * authenticated user identifier (`requestUser`). Avoids storing raw emails in
 * object-store filenames or leaking PII back to clients.
 */
export function userKeyOf(user: string): string {
  const normalized = user.trim().toLowerCase() || "local";
  return createHash("sha256").update(normalized).digest("hex").slice(0, 24);
}

function userShownKey(userKey: string): string {
  return `marks/shown/${userKey}.json`;
}

function boundShownMap(
  rawShown: Record<TopicRef, string>
): Record<TopicRef, string> {
  type Entry = { ref: TopicRef; at: string; ms: number; order: number };
  const aiItems: Entry[] = [];
  const packItems: Entry[] = [];
  let order = 0;

  for (const [ref, at] of Object.entries(rawShown)) {
    const item: Entry = {
      ref,
      at,
      ms: parseTimestampMs(at),
      order: order++,
    };
    if (ref.startsWith("ai:")) aiItems.push(item);
    else packItems.push(item);
  }

  const keepTop = (items: Entry[], cap: number): Set<TopicRef> => {
    if (items.length <= cap) return new Set(items.map((x) => x.ref));
    const sorted = [...items].sort((a, b) =>
      a.ms !== b.ms ? a.ms - b.ms : a.order - b.order
    );
    return new Set(sorted.slice(-cap).map((x) => x.ref));
  };

  const keptAi = keepTop(aiItems, MAX_SHOWN_AI_REFS);
  const keptPack = keepTop(packItems, MAX_SHOWN_PACK_REFS);
  const shown: Record<TopicRef, string> = {};
  for (const [ref, at] of Object.entries(rawShown)) {
    if (ref.startsWith("ai:") ? keptAi.has(ref) : keptPack.has(ref)) {
      shown[ref] = at;
    }
  }
  return shown;
}

export function normalizeUserShown(
  raw: unknown,
  nowMs = Date.now()
): UserShownState {
  if (!raw || typeof raw !== "object") {
    return { shown: {} };
  }
  const rec = raw as Record<string, unknown>;
  const rawShown: Record<TopicRef, string> = {};
  if (rec.shown && typeof rec.shown === "object" && !Array.isArray(rec.shown)) {
    for (const [ref, ts] of Object.entries(
      rec.shown as Record<string, unknown>
    )) {
      if (isValidRef(ref)) {
        rawShown[ref] = clampIsoTimestamp(ts, LEGACY_LIKE_AT, nowMs);
      }
    }
  }
  const processedEventIds = Array.isArray(rec.processedEventIds)
    ? rec.processedEventIds
        .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        .slice(-MAX_PROCESSED_SHOWN_IDS)
    : undefined;
  return {
    shown: boundShownMap(rawShown),
    ...(processedEventIds && processedEventIds.length > 0
      ? { processedEventIds }
      : {}),
  };
}

async function readUserShown(
  userKey: string,
  nowMs = Date.now()
): Promise<UserShownState> {
  const key = userShownKey(userKey);
  const raw = await getStore().get(key);
  if (!raw) return { shown: {} };
  try {
    return normalizeUserShown(JSON.parse(raw) as unknown, nowMs);
  } catch {
    console.error(`[marks] ${key} is not valid JSON — starting from empty`);
    return { shown: {} };
  }
}

const SHOWN_CACHE_PREFIX = "shown:";

async function saveUserShown(
  userKey: string,
  state: UserShownState,
  nowMs = Date.now()
): Promise<UserShownState> {
  const normalized = normalizeUserShown(state, nowMs);
  await getStore().put(
    userShownKey(userKey),
    JSON.stringify(normalized, null, 2)
  );
  invalidatePrefix(`${SHOWN_CACHE_PREFIX}${userKey}`);
  return {
    shown: { ...normalized.shown },
    ...(normalized.processedEventIds
      ? { processedEventIds: [...normalized.processedEventIds] }
      : {}),
  };
}

/** Loads the per-user shown history map (`ref -> ISO timestamp last shown`). */
export async function loadUserShown(
  user: string
): Promise<Record<TopicRef, string>> {
  const key = userKeyOf(user);
  const state = await cached(`${SHOWN_CACHE_PREFIX}${key}`, () =>
    readUserShown(key)
  );
  return { ...state.shown };
}

/** Idempotently records a batch of `"shown"` display events for a specific user. */
export async function recordUserShownBatch(
  user: string,
  events: FeedbackSyncEvent[],
  nowMs = Date.now()
): Promise<{ applied: number; shown: Record<TopicRef, string> }> {
  const key = userKeyOf(user);
  const fallbackIso = new Date(nowMs).toISOString();
  const bounded = events.slice(0, MAX_SYNC_EVENTS).map((ev) => ({
    ...ev,
    at: clampIsoTimestamp(ev.at, fallbackIso, nowMs),
  }));

  return enqueueWrite(async () => {
    const current = await readUserShown(key, nowMs);
    const seen = new Set(current.processedEventIds ?? []);
    const orderedIds = [...(current.processedEventIds ?? [])];
    let applied = 0;

    for (const ev of bounded) {
      if (ev.kind !== "shown") continue;
      const id = cleanText(ev.clientEventId, 128);
      if (!id || seen.has(id)) continue;
      if (!isValidRef(ev.ref)) continue;

      const prevMs = parseTimestampMs(current.shown[ev.ref]);
      const nextMs = parseTimestampMs(ev.at);
      if (nextMs >= prevMs) {
        current.shown[ev.ref] = ev.at;
        applied += 1;
      }
      seen.add(id);
      orderedIds.push(id);
    }

    if (orderedIds.length !== (current.processedEventIds?.length ?? 0)) {
      current.processedEventIds = orderedIds.slice(-MAX_PROCESSED_SHOWN_IDS);
      const saved = await saveUserShown(key, current, nowMs);
      return { applied, shown: saved.shown };
    }

    return { applied, shown: { ...current.shown } };
  });
}
