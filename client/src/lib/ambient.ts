/**
 * Pure, dependency-injected continuous ambient listening controller and
 * deck-blending helpers.
 *
 * Requires zero direct DOM globals so `node:test` can exercise every rolling
 * cycle, backoff curve, offline/degraded pause & unified auto-reconnect resume,
 * cold-start `getListenStatus` recovery, persona context forwarding, tone epoch
 * transition, gesture gate, and deck blend deterministically.
 */

import {
  acquireMicrophoneStream,
  blobToBase64,
  classifyMicError,
  createSpeechMonitor,
  queryMicrophonePermission,
  recordAudioWindow,
  stopMediaStream,
  watchMicrophonePermission,
  type MicPermissionState,
  type SpeechMonitor,
  type SpeechMonitorOptions,
  type WindowSpeechActivity,
} from "./audio";
import {
  getListenStatus,
  isAuthError,
  isCallerAbortError,
  isTransientNetworkError,
  suggestFromAudio,
  type ListenSuggestPayload,
} from "./api";
import type { AiPromptContext } from "../data/types";
import type {
  ListenStatus,
  ListenSuggestResponse,
  PickView,
  Tone,
  TopicCard,
} from "./types";

export const DEFAULT_WINDOW_MS = 12_000;
export const DEFAULT_MIN_RECORD_MS = 1_000;
export const DEFAULT_MIN_AUDIO_BYTES = 100;
export const DEFAULT_BACKOFF_BASE_MS = 5_000;
export const DEFAULT_BACKOFF_MAX_MS = 60_000;
export const DEFAULT_MANUAL_READ_GRACE_MS = 4_000;
export const MAX_DECK_HISTORY = 40;

export interface RecordedWindowMeta {
  durationMs: number;
  blobSize: number;
}

/** Exponential backoff in milliseconds, capped at `maxMs`. */
export function computeBackoffMs(
  consecutiveFailures: number,
  baseMs = DEFAULT_BACKOFF_BASE_MS,
  maxMs = DEFAULT_BACKOFF_MAX_MS
): number {
  if (consecutiveFailures <= 0) return 0;
  return Math.min(maxMs, baseMs * 2 ** (consecutiveFailures - 1));
}

/** Returns true when a captured window is empty, too brief, or measured as silence. */
export function shouldSkipWindow(
  recorded: RecordedWindowMeta | null | undefined,
  activity: WindowSpeechActivity,
  minRecordMs = DEFAULT_MIN_RECORD_MS,
  minAudioBytes = DEFAULT_MIN_AUDIO_BYTES
): boolean {
  if (!recorded) return true;
  if (recorded.durationMs < minRecordMs) return true;
  if (recorded.blobSize < minAudioBytes) return true;
  if (activity.measured && !activity.hasSpeech) return true;
  return false;
}

export interface DeckState {
  cards: PickView[];
  at: number;
  furthestAt: number;
}

export interface BlendAmbientOptions {
  tone: Tone | null;
  poolFallback?: number;
  isDragging?: boolean;
  inManualReadGrace?: boolean;
  maxHistory?: number;
}

export interface BlendAmbientResult {
  deck: DeckState;
  advanced: boolean;
  addedCount: number;
}

function normalizeOpener(opener: string): string {
  return opener.trim().toLowerCase();
}

/**
 * Blends a fresh batch of ambient AI topic suggestions into the picker's deck.
 *
 * Preserves all history up to the user's furthest visited card, replaces any
 * unseen stale queued AI cards ahead of the leading edge, deduplicates openers,
 * bounds history length, and auto-advances only when the user is idle at the
 * leading edge.
 */
