// Single Data Layer boundary for Chat Book v2.
//
// Owns local snapshot persistence, online `/api/catalog` hydration, offline-first
// deck drawing (mixing eligible `aiBank` cards with `catalog`), 👍/👎 feedback
// & persona inference, ambient AI suggestion ingestion, and serialized
// idempotent `/api/feedback/sync` replay.

import {
  getCatalog as apiGetCatalog,
  getPick as apiGetPick,
  syncFeedback as apiSyncFeedback,
  type PickQuery,
} from "../lib/api";
import { blendAmbientSuggestions, MAX_DECK_HISTORY } from "../lib/ambient";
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
import { EMPTY_PERSONA, inferUserPersona } from "./persona";
import {
  filterAmbientCards,
  isDislikedOrSimilar,
  isLikedInCooldown,
  LIKE_COOLDOWN_MS,
  normalizeOpenerSignature,
  selectNextLocalCard,
} from "./scheduler";
import {
  createStateStorage,
  loadPersistedState,
  MAX_AI_BANK,
  MAX_FEEDBACK_HISTORY,
  savePersistedState,
} from "./storage";
import type {
  AiPromptContext,
  ChatBookStore,
  DataSnapshot,
  DeckState,
  FeedbackKind,
  FeedbackRecord,
  IngestAmbientOptions,
  PendingFeedbackOp,
  StorageLike,
  SubmitFeedbackOptions,
  SubmitFeedbackResult,
  SyncMarksResponse,
} from "./types";

