// Single Data Layer boundary for Chat Book v2.
//
// Owns local snapshot persistence, 0ms bundled cold-start fallback deck,
// single-flight connectivity coordinator (`online | degraded | probing | auth_paused`)
// with AWS Full-Jitter exponential backoff + wake probes, online `/api/catalog`
// hydration, offline-first deck drawing + pre-staged next-sheet underlay peek,
// implicit visible-dwell + live room-audio engagement steering & persona inference,
// ambient AI suggestion ingestion, and durable `/api/feedback/sync` outbox replay
// (poison-pill isolation, 401 auth pause, and `keepalive: true` flush on
// `visibilitychange(hidden)` / `pagehide`).

import {
  getCatalog as apiGetCatalog,
  getPick as apiGetPick,
  isAuthError,
  isCallerAbortError,
  isPoisonPillError,
  isTransientNetworkError,
  PoorNetworkError,
  syncFeedback as apiSyncFeedback,
  type ApiRequestOptions,
  type PickQuery,
} from "../lib/api";
import { MAX_DECK_HISTORY } from "../lib/ambient";
import type {
  CatalogResponse,
  Depth,
  FeedbackSyncEvent,
  ListenSuggestResponse,
  MarkActionKind,
  Marks,
  PickView,
  Tone,
  TopicCard,
} from "../lib/types";
import { classifyCardDwell, type DwellThresholds } from "./dwell";
import { BUNDLED_FALLBACK_CATALOG, isBundledFallbackRef } from "./fallbackCatalog";
import { EMPTY_PERSONA, inferUserPersona } from "./persona";
import {
  filterAmbientCards,
  isLikedInCooldown,
  LIKE_COOLDOWN_MS,
  normalizeOpenerSignature,
  selectNextLocalCard,
  type LocalDrawResult,
} from "./scheduler";
import {
  containsNonEnglishScript,
  createStateStorage,
  isEnglishTopicCard,
  loadPersistedState,
  MAX_AI_BANK,
  MAX_AMBIENT_CUES,
  MAX_FEEDBACK_HISTORY,
  MAX_PENDING_SHOWN,
  sanitizeEnglishCard,
  savePersistedState,
} from "./storage";
import type {
  AiPromptContext,
  ChatBookStore,
  ConnectivityState,
  DataSnapshot,
  DeckState,
  FeedbackKind,
  FeedbackRecord,
  FlushPendingSyncOptions,
  IngestAmbientOptions,
  PendingFeedbackOp,
  StorageLike,
  SubmitFeedbackOptions,
  SubmitFeedbackResult,
  SyncMarksResponse,
} from "./types";

const SESSION_MEMORY_CAP = 40;
const SYNC_BATCH_SIZE = 100;
const KEEPALIVE_MAX_ITEMS = 20;
const KEEPALIVE_MAX_BYTES = 16 * 1024;
const KEEPALIVE_DEDUPE_MS = 250;
const CLOCK_SKEW_TOLERANCE_MS = 60_000;
const LEGACY_EPOCH_ISO = "1970-01-01T00:00:00.000Z";

export const DEFAULT_COLD_START_GRACE_MS = 250;
export const DEFAULT_RECONNECT_BASE_MS = 3_000;
export const DEFAULT_RECONNECT_MAX_MS = 60_000;
export const DEFAULT_RECONNECT_JITTER = 1;
export const DEFAULT_PROBE_DEBOUNCE_MS = 250;
export const DEFAULT_SHOWN_SYNC_DEBOUNCE_MS = 600;

const TONE_DEPTHS: Record<Tone, Depth[]> = {
  fun: ["light"],
  real: ["medium", "deep"],
};

export interface CreateChatBookStoreDeps {
  storage?: StorageLike;
  getCatalog?: (signal?: AbortSignal) => Promise<CatalogResponse>;
  getPick?: (query: PickQuery) => Promise<PickView>;
  syncFeedback?: (
    events: FeedbackSyncEvent[],
    options?: AbortSignal | ApiRequestOptions
  ) => Promise<SyncMarksResponse>;
  fallbackCatalog?: readonly TopicCard[];
  coldStartGraceMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  reconnectJitter?: number;
  probeDebounceMs?: number;
  shownSyncDebounceMs?: number;
  initialOnline?: boolean;
  now?: () => number;
  random?: () => number;
  idFactory?: () => string;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
  attachWindowEvents?: boolean;
  quickSkipMaxMs?: number;
  engageMinMs?: number;
  engageWithAudioMinMs?: number;
}

interface ChatBookStoreWindowConfig {
  quickSkipMaxMs?: number;
  engageMinMs?: number;
  engageWithAudioMinMs?: number;
}

function readWindowDwellConfig(): DwellThresholds {
  const g = globalThis as unknown as {
    window?: { __CHATBOOK_STORE_CONFIG__?: ChatBookStoreWindowConfig };
  };
  const cfg = g.window?.__CHATBOOK_STORE_CONFIG__;
  if (!cfg || typeof cfg !== "object") return {};
  return {
    quickSkipMaxMs:
      typeof cfg.quickSkipMaxMs === "number" && Number.isFinite(cfg.quickSkipMaxMs)
        ? cfg.quickSkipMaxMs
        : undefined,
    engageMinMs:
      typeof cfg.engageMinMs === "number" && Number.isFinite(cfg.engageMinMs)
        ? cfg.engageMinMs
        : undefined,
    engageWithAudioMinMs:
      typeof cfg.engageWithAudioMinMs === "number" &&
      Number.isFinite(cfg.engageWithAudioMinMs)
        ? cfg.engageWithAudioMinMs
        : undefined,
  };
}

function sanitizePickView(view: PickView): PickView {
  if (!view.card) return view;
  if (!isEnglishTopicCard(view.card)) {
    return { ...view, card: null };
  }
  return { ...view, card: sanitizeEnglishCard(view.card) };
}

function decorateCardWithFeedback(
  card: TopicCard,
  feedback: Record<string, FeedbackRecord>
): TopicCard {
  const rec = feedback[card.ref];
  const liked = rec?.kind === "like";
  const disliked = rec?.kind === "dislike";
  const likedAt = liked ? rec?.at : undefined;
  if (
    card.liked === liked &&
    Boolean(card.disliked) === disliked &&
    card.likedAt === likedAt
  ) {
    return card;
  }
  return {
    ...card,
    liked,
    disliked,
    ...(likedAt ? { likedAt } : { likedAt: undefined }),
  };
}

function computePoolCount(
  catalog: readonly TopicCard[],
  tone: Tone | null
): number {
  const allowed = tone ? new Set<Depth>(TONE_DEPTHS[tone]) : null;
  const tonePool = allowed
    ? catalog.filter((card) => allowed.has(card.topic.depth))
    : catalog;
  return tonePool.length;
}

function toSyncEvent(op: PendingFeedbackOp): FeedbackSyncEvent {
  return {
    clientEventId: op.clientEventId,
    ref: op.ref,
    kind: op.kind,
    at: op.at,
    ...(op.opener !== undefined ? { opener: op.opener } : {}),
    ...(op.sourceId !== undefined ? { sourceId: op.sourceId } : {}),
    ...(op.sourceTitle !== undefined ? { sourceTitle: op.sourceTitle } : {}),
    ...(op.depth !== undefined ? { depth: op.depth } : {}),
    ...(op.tags !== undefined ? { tags: [...op.tags] } : {}),
  };
}

function takeSyncBatch(
  queue: PendingFeedbackOp[],
  keepalive: boolean
): PendingFeedbackOp[] {
  if (!keepalive) {
    return queue.slice(0, SYNC_BATCH_SIZE);
  }
  const batch: PendingFeedbackOp[] = [];
  let estimatedBytes = 12; // '{"events":[]}'
  for (const op of queue) {
    if (batch.length >= KEEPALIVE_MAX_ITEMS) break;
    const itemBytes = JSON.stringify(toSyncEvent(op)).length + 1;
    if (batch.length > 0 && estimatedBytes + itemBytes > KEEPALIVE_MAX_BYTES) {
      break;
    }
    batch.push(op);
    estimatedBytes += itemBytes;
  }
  return batch;
}

function mergeServerMarks(
  localFeedback: Record<string, FeedbackRecord>,
  localHistory: FeedbackRecord[],
  pendingSync: PendingFeedbackOp[],
  serverMarks: Marks,
  postFetchTouches?: Map<string, { seq: number; record: FeedbackRecord | null }>,
  fetchStartSeq = 0
): { feedback: Record<string, FeedbackRecord>; history: FeedbackRecord[] } {
  const merged: Record<string, FeedbackRecord> = {};

  // Keep locally stored AI & bundled starter card feedback so local-only refs are never lost.
  for (const [ref, record] of Object.entries(localFeedback)) {
    if (ref.startsWith("ai:") || isBundledFallbackRef(ref)) {
      merged[ref] = { ...record };
    }
  }

  for (const entry of serverMarks.feedback) {
    merged[entry.ref] = { ...entry };
  }
  for (const [ref, at] of Object.entries(serverMarks.liked)) {
    if (!merged[ref]) {
      merged[ref] = { ref, kind: "like", at, signature: ref };
    }
  }
  for (const [ref, at] of Object.entries(serverMarks.disliked)) {
    if (!merged[ref]) {
      merged[ref] = { ref, kind: "dislike", at, signature: ref };
    }
  }

  // Overlay unacknowledged pending offline operations on top of server marks.
  for (const op of pendingSync) {
    if (op.kind === "clear") {
      delete merged[op.ref];
    } else if (op.kind === "like" || op.kind === "dislike") {
      merged[op.ref] = {
        ref: op.ref,
        kind: op.kind,
        at: op.at,
        signature: op.opener ? normalizeOpenerSignature(op.opener) : op.ref,
        ...(op.opener ? { opener: op.opener } : {}),
        ...(op.sourceId ? { sourceId: op.sourceId } : {}),
        ...(op.sourceTitle ? { sourceTitle: op.sourceTitle } : {}),
        ...(op.depth ? { depth: op.depth } : {}),
        ...(op.tags ? { tags: [...op.tags] } : {}),
      };
    }
  }

  // Overlay any local feedback mutations recorded while `fetchCatalog()` was
  // in flight (even if a parallel `flushPendingSync()` already emptied pendingSync).
  if (postFetchTouches) {
    for (const [ref, touch] of postFetchTouches.entries()) {
      if (touch.seq > fetchStartSeq) {
        if (touch.record === null) {
          delete merged[ref];
        } else {
          merged[ref] = {
            ...touch.record,
            ...(touch.record.tags ? { tags: [...touch.record.tags] } : {}),
          };
        }
      }
    }
  }

  const keptHistory = localHistory.filter(
    (item) => merged[item.ref]?.kind === item.kind
  );
  const seenRefs = new Set(keptHistory.map((item) => item.ref));
  for (const record of Object.values(merged)) {
    if (!seenRefs.has(record.ref)) {
      keptHistory.push(record);
      seenRefs.add(record.ref);
    }
  }

  return {
    feedback: merged,
    history: keptHistory.slice(-MAX_FEEDBACK_HISTORY),
  };
}