export function blendAmbientSuggestions(
  deck: DeckState,
  incomingCards: TopicCard[],
  options: BlendAmbientOptions
): BlendAmbientResult {
  const currentView = deck.at >= 0 ? deck.cards[deck.at] : undefined;
  const pool = currentView?.pool ?? options.poolFallback ?? 0;
  const leadingEdge =
    deck.cards.length === 0
      ? -1
      : Math.min(Math.max(deck.furthestAt, deck.at), deck.cards.length - 1);

  const keptPrefix = leadingEdge >= 0 ? deck.cards.slice(0, leadingEdge + 1) : [];
  const aheadNonAi =
    leadingEdge >= 0
      ? deck.cards
          .slice(leadingEdge + 1)
          .filter((v) => v.card !== null && !v.card.ref.startsWith("ai:"))
      : [];

  const seenOpeners = new Set<string>();
  for (const v of keptPrefix) {
    const op = v.card?.topic.opener;
    if (op) seenOpeners.add(normalizeOpener(op));
  }
  for (const v of aheadNonAi) {
    const op = v.card?.topic.opener;
    if (op) seenOpeners.add(normalizeOpener(op));
  }

  const fresh: PickView[] = [];
  for (const card of incomingCards) {
    const key = normalizeOpener(card.topic.opener);
    if (key && seenOpeners.has(key)) continue;
    if (key) seenOpeners.add(key);
    fresh.push({
      card,
      pool,
      wrapped: false,
      scope: { tone: options.tone ?? undefined },
    });
  }

  if (fresh.length === 0) {
    return { deck, advanced: false, addedCount: 0 };
  }

  const wasAtLeadingEdge = deck.cards.length === 0 || deck.at >= deck.furthestAt;
  const shouldAdvance =
    !options.isDragging && !options.inManualReadGrace && wasAtLeadingEdge;

  let nextAt = shouldAdvance ? keptPrefix.length : deck.at;
  let nextFurthestAt = shouldAdvance
    ? keptPrefix.length
    : Math.max(deck.furthestAt, deck.at);

  const maxHistory = options.maxHistory ?? MAX_DECK_HISTORY;
  const totalUnbounded = keptPrefix.length + fresh.length + aheadNonAi.length;
  const maxDroppableFromHistory = Math.min(keptPrefix.length, Math.max(0, nextAt));
  const drop =
    totalUnbounded > maxHistory
      ? Math.max(0, Math.min(maxDroppableFromHistory, totalUnbounded - maxHistory))
      : 0;

  const trimmedPrefix = drop > 0 ? keptPrefix.slice(drop) : keptPrefix;
  const cards = [...trimmedPrefix, ...fresh, ...aheadNonAi];

  nextAt = Math.max(0, Math.min(cards.length - 1, nextAt - drop));
  nextFurthestAt = Math.max(0, Math.min(cards.length - 1, nextFurthestAt - drop));

  return {
    deck: { cards, at: nextAt, furthestAt: nextFurthestAt },
    advanced: shouldAdvance,
    addedCount: fresh.length,
  };
}

export type AmbientMicStatus =
  | "idle"
  | "listening"
  | "gesture-required"
  | "denied"
  | "unsupported";

export interface AmbientConfig {
  windowMs?: number;
  minRecordMs?: number;
  minAudioBytes?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  vadSampleMs?: number;
  rmsThreshold?: number;
  minActiveFrames?: number;
  manualReadGraceMs?: number;
  initialTone?: Tone | null;
  initiallyVisible?: boolean;
  initiallyOnline?: boolean;
}

export interface AmbientRecordedWindow extends RecordedWindowMeta {
  mimeType: string;
  blob?: Blob;
  audioBase64?: string;
}

export interface AmbientDeps<TStream = unknown> {
  getStatus: (signal?: AbortSignal) => Promise<ListenStatus>;
  acquireStream: () => Promise<TStream>;
  stopStream: (stream: TStream) => void;
  onStreamEnded?: (stream: TStream, onEnded: () => void) => () => void;
  createMonitor: (stream: TStream, options: SpeechMonitorOptions) => SpeechMonitor;
  recordWindow: (
    stream: TStream,
    durationMs: number
  ) => { promise: Promise<AmbientRecordedWindow | null>; cancel: () => void };
  encodeAudio: (recorded: AmbientRecordedWindow) => Promise<string>;
  suggest: (
    payload: ListenSuggestPayload,
    signal?: AbortSignal
  ) => Promise<ListenSuggestResponse>;
  queryPermission: () => Promise<MicPermissionState>;
  watchPermission: (onChange: (state: MicPermissionState) => void) => () => void;
  isOnline?: () => boolean;
  getAiContext?: () => AiPromptContext;
  getRecentOpeners?: () => string[];
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
}

