/**
 * Pure, dependency-injected continuous ambient listening controller and
 * deck-blending helpers.
 *
 * Requires zero direct DOM globals so `node:test` can exercise every rolling
 * cycle, backoff curve, tone epoch transition, gesture gate, and deck blend
 * deterministically.
 */

import {
  classifyMicError,
  type MicPermissionState,
  type SpeechMonitor,
  type SpeechMonitorOptions,
  type WindowSpeechActivity,
} from "./audio";
import type { ListenSuggestPayload } from "./api";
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
  getRecentOpeners: () => string[];
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
}

export interface AmbientCallbacks {
  onSuggestions: (result: ListenSuggestResponse, toneEpoch: number) => void;
  onMicStatus?: (status: AmbientMicStatus) => void;
}

export interface AmbientController {
  start(): void;
  stop(): void;
  notifyToneChange(nextTone: Tone | null): void;
  notifyUserGesture(): void;
  setVisible(visible: boolean): void;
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

  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((id) => clearTimeout(id));

  let started = false;
  let stopped = false;
  let visible = config.initiallyVisible ?? true;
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
    if (ms <= 0 || stopped || !visible || token !== runToken) {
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
    if (stopped || !visible || token !== runToken) return;
    retryTimer = setTimer(() => {
      retryTimer = null;
      if (stopped || !visible || token !== runToken) return;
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

  async function analyzeWindow(
    token: number,
    recorded: AmbientRecordedWindow
  ): Promise<void> {
    const requestEpoch = toneEpoch;
    const requestTone = tone;
    const requestPreviousHeard = previousHeard || undefined;
    const recentOpeners = deps.getRecentOpeners();

    const ac = new AbortController();
    activeSuggestAborts.add(ac);
    inFlightEpoch = requestEpoch;

    try {
      const audioBase64 = await deps.encodeAudio(recorded);
      if (stopped || !visible || token !== runToken || requestEpoch !== toneEpoch) return;

      const payload: ListenSuggestPayload = {
        audioBase64,
        mimeType: recorded.mimeType,
        recentOpeners,
      };
      if (requestTone) payload.tone = requestTone;
      if (requestPreviousHeard) payload.previousHeard = requestPreviousHeard;

      const result = await deps.suggest(payload, ac.signal);
      if (stopped || !visible || token !== runToken || requestEpoch !== toneEpoch) return;

      consecutiveFailures = 0;
      cooldownUntil = 0;
      if (result.quiet) return;

      previousHeard = result.heard;
      callbacks.onSuggestions(result, requestEpoch);
    } catch {
      if (stopped || !visible || token !== runToken || requestEpoch !== toneEpoch) return;
      recordFailure();
    } finally {
      activeSuggestAborts.delete(ac);
      if (inFlightEpoch === requestEpoch) {
        inFlightEpoch = null;
      }
    }
  }

  async function loopWindows(token: number): Promise<void> {
    while (!stopped && visible && token === runToken && stream !== null && monitor !== null) {
      const remaining = cooldownUntil - now();
      if (remaining > 0) {
        await sleepCancellable(token, remaining);
        if (stopped || !visible || token !== runToken || stream === null || monitor === null) {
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
        if (stopped || !visible || token !== runToken) return;
        const delay = recordFailure();
        await sleepCancellable(token, delay);
        continue;
      }

      if (activeRecording === rec) activeRecording = null;
      if (stopped || !visible || token !== runToken || monitor === null) return;

      const activity = monitor.consumeWindowActivity();
      if (shouldSkipWindow(recorded, activity, minRecordMs, minAudioBytes)) continue;
      if (now() < cooldownUntil) continue;
      if (inFlightEpoch === toneEpoch) continue;

      void analyzeWindow(token, recorded as AmbientRecordedWindow);
    }
  }

  async function runPipeline(token: number, fromGesture: boolean): Promise<void> {
    if (stopped || !visible || token !== runToken || unsupported) return;

    if (!statusChecked) {
      statusAbort?.abort();
      const ac = new AbortController();
      statusAbort = ac;

      let status: ListenStatus;
      try {
        status = await deps.getStatus(ac.signal);
      } catch {
        if (statusAbort === ac) statusAbort = null;
        if (stopped || !visible || token !== runToken) return;
        scheduleRetry(token, recordFailure());
        return;
      }

      if (statusAbort === ac) statusAbort = null;
      if (stopped || !visible || token !== runToken) return;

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
        if (stopped || !visible || token !== runToken) {
          if (
            !stopped &&
            visible &&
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
        if (stopped || !visible || token !== runToken) {
          if (
            !stopped &&
            visible &&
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
              if (visible) void runPipeline(runToken, false);
            });
          }
          return;
        }

        scheduleRetry(token, recordFailure());
        return;
      }

      startingStream = false;
      if (stopped || !visible || token !== runToken) {
        deps.stopStream(acquired);
        if (
          !stopped &&
          visible &&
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
          if (stopped || !visible || token !== runToken) return;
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
      runToken += 1;
      if (visible) void runPipeline(runToken, false);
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
      if (stopped || !visible || unsupported) return;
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
      } else if (started && !stopped) {
        void runPipeline(runToken, false);
      }
    },
  };
}