const SESSION_MEMORY_CAP = 40;
const SYNC_BATCH_SIZE = 100;
const SYNC_RETRY_BASE_MS = 2_000;
const SYNC_RETRY_MAX_MS = 30_000;
const HYDRATE_RETRY_BASE_MS = 3_000;
const HYDRATE_RETRY_MAX_MS = 30_000;
const LEGACY_EPOCH_ISO = "1970-01-01T00:00:00.000Z";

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
    signal?: AbortSignal
  ) => Promise<SyncMarksResponse>;
  initialOnline?: boolean;
  now?: () => number;
  random?: () => number;
  idFactory?: () => string;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
  attachWindowEvents?: boolean;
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
  catalog: TopicCard[],
  tone: Tone | null,
  feedback: Record<string, FeedbackRecord>
): number {
  const allowed = tone ? new Set<Depth>(TONE_DEPTHS[tone]) : null;
  const tonePool = allowed
    ? catalog.filter((card) => allowed.has(card.topic.depth))
    : catalog;
  if (tonePool.length === 0) return 0;
  const nonDisliked = tonePool.filter(
    (card) => !isDislikedOrSimilar(card, feedback, catalog)
  );
  return nonDisliked.length > 0 ? nonDisliked.length : tonePool.length;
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

  // Keep locally stored AI card feedback so transient AI refs are never lost.
  for (const [ref, record] of Object.entries(localFeedback)) {
    if (ref.startsWith("ai:")) {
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
    } else {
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
  const fetchCatalog = deps.getCatalog ?? apiGetCatalog;
  const fetchPick = deps.getPick ?? apiGetPick;
  const pushFeedback = deps.syncFeedback ?? apiSyncFeedback;
  const now = deps.now ?? (() => Date.now());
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
  let online =
    deps.initialOnline ??
    (typeof navigator !== "undefined" && typeof navigator.onLine === "boolean"
      ? navigator.onLine
      : true);
  let hydrated = persisted.catalog.length > 0;
  let waiting = false;
  let error: string | null = null;
  let tone: Tone | null = persisted.lastTone;
  let sessionSeen: string[] = [];
  let deck: DeckState = { cards: [], at: -1, furthestAt: -1 };

  const listeners = new Set<() => void>();
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryAttempt = 0;
  let hydrateRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let hydrateRetryAttempt = 0;
  let flushPromise: Promise<void> | null = null;
  let flushQueued = false;
  let dealSeq = 0;
  let mutationSeq = 0;
  const localTouches = new Map<
    string,
    { seq: number; record: FeedbackRecord | null }
  >();
  let destroyed = false;

  function buildSnapshot(): DataSnapshot {
    return {
      deck,
      tone,
      online,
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

  function clearRetry(): void {
    if (retryTimer !== null) {
      clearTimer(retryTimer);
      retryTimer = null;
    }
  }

  function clearHydrateRetry(): void {
    if (hydrateRetryTimer !== null) {
      clearTimer(hydrateRetryTimer);
      hydrateRetryTimer = null;
    }
  }

  function scheduleSyncRetry(): void {
    clearRetry();
    if (destroyed || !online || persisted.pendingSync.length === 0) return;
    retryAttempt += 1;
    const delay = Math.min(
      SYNC_RETRY_MAX_MS,
      SYNC_RETRY_BASE_MS * Math.pow(2, retryAttempt - 1)
    );
    retryTimer = setTimer(() => {
      retryTimer = null;
      if (!destroyed && online && persisted.pendingSync.length > 0) {
        void flushPendingSync().catch(() => undefined);
      }
    }, delay);
  }

  function scheduleHydrateRetry(probeWhenOffline = false): void {
    clearHydrateRetry();
    if (destroyed || (!online && !probeWhenOffline)) return;
    hydrateRetryAttempt += 1;
    const delay = Math.min(
      HYDRATE_RETRY_MAX_MS,
      HYDRATE_RETRY_BASE_MS * Math.pow(2, hydrateRetryAttempt - 1)
    );
    hydrateRetryTimer = setTimer(() => {
      hydrateRetryTimer = null;
      if (!destroyed && (online || probeWhenOffline)) {
        void init(probeWhenOffline);
      }
    }, delay);
  }

  function dealLocalIntoDeck(activeTone: Tone | null, restart: boolean): boolean {
    if (persisted.catalog.length === 0 && persisted.aiBank.length === 0) {
      return false;
    }

    if (restart) sessionSeen = [];

    const currentView = deck.at >= 0 ? deck.cards[deck.at] : null;
    const lastSourceId = currentView?.card?.sourceId;

    persisted.drawCounter += 1;

    const drawn = selectNextLocalCard(persisted.catalog, {
      tone: activeTone,
      exclude: sessionSeen,
      feedback: persisted.feedback,
      cooldowns: persisted.likedCooldowns,
      persona: persisted.persona,
      drawCounter: persisted.drawCounter,
      nowMs: now(),
      lastSourceId,
      aiBank: persisted.aiBank,
      catalog: persisted.catalog,
      random,
    });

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
    return true;
  }

  function patchAllCards(): void {
    persisted.catalog = persisted.catalog.map((c) =>
      decorateCardWithFeedback(c, persisted.feedback)
    );
    persisted.aiBank = persisted.aiBank.map((c) =>
      decorateCardWithFeedback(c, persisted.feedback)
    );
    const updatedPool = computePoolCount(
      persisted.catalog,
      tone,
      persisted.feedback
    );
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
          pool:
            !isAi && persisted.catalog.length > 0 ? updatedPool : entry.pool,
        };
      }),
    };
  }

  function recomputePersona(): void {
    persisted.persona = inferUserPersona(
      persisted.feedbackHistory,
      [...persisted.catalog, ...persisted.aiBank],
      new Date(now()).toISOString()
    );
  }

  // Synchronously deal initial card from persisted snapshot when available so
  // offline page reloads render a topic immediately with zero network wait.
  if (persisted.catalog.length > 0 || persisted.aiBank.length > 0) {
    recomputePersona();
    dealLocalIntoDeck(tone, true);
    snapshot = buildSnapshot();
  }

  const onWindowOnline = () => {
    setOnline(true);
  };
  const onWindowOffline = () => {
    setOnline(false);
  };

  let windowAttached = false;
  function ensureWindowListeners(): void {
    if (!attachWindow || windowAttached || typeof window === "undefined") return;
    window.addEventListener("online", onWindowOnline);
    window.addEventListener("offline", onWindowOffline);
    windowAttached = true;
  }

  async function init(forceProbe = false): Promise<void> {
    if (destroyed) return;
    ensureWindowListeners();
    clearHydrateRetry();

    if (!online && !forceProbe) {
      if (deck.cards.length === 0) {
        dealLocalIntoDeck(tone, true);
      }
      waiting = false;
      error = null;
      emit();
      return;
    }

    const coldStart = deck.cards.length === 0;
    if (coldStart) {
      waiting = true;
      error = null;
      emit();
    }

    const fetchStartSeq = mutationSeq;

    try {
      const catalogRes = await fetchCatalog();
      if (destroyed) return;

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
      persisted.catalog = catalogRes.cards.map((card) =>
        decorateCardWithFeedback(card, persisted.feedback)
      );

      // Hydrate recent server `liked` timestamps into `likedCooldowns` so
      // cross-device / post-reload likes honor LIKE_COOLDOWN_MS.
      const nowMs = now();
      const byRef = new Map(persisted.catalog.map((c) => [c.ref, c]));
      for (const [ref, likedIso] of Object.entries(catalogRes.marks.liked)) {
        if (persisted.feedback[ref]?.kind !== "like") {
          delete persisted.likedCooldowns[ref];
          continue;
        }
        if (likedIso === LEGACY_EPOCH_ISO) continue;
        const likedMs = Date.parse(likedIso);
        if (
          Number.isFinite(likedMs) &&
          nowMs - likedMs >= 0 &&
          nowMs - likedMs < LIKE_COOLDOWN_MS &&
          !persisted.likedCooldowns[ref]
        ) {
          persisted.likedCooldowns[ref] = {
            ref,
            likedAt: likedMs,
            drawCountAtLike: persisted.drawCounter,
            opener:
              persisted.feedback[ref]?.opener ?? byRef.get(ref)?.topic.opener,
          };
        }
      }

      recomputePersona();
      hydrated = true;
      hydrateRetryAttempt = 0;
      online = true;
      waiting = false;
      error = null;

      if (deck.cards.length === 0) {
        if (persisted.catalog.length > 0 || persisted.aiBank.length > 0) {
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

      if (persisted.pendingSync.length > 0) {
        void flushPendingSync().catch(() => undefined);
      }
    } catch (catErr) {
      if (destroyed) return;

      const navOffline =
        deps.initialOnline === false ||
        (typeof navigator !== "undefined" && navigator.onLine === false);
      const isNetworkFailure = catErr instanceof TypeError;

      // Never wipe cached catalog or displayed deck on network/server failure!
      if (
        persisted.catalog.length > 0 ||
        persisted.aiBank.length > 0 ||
        deck.cards.length > 0
      ) {
        if (navOffline || isNetworkFailure) {
          online = false;
          // If the OS still reports navigator.onLine !== false (e.g. dead train Wi-Fi
          // or offline SW reload), probe gently on backoff so connectivity self-heals.
          if (!navOffline) {
            scheduleHydrateRetry(true);
          }
        } else {
          // Browser is still online (transient 503/502/timeout): keep online=true
          // so AmbientController and pendingSync aren't wedged, and retry hydration.
          scheduleHydrateRetry();
          if (persisted.pendingSync.length > 0) {
            void flushPendingSync().catch(() => undefined);
          }
        }
        waiting = false;
        error = null;
        emit();
        return;
      }

      // Brand-new cold cache fallback to `/api/pick`.
      try {
        const view = await fetchPick({
          tone: tone ?? undefined,
          exclude: sessionSeen,
        });
        if (destroyed) return;
        if (view.card) {
          sessionSeen = [view.card.ref];
        }
        deck = { cards: [view], at: 0, furthestAt: 0 };
        waiting = false;
        error = null;
        emit();
      } catch (pickErr) {
        if (destroyed) return;
        waiting = false;
        if (navOffline) {
          online = false;
          error = null;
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
    }
  }

  async function drawNext(toneOverride?: Tone | null): Promise<void> {
    const activeTone = toneOverride === undefined ? tone : toneOverride;
    if (dealLocalIntoDeck(activeTone, false)) {
      error = null;
      persist();
      emit();
      return;
    }

    if (!online) {
      emit();
      return;
    }

    const seq = (dealSeq += 1);
    waiting = true;
    error = null;
    emit();

    try {
      const next = await fetchPick({
        tone: activeTone ?? undefined,
        exclude: sessionSeen,
      });
      if (destroyed || seq !== dealSeq) return;
      if (next.card) {
        sessionSeen = next.wrapped
          ? [next.card.ref]
          : [next.card.ref, ...sessionSeen].slice(0, SESSION_MEMORY_CAP);
      }
      const nextAt = deck.cards.length;
      deck = {
        cards: [...deck.cards, next],
        at: nextAt,
        furthestAt: Math.max(deck.furthestAt, nextAt),
      };
      error = null;
    } catch (err) {
      if (destroyed || seq !== dealSeq) return;
      if (deck.cards.length === 0) {
        error = err instanceof Error ? err.message : "Could not load topic.";
      }
    } finally {
      if (!destroyed && seq === dealSeq) {
        waiting = false;
        emit();
      }
    }
  }

  async function goForward(): Promise<void> {
    if (deck.at < deck.cards.length - 1) {
      const nextAt = deck.at + 1;
      deck = {
        ...deck,
        at: nextAt,
        furthestAt: Math.max(deck.furthestAt, nextAt),
      };
      emit();
      return;
    }
    await drawNext();
  }

  function goBack(): void {
    if (deck.at <= 0) return;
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
    error = null;

    if (dealLocalIntoDeck(nextTone, true)) {
      waiting = false;
      persist();
      emit();
      return;
    }

    deck = { cards: [], at: -1, furthestAt: -1 };
    if (!online) {
      persist();
      emit();
      return;
    }

    const seq = (dealSeq += 1);
    waiting = true;
    emit();
    try {
      const next = await fetchPick({ tone: nextTone ?? undefined });
      if (destroyed || seq !== dealSeq) return;
      if (next.card) sessionSeen = [next.card.ref];
      deck = { cards: [next], at: 0, furthestAt: 0 };
    } catch (err) {
      if (destroyed || seq !== dealSeq) return;
      error = err instanceof Error ? err.message : "Could not load topics.";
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

    recomputePersona();
    patchAllCards();
    persist();
    emit();

    if (online) {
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
      persisted.pendingSync.push({
        clientEventId: idFactory(),
        ref,
        kind: "clear",
        at: atIso,
        enqueuedAt: nowMs,
      });
    }

    persisted.feedback = {};
    persisted.feedbackHistory = [];
    persisted.likedCooldowns = {};
    persisted.persona = { ...EMPTY_PERSONA, updatedAt: atIso };

    patchAllCards();
    persist();
    emit();

    if (online && persisted.pendingSync.length > 0) {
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

    const filtered = filterAmbientCards(
      result.cards,
      persisted.feedback,
      persisted.likedCooldowns,
      persisted.drawCounter,
      now(),
      persisted.catalog
    );
    if (filtered.length === 0) {
      return { addedCount: 0, advanced: false };
    }

    const existingSigs = new Set(
      persisted.aiBank.map((c) => normalizeOpenerSignature(c.topic.opener))
    );
    for (const card of filtered) {
      const sig = normalizeOpenerSignature(card.topic.opener);
      if (sig && !existingSigs.has(sig)) {
        existingSigs.add(sig);
        persisted.aiBank.push(card);
      }
    }
    if (persisted.aiBank.length > MAX_AI_BANK) {
      persisted.aiBank = persisted.aiBank.slice(-MAX_AI_BANK);
    }

    const poolFallback = computePoolCount(
      persisted.catalog,
      tone,
      persisted.feedback
    );
    const blended = blendAmbientSuggestions(deck, filtered, {
      tone,
      poolFallback,
      isDragging: opts.isDragging,
      inManualReadGrace: opts.inManualReadGrace,
      maxHistory: opts.maxHistory ?? MAX_DECK_HISTORY,
    });

    if (blended.addedCount === 0) {
      persist();
      return { addedCount: 0, advanced: false };
    }

    deck = blended.deck;
    persist();
    emit();
    return { addedCount: blended.addedCount, advanced: blended.advanced };
  }

  function getAiContext(): AiPromptContext {
    const recentOpeners = deck.cards
      .map((entry) => entry.card?.topic.opener)
      .filter((op): op is string => Boolean(op))
      .slice(-10);

    const dislikedOpeners = persisted.feedbackHistory
      .filter(
        (entry) =>
          entry.kind === "dislike" &&
          persisted.feedback[entry.ref]?.kind === "dislike" &&
          Boolean(entry.opener)
      )
      .map((entry) => entry.opener as string)
      .slice(-10);

    const nowMs = now();
    const cooldownOpeners: string[] = [];
    for (const entry of Object.values(persisted.likedCooldowns)) {
      if (
        entry.opener &&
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

    return {
      recentOpeners,
      dislikedOpeners,
      cooldownOpeners: cooldownOpeners.slice(-8),
      userPersona: persisted.persona.promptHint,
    };
  }

  async function flushPendingSync(): Promise<void> {
    if (destroyed || !online || persisted.pendingSync.length === 0) return;

    if (flushPromise) {
      flushQueued = true;
      return flushPromise;
    }

    clearRetry();

    const run = async (): Promise<void> => {
      try {
        while (!destroyed && online && persisted.pendingSync.length > 0) {
          flushQueued = false;
          const batch = persisted.pendingSync.slice(0, SYNC_BATCH_SIZE);
          const sentIds = new Set(batch.map((op) => op.clientEventId));
          const payload: FeedbackSyncEvent[] = batch.map(
            ({ enqueuedAt: _enqueuedAt, ...event }) => event
          );

          await pushFeedback(payload);
          if (destroyed) return;

          persisted.pendingSync = persisted.pendingSync.filter(
            (op) => !sentIds.has(op.clientEventId)
          );
          retryAttempt = 0;
          persist();
          emit();
        }
      } catch (err) {
        if (!destroyed) {
          scheduleSyncRetry();
        }
        throw err;
      } finally {
        flushPromise = null;
        if (
          !destroyed &&
          flushQueued &&
          online &&
          persisted.pendingSync.length > 0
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
    if (online === nextOnline) return;
    online = nextOnline;
    if (!online) {
      clearRetry();
      clearHydrateRetry();
      error = null;
      emit();
      return;
    }

    error = null;
    emit();
    if (!hydrated) {
      void init();
    } else if (persisted.pendingSync.length > 0) {
      void flushPendingSync().catch(() => undefined);
    }
  }

  function destroy(): void {
    destroyed = true;
    clearRetry();
    clearHydrateRetry();
    if (windowAttached && typeof window !== "undefined") {
      window.removeEventListener("online", onWindowOnline);
      window.removeEventListener("offline", onWindowOffline);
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
  };
}