/** Convenience factory wiring real browser audio + API adapters for `Pick.tsx`. */
export function createBrowserAmbientDeps(options: {
  isOnline: () => boolean;
  getAiContext: () => AiPromptContext;
}): AmbientDeps<MediaStream> {
  return {
    getStatus: (signal) => getListenStatus(signal),
    acquireStream: () => acquireMicrophoneStream(),
    stopStream: (stream) => stopMediaStream(stream),
    onStreamEnded: (stream, onEnded) => {
      const tracks = stream.getTracks();
      let unwatched = false;
      const handleEnded = () => {
        if (unwatched) return;
        onEnded();
      };
      if (tracks.some((track) => track.readyState === "ended")) {
        queueMicrotask(handleEnded);
        return () => {
          unwatched = true;
        };
      }
      for (const track of tracks) {
        track.addEventListener("ended", handleEnded);
      }
      return () => {
        unwatched = true;
        for (const track of tracks) {
          track.removeEventListener("ended", handleEnded);
        }
      };
    },
    createMonitor: (stream, opts) => createSpeechMonitor(stream, opts),
    recordWindow: (stream, durationMs) => recordAudioWindow(stream, durationMs),
    encodeAudio: (recorded) => {
      if (recorded.audioBase64) return Promise.resolve(recorded.audioBase64);
      if (!recorded.blob) {
        return Promise.reject(new Error("Missing recorded audio blob."));
      }
      return blobToBase64(recorded.blob);
    },
    suggest: (payload, signal) => suggestFromAudio(payload, signal),
    queryPermission: () => queryMicrophonePermission(),
    watchPermission: (onChange) => watchMicrophonePermission(onChange),
    isOnline: options.isOnline,
    getAiContext: options.getAiContext,
  };
}

export interface AmbientCallbacks {
  onSuggestions: (result: ListenSuggestResponse, toneEpoch: number) => void;
  onMicStatus?: (status: AmbientMicStatus) => void;
  onNetworkDegraded?: () => void;
  onAuthPaused?: () => void;
}

export interface AmbientController {
  start(): void;
  stop(): void;
  notifyToneChange(nextTone: Tone | null): void;
  notifyUserGesture(): void;
  setVisible(visible: boolean): void;
  setOnline(online: boolean): void;
}