export function createChatBookStore(
  deps: CreateChatBookStoreDeps = {}
): ChatBookStore {
  const storage = createStateStorage(deps.storage);
  const fetchCatalog = deps.getCatalog ?? ((signal) => apiGetCatalog(signal));
  const fetchPick = deps.getPick ?? ((query) => apiGetPick(query));
  const pushFeedback =
    deps.syncFeedback ?? ((events, options) => apiSyncFeedback(events, options));
  const fallbackCatalog = deps.fallbackCatalog ?? BUNDLED_FALLBACK_CATALOG;
  const coldStartGraceMs =
    deps.coldStartGraceMs ?? DEFAULT_COLD_START_GRACE_MS;
  const reconnectBaseMs = deps.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
  const reconnectMaxMs = deps.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS;
  const reconnectJitter = deps.reconnectJitter ?? DEFAULT_RECONNECT_JITTER;
  const probeDebounceMs = deps.probeDebounceMs ?? DEFAULT_PROBE_DEBOUNCE_MS;
  const shownSyncDebounceMs =
    deps.shownSyncDebounceMs ?? DEFAULT_SHOWN_SYNC_DEBOUNCE_MS;
  const now = deps.now ?? (() => Date.now());
  const dwellNow =
    deps.now ??
    (typeof performance !== "undefined" &&
    typeof performance.now === "function"
      ? () => performance.now()
      : () => Date.now());
  const random = deps.random ?? (() => Math.random());
  const idFactory =
    deps.idFactory ??
    (() =>
      `cb-${now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((id) => clearTimeout(id));
  const attachWindow =
    deps.attachWindowEvents ?? typeof window !== "undefined";

  const persisted = loadPersistedState(storage, new Date(now()).toISOString());
  const initialOnline =
    deps.initialOnline ??
    (typeof navigator !== "undefined" && typeof navigator.onLine === "boolean"
      ? navigator.onLine
      : true);

  let online = initialOnline;
  let explicitOffline = !initialOnline;
  let connectivity: ConnectivityState = initialOnline ? "online" : "degraded";
  let hydrated = persisted.catalog.length > 0;
  let fallbackActive = false;
  let waiting = false;
  let error: string | null = null;
  let tone: Tone | null = persisted.lastTone;
  let sessionSeen: string[] = [];
  let deck: DeckState = { cards: [], at: -1, furthestAt: -1 };
  let stagedLead: {
    forRef: string | null;
    tone: Tone | null;
    result: LocalDrawResult;
  } | null = null;

  const listeners = new Set<() => void>();
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;
  let probeDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let shownSyncTimer: ReturnType<typeof setTimeout> | null = null;
  let coldStartGraceTimer: ReturnType<typeof setTimeout> | null = null;
  let inFlightProbe: Promise<void> | null = null;
  let activeProbeId = 0;
  let flushPromise: Promise<void> | null = null;
  let flushQueued = false;
  let lastKeepaliveAt = 0;
  let lastKeepaliveHeadId = "";
  let dealSeq = 0;
  let mutationSeq = 0;
  let initCalled = false;
  let interactionLocked = false;
  let pendingStagedInvalidation = false;
  let priorSessionShownPending =
    persisted.pendingShown.length > 0 && Boolean(persisted.userKey);
  const localTouches = new Map<
    string,
    { seq: number; record: FeedbackRecord | null }
  >();
  let destroyed = false;

  function isBrowserOnline(): boolean {
    if (explicitOffline) return false;
    return typeof navigator === "undefined" || navigator.onLine !== false;
  }

  function isDocumentHidden(): boolean {
    return typeof document !== "undefined" && Boolean(document.hidden);
  }

  let documentVisible = !isDocumentHidden();
  let dwellCardRef: string | null = null;
  let dwellAccumMs = 0;
  let dwellResumeAtMs: number | null = null;
  let dwellAudioHeard = false;
  let dwellSettledRef: string | null = null;

  function getDwellThresholds(): DwellThresholds {
    const win = readWindowDwellConfig();
    return {
      quickSkipMaxMs: deps.quickSkipMaxMs ?? win.quickSkipMaxMs,
      engageMinMs: deps.engageMinMs ?? win.engageMinMs,
      engageWithAudioMinMs:
        deps.engageWithAudioMinMs ?? win.engageWithAudioMinMs,
    };
  }

  function currentDwellVisibleMs(): number {
    const runningMs =
      dwellResumeAtMs !== null ? Math.max(0, dwellNow() - dwellResumeAtMs) : 0;
    return dwellAccumMs + runningMs;
  }

  function pauseDwell(): void {
    if (dwellResumeAtMs !== null) {
      dwellAccumMs += Math.max(0, dwellNow() - dwellResumeAtMs);
      dwellResumeAtMs = null;
    }
  }

  function resumeDwellIfActive(): void {
    if (
      !documentVisible ||
      interactionLocked ||
      !dwellCardRef ||
      dwellSettledRef === dwellCardRef
    ) {
      return;
    }
    const current = deck.at >= 0 ? deck.cards[deck.at]?.card ?? null : null;
    if (!current || current.ref !== dwellCardRef) return;
    if (deck.at !== deck.cards.length - 1) return;
    if (dwellResumeAtMs === null) {
      dwellResumeAtMs = dwellNow();
    }
  }

  function beginDwellForLead(
    card: TopicCard | null | undefined,
    options?: { startPaused?: boolean }
  ): void {
    if (!card) {
      dwellCardRef = null;
      dwellAccumMs = 0;
      dwellResumeAtMs = null;
      dwellAudioHeard = false;
      dwellSettledRef = null;
      return;
    }
    dwellCardRef = card.ref;
    dwellAccumMs = 0;
    dwellAudioHeard = false;
    dwellSettledRef = null;
    dwellResumeAtMs =
      documentVisible && !interactionLocked && !options?.startPaused
        ? dwellNow()
        : null;
  }

  function getEffectivePool(): TopicCard[] {
    if (persisted.catalog.length > 0) return persisted.catalog;
    if (fallbackActive && fallbackCatalog.length > 0) {
      return fallbackCatalog.map((card) =>
        decorateCardWithFeedback(card, persisted.feedback)
      );
    }
    return [];
  }

  function computePeekCard(): TopicCard | null {
    if (deck.cards.length === 0 || deck.at < 0) return null;
    if (deck.at < deck.cards.length - 1) {
      const nextInHistory = deck.cards[deck.at + 1]?.card ?? null;
      return nextInHistory
        ? decorateCardWithFeedback(nextInHistory, persisted.feedback)
        : null;
    }

    const activePool = getEffectivePool();
    if (activePool.length === 0 && persisted.aiBank.length === 0) {
      return null;
    }

    const currentCard = deck.cards[deck.at]?.card ?? null;
    const currentRef = currentCard?.ref ?? null;

    if (
      stagedLead &&
      stagedLead.forRef === currentRef &&
      stagedLead.tone === tone &&
      stagedLead.result.card
    ) {
      return decorateCardWithFeedback(
        stagedLead.result.card,
        persisted.feedback
      );
    }

    const excludeRefs =
      currentRef && !sessionSeen.includes(currentRef)
        ? [currentRef, ...sessionSeen]
        : sessionSeen;
    const drawn = selectNextLocalCard(activePool, {
      tone,
      exclude: excludeRefs,
      currentRef,
      feedback: persisted.feedback,
      cooldowns: persisted.likedCooldowns,
      shown: persisted.shown,
      shownOpeners: persisted.shownOpeners,
      persona: persisted.persona,
      drawCounter: persisted.drawCounter + 1,
      nowMs: now(),
      lastSourceId: currentCard?.sourceId,
      aiBank: persisted.aiBank,
      aiMeta: persisted.aiMeta,
      ambientCues: persisted.ambientCues,
      catalog: activePool,
      random,
    });

    stagedLead = {
      forRef: currentRef,
      tone,
      result: drawn,
    };

    return drawn.card
      ? decorateCardWithFeedback(drawn.card, persisted.feedback)
      : null;
  }

  function buildSnapshot(): DataSnapshot {
    return {
      deck,
      peekCard: computePeekCard(),
      tone,
      online,
      connectivity,
      hydrated,
      waiting,
      error,
      persona: persisted.persona,
      pendingSyncCount: persisted.pendingSync.length,
      catalogSize: persisted.catalog.length,
    };
  }

  let snapshot: DataSnapshot = buildSnapshot();

  function emit(): void {
    snapshot = buildSnapshot();
    for (const listener of listeners) {
      listener();
    }
  }

  function persist(): void {
    persisted.lastTone = tone;
    persisted.updatedAt = new Date(now()).toISOString();
    savePersistedState(storage, persisted);
  }

  function clearGraceTimer(): void {
    if (coldStartGraceTimer !== null) {
      clearTimer(coldStartGraceTimer);
      coldStartGraceTimer = null;
    }
  }

  function clearReconnectTimer(): void {
    if (reconnectTimer !== null) {
      clearTimer(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function clearProbeDebounce(): void {
    if (probeDebounceTimer !== null) {
      clearTimer(probeDebounceTimer);
      probeDebounceTimer = null;
    }
  }

  function clearShownSyncTimer(): void {
    if (shownSyncTimer !== null) {
      clearTimer(shownSyncTimer);
      shownSyncTimer = null;
    }
  }

  function scheduleShownSync(): void {
    if (
      destroyed ||
      explicitOffline ||
      !online ||
      connectivity !== "online" ||
      priorSessionShownPending ||
      persisted.pendingShown.length === 0
    ) {
      return;
    }
    if (shownSyncTimer !== null) return;
    if (shownSyncDebounceMs <= 0) {
      void flushPendingSync().catch(() => undefined);
      return;
    }
    shownSyncTimer = setTimer(() => {
      shownSyncTimer = null;
      if (
        !destroyed &&
        !explicitOffline &&
        online &&
        connectivity === "online" &&
        persisted.pendingShown.length > 0
      ) {
        void flushPendingSync().catch(() => undefined);
      }
    }, shownSyncDebounceMs);
  }

  function markCardDisplayed(card: TopicCard | null, scheduleSync = true): void {
    if (!card) return;
    const nowMs = now();
    const atIso = new Date(nowMs).toISOString();
    persisted.shown[card.ref] = atIso;
    const sig = normalizeOpenerSignature(card.topic.opener);
    if (sig && !containsNonEnglishScript(sig)) {
      persisted.shownOpeners[sig] = atIso;
    }
    if (!isBundledFallbackRef(card.ref)) {
      const existingIdx = persisted.pendingShown.findIndex(
        (op) => op.ref === card.ref
      );
      const nextOp: PendingFeedbackOp = {
        clientEventId: idFactory(),
        ref: card.ref,
        kind: "shown",
        at: atIso,
        enqueuedAt: nowMs,
      };
      if (existingIdx >= 0) {
        persisted.pendingShown[existingIdx] = nextOp;
      } else {
        persisted.pendingShown.push(nextOp);
        if (persisted.pendingShown.length > MAX_PENDING_SHOWN) {
          persisted.pendingShown = persisted.pendingShown.slice(-MAX_PENDING_SHOWN);
        }
      }
      if (scheduleSync) {
        scheduleShownSync();
      }
    }
  }

  function computeReconnectDelay(
    attempt: number,
    retryAfterMs?: number
  ): number {
    if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs)) {
      const clamped = Math.min(
        reconnectMaxMs,
        Math.max(250, Math.round(retryAfterMs))
      );
      const extra =
        reconnectJitter > 0 ? Math.floor(random() * 1_000) : 0;
      return Math.min(reconnectMaxMs, clamped + extra);
    }

    const exp = Math.max(0, attempt - 1);
    const capDelay = Math.min(
      reconnectMaxMs,
      reconnectBaseMs * Math.pow(2, exp)
    );
    if (reconnectJitter <= 0) {
      return capDelay;
    }

    // AWS Full-Jitter spread with a 20% / 200ms safety floor to prevent 0ms tight loops.
    const clampedJitter = Math.min(1, Math.max(0, reconnectJitter));
    const floor =
      clampedJitter >= 1
        ? Math.min(200, Math.floor(capDelay * 0.2))
        : Math.max(0, Math.round(capDelay * (1 - clampedJitter)));
    const span = Math.max(0, capDelay - floor);
    return span > 0 ? floor + Math.floor(random() * (span + 1)) : capDelay;
  }

  function scheduleReconnect(retryAfterMs?: number): void {
    if (
      destroyed ||
      connectivity === "auth_paused" ||
      reconnectTimer !== null ||
      inFlightProbe !== null
    ) {
      return;
    }
    if (!isBrowserOnline() || isDocumentHidden()) {
      return;
    }
    reconnectAttempt += 1;
    const delay = computeReconnectDelay(reconnectAttempt, retryAfterMs);
    reconnectTimer = setTimer(() => {
      reconnectTimer = null;
      if (!destroyed && isBrowserOnline() && !isDocumentHidden()) {
        void probeReconnect();
      }
    }, delay);
  }

  let authPauseSeq = 0;

  function markAuthPaused(): void {
    if (destroyed) return;
    authPauseSeq += 1;
    clearReconnectTimer();
    clearProbeDebounce();
    clearShownSyncTimer();
    const changed =
      online || connectivity !== "auth_paused" || waiting || error !== null;
    online = false;
    connectivity = "auth_paused";
    waiting = false;
    error = null;
    if (changed) emit();
  }

  function reportNetworkDegraded(retryAfterMs?: number): void {
    if (destroyed) return;
    if (connectivity === "auth_paused") return;
    clearShownSyncTimer();
    const changed =
      online || connectivity !== "degraded" || waiting || error !== null;
    online = false;
    connectivity = "degraded";
    waiting = false;
    error = null;
    scheduleReconnect(retryAfterMs);
    if (changed) emit();
  }

  function scheduleDebouncedProbe(resetBackoff = true): void {
    if (destroyed) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      return;
    }
    explicitOffline = false;
    if (
      online &&
      connectivity === "online" &&
      hydrated &&
      persisted.pendingSync.length === 0 &&
      persisted.pendingShown.length === 0
    ) {
      return;
    }
    clearProbeDebounce();
    clearReconnectTimer();
    if (resetBackoff) {
      reconnectAttempt = 0;
    }
    if (probeDebounceMs <= 0) {
      void probeReconnect();
      return;
    }
    probeDebounceTimer = setTimer(() => {
      probeDebounceTimer = null;
      if (!destroyed) {
        void probeReconnect();
      }
    }, probeDebounceMs);
  }

  function markServerOpenerCollisionsSeen(): void {
    if (persisted.catalog.length === 0 || deck.cards.length === 0) return;
    const builtinSeenMs = new Map<string, number>();
    for (const entry of deck.cards) {
      if (entry.card && isBundledFallbackRef(entry.card.ref)) {
        const sig = normalizeOpenerSignature(entry.card.topic.opener);
        if (!sig) continue;
        const tsIso = persisted.shown[entry.card.ref] ?? persisted.shownOpeners[sig];
        const tsMs = tsIso ? Date.parse(tsIso) : now();
        const prev = builtinSeenMs.get(sig) ?? -Infinity;
        if (Number.isFinite(tsMs) && tsMs > prev) {
          builtinSeenMs.set(sig, tsMs);
        }
      }
    }
    if (builtinSeenMs.size === 0) return;
    for (const card of persisted.catalog) {
      const sig = normalizeOpenerSignature(card.topic.opener);
      const seenMs = sig ? builtinSeenMs.get(sig) : undefined;
      if (seenMs === undefined) continue;
      if (!sessionSeen.includes(card.ref)) {
        sessionSeen = [card.ref, ...sessionSeen].slice(0, SESSION_MEMORY_CAP);
      }
      const existingIso = persisted.shown[card.ref];
      const existingMs = existingIso ? Date.parse(existingIso) : -Infinity;
      if (!Number.isFinite(existingMs) || seenMs > existingMs) {
        markCardDisplayed(card, false);
      }
    }
  }

  function dealLocalIntoDeck(activeTone: Tone | null, restart: boolean): boolean {
    if (
      persisted.catalog.length === 0 &&
      persisted.aiBank.length === 0 &&
      fallbackCatalog.length > 0
    ) {
      fallbackActive = true;
    }

    const activePool = getEffectivePool();
    if (activePool.length === 0 && persisted.aiBank.length === 0) {
      return false;
    }

    if (restart) {
      sessionSeen = [];
      stagedLead = null;
    }

    const currentView = deck.at >= 0 ? deck.cards[deck.at] : null;
    const currentRef = currentView?.card?.ref ?? null;
    const lastSourceId = currentView?.card?.sourceId;

    persisted.drawCounter += 1;

    let drawn: LocalDrawResult;
    if (
      !restart &&
      stagedLead &&
      stagedLead.tone === activeTone &&
      stagedLead.forRef === currentRef &&
      stagedLead.result.card
    ) {
      drawn = stagedLead.result;
      stagedLead = null;
      pendingStagedInvalidation = false;
    } else {
      stagedLead = null;
      pendingStagedInvalidation = false;
      const excludeRefs =
        currentRef && !sessionSeen.includes(currentRef)
          ? [currentRef, ...sessionSeen]
          : sessionSeen;
      drawn = selectNextLocalCard(activePool, {
        tone: activeTone,
        exclude: excludeRefs,
        currentRef,
        feedback: persisted.feedback,
        cooldowns: persisted.likedCooldowns,
        shown: persisted.shown,
        shownOpeners: persisted.shownOpeners,
        persona: persisted.persona,
        drawCounter: persisted.drawCounter,
        nowMs: now(),
        lastSourceId,
        aiBank: persisted.aiBank,
        aiMeta: persisted.aiMeta,
        ambientCues: persisted.ambientCues,
        catalog: activePool,
        random,
      });
    }

    const decoratedCard = drawn.card
      ? decorateCardWithFeedback(drawn.card, persisted.feedback)
      : null;

    if (decoratedCard) {
      if (drawn.wrapped) {
        sessionSeen = [decoratedCard.ref];
      } else {
        sessionSeen = [decoratedCard.ref, ...sessionSeen].slice(
          0,
          SESSION_MEMORY_CAP
        );
      }
      markCardDisplayed(decoratedCard, initCalled);
    }

    const view: PickView = {
      card: decoratedCard,
      pool: drawn.pool,
      wrapped: drawn.wrapped,
      scope: { tone: activeTone ?? undefined },
    };

    const base = restart ? [] : deck.cards;
    const combined = [...base, view];
    const drop =
      combined.length > MAX_DECK_HISTORY
        ? combined.length - MAX_DECK_HISTORY
        : 0;
    const cards = drop > 0 ? combined.slice(drop) : combined;
    const nextAt = cards.length - 1;

    deck = {
      cards,
      at: nextAt,
      furthestAt: restart
        ? nextAt
        : Math.max(Math.max(0, deck.furthestAt - drop), nextAt),
    };
    beginDwellForLead(decoratedCard);
    return true;
  }

  function dealFromFallbackIfEmpty(): boolean {
    if (deck.cards.length > 0 || fallbackCatalog.length === 0) return false;
    fallbackActive = true;
    const dealt = dealLocalIntoDeck(tone, true);
    if (dealt) {
      waiting = false;
      error = null;
      persist();
      emit();
    }
    return dealt;
  }

  function purgeNonEnglishFromDeck(): void {
    const prevActiveRef = deck.at >= 0 ? deck.cards[deck.at]?.card?.ref : null;
    let removedBeforeOrAt = 0;
    let activeRemoved = false;

    const cleaned: PickView[] = [];
    for (let i = 0; i < deck.cards.length; i += 1) {
      const entry = deck.cards[i]!;
      if (!entry.card || isEnglishTopicCard(entry.card)) {
        cleaned.push(
          entry.card ? { ...entry, card: sanitizeEnglishCard(entry.card) } : entry
        );
        continue;
      }
      if (i <= deck.at) removedBeforeOrAt += 1;
      if (entry.card.ref === prevActiveRef) activeRemoved = true;
    }

    if (cleaned.length === deck.cards.length) {
      deck = { ...deck, cards: cleaned };
      return;
    }
    stagedLead = null;
    deck = {
      cards: cleaned,
      at: Math.max(-1, deck.at - removedBeforeOrAt),
      furthestAt: Math.min(
        cleaned.length - 1,
        Math.max(-1, deck.furthestAt - removedBeforeOrAt)
      ),
    };
    if (activeRemoved || deck.cards.length === 0 || deck.at < 0) {
      dealLocalIntoDeck(tone, cleaned.length === 0);
    } else {
      const leadCard =
        deck.cards.length > 0
          ? deck.cards[deck.cards.length - 1]?.card ?? null
          : null;
      if ((leadCard?.ref ?? null) !== dwellCardRef) {
        beginDwellForLead(leadCard, {
          startPaused: deck.at !== deck.cards.length - 1,
        });
      }
    }
  }

  function patchAllCards(): void {
    persisted.catalog = persisted.catalog
      .filter(isEnglishTopicCard)
      .map((c) => decorateCardWithFeedback(sanitizeEnglishCard(c), persisted.feedback));
    persisted.aiBank = persisted.aiBank
      .filter(isEnglishTopicCard)
      .map((c) => decorateCardWithFeedback(sanitizeEnglishCard(c), persisted.feedback));
    purgeNonEnglishFromDeck();
    const activePool = getEffectivePool();
    const updatedPool = computePoolCount(activePool, tone);
    deck = {
      ...deck,
      cards: deck.cards.map((entry) => {
        if (!entry.card) return entry;
        const patched = decorateCardWithFeedback(
          entry.card,
          persisted.feedback
        );
        const isAi = entry.card.ref.startsWith("ai:");
        return {
          ...entry,
          card: patched,
          pool: !isAi && activePool.length > 0 ? updatedPool : entry.pool,
        };
      }),
    };
  }

  function recomputePersona(): void {
    persisted.persona = inferUserPersona(
      persisted.feedbackHistory,
      [...persisted.catalog, ...persisted.aiBank, ...fallbackCatalog],
      new Date(now()).toISOString()
    );
  }

  function applyHydratedCatalog(
    catalogRes: CatalogResponse,
    fetchStartSeq: number,
    fetchStartAuthSeq: number
  ): void {
    clearGraceTimer();
    let userSwitched = false;
    if (catalogRes.userKey) {
      if (persisted.userKey && persisted.userKey !== catalogRes.userKey) {
        persisted.feedback = {};
        persisted.feedbackHistory = [];
        persisted.likedCooldowns = {};
        persisted.pendingSync = [];
        persisted.aiBank = [];
        persisted.aiMeta = {};
        persisted.ambientCues = [];
        persisted.shown = {};
        persisted.shownOpeners = {};
        persisted.pendingShown = [];
        localTouches.clear();
        userSwitched = true;
      }
      persisted.userKey = catalogRes.userKey;
    }
    priorSessionShownPending = false;

    const merged = mergeServerMarks(
      persisted.feedback,
      persisted.feedbackHistory,
      persisted.pendingSync,
      catalogRes.marks,
      localTouches,
      fetchStartSeq
    );
    persisted.feedback = merged.feedback;
    persisted.feedbackHistory = merged.history;
    persisted.catalog = catalogRes.cards
      .filter(isEnglishTopicCard)
      .map((card) =>
        decorateCardWithFeedback(sanitizeEnglishCard(card), persisted.feedback)
      );

    if (persisted.catalog.length > 0) {
      fallbackActive = false;
    }

    // Invalidate pre-staged next card so upcoming draws immediately pull from
    // the freshly hydrated server catalog — unless an active drag/fly-out/spring
    // currently reveals the underlay, in which case defer until idle.
    if (interactionLocked && !userSwitched) {
      pendingStagedInvalidation = true;
    } else {
      stagedLead = null;
      pendingStagedInvalidation = false;
    }

    // Hydrate per-user shown history from server.
    const byRef = new Map(persisted.catalog.map((c) => [c.ref, c]));
    if (catalogRes.shown && typeof catalogRes.shown === "object") {
      for (const [ref, serverAt] of Object.entries(catalogRes.shown)) {
        if (typeof serverAt !== "string" || Number.isNaN(Date.parse(serverAt))) {
          continue;
        }
        const prevMs = persisted.shown[ref]
          ? Date.parse(persisted.shown[ref])
          : -Infinity;
        const nextMs = Date.parse(serverAt);
        if (!Number.isFinite(prevMs) || nextMs > prevMs) {
          persisted.shown[ref] = serverAt;
        }
        const card = byRef.get(ref);
        if (card) {
          const sig = normalizeOpenerSignature(card.topic.opener);
          if (sig && !containsNonEnglishScript(sig)) {
            const prevSigMs = persisted.shownOpeners[sig]
              ? Date.parse(persisted.shownOpeners[sig])
              : -Infinity;
            if (!Number.isFinite(prevSigMs) || nextMs > prevSigMs) {
              persisted.shownOpeners[sig] = serverAt;
            }
          }
        }
      }
    }
    if (userSwitched) {
      // Purge User A's private `ai:*` cards from `deck.cards` and reset `sessionSeen`
      // so User A's audio-derived cards never stay on screen or enter User B's `shown`.
      const prevActiveRef = deck.at >= 0 ? deck.cards[deck.at]?.card?.ref : null;
      let removedBeforeOrAt = 0;
      let activeWasAi = false;
      const nonAiCards: PickView[] = [];
      for (let i = 0; i < deck.cards.length; i += 1) {
        const entry = deck.cards[i]!;
        if (entry.card?.ref.startsWith("ai:")) {
          if (i <= deck.at) removedBeforeOrAt += 1;
          if (entry.card.ref === prevActiveRef) activeWasAi = true;
          continue;
        }
        nonAiCards.push(entry);
      }
      deck = {
        cards: nonAiCards,
        at: Math.max(-1, deck.at - removedBeforeOrAt),
        furthestAt: Math.min(
          nonAiCards.length - 1,
          Math.max(-1, deck.furthestAt - removedBeforeOrAt)
        ),
      };
      sessionSeen = nonAiCards
        .map((e) => e.card?.ref)
        .filter((r): r is string => Boolean(r))
        .slice(-SESSION_MEMORY_CAP);
      if (activeWasAi || deck.cards.length === 0 || deck.at < 0) {
        dealLocalIntoDeck(tone, nonAiCards.length === 0);
      } else {
        const visible = deck.cards[deck.at]?.card ?? null;
        if (visible) {
          markCardDisplayed(visible, false);
        }
        const leadCard =
          deck.cards.length > 0
            ? deck.cards[deck.cards.length - 1]?.card ?? null
            : null;
        beginDwellForLead(leadCard, {
          startPaused: deck.at !== deck.cards.length - 1,
        });
      }
    }

    // Hydrate recent server `liked` timestamps into `likedCooldowns` so
    // cross-device / post-reload likes honor LIKE_COOLDOWN_MS (tolerating clock skew).
    const nowMs = now();
    for (const [ref, likedIso] of Object.entries(catalogRes.marks.liked)) {
      if (persisted.feedback[ref]?.kind !== "like") {
        delete persisted.likedCooldowns[ref];
        continue;
      }
      if (likedIso === LEGACY_EPOCH_ISO) continue;
      const likedMs = Date.parse(likedIso);
      const elapsed = nowMs - likedMs;
      if (
        Number.isFinite(likedMs) &&
        elapsed >= -CLOCK_SKEW_TOLERANCE_MS &&
        elapsed < LIKE_COOLDOWN_MS &&
        !persisted.likedCooldowns[ref]
      ) {
        const rawOpener =
          persisted.feedback[ref]?.opener ?? byRef.get(ref)?.topic.opener;
        const cleanOpener =
          rawOpener && !containsNonEnglishScript(rawOpener)
            ? rawOpener
            : byRef.get(ref)?.topic.opener;
        persisted.likedCooldowns[ref] = {
          ref,
          likedAt: Math.min(likedMs, nowMs),
          drawCountAtLike: persisted.drawCounter,
          ...(cleanOpener && !containsNonEnglishScript(cleanOpener)
            ? { opener: cleanOpener }
            : {}),
        };
      }
    }

    markServerOpenerCollisionsSeen();
    recomputePersona();
    hydrated = true;
    const pausedWhileInFlight =
      fetchStartAuthSeq !== authPauseSeq || connectivity === "auth_paused";
    if (!pausedWhileInFlight) {
      reconnectAttempt = 0;
      clearReconnectTimer();
      clearProbeDebounce();
      explicitOffline = false;
      online = true;
      connectivity = "online";
    }
    waiting = false;
    error = null;

    if (deck.cards.length === 0) {
      if (
        persisted.catalog.length > 0 ||
        persisted.aiBank.length > 0 ||
        fallbackCatalog.length > 0
      ) {
        dealLocalIntoDeck(tone, true);
      } else {
        deck = {
          cards: [
            {
              card: null,
              pool: 0,
              wrapped: false,
              scope: { tone: tone ?? undefined },
            },
          ],
          at: 0,
          furthestAt: 0,
        };
      }
    } else {
      patchAllCards();
    }

    persist();
    emit();

    if (!pausedWhileInFlight) {
      if (persisted.pendingSync.length > 0) {
        void flushPendingSync().catch(() => undefined);
      } else if (persisted.pendingShown.length > 0) {
        scheduleShownSync();
      }
    }
  }

  // Synchronously deal initial card from persisted snapshot on warm devices, OR
  // from the bundled English starter deck on cold offline boots (0ms, zero blank screen!).
  if (persisted.catalog.length > 0 || persisted.aiBank.length > 0) {
    recomputePersona();
    dealLocalIntoDeck(tone, true);
    snapshot = buildSnapshot();
  } else if (!online && fallbackCatalog.length > 0) {
    fallbackActive = true;
    recomputePersona();
    dealLocalIntoDeck(tone, true);
    snapshot = buildSnapshot();
  }

  function triggerKeepaliveFlushOnHide(): void {
    const canFlushShown =
      !priorSessionShownPending && persisted.pendingShown.length > 0;
    if (
      destroyed ||
      explicitOffline ||
      connectivity === "auth_paused" ||
      !isBrowserOnline() ||
      (persisted.pendingSync.length === 0 && !canFlushShown)
    ) {
      return;
    }
    const headId = `${persisted.pendingSync[0]?.clientEventId ?? ""}|${canFlushShown ? (persisted.pendingShown[0]?.clientEventId ?? "") : ""}`;
    const ts = now();
    if (
      headId === lastKeepaliveHeadId &&
      ts - lastKeepaliveAt < KEEPALIVE_DEDUPE_MS
    ) {
      return;
    }
    clearShownSyncTimer();
    lastKeepaliveAt = ts;
    lastKeepaliveHeadId = headId;
    void flushPendingSync({ keepalive: true }).catch(() => undefined);
  }

  const onWindowOnline = (): void => {
    scheduleDebouncedProbe(true);
  };
  const onWindowOffline = (): void => {
    setOnline(false);
  };
  const onVisibilityChange = (): void => {
    const hidden = isDocumentHidden();
    setDocumentVisible(!hidden);
    if (hidden) {
      clearReconnectTimer();
      triggerKeepaliveFlushOnHide();
      return;
    }
    scheduleDebouncedProbe(true);
  };
  const onPageShow = (): void => {
    setDocumentVisible(!isDocumentHidden());
    scheduleDebouncedProbe(true);
  };
  const onPageHide = (): void => {
    setDocumentVisible(false);
    clearReconnectTimer();
    triggerKeepaliveFlushOnHide();
  };
  const onConnectionChange = (): void => {
    if (!isDocumentHidden()) {
      scheduleDebouncedProbe(true);
    }
  };

  type NavigatorWithConnection = Navigator & { connection?: EventTarget };
  let windowAttached = false;
  let attachedConnection: EventTarget | null = null;

  function ensureWindowListeners(): void {
    if (!attachWindow || windowAttached || typeof window === "undefined") return;
    window.addEventListener("online", onWindowOnline);
    window.addEventListener("offline", onWindowOffline);
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("pagehide", onPageHide);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    if (typeof navigator !== "undefined" && "connection" in navigator) {
      const conn = (navigator as NavigatorWithConnection).connection;
      if (conn && typeof conn.addEventListener === "function") {
        conn.addEventListener("change", onConnectionChange);
        attachedConnection = conn;
      }
    }
    windowAttached = true;
  }

  function probeReconnect(): Promise<void> {
    if (destroyed) return Promise.resolve();
    if (inFlightProbe) return inFlightProbe;

    clearReconnectTimer();
    clearProbeDebounce();

    const wasOnline = online && connectivity === "online";
    if (!wasOnline) {
      connectivity = "probing";
      online = false;
      emit();
    }

    const fetchStartSeq = mutationSeq;
    const fetchStartAuthSeq = authPauseSeq;
    const probeId = (activeProbeId += 1);
    const probe = (async () => {
      try {
        const catalogRes = await fetchCatalog();
        if (activeProbeId === probeId) {
          inFlightProbe = null;
        }
        if (destroyed) return;
        applyHydratedCatalog(catalogRes, fetchStartSeq, fetchStartAuthSeq);
      } catch (err) {
        if (activeProbeId === probeId) {
          inFlightProbe = null;
        }
        if (destroyed || isCallerAbortError(err)) return;
        if (isAuthError(err)) {
          markAuthPaused();
          return;
        }
        const retryAfterMs =
          err instanceof PoorNetworkError ? err.retryAfterMs : undefined;
        if (isTransientNetworkError(err)) {
          online = false;
          connectivity = "degraded";
          waiting = false;
          error = null;
          scheduleReconnect(retryAfterMs);
          emit();
        }
      } finally {
        if (activeProbeId === probeId) {
          inFlightProbe = null;
        }
      }
    })();

    inFlightProbe = probe;
    return probe;
  }

  async function init(): Promise<void> {
    if (destroyed) return;
    initCalled = true;
    ensureWindowListeners();
    clearReconnectTimer();

    if (deck.cards.length > 0) {
      // Persist the constructor-dealt warm-boot / offline-boot initial card's
      // `shown` record immediately on mount so reloading right away avoids repeats.
      persist();
    }

    if (!online && explicitOffline) {
      if (deck.cards.length === 0) {
        dealLocalIntoDeck(tone, true);
        persist();
      }
      waiting = false;
      error = null;
      emit();
      return;
    }

    const coldStart = deck.cards.length === 0;
    if (coldStart) {
      if (fallbackCatalog.length > 0 && coldStartGraceMs <= 0) {
        dealFromFallbackIfEmpty();
      } else {
        waiting = true;
        error = null;
        emit();
        if (fallbackCatalog.length > 0) {
          clearGraceTimer();
          coldStartGraceTimer = setTimer(() => {
            coldStartGraceTimer = null;
            if (!destroyed) {
              dealFromFallbackIfEmpty();
            }
          }, coldStartGraceMs);
        }
      }
    }

    if (inFlightProbe) {
      await inFlightProbe;
      return;
    }

    const fetchStartSeq = mutationSeq;
    const fetchStartAuthSeq = authPauseSeq;
    const probeId = (activeProbeId += 1);
    const runInitFetch = (async () => {
      try {
        const catalogRes = await fetchCatalog();
        if (activeProbeId === probeId) {
          inFlightProbe = null;
        }
        if (destroyed) return;
        applyHydratedCatalog(catalogRes, fetchStartSeq, fetchStartAuthSeq);
      } catch (catErr) {
        if (activeProbeId === probeId) {
          inFlightProbe = null;
        }
        if (destroyed) return;
        clearGraceTimer();

        if (isCallerAbortError(catErr)) {
          waiting = false;
          emit();
          return;
        }

        if (isAuthError(catErr)) {
          dealFromFallbackIfEmpty();
          markAuthPaused();
          return;
        }

        const navOffline =
          deps.initialOnline === false ||
          (typeof navigator !== "undefined" && navigator.onLine === false);
        const transient = isTransientNetworkError(catErr);

        // If we already have any persisted, AI, active, or bundled fallback cards,
        // NEVER wipe the screen or show an error — deal bundled starter card if cold
        // and silently activate background auto-reconnect!
        if (
          persisted.catalog.length > 0 ||
          persisted.aiBank.length > 0 ||
          deck.cards.length > 0 ||
          fallbackCatalog.length > 0
        ) {
          if (deck.cards.length === 0 && fallbackCatalog.length > 0) {
            fallbackActive = true;
            dealLocalIntoDeck(tone, true);
          }
          waiting = false;
          error = null;
          if (navOffline) {
            explicitOffline = true;
            online = false;
            connectivity = "degraded";
            emit();
          } else if (transient) {
            const retryAfterMs =
              catErr instanceof PoorNetworkError
                ? catErr.retryAfterMs
                : undefined;
            reportNetworkDegraded(retryAfterMs);
            emit();
          } else {
            emit();
          }
          return;
        }

        // Legacy cold-cache fallback to `/api/pick` when `fallbackCatalog` is
        // explicitly empty (`fallbackCatalog: []` in unit tests).
        try {
          const rawView = await fetchPick({
            tone: tone ?? undefined,
            exclude: sessionSeen,
          });
          if (destroyed) return;
          const view = sanitizePickView(rawView);
          if (view.card) {
            sessionSeen = [view.card.ref];
            markCardDisplayed(view.card, true);
          }
          deck = { cards: [view], at: 0, furthestAt: 0 };
          beginDwellForLead(view.card);
          waiting = false;
          error = null;
          persist();
          emit();
        } catch (pickErr) {
          if (destroyed) return;
          waiting = false;
          if (navOffline || isTransientNetworkError(pickErr)) {
            if (navOffline) explicitOffline = true;
            reportNetworkDegraded();
          } else {
            error =
              pickErr instanceof Error
                ? pickErr.message
                : catErr instanceof Error
                  ? catErr.message
                  : "Could not load topics.";
          }
          emit();
        }
      } finally {
        if (activeProbeId === probeId) {
          inFlightProbe = null;
        }
      }
    })();

    inFlightProbe = runInitFetch;
    await runInitFetch;
  }

  async function drawNext(toneOverride?: Tone | null): Promise<void> {
    const activeTone = toneOverride === undefined ? tone : toneOverride;
    if (dealLocalIntoDeck(activeTone, false)) {
      waiting = false;
      error = null;
      persist();
      emit();
      return;
    }

    if (!online) {
      waiting = false;
      emit();
      return;
    }

    const seq = (dealSeq += 1);
    waiting = true;
    error = null;
    emit();

    try {
      const rawNext = await fetchPick({
        tone: activeTone ?? undefined,
        exclude: sessionSeen,
      });
      if (destroyed || seq !== dealSeq) return;
      const next = sanitizePickView(rawNext);
      if (next.card) {
        sessionSeen = next.wrapped
          ? [next.card.ref]
          : [next.card.ref, ...sessionSeen].slice(0, SESSION_MEMORY_CAP);
        markCardDisplayed(next.card, true);
      }
      const nextAt = deck.cards.length;
      deck = {
        cards: [...deck.cards, next],
        at: nextAt,
        furthestAt: Math.max(deck.furthestAt, nextAt),
      };
      beginDwellForLead(next.card);
      error = null;
      persist();
    } catch (err) {
      if (destroyed || seq !== dealSeq) return;
      if (isAuthError(err)) {
        markAuthPaused();
      } else if (isTransientNetworkError(err)) {
        reportNetworkDegraded();
      } else if (deck.cards.length === 0) {
        error = err instanceof Error ? err.message : "Could not load topic.";
      }
    } finally {
      if (!destroyed && seq === dealSeq) {
        waiting = false;
        emit();
      }
    }
  }

  function recordImplicitFeedbackPreservingStaged(
    card: TopicCard,
    kind: FeedbackKind
  ): void {
    const savedStaged =
      stagedLead && stagedLead.forRef === card.ref && stagedLead.tone === tone
        ? stagedLead
        : null;
    setFeedback(card, kind);
    if (savedStaged) {
      stagedLead = savedStaged;
    }
  }

  function setDocumentVisible(visible: boolean): void {
    const nextVisible = Boolean(visible);
    if (nextVisible === documentVisible) return;
    documentVisible = nextVisible;
    if (!documentVisible) {
      pauseDwell();
    } else {
      resumeDwellIfActive();
    }
  }

  function recordAmbientSpeech(): void {
    const current = deck.at >= 0 ? deck.cards[deck.at]?.card ?? null : null;
    if (!current || deck.at !== deck.cards.length - 1) return;
    if (dwellCardRef !== current.ref) return;
    dwellAudioHeard = true;
    if (dwellSettledRef === current.ref) return;
    if (
      classifyCardDwell(currentDwellVisibleMs(), true, getDwellThresholds()) ===
      "engage"
    ) {
      pauseDwell();
      dwellSettledRef = current.ref;
      recordImplicitFeedbackPreservingStaged(current, "like");
    }
  }

  async function goForward(): Promise<void> {
    if (deck.at < deck.cards.length - 1) {
      const nextAt = deck.at + 1;
      const wasFurthest = nextAt > deck.furthestAt;
      deck = {
        ...deck,
        at: nextAt,
        furthestAt: Math.max(deck.furthestAt, nextAt),
      };
      const revealed = deck.cards[nextAt]?.card ?? null;
      if (revealed && wasFurthest) {
        markCardDisplayed(revealed, true);
        persist();
      }
      if (nextAt === deck.cards.length - 1) {
        resumeDwellIfActive();
      }
      emit();
      return;
    }
    const departing = deck.at >= 0 ? deck.cards[deck.at]?.card ?? null : null;
    if (
      departing &&
      dwellCardRef === departing.ref &&
      dwellSettledRef !== departing.ref
    ) {
      const elapsedVisibleMs = currentDwellVisibleMs();
      pauseDwell();
      dwellSettledRef = departing.ref;
      const signal = classifyCardDwell(
        elapsedVisibleMs,
        dwellAudioHeard,
        getDwellThresholds()
      );
      if (signal === "engage") {
        recordImplicitFeedbackPreservingStaged(departing, "like");
      } else if (signal === "skip") {
        recordImplicitFeedbackPreservingStaged(departing, "dislike");
      }
    }
    await drawNext();
  }

  async function advanceWithDwell(): Promise<void> {
    return goForward();
  }

  function goBack(): void {
    if (deck.at <= 0) return;
    pauseDwell();
    const nextAt = Math.max(0, deck.at - 1);
    deck = {
      ...deck,
      at: nextAt,
      furthestAt: Math.max(deck.furthestAt, deck.at),
    };
    emit();
  }

  async function setTone(nextTone: Tone | null): Promise<void> {
    dealSeq += 1;
    tone = nextTone;
    persisted.lastTone = nextTone;
    sessionSeen = [];
    stagedLead = null;
    error = null;

    if (dealLocalIntoDeck(nextTone, true)) {
      waiting = false;
      persist();
      emit();
      return;
    }

    deck = { cards: [], at: -1, furthestAt: -1 };
    beginDwellForLead(null);
    if (!online) {
      persist();
      emit();
      return;
    }

    const seq = (dealSeq += 1);
    waiting = true;
    emit();
    try {
      const rawNext = await fetchPick({ tone: nextTone ?? undefined });
      if (destroyed || seq !== dealSeq) return;
      const next = sanitizePickView(rawNext);
      if (next.card) {
        sessionSeen = [next.card.ref];
        markCardDisplayed(next.card, true);
      }
      deck = { cards: [next], at: 0, furthestAt: 0 };
      beginDwellForLead(next.card);
    } catch (err) {
      if (destroyed || seq !== dealSeq) return;
      if (isAuthError(err)) {
        markAuthPaused();
      } else if (isTransientNetworkError(err)) {
        reportNetworkDegraded();
      } else {
        error = err instanceof Error ? err.message : "Could not load topics.";
      }
    } finally {
      if (!destroyed && seq === dealSeq) {
        waiting = false;
        persist();
        emit();
      }
    }
  }

  function submitFeedback(
    card: TopicCard,
    kind: FeedbackKind,
    opts?: SubmitFeedbackOptions
  ): SubmitFeedbackResult {
    if (dwellCardRef === card.ref) {
      pauseDwell();
      dwellSettledRef = card.ref;
    }
    const currentKind =
      persisted.feedback[card.ref]?.kind ??
      (card.liked ? "like" : card.disliked ? "dislike" : null);
    const nextKind: FeedbackKind | null = opts?.idempotent
      ? kind
      : currentKind === kind
        ? null
        : kind;

    if (
      opts?.idempotent &&
      nextKind !== null &&
      persisted.feedback[card.ref]?.kind === nextKind
    ) {
      const currentVisibleRef =
        deck.at >= 0 ? deck.cards[deck.at]?.card?.ref : undefined;
      return {
        nextKind,
        shouldAdvance: nextKind === "dislike" && currentVisibleRef === card.ref,
      };
    }

    const actionKind: MarkActionKind = nextKind ?? "clear";
    const nowMs = now();
    const atIso = new Date(nowMs).toISOString();
    const touchSeq = (mutationSeq += 1);

    persisted.feedbackHistory = persisted.feedbackHistory.filter(
      (entry) => entry.ref !== card.ref
    );

    if (nextKind === null) {
      delete persisted.feedback[card.ref];
      delete persisted.likedCooldowns[card.ref];
      localTouches.set(card.ref, { seq: touchSeq, record: null });
    } else {
      const record: FeedbackRecord = {
        ref: card.ref,
        kind: nextKind,
        at: atIso,
        signature: normalizeOpenerSignature(card.topic.opener),
        opener: card.topic.opener,
        sourceId: card.sourceId,
        sourceTitle: card.sourceTitle,
        depth: card.topic.depth,
        ...(card.topic.tags ? { tags: [...card.topic.tags] } : {}),
      };
      persisted.feedback[card.ref] = record;
      localTouches.set(card.ref, { seq: touchSeq, record });
      persisted.feedbackHistory.push(record);
      if (persisted.feedbackHistory.length > MAX_FEEDBACK_HISTORY) {
        persisted.feedbackHistory = persisted.feedbackHistory.slice(
          -MAX_FEEDBACK_HISTORY
        );
      }

      if (nextKind === "like") {
        persisted.likedCooldowns[card.ref] = {
          ref: card.ref,
          likedAt: nowMs,
          drawCountAtLike: persisted.drawCounter,
          opener: card.topic.opener,
        };
      } else {
        delete persisted.likedCooldowns[card.ref];
      }
    }

    // `builtin:*` starter cards are local-only (server `isValidRef` accepts
    // strictly `pack:*` and `ai:*`), so never pollute `pendingSync`.
    if (!isBundledFallbackRef(card.ref)) {
      const op: PendingFeedbackOp = {
        clientEventId: idFactory(),
        ref: card.ref,
        kind: actionKind,
        at: atIso,
        opener: card.topic.opener,
        sourceId: card.sourceId,
        sourceTitle: card.sourceTitle,
        depth: card.topic.depth,
        ...(card.topic.tags ? { tags: [...card.topic.tags] } : {}),
        enqueuedAt: nowMs,
      };
      persisted.pendingSync.push(op);
    }

    recomputePersona();
    patchAllCards();
    persist();
    emit();

    if (online && connectivity === "online" && persisted.pendingSync.length > 0) {
      void flushPendingSync().catch(() => undefined);
    }

    const currentVisibleRef =
      deck.at >= 0 ? deck.cards[deck.at]?.card?.ref : undefined;
    return {
      nextKind,
      shouldAdvance: nextKind === "dislike" && currentVisibleRef === card.ref,
    };
  }

  function setFeedback(card: TopicCard, kind: FeedbackKind): SubmitFeedbackResult {
    return submitFeedback(card, kind, { idempotent: true });
  }

  function resetPersona(): void {
    const nowMs = now();
    const atIso = new Date(nowMs).toISOString();
    const activeRefs = Object.keys(persisted.feedback);
    const touchSeq = (mutationSeq += 1);

    for (const ref of activeRefs) {
      localTouches.set(ref, { seq: touchSeq, record: null });
      if (!isBundledFallbackRef(ref)) {
        persisted.pendingSync.push({
          clientEventId: idFactory(),
          ref,
          kind: "clear",
          at: atIso,
          enqueuedAt: nowMs,
        });
      }
    }

    persisted.feedback = {};
    persisted.feedbackHistory = [];
    persisted.likedCooldowns = {};
    persisted.persona = { ...EMPTY_PERSONA, updatedAt: atIso };
    stagedLead = null;

    patchAllCards();
    persist();
    emit();

    if (online && connectivity === "online" && persisted.pendingSync.length > 0) {
      void flushPendingSync().catch(() => undefined);
    }
  }

  function ingestAmbientSuggestions(
    result: ListenSuggestResponse,
    opts: IngestAmbientOptions = {}
  ): { addedCount: number; advanced: boolean } {
    if (result.quiet || result.cards.length === 0) {
      return { addedCount: 0, advanced: false };
    }

    const nowMs = now();
    const atIso = new Date(nowMs).toISOString();

    // Record clean English room clue for gentle, time-decaying lateral-divergence damping.
    const cleanHeard =
      typeof result.heard === "string" ? result.heard.trim() : "";
    let cueUpdated = false;
    if (
      cleanHeard &&
      cleanHeard !== "Quiet room" &&
      cleanHeard !== "From your chat" &&
      !containsNonEnglishScript(cleanHeard)
    ) {
      const heardLower = cleanHeard.toLowerCase();
      persisted.ambientCues = [
        ...persisted.ambientCues.filter(
          (c) => c.heard.toLowerCase() !== heardLower
        ),
        { heard: cleanHeard, at: atIso },
      ].slice(-MAX_AMBIENT_CUES);
      cueUpdated = true;
    }

    const englishCards = result.cards
      .filter(isEnglishTopicCard)
      .map(sanitizeEnglishCard);
    if (englishCards.length === 0) {
      if (cueUpdated) persist();
      return { addedCount: 0, advanced: false };
    }

    const activePool = getEffectivePool();
    const filtered = filterAmbientCards(
      englishCards,
      persisted.feedback,
      persisted.likedCooldowns,
      persisted.drawCounter,
      nowMs,
      [...activePool, ...fallbackCatalog]
    );
    if (filtered.length === 0) {
      if (cueUpdated) persist();
      return { addedCount: 0, advanced: false };
    }

    // Fold incoming AI cards into the unified background pool (`aiBank`) with
    // arrival timestamps (`aiMeta`) instead of splicing a fixed block of N cards
    // onto the front of `deck.cards`. Voice input exerts continuous, subtle
    // probabilistic influence over time rather than hijacking the next N swipes.
    const existingSigs = new Set(
      persisted.aiBank.map((c) => normalizeOpenerSignature(c.topic.opener))
    );
    const newlyAdded: TopicCard[] = [];
    for (const card of filtered) {
      const sig = normalizeOpenerSignature(card.topic.opener);
      if (sig && !existingSigs.has(sig)) {
        existingSigs.add(sig);
        persisted.aiBank.push(card);
        persisted.aiMeta[card.ref] = atIso;
        newlyAdded.push(card);
      }
    }
    if (persisted.aiBank.length > MAX_AI_BANK) {
      persisted.aiBank = persisted.aiBank.slice(-MAX_AI_BANK);
    }
    const liveAiRefs = new Set(persisted.aiBank.map((c) => c.ref));
    for (const ref of Object.keys(persisted.aiMeta)) {
      if (!liveAiRefs.has(ref)) {
        delete persisted.aiMeta[ref];
      }
    }

    // Populate slot 0 ONLY if the deck was literally empty and not mid-drag.
    if (deck.cards.length === 0 && !opts.isDragging) {
      const lead = newlyAdded[0] ?? filtered[0];
      if (lead) {
        const decorated = decorateCardWithFeedback(lead, persisted.feedback);
        const poolCount = computePoolCount(activePool, tone);
        deck = {
          cards: [
            {
              card: decorated,
              pool: poolCount,
              wrapped: false,
              scope: { tone: tone ?? undefined },
            },
          ],
          at: 0,
          furthestAt: 0,
        };
        beginDwellForLead(decorated);
        sessionSeen = [
          decorated.ref,
          ...sessionSeen.filter((ref) => ref !== decorated.ref),
        ].slice(0, SESSION_MEMORY_CAP);
        markCardDisplayed(decorated, true);
        stagedLead = null;
        persist();
        emit();
        return { addedCount: Math.max(1, newlyAdded.length), advanced: true };
      }
    }

    if (newlyAdded.length === 0 && !cueUpdated) {
      return { addedCount: 0, advanced: false };
    }

    // Never replace the visible sheet and never disturb the visible underlay while
    // locked (drag/fly-out/spring-back); when idle, invalidate `stagedLead` cleanly.
    if (opts.isDragging || interactionLocked) {
      pendingStagedInvalidation = true;
    } else {
      stagedLead = null;
      pendingStagedInvalidation = false;
    }
    persist();
    emit();
    return { addedCount: newlyAdded.length, advanced: false };
  }

  function getAiContext(): AiPromptContext {
    const deckOpeners = deck.cards
      .map((entry) => entry.card?.topic.opener)
      .filter(
        (op): op is string =>
          typeof op === "string" &&
          op.length > 0 &&
          !containsNonEnglishScript(op)
      );
    const catalogByRef = new Map(
      [...persisted.catalog, ...persisted.aiBank].map((c) => [c.ref, c])
    );
    const shownRecentOpeners = Object.entries(persisted.shown)
      .map(([ref, at]) => ({ ref, ms: Date.parse(at) || 0 }))
      .sort((a, b) => b.ms - a.ms)
      .map(({ ref }) => catalogByRef.get(ref)?.topic.opener)
      .filter(
        (op): op is string =>
          typeof op === "string" &&
          op.length > 0 &&
          !containsNonEnglishScript(op)
      );
    const seenRecent = new Set<string>();
    const recentOpeners: string[] = [];
    for (const op of [...deckOpeners.slice().reverse(), ...shownRecentOpeners]) {
      const sig = normalizeOpenerSignature(op);
      if (!sig || seenRecent.has(sig)) continue;
      seenRecent.add(sig);
      recentOpeners.push(op);
      if (recentOpeners.length >= 10) break;
    }

    const dislikedOpeners = persisted.feedbackHistory
      .filter(
        (entry) =>
          entry.kind === "dislike" &&
          persisted.feedback[entry.ref]?.kind === "dislike" &&
          Boolean(entry.opener) &&
          !containsNonEnglishScript(entry.opener as string)
      )
      .map((entry) => entry.opener as string)
      .slice(-10);

    const nowMs = now();
    const cooldownOpeners: string[] = [];
    for (const entry of Object.values(persisted.likedCooldowns)) {
      if (
        entry.opener &&
        !containsNonEnglishScript(entry.opener) &&
        isLikedInCooldown(
          entry.ref,
          persisted.likedCooldowns,
          persisted.drawCounter,
          nowMs
        )
      ) {
        cooldownOpeners.push(entry.opener);
      }
    }

    const rawHint = persisted.persona.promptHint;
    let cleanPersona: AiPromptContext["userPersona"];
    if (rawHint) {
      const cleanSummary =
        rawHint.summary && !containsNonEnglishScript(rawHint.summary)
          ? rawHint.summary
          : undefined;
      const cleanPreferredThemes = rawHint.preferredThemes?.filter(
        (s) => !containsNonEnglishScript(s)
      );
      const cleanAvoidedThemes = rawHint.avoidedThemes?.filter(
        (s) => !containsNonEnglishScript(s)
      );
      const cleanStyleTags = rawHint.styleTags?.filter(
        (s) => !containsNonEnglishScript(s)
      );
      const cleanAvoidedStyles = rawHint.avoidedStyles?.filter(
        (s) => !containsNonEnglishScript(s)
      );
      const candidate = {
        ...(cleanSummary ? { summary: cleanSummary } : {}),
        ...(rawHint.preferredDepths && rawHint.preferredDepths.length > 0
          ? { preferredDepths: rawHint.preferredDepths }
          : {}),
        ...(cleanPreferredThemes && cleanPreferredThemes.length > 0
          ? { preferredThemes: cleanPreferredThemes }
          : {}),
        ...(cleanAvoidedThemes && cleanAvoidedThemes.length > 0
          ? { avoidedThemes: cleanAvoidedThemes }
          : {}),
        ...(cleanStyleTags && cleanStyleTags.length > 0
          ? { styleTags: cleanStyleTags }
          : {}),
        ...(cleanAvoidedStyles && cleanAvoidedStyles.length > 0
          ? { avoidedStyles: cleanAvoidedStyles }
          : {}),
      };
      if (Object.keys(candidate).length > 0) {
        cleanPersona = candidate;
      }
    }

    return {
      recentOpeners,
      dislikedOpeners,
      cooldownOpeners: cooldownOpeners.slice(-8),
      userPersona: cleanPersona,
    };
  }

  async function flushPendingSync(
    opts: FlushPendingSyncOptions = {}
  ): Promise<void> {
    const useKeepalive = Boolean(opts.keepalive);
    const canFlushShown = () =>
      !priorSessionShownPending && persisted.pendingShown.length > 0;
    const hasPending = () =>
      persisted.pendingSync.length > 0 || canFlushShown();
    const getCombinedQueue = (): PendingFeedbackOp[] =>
      canFlushShown()
        ? [...persisted.pendingSync, ...persisted.pendingShown]
        : [...persisted.pendingSync];
    const stripBuiltins = (): boolean => {
      const hadFeedbackBuiltin = persisted.pendingSync.some((op) =>
        isBundledFallbackRef(op.ref)
      );
      const hadShownBuiltin = persisted.pendingShown.some((op) =>
        isBundledFallbackRef(op.ref)
      );
      if (!hadFeedbackBuiltin && !hadShownBuiltin) return false;
      if (hadFeedbackBuiltin) {
        persisted.pendingSync = persisted.pendingSync.filter(
          (op) => !isBundledFallbackRef(op.ref)
        );
      }
      if (hadShownBuiltin) {
        persisted.pendingShown = persisted.pendingShown.filter(
          (op) => !isBundledFallbackRef(op.ref)
        );
      }
      persist();
      emit();
      return true;
    };
    const removeEventIds = (ids: Set<string>): void => {
      persisted.pendingSync = persisted.pendingSync.filter(
        (op) => !ids.has(op.clientEventId)
      );
      persisted.pendingShown = persisted.pendingShown.filter(
        (op) => !ids.has(op.clientEventId)
      );
    };

    if (
      destroyed ||
      explicitOffline ||
      connectivity === "auth_paused" ||
      !hasPending()
    ) {
      return;
    }

    clearShownSyncTimer();

    // Standalone pagehide / visibilitychange(hidden) keepalive fast-path:
    // never defer behind a slow in-flight non-keepalive fetch that iOS Safari
    // may terminate on lock, and never run multi-request 4xx loops during hide.
    if (useKeepalive) {
      if (!isBrowserOnline()) return;
      stripBuiltins();
      if (!hasPending()) return;
      const combined = getCombinedQueue();
      const batch = takeSyncBatch(combined, true);
      if (batch.length === 0) return;
      const sentIds = new Set(batch.map((op) => op.clientEventId));
      const payload: FeedbackSyncEvent[] = batch.map(toSyncEvent);
      const startAuthSeq = authPauseSeq;
      try {
        await pushFeedback(payload, { keepalive: true });
        if (destroyed) return;
        removeEventIds(sentIds);
        if (
          startAuthSeq === authPauseSeq &&
          (!online || connectivity !== "online")
        ) {
          online = true;
          connectivity = "online";
          reconnectAttempt = 0;
          clearReconnectTimer();
        }
        persist();
        emit();
      } catch (err) {
        if (destroyed || isCallerAbortError(err)) return;
        if (isAuthError(err)) {
          markAuthPaused();
          throw err;
        }
        if (isPoisonPillError(err)) {
          if (batch.length === 1) {
            removeEventIds(sentIds);
            persist();
            emit();
            return;
          }
          throw err;
        }
        const retryAfterMs =
          err instanceof PoorNetworkError ? err.retryAfterMs : undefined;
        reportNetworkDegraded(retryAfterMs);
        throw err;
      }
      return;
    }

    if (flushPromise) {
      flushQueued = true;
      return flushPromise;
    }

    const reqOptions: ApiRequestOptions | undefined = undefined;

    const run = async (): Promise<void> => {
      try {
        while (
          !destroyed &&
          !explicitOffline &&
          connectivity !== "auth_paused" &&
          hasPending()
        ) {
          flushQueued = false;
          // Defensively strip any invalid local-only `builtin:*` ref before sending.
          stripBuiltins();
          if (!hasPending()) break;

          const combined = getCombinedQueue();
          const batch = takeSyncBatch(combined, false);
          if (batch.length === 0) break;

          const sentIds = new Set(batch.map((op) => op.clientEventId));
          const payload: FeedbackSyncEvent[] = batch.map(toSyncEvent);
          const startAuthSeq = authPauseSeq;

          try {
            await pushFeedback(payload, reqOptions);
          } catch (batchErr) {
            if (destroyed) return;
            if (isPoisonPillError(batchErr)) {
              if (batch.length === 1) {
                // Permanent 4xx poison-pill item: drop individually so subsequent swipes drain cleanly.
                removeEventIds(sentIds);
                persist();
                emit();
                continue;
              }

              // Multi-item batch rejected with 4xx: isolate and drop only poison-pill item(s).
              for (const single of batch) {
                if (destroyed) return;
                const singleId = new Set([single.clientEventId]);
                try {
                  await pushFeedback([toSyncEvent(single)], reqOptions);
                  removeEventIds(singleId);
                  persist();
                  emit();
                } catch (singleErr) {
                  if (isPoisonPillError(singleErr)) {
                    removeEventIds(singleId);
                    persist();
                    emit();
                  } else {
                    throw singleErr;
                  }
                }
              }
              continue;
            }
            throw batchErr;
          }

          if (destroyed) return;

          removeEventIds(sentIds);
          if (
            startAuthSeq === authPauseSeq &&
            (!online || connectivity !== "online")
          ) {
            online = true;
            connectivity = "online";
            reconnectAttempt = 0;
            clearReconnectTimer();
          }
          persist();
          emit();
        }
      } catch (err) {
        if (!destroyed && !isCallerAbortError(err)) {
          if (isAuthError(err)) {
            markAuthPaused();
          } else {
            const retryAfterMs =
              err instanceof PoorNetworkError ? err.retryAfterMs : undefined;
            reportNetworkDegraded(retryAfterMs);
          }
        }
        throw err;
      } finally {
        flushPromise = null;
        if (
          !destroyed &&
          flushQueued &&
          online &&
          connectivity === "online" &&
          hasPending()
        ) {
          flushQueued = false;
          void flushPendingSync().catch(() => undefined);
        }
      }
    };

    flushPromise = run();
    return flushPromise;
  }

  function setOnline(nextOnline: boolean): void {
    if (!nextOnline) {
      explicitOffline = true;
      clearReconnectTimer();
      clearProbeDebounce();
      clearShownSyncTimer();
      const changed =
        online || connectivity !== "degraded" || waiting || error !== null;
      online = false;
      connectivity = "degraded";
      waiting = false;
      error = null;
      if (changed) emit();
      return;
    }

    explicitOffline = false;
    reconnectAttempt = 0;
    clearReconnectTimer();
    clearProbeDebounce();

    if (
      !initCalled &&
      listeners.size === 0 &&
      mutationSeq === 0 &&
      fallbackActive
    ) {
      fallbackActive = false;
      deck = { cards: [], at: -1, furthestAt: -1 };
      beginDwellForLead(null);
      stagedLead = null;
      sessionSeen = [];
      persisted.drawCounter = 0;
      online = true;
      connectivity = "online";
      error = null;
      snapshot = buildSnapshot();
      return;
    }

    const wasOnline = online && connectivity === "online";
    online = true;
    connectivity = "online";
    error = null;
    if (!wasOnline) {
      emit();
    }

    if (!hydrated) {
      if (initCalled) {
        void probeReconnect();
      }
    } else if (persisted.pendingSync.length > 0) {
      void flushPendingSync().catch(() => undefined);
    } else if (persisted.pendingShown.length > 0) {
      scheduleShownSync();
    }
  }

  function setInteractionLocked(locked: boolean): void {
    const wasLocked = interactionLocked;
    interactionLocked = locked;
    if (locked && !wasLocked) {
      pauseDwell();
    } else if (!locked && wasLocked) {
      resumeDwellIfActive();
    }
    if (!locked && pendingStagedInvalidation && !destroyed) {
      pendingStagedInvalidation = false;
      stagedLead = null;
      emit();
    }
  }

  function destroy(): void {
    destroyed = true;
    interactionLocked = false;
    pendingStagedInvalidation = false;
    clearGraceTimer();
    clearReconnectTimer();
    clearProbeDebounce();
    clearShownSyncTimer();
    if (windowAttached && typeof window !== "undefined") {
      window.removeEventListener("online", onWindowOnline);
      window.removeEventListener("offline", onWindowOffline);
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("pagehide", onPageHide);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      if (attachedConnection) {
        attachedConnection.removeEventListener("change", onConnectionChange);
        attachedConnection = null;
      }
      windowAttached = false;
    }
    listeners.clear();
  }

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    init,
    destroy,
    goForward,
    goBack,
    drawNext,
    setTone,
    submitFeedback,
    setFeedback,
    resetPersona,
    ingestAmbientSuggestions,
    getAiContext,
    flushPendingSync,
    setOnline,
    reportNetworkDegraded,
    reportAuthPaused: markAuthPaused,
    probeReconnect,
    setInteractionLocked,
    setDocumentVisible,
    recordAmbientSpeech,
    advanceWithDwell,
  };
}