export function createAmbientController<TStream = unknown>(
  deps: AmbientDeps<TStream>,
  callbacks: AmbientCallbacks,
  config: AmbientConfig = {}
): AmbientController {
  const windowMs = config.windowMs ?? DEFAULT_WINDOW_MS;
  const minRecordMs = config.minRecordMs ?? DEFAULT_MIN_RECORD_MS;
  const minAudioBytes = config.minAudioBytes ?? DEFAULT_MIN_AUDIO_BYTES;
  const backoffBaseMs = config.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS;
  const backoffMaxMs = config.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS;
  const vadSampleMs = config.vadSampleMs;
  const rmsThreshold = config.rmsThreshold;
  const minActiveFrames = config.minActiveFrames;

  const getStatus = deps.getStatus ?? ((signal) => getListenStatus(signal));
  const suggest =
    deps.suggest ?? ((payload, signal) => suggestFromAudio(payload, signal));
  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((id) => clearTimeout(id));

  let started = false;
  let stopped = false;
  let visible = config.initiallyVisible ?? true;
  let online =
    config.initiallyOnline ?? (deps.isOnline ? deps.isOnline() : true);
  let runToken = 0;

  let tone: Tone | null = config.initialTone ?? null;
  let toneEpoch = 0;
  let previousHeard = "";

  let statusChecked = false;
  let configured = false;
  let micStatus: AmbientMicStatus = "idle";

  let stream: TStream | null = null;
  let monitor: SpeechMonitor | null = null;
  let unwatchStreamEnded: (() => void) | null = null;
  let unwatchPermission: (() => void) | null = null;
  let activeRecording: {
    promise: Promise<AmbientRecordedWindow | null>;
    cancel: () => void;
  } | null = null;
  let statusAbort: AbortController | null = null;
  const activeSuggestAborts = new Set<AbortController>();
  let inFlightEpoch: number | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let sleepResolve: (() => void) | null = null;

  let consecutiveFailures = 0;
  let cooldownUntil = 0;
  let awaitingGesture = false;
  let micDenied = false;
  let unsupported = false;
  let startingStream = false;

  function isActive(): boolean {
    const currentlyOnline = online && (deps.isOnline ? deps.isOnline() : true);
    return !stopped && visible && currentlyOnline;
  }

  function emitMicStatus(next: AmbientMicStatus): void {
    if (micStatus === next) return;
    micStatus = next;
    callbacks.onMicStatus?.(next);
  }

  function abortAllSuggests(): void {
    for (const ac of activeSuggestAborts) {
      ac.abort();
    }
    activeSuggestAborts.clear();
    inFlightEpoch = null;
  }

  function clearRetryTimer(): void {
    if (retryTimer !== null) {
      clearTimer(retryTimer);
      retryTimer = null;
    }
    if (sleepResolve) {
      const resolve = sleepResolve;
      sleepResolve = null;
      resolve();
    }
  }

  function sleepCancellable(token: number, ms: number): Promise<void> {
    clearRetryTimer();
    if (ms <= 0 || !isActive() || token !== runToken) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      sleepResolve = resolve;
      retryTimer = setTimer(() => {
        retryTimer = null;
        if (sleepResolve === resolve) {
          sleepResolve = null;
          resolve();
        }
      }, ms);
    });
  }

  function recordFailure(): number {
    consecutiveFailures += 1;
    const delay = computeBackoffMs(consecutiveFailures, backoffBaseMs, backoffMaxMs);
    cooldownUntil = now() + delay;
    return delay;
  }

  function scheduleRetry(token: number, delayMs: number): void {
    clearRetryTimer();
    if (!isActive() || token !== runToken) return;
    retryTimer = setTimer(() => {
      retryTimer = null;
      if (!isActive() || token !== runToken) return;
      void runPipeline(token, false);
    }, Math.max(0, delayMs));
  }

  function teardownCapture(): void {
    clearRetryTimer();
    if (activeRecording) {
      const rec = activeRecording;
      activeRecording = null;
      rec.cancel();
    }
    if (unwatchStreamEnded) {
      unwatchStreamEnded();
      unwatchStreamEnded = null;
    }
    if (monitor) {
      monitor.close();
      monitor = null;
    }
    if (stream !== null) {
      const toStop = stream;
      stream = null;
      deps.stopStream(toStop);
    }
  }

  function teardownAndPauseOnline(): void {
    online = false;
    runToken += 1;
    statusAbort?.abort();
    statusAbort = null;
    abortAllSuggests();
    teardownCapture();
    emitMicStatus("idle");
  }

  function pauseForAuthError(): boolean {
    if (callbacks.onAuthPaused) {
      callbacks.onAuthPaused();
    } else if (callbacks.onNetworkDegraded) {
      callbacks.onNetworkDegraded();
    } else {
      return false;
    }
    teardownAndPauseOnline();
    return true;
  }

  function pauseForDegradedNetwork(): boolean {
    if (!callbacks.onNetworkDegraded) return false;
    callbacks.onNetworkDegraded();
    if (!isActive()) {
      teardownAndPauseOnline();
      return true;
    }
    return false;
  }

  async function analyzeWindow(
    token: number,
    recorded: AmbientRecordedWindow
  ): Promise<void> {
    if (!isActive()) return;
    const requestEpoch = toneEpoch;
    const requestTone = tone;
    const requestPreviousHeard = previousHeard || undefined;
    const aiCtx = deps.getAiContext?.();
    const recentOpeners =
      aiCtx?.recentOpeners ?? deps.getRecentOpeners?.() ?? [];

    const ac = new AbortController();
    activeSuggestAborts.add(ac);
    inFlightEpoch = requestEpoch;

    try {
      const audioBase64 = await deps.encodeAudio(recorded);
      if (!isActive() || token !== runToken || requestEpoch !== toneEpoch) return;

      const payload: ListenSuggestPayload = {
        audioBase64,
        mimeType: recorded.mimeType,
        recentOpeners,
      };
      if (requestTone) payload.tone = requestTone;
      if (requestPreviousHeard) payload.previousHeard = requestPreviousHeard;
      if (aiCtx?.dislikedOpeners && aiCtx.dislikedOpeners.length > 0) {
        payload.dislikedOpeners = aiCtx.dislikedOpeners;
      }
      if (aiCtx?.cooldownOpeners && aiCtx.cooldownOpeners.length > 0) {
        payload.cooldownOpeners = aiCtx.cooldownOpeners;
      }
      if (aiCtx?.userPersona) {
        payload.userPersona = aiCtx.userPersona;
      }

      const result = await suggest(payload, ac.signal);
      if (!isActive() || token !== runToken || requestEpoch !== toneEpoch) return;

      consecutiveFailures = 0;
      cooldownUntil = 0;
      if (result.quiet) return;

      previousHeard = result.heard;
      callbacks.onSuggestions(result, requestEpoch);
    } catch (err) {
      if (
        !isActive() ||
        token !== runToken ||
        requestEpoch !== toneEpoch ||
        isCallerAbortError(err)
      ) {
        return;
      }
      if (isAuthError(err)) {
        if (pauseForAuthError()) return;
      }
      if (isTransientNetworkError(err)) {
        if (pauseForDegradedNetwork()) return;
      }
      recordFailure();
    } finally {
      activeSuggestAborts.delete(ac);
      if (inFlightEpoch === requestEpoch) {
        inFlightEpoch = null;
      }
    }
  }

  async function loopWindows(token: number): Promise<void> {
    while (isActive() && token === runToken && stream !== null && monitor !== null) {
      const remaining = cooldownUntil - now();
      if (remaining > 0) {
        await sleepCancellable(token, remaining);
        if (!isActive() || token !== runToken || stream === null || monitor === null) {
          return;
        }
      }

      const rec = deps.recordWindow(stream, windowMs);
      activeRecording = rec;

      let recorded: AmbientRecordedWindow | null = null;
      try {
        recorded = await rec.promise;
      } catch {
        if (activeRecording === rec) activeRecording = null;
        if (!isActive() || token !== runToken) return;
        const delay = recordFailure();
        await sleepCancellable(token, delay);
        continue;
      }

      if (activeRecording === rec) activeRecording = null;
      if (!isActive() || token !== runToken || monitor === null) return;

      const activity = monitor.consumeWindowActivity();
      if (shouldSkipWindow(recorded, activity, minRecordMs, minAudioBytes)) continue;
      if (now() < cooldownUntil) continue;
      if (inFlightEpoch === toneEpoch) continue;

      void analyzeWindow(token, recorded as AmbientRecordedWindow);
    }
  }

  async function runPipeline(token: number, fromGesture: boolean): Promise<void> {
    if (!isActive() || token !== runToken || unsupported) return;

    if (!statusChecked) {
      statusAbort?.abort();
      const ac = new AbortController();
      statusAbort = ac;

      let status: ListenStatus;
      try {
        status = await getStatus(ac.signal);
      } catch (err) {
        if (statusAbort === ac) statusAbort = null;
        if (!isActive() || token !== runToken || isCallerAbortError(err)) {
          return;
        }
        if (isAuthError(err)) {
          if (pauseForAuthError()) return;
        }
        if (isTransientNetworkError(err)) {
          if (pauseForDegradedNetwork()) return;
        }
        scheduleRetry(token, recordFailure());
        return;
      }

      if (statusAbort === ac) statusAbort = null;
      if (!isActive() || token !== runToken) return;

      statusChecked = true;
      configured = status.configured;
      consecutiveFailures = 0;
      cooldownUntil = 0;
      if (!configured) {
        emitMicStatus("idle");
        return;
      }
    }

    if (!configured) return;

    if (stream === null) {
      if (startingStream) return;
      if (micDenied) return;
      if (awaitingGesture && !fromGesture) return;

      startingStream = true;
      const acquireStartedAt = now();
      let acquired: TStream;
      try {
        acquired = await deps.acquireStream();
      } catch (err) {
        startingStream = false;
        const elapsedMs = Math.max(0, now() - acquireStartedAt);
        if (!isActive() || token !== runToken) {
          if (
            isActive() &&
            stream === null &&
            !startingStream &&
            !awaitingGesture &&
            !micDenied &&
            !unsupported
          ) {
            void runPipeline(runToken, false);
          }
          return;
        }

        const permissionState = await deps.queryPermission().catch(() => "unknown" as const);
        if (!isActive() || token !== runToken) {
          if (
            isActive() &&
            stream === null &&
            !startingStream &&
            !awaitingGesture &&
            !micDenied &&
            !unsupported
          ) {
            void runPipeline(runToken, false);
          }
          return;
        }

        const kind = classifyMicError(err, { fromGesture, permissionState, elapsedMs });
        if (kind === "unsupported") {
          unsupported = true;
          emitMicStatus("unsupported");
          return;
        }
        if (kind === "gesture-required") {
          awaitingGesture = true;
          emitMicStatus("gesture-required");
          return;
        }
        if (kind === "denied") {
          micDenied = true;
          awaitingGesture = false;
          emitMicStatus("denied");
          if (!unwatchPermission) {
            unwatchPermission = deps.watchPermission((state) => {
              if (stopped || state !== "granted") return;
              micDenied = false;
              awaitingGesture = false;
              consecutiveFailures = 0;
              cooldownUntil = 0;
              if (unwatchPermission) {
                unwatchPermission();
                unwatchPermission = null;
              }
              if (isActive()) void runPipeline(runToken, false);
            });
          }
          return;
        }

        scheduleRetry(token, recordFailure());
        return;
      }

      startingStream = false;
      if (!isActive() || token !== runToken) {
        deps.stopStream(acquired);
        if (
          isActive() &&
          stream === null &&
          !startingStream &&
          !awaitingGesture &&
          !micDenied &&
          !unsupported
        ) {
          void runPipeline(runToken, false);
        }
        return;
      }

      awaitingGesture = false;
      micDenied = false;
      consecutiveFailures = 0;
      cooldownUntil = 0;
      if (unwatchPermission) {
        unwatchPermission();
        unwatchPermission = null;
      }

      stream = acquired;
      monitor = deps.createMonitor(acquired, {
        sampleMs: vadSampleMs,
        rmsThreshold,
        minActiveFrames,
      });
      if (fromGesture) {
        monitor.resume();
      }
      unwatchStreamEnded =
        deps.onStreamEnded?.(acquired, () => {
          if (!isActive() || token !== runToken) return;
          teardownCapture();
          emitMicStatus("idle");
          scheduleRetry(token, recordFailure());
        }) ?? null;

      emitMicStatus("listening");
    }

    void loopWindows(token);
  }

  return {
    start() {
      if (started && !stopped) return;
      started = true;
      stopped = false;
      if (deps.isOnline) {
        online = deps.isOnline();
      }
      runToken += 1;
      if (isActive()) void runPipeline(runToken, false);
    },

    stop() {
      stopped = true;
      runToken += 1;
      statusAbort?.abort();
      statusAbort = null;
      abortAllSuggests();
      if (unwatchPermission) {
        unwatchPermission();
        unwatchPermission = null;
      }
      teardownCapture();
      emitMicStatus("idle");
    },

    notifyToneChange(nextTone: Tone | null) {
      tone = nextTone;
      toneEpoch += 1;
      previousHeard = "";
      abortAllSuggests();
    },

    notifyUserGesture() {
      monitor?.resume();
      if (!isActive() || unsupported) return;
      if (awaitingGesture && stream === null) {
        awaitingGesture = false;
        void runPipeline(runToken, true);
      }
    },

    setVisible(nextVisible: boolean) {
      if (visible === nextVisible) return;
      visible = nextVisible;
      runToken += 1;

      if (!visible) {
        statusAbort?.abort();
        statusAbort = null;
        abortAllSuggests();
        teardownCapture();
        emitMicStatus("idle");
      } else if (started && !stopped && isActive()) {
        void runPipeline(runToken, false);
      }
    },

    setOnline(nextOnline: boolean) {
      const changed = online !== nextOnline;
      online = nextOnline;

      if (!nextOnline) {
        if (!changed && stream === null && statusAbort === null && activeSuggestAborts.size === 0) {
          return;
        }
        runToken += 1;
        statusAbort?.abort();
        statusAbort = null;
        abortAllSuggests();
        teardownCapture();
        emitMicStatus("idle");
        return;
      }

      const needsKick =
        changed ||
        (stream === null &&
          !startingStream &&
          statusAbort === null &&
          retryTimer === null &&
          !unsupported &&
          !micDenied &&
          !awaitingGesture &&
          (!statusChecked || configured));

      if (started && !stopped && needsKick && isActive()) {
        runToken += 1;
        consecutiveFailures = 0;
        cooldownUntil = 0;
        void runPipeline(runToken, false);
      }
    },
  };
}
