import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ApiHttpError,
  DEFAULT_API_TIMEOUTS,
  getCatalog,
  getListenStatus,
  getPick,
  isAuthError,
  isCallerAbortError,
  isTransientNetworkError,
  NetworkTimeoutError,
  parseRetryAfterMs,
  PoorNetworkError,
  setMark,
  suggestFromAudio as apiSuggestFromAudio,
  syncFeedback,
} from "./api";
import {
  classifyMicError,
  computeRmsFromBytes,
  createSpeechMonitor,
  RECORDER_STOP_WATCHDOG_MS,
  recordAudioWindow,
  type MicPermissionState,
  type SpeechMonitor,
  type WindowSpeechActivity,
} from "./audio";
import {
  blendAmbientSuggestions,
  computeBackoffMs,
  createAmbientController,
  shouldSkipWindow,
  type AmbientDeps,
  type AmbientMicStatus,
  type AmbientRecordedWindow,
  type DeckState,
} from "./ambient";

type ListenStatus = Awaited<ReturnType<AmbientDeps["getStatus"]>>;
type ListenSuggestPayload = Parameters<AmbientDeps["suggest"]>[0];
type ListenSuggestResponse = Awaited<ReturnType<AmbientDeps["suggest"]>>;
type TopicCard = Parameters<typeof blendAmbientSuggestions>[1][number];
type PickView = DeckState["cards"][number];

const makeCard = (
  id: string,
  opener: string,
  isAi = true,
  followups: string[] = ["Anyone else?"]
): TopicCard => ({
  ref: isAi ? `ai:${id}` : `pack:rescue/${id}`,
  sourceId: isAi ? "ai-listen" : "rescue",
  sourceTitle: isAi ? "From chat" : "Rescue",
  sourceEmoji: isAi ? "✨" : "🛟",
  liked: false,
  topic: { id, opener, followups, depth: "medium" },
});

const makeView = (id: string, opener: string, isAi = false, pool = 6): PickView => ({
  card: makeCard(id, opener, isAi),
  pool,
  wrapped: false,
  scope: { tone: undefined },
});

const makeStatus = (configured = true): ListenStatus => ({
  configured,
  models: configured ? ["gemini-3.5-flash-lite"] : [],
  maxAudioBytes: 6_291_456,
});

const makeSuggestRes = (
  heard: string,
  cards: TopicCard[],
  quiet = false
): ListenSuggestResponse => ({
  heard,
  language: "en",
  cards,
  quiet,
  model: "gemini-3.5-flash-lite",
});

async function flush(turns = 10): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

interface ScheduledTask {
  id: number;
  at: number;
  fn: () => void;
  cancelled: boolean;
}

function createFakeScheduler() {
  let t = 1_000;
  let seq = 1;
  const tasks: ScheduledTask[] = [];
  return {
    now: () => t,
    advance: (ms: number): void => {
      t += ms;
    },
    setTimer: (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
      const task: ScheduledTask = {
        id: seq++,
        at: t + Math.max(0, ms),
        fn,
        cancelled: false,
      };
      tasks.push(task);
      return task.id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (id: ReturnType<typeof setTimeout>): void => {
      const found = tasks.find((x) => x.id === (id as unknown as number));
      if (found) found.cancelled = true;
    },
    activeDelays: () => tasks.filter((x) => !x.cancelled).map((x) => x.at - t),
    async tick(ms: number): Promise<void> {
      t += ms;
      const due = tasks
        .filter((x) => !x.cancelled && x.at <= t)
        .sort((a, b) => a.at - b.at);
      for (const task of due) {
        if (task.cancelled) continue;
        task.cancelled = true;
        task.fn();
        await flush();
      }
    },
  };
}

interface FakeHandle {
  promise: Promise<AmbientRecordedWindow | null>;
  cancel: () => void;
  resolve: (v: AmbientRecordedWindow | null) => void;
}

function makeHandle(): FakeHandle {
  let res: (v: AmbientRecordedWindow | null) => void = () => {};
  const promise = new Promise<AmbientRecordedWindow | null>((resolve) => {
    res = resolve;
  });
  return { promise, cancel: () => res(null), resolve: (v) => res(v) };
}

const act = (hasSpeech = true): WindowSpeechActivity => ({
  measured: true,
  hasSpeech,
  activeFrames: hasSpeech ? 4 : 0,
  peakRms: hasSpeech ? 0.25 : 0,
});

const win = (durationMs = 12_000, blobSize = 2_048): AmbientRecordedWindow => ({
  durationMs,
  blobSize,
  mimeType: "audio/webm",
  audioBase64: "AQID".repeat(64),
});

function harness(
  opts: {
    configured?: boolean;
    permission?: MicPermissionState;
    activity?: () => WindowSpeechActivity;
    acquire?: () => Promise<{ id: string }>;
    suggest?: (p: ListenSuggestPayload, s?: AbortSignal) => Promise<ListenSuggestResponse>;
  } = {}
) {
  const scheduler = createFakeScheduler();
  let perm: MicPermissionState = opts.permission ?? "granted";
  let onPerm: ((s: MicPermissionState) => void) | null = null;
  let onEnded: (() => void) | null = null;
  let streams = 0;
  let acquireCalls = 0;
  let stopCalls = 0;
  let resumeCalls = 0;

  const handles: FakeHandle[] = [];
  const suggestCalls: ListenSuggestPayload[] = [];
  const suggestSignals: Array<AbortSignal | undefined> = [];
  const received: Array<{ result: ListenSuggestResponse; toneEpoch: number }> = [];
  const statuses: AmbientMicStatus[] = [];

  const deps: AmbientDeps<{ id: string }> = {
    getStatus: async () => makeStatus(opts.configured ?? true),
    acquireStream: async () => {
      acquireCalls += 1;
      return opts.acquire ? opts.acquire() : { id: `s-${++streams}` };
    },
    stopStream: () => {
      stopCalls += 1;
    },
    onStreamEnded: (_stream, handler) => {
      onEnded = handler;
      return () => {
        if (onEnded === handler) onEnded = null;
      };
    },
    createMonitor: (): SpeechMonitor => ({
      resume: () => {
        resumeCalls += 1;
      },
      consumeWindowActivity: () => (opts.activity ? opts.activity() : act(true)),
      close: () => {},
    }),
    recordWindow: () => {
      const h = makeHandle();
      handles.push(h);
      return { promise: h.promise, cancel: h.cancel };
    },
    encodeAudio: async (r) => r.audioBase64 ?? "AQID".repeat(64),
    suggest: async (p, s) => {
      suggestCalls.push(p);
      suggestSignals.push(s);
      if (opts.suggest) return opts.suggest(p, s);
      const n = suggestCalls.length;
      return makeSuggestRes(`heard-${n}`, [makeCard(`ai-${n}`, `AI opener ${n}`, true)]);
    },
    queryPermission: async () => perm,
    watchPermission: (cb) => {
      onPerm = cb;
      return () => {
        onPerm = null;
      };
    },
    getRecentOpeners: () => ["recent opener"],
    now: scheduler.now,
    setTimer: scheduler.setTimer,
    clearTimer: scheduler.clearTimer,
  };

  const controller = createAmbientController(
    deps,
    {
      onSuggestions: (result, toneEpoch) => received.push({ result, toneEpoch }),
      onMicStatus: (s) => statuses.push(s),
    },
    {
      windowMs: 500,
      minRecordMs: 100,
      minAudioBytes: 100,
      backoffBaseMs: 200,
      backoffMaxMs: 1_000,
    }
  );

  return {
    controller,
    scheduler,
    handles,
    suggestCalls,
    suggestSignals,
    received,
    statuses,
    acquireCalls: () => acquireCalls,
    stopCalls: () => stopCalls,
    resumeCalls: () => resumeCalls,
    emitPerm: (next: MicPermissionState) => {
      perm = next;
      onPerm?.(next);
    },
    emitStreamEnded: () => {
      onEnded?.();
    },
  };
}

describe("audio & ambient pure helpers", () => {
  it("computeRmsFromBytes handles silence, empty, and loud signals", () => {
    assert.equal(computeRmsFromBytes(new Uint8Array(0)), 0);
    assert.equal(computeRmsFromBytes(new Uint8Array(64).fill(128)), 0);
    const loud = Uint8Array.from({ length: 64 }, (_, i) => (i % 2 === 0 ? 255 : 0));
    const rms = computeRmsFromBytes(loud);
    assert.ok(rms > 0.95 && rms <= 1.01);
  });

  it("computeBackoffMs grows exponentially and caps at maxMs", () => {
    assert.equal(computeBackoffMs(0, 5_000, 60_000), 0);
    assert.equal(computeBackoffMs(1, 5_000, 60_000), 5_000);
    assert.equal(computeBackoffMs(2, 5_000, 60_000), 10_000);
    assert.equal(computeBackoffMs(3, 5_000, 60_000), 20_000);
    assert.equal(computeBackoffMs(6, 5_000, 60_000), 60_000);
    assert.equal(computeBackoffMs(10, 200, 1_000), 1_000);
  });

  it("shouldSkipWindow skips null, short, tiny, or measured silent windows", () => {
    const unmeasured: WindowSpeechActivity = {
      measured: false,
      hasSpeech: true,
      activeFrames: 0,
      peakRms: 0,
    };
    assert.equal(shouldSkipWindow(null, act(true), 1_000, 100), true);
    assert.equal(shouldSkipWindow({ durationMs: 500, blobSize: 500 }, act(true), 1_000, 100), true);
    assert.equal(shouldSkipWindow({ durationMs: 2_000, blobSize: 50 }, act(true), 1_000, 100), true);
    assert.equal(shouldSkipWindow({ durationMs: 2_000, blobSize: 500 }, act(false), 1_000, 100), true);
    assert.equal(shouldSkipWindow({ durationMs: 2_000, blobSize: 500 }, act(true), 1_000, 100), false);
    assert.equal(shouldSkipWindow({ durationMs: 2_000, blobSize: 500 }, unmeasured, 1_000, 100), false);
  });

  it("classifyMicError maps DOMException names, messages, permission context, and elapsedMs heuristic", () => {
    const err = (name: string, msg = name) => Object.assign(new Error(msg), { name });
    assert.equal(
      classifyMicError(err("SecurityError"), { fromGesture: false, permissionState: "prompt" }),
      "gesture-required"
    );
    assert.equal(
      classifyMicError(err("InvalidStateError", "Requires user activation"), {
        fromGesture: false,
        permissionState: "unknown",
      }),
      "gesture-required"
    );
    assert.equal(
      classifyMicError(err("NotAllowedError"), { fromGesture: false, permissionState: "prompt" }),
      "gesture-required"
    );
    // Decision 1 (A-3): fast (<350ms) mount NotAllowedError with "unknown" permission -> "gesture-required".
    assert.equal(
      classifyMicError(err("NotAllowedError"), {
        fromGesture: false,
        permissionState: "unknown",
        elapsedMs: 20,
      }),
      "gesture-required"
    );
    assert.equal(
      classifyMicError(err("NotAllowedError"), {
        fromGesture: false,
        permissionState: "unknown",
        elapsedMs: 349,
      }),
      "gesture-required"
    );
    // >=350ms or explicit "denied" or fromGesture: true -> "denied".
    assert.equal(
      classifyMicError(err("NotAllowedError"), {
        fromGesture: false,
        permissionState: "unknown",
        elapsedMs: 350,
      }),
      "denied"
    );
    assert.equal(
      classifyMicError(err("NotAllowedError"), {
        fromGesture: false,
        permissionState: "unknown",
        elapsedMs: 420,
      }),
      "denied"
    );
    assert.equal(
      classifyMicError(err("NotAllowedError"), {
        fromGesture: true,
        permissionState: "unknown",
        elapsedMs: 10,
      }),
      "denied"
    );
    assert.equal(
      classifyMicError(err("NotAllowedError"), {
        fromGesture: false,
        permissionState: "denied",
        elapsedMs: 10,
      }),
      "denied"
    );
    assert.equal(
      classifyMicError(err("NotAllowedError"), { fromGesture: true, permissionState: "prompt" }),
      "denied"
    );
    assert.equal(
      classifyMicError(err("NotFoundError"), { fromGesture: false, permissionState: "unknown" }),
      "unsupported"
    );
    assert.equal(
      classifyMicError(err("NotReadableError"), { fromGesture: false, permissionState: "granted" }),
      "transient"
    );
  });
});

describe("createSpeechMonitor & recordAudioWindow (A-4, A-6, C-4)", () => {
  it("fails open while suspended or partially sampled, measures silence/speech once running, and cleans up on close", async () => {
    const g = globalThis as unknown as {
      AudioContext?: unknown;
      setInterval: typeof setInterval;
      clearInterval: typeof clearInterval;
    };
    const prevAudioCtx = g.AudioContext;
    const prevSetInterval = g.setInterval;
    const prevClearInterval = g.clearInterval;

    let sampleTick = null as (() => void) | null;
    let clearedCount = 0;
    let ctxState: "suspended" | "running" | "closed" = "suspended";
    let speaking = true;
    let sourceDisconnected = false;
    let analyserDisconnected = false;
    let ctxClosed = false;

    class StubAudioContext {
      get state() {
        return ctxState;
      }
      resume(): Promise<void> {
        // Simulates iOS Safari keeping AudioContext suspended on mount until an explicit resume after gesture.
        return Promise.resolve();
      }
      close(): Promise<void> {
        ctxState = "closed";
        ctxClosed = true;
        return Promise.resolve();
      }
      createMediaStreamSource() {
        return {
          connect() {},
          disconnect() {
            sourceDisconnected = true;
          },
        };
      }
      createAnalyser() {
        return {
          fftSize: 64,
          disconnect() {
            analyserDisconnected = true;
          },
          getByteTimeDomainData(arr: Uint8Array) {
            if (!speaking) {
              arr.fill(128);
              return;
            }
            for (let i = 0; i < arr.length; i += 1) {
              arr[i] = i % 2 === 0 ? 220 : 36;
            }
          },
        };
      }
    }

    g.AudioContext = StubAudioContext;
    g.setInterval = ((fn: () => void) => {
      sampleTick = fn;
      return 777 as unknown as ReturnType<typeof setInterval>;
    }) as unknown as typeof setInterval;
    g.clearInterval = ((id: ReturnType<typeof setInterval>) => {
      if ((id as unknown as number) === 777) {
        clearedCount += 1;
        sampleTick = null;
      }
    }) as typeof clearInterval;

    try {
      const monitor = createSpeechMonitor({} as MediaStream, {
        sampleMs: 50,
        minActiveFrames: 3,
      });

      // Pre-gesture iOS Safari: AudioContext is suspended -> 0 measured frames -> fail open.
      sampleTick?.();
      sampleTick?.();
      assert.deepEqual(monitor.consumeWindowActivity(), {
        measured: false,
        hasSpeech: true,
        activeFrames: 0,
        peakRms: 0,
      });

      // User taps late in a 12s window -> AudioContext wakes with only 2 samples left (< minActiveFrames=3).
      // Finding A-4: partial window MUST fail open instead of dropping 12s of speech.
      ctxState = "running";
      monitor.resume();
      speaking = true;
      sampleTick?.();
      sampleTick?.();
      const partial = monitor.consumeWindowActivity();
      assert.equal(partial.measured, false);
      assert.equal(partial.hasSpeech, true);
      assert.equal(partial.activeFrames, 2);

      // Full window of silence (>= 3 measured frames, 0 active frames) -> measured silence.
      speaking = false;
      sampleTick?.();
      sampleTick?.();
      sampleTick?.();
      sampleTick?.();
      const silent = monitor.consumeWindowActivity();
      assert.equal(silent.measured, true);
      assert.equal(silent.hasSpeech, false);
      assert.equal(silent.activeFrames, 0);

      // Full window of speech (>= 3 active frames) -> measured speech.
      speaking = true;
      sampleTick?.();
      sampleTick?.();
      sampleTick?.();
      const active = monitor.consumeWindowActivity();
      assert.equal(active.measured, true);
      assert.equal(active.hasSpeech, true);
      assert.equal(active.activeFrames, 3);
      assert.ok(active.peakRms > 0.5);

      monitor.close();
      assert.equal(clearedCount, 1);
      assert.equal(sourceDisconnected, true);
      assert.equal(analyserDisconnected, true);
      assert.equal(ctxClosed, true);
    } finally {
      g.AudioContext = prevAudioCtx;
      g.setInterval = prevSetInterval;
      g.clearInterval = prevClearInterval;
    }
  });

  it("recordAudioWindow captures standalone blobs and cancel() clears handlers & chunks cleanly", async () => {
    const g = globalThis as unknown as { MediaRecorder?: unknown };
    const prevRecorder = g.MediaRecorder;
    let lastInstance: StubMediaRecorder | null = null;
    const recordInstance = (inst: StubMediaRecorder): void => {
      lastInstance = inst;
    };

    class StubMediaRecorder {
      static isTypeSupported(mime: string): boolean {
        return mime === "audio/webm";
      }
      state: "inactive" | "recording" = "inactive";
      mimeType = "audio/webm";
      ondataavailable: ((ev: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      onerror: (() => void) | null = null;

      constructor(_stream: unknown, init?: { mimeType?: string }) {
        if (init?.mimeType) this.mimeType = init.mimeType;
        recordInstance(this);
      }
      start(): void {
        this.state = "recording";
      }
      stop(): void {
        if (this.state === "inactive") return;
        this.state = "inactive";
        const payload = new Blob([new Uint8Array(128).fill(9)], { type: this.mimeType });
        this.ondataavailable?.({ data: payload });
        this.onstop?.();
      }
    }

    g.MediaRecorder = StubMediaRecorder;
    try {
      const first = recordAudioWindow({} as MediaStream, 15);
      const recorded = await first.promise;
      assert.ok(recorded);
      assert.equal(recorded.blobSize, 128);
      assert.equal(recorded.mimeType, "audio/webm");

      const second = recordAudioWindow({} as MediaStream, 10_000);
      assert.ok(lastInstance);
      const inst = lastInstance as StubMediaRecorder;
      // Push a chunk prior to cancel, then cancel and verify handlers are detached and null is returned.
      inst.ondataavailable?.({ data: new Blob([new Uint8Array(64).fill(1)]) });
      second.cancel();
      assert.equal(inst.ondataavailable, null);
      assert.equal(inst.onstop, null);
      assert.equal(inst.onerror, null);
      assert.equal(inst.state, "inactive");
      assert.equal(await second.promise, null);
    } finally {
      g.MediaRecorder = prevRecorder;
    }
  });
});

describe("blendAmbientSuggestions", () => {
  it("auto-advances when idle while preserving history", () => {
    const deck: DeckState = {
      cards: [makeView("fix-1", "Fixture 1", false)],
      at: 0,
      furthestAt: 0,
    };
    const r = blendAmbientSuggestions(deck, [makeCard("a1", "AI 1"), makeCard("a2", "AI 2")], {
      tone: null,
      poolFallback: 6,
    });
    assert.equal(r.advanced, true);
    assert.equal(r.addedCount, 2);
    assert.equal(r.deck.at, 1);
    assert.equal(r.deck.furthestAt, 1);
    assert.equal(r.deck.cards[0]?.card?.topic.opener, "Fixture 1");
    assert.equal(r.deck.cards[1]?.card?.topic.opener, "AI 1");
    assert.equal(r.deck.cards[2]?.card?.topic.opener, "AI 2");
  });

  it("replaces unseen stale AI cards ahead while keeping history", () => {
    const deck: DeckState = {
      cards: [
        makeView("fix-1", "Fixture 1", false),
        makeView("old-1", "Old AI 1", true),
        makeView("old-2", "Old AI 2", true),
      ],
      at: 0,
      furthestAt: 0,
    };
    const r = blendAmbientSuggestions(deck, [makeCard("new-1", "New AI 1")], {
      tone: null,
      poolFallback: 6,
    });
    assert.equal(r.deck.cards[0]?.card?.topic.opener, "Fixture 1");
    assert.equal(r.deck.cards[1]?.card?.topic.opener, "New AI 1");
    assert.equal(
      r.deck.cards.some((v) => v.card?.topic.opener === "Old AI 1"),
      false
    );
  });

  it("deduplicates identical openers case-insensitively", () => {
    const deck: DeckState = {
      cards: [makeView("fix-1", "Same opener", false)],
      at: 0,
      furthestAt: 0,
    };
    const r = blendAmbientSuggestions(
      deck,
      [
        makeCard("d1", "  same opener  "),
        makeCard("d2", "Unique"),
        makeCard("d3", "unique"),
      ],
      { tone: null, poolFallback: 6 }
    );
    assert.equal(r.addedCount, 1);
    assert.equal(r.deck.cards.length, 2);
    assert.equal(r.deck.cards[1]?.card?.topic.opener, "Unique");
  });

  it("preserves screen when dragging, browsing back, or in manualReadGrace", () => {
    const cards = [makeView("fix-1", "First", false), makeView("fix-2", "Second", false)];
    const incoming = [makeCard("a1", "Fresh")];
    const dragging = blendAmbientSuggestions({ cards, at: 1, furthestAt: 1 }, incoming, {
      tone: null,
      isDragging: true,
    });
    assert.equal(dragging.advanced, false);
    assert.equal(dragging.deck.at, 1);

    const grace = blendAmbientSuggestions({ cards, at: 1, furthestAt: 1 }, incoming, {
      tone: null,
      inManualReadGrace: true,
    });
    assert.equal(grace.advanced, false);
    assert.equal(grace.deck.at, 1);

    const browsingBack = blendAmbientSuggestions({ cards, at: 0, furthestAt: 1 }, incoming, {
      tone: null,
    });
    assert.equal(browsingBack.advanced, false);
    assert.equal(browsingBack.deck.at, 0);
    assert.equal(browsingBack.deck.cards[2]?.card?.topic.opener, "Fresh");
  });

  it("bounds history at maxHistory while keeping visible card ref unchanged when not advancing (B-2)", () => {
    const cards = Array.from({ length: 6 }, (_, i) => makeView(`c-${i}`, `Opener ${i}`, false));
    const r = blendAmbientSuggestions(
      { cards, at: 5, furthestAt: 5 },
      [makeCard("a1", "AI 1"), makeCard("a2", "AI 2")],
      {
        tone: null,
        maxHistory: 5,
      }
    );
    assert.ok(r.deck.cards.length <= 5);
    assert.equal(r.deck.cards[r.deck.at]?.card?.topic.opener, "AI 1");
    assert.equal(r.deck.cards[r.deck.at - 1]?.card?.topic.opener, "Opener 5");

    // When inManualReadGrace keeps advanced === false while trimming oldest history,
    // deck.at shifts down by drop, while view.card.ref remains identical (`pack:rescue/c-5`).
    const nonAdvancing = blendAmbientSuggestions(
      { cards, at: 5, furthestAt: 5 },
      [makeCard("a1", "AI 1"), makeCard("a2", "AI 2")],
      {
        tone: null,
        inManualReadGrace: true,
        maxHistory: 5,
      }
    );
    assert.equal(nonAdvancing.advanced, false);
    assert.notEqual(nonAdvancing.deck.at, 5);
    assert.equal(nonAdvancing.deck.cards[nonAdvancing.deck.at]?.card?.ref, "pack:rescue/c-5");
  });
});

describe("createAmbientController", () => {
  it("stays dormant when configured is false", async () => {
    const h = harness({ configured: false });
    h.controller.start();
    await flush();
    assert.equal(h.acquireCalls(), 0);
    assert.equal(h.handles.length, 0);
    assert.equal(h.suggestCalls.length, 0);
    h.controller.stop();
  });

  it("runs rolling cycles with previousHeard continuity", async () => {
    const h = harness();
    h.controller.start();
    await flush();
    h.handles[0]?.resolve(win());
    await flush();
    assert.equal(h.suggestCalls.length, 1);
    assert.equal(h.received.length, 1);
    h.handles[1]?.resolve(win());
    await flush();
    assert.equal(h.suggestCalls[1]?.previousHeard, "heard-1");
    assert.equal(h.received.length, 2);
    h.controller.stop();
  });

  it("skips silent windows without calling suggest", async () => {
    let speaking = false;
    const h = harness({ activity: () => act(speaking) });
    h.controller.start();
    await flush();
    h.handles[0]?.resolve(win());
    await flush();
    assert.equal(h.suggestCalls.length, 0);
    speaking = true;
    h.handles[1]?.resolve(win());
    await flush();
    assert.equal(h.suggestCalls.length, 1);
    h.controller.stop();
  });

  it("ignores quiet: true responses without disrupting suggestions", async () => {
    const h = harness({ suggest: async () => makeSuggestRes("Quiet room", [], true) });
    h.controller.start();
    await flush();
    h.handles[0]?.resolve(win());
    await flush();
    assert.equal(h.suggestCalls.length, 1);
    assert.equal(h.received.length, 0);
    h.controller.stop();
  });

  it("backs off exponentially on errors and recovers silently", async () => {
    let fails = 2;
    const h = harness({
      suggest: async () => {
        if (fails-- > 0) throw new Error("503");
        return makeSuggestRes("ok", [makeCard("ok", "Recovered")]);
      },
    });
    h.controller.start();
    await flush();
    h.handles[0]?.resolve(win());
    await flush();
    if (h.scheduler.activeDelays().length === 0) {
      h.handles[1]?.resolve(win());
      await flush();
    }
    assert.deepEqual(h.scheduler.activeDelays(), [200]);
    await h.scheduler.tick(200);
    h.handles[h.handles.length - 1]?.resolve(win());
    await flush();
    if (h.scheduler.activeDelays().length === 0) {
      h.handles[h.handles.length - 1]?.resolve(win());
      await flush();
    }
    assert.deepEqual(h.scheduler.activeDelays(), [400]);
    await h.scheduler.tick(400);
    h.handles[h.handles.length - 1]?.resolve(win());
    await flush();
    assert.equal(h.received.length, 1);
    h.controller.stop();
  });

  it("notifyToneChange aborts in-flight suggest, keeps stream alive, discards stale response, sends new tone (A-5, B-1)", async () => {
    let rejectFirst: (err: unknown) => void = () => {};
    let n = 0;
    const h = harness({
      suggest: async (_payload, signal) =>
        ++n === 1
          ? new Promise<ListenSuggestResponse>((_resolve, reject) => {
              rejectFirst = reject;
              signal?.addEventListener(
                "abort",
                () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" })),
                { once: true }
              );
            })
          : makeSuggestRes("fun", [makeCard("f1", "Fun opener")]),
    });
    h.controller.start();
    await flush();
    h.handles[0]?.resolve(win());
    await flush();
    assert.equal(h.suggestSignals.length, 1);
    assert.equal(h.suggestSignals[0]?.aborted, false);

    h.controller.notifyToneChange("fun");
    assert.equal(h.suggestSignals[0]?.aborted, true);
    rejectFirst(Object.assign(new Error("Aborted"), { name: "AbortError" }));
    await flush();

    // Must not stop stream, emit stale response, or schedule backoff timer on epoch-aborted request.
    assert.equal(h.acquireCalls(), 1);
    assert.equal(h.stopCalls(), 0);
    assert.equal(h.received.length, 0);
    assert.deepEqual(h.scheduler.activeDelays(), []);

    h.handles[h.handles.length - 1]?.resolve(win());
    await flush();
    const latestPayload = h.suggestCalls[h.suggestCalls.length - 1];
    assert.equal(latestPayload?.tone, "fun");
    assert.equal(latestPayload?.previousHeard, undefined);
    assert.equal(h.received.length, 1);
    h.controller.stop();
  });

  it("recovers without deadlock when setVisible(false)->setVisible(true) occurs during pending acquireStream (A-1)", async () => {
    let resolveFirstAcquire: (s: { id: string }) => void = () => {};
    let attempt = 0;
    const h = harness({
      acquire: () => {
        attempt += 1;
        if (attempt === 1) {
          return new Promise<{ id: string }>((resolve) => {
            resolveFirstAcquire = resolve;
          });
        }
        return Promise.resolve({ id: `s-${attempt}` });
      },
    });

    h.controller.start();
    await flush();
    assert.equal(h.acquireCalls(), 1);

    // Toggle hidden -> visible while attempt 1 is still pending.
    h.controller.setVisible(false);
    h.controller.setVisible(true);
    await flush();
    assert.equal(h.acquireCalls(), 1);

    // Superseded attempt 1 resolves: must stop s-1 and immediately launch attempt 2 for the active runToken.
    resolveFirstAcquire({ id: "s-1" });
    await flush();
    assert.equal(h.stopCalls(), 1);
    assert.equal(h.acquireCalls(), 2);
    assert.ok(h.statuses.includes("listening"));
    assert.equal(h.handles.length, 1);
    h.controller.stop();

    // Also verify when superseded acquireStream rejects instead of resolving.
    let rejectPending: (err: unknown) => void = () => {};
    let attempt2 = 0;
    const h2 = harness({
      acquire: () => {
        attempt2 += 1;
        if (attempt2 === 1) {
          return new Promise<{ id: string }>((_res, rej) => {
            rejectPending = rej;
          });
        }
        return Promise.resolve({ id: `s-ok-${attempt2}` });
      },
    });
    h2.controller.start();
    await flush();
    h2.controller.setVisible(false);
    h2.controller.setVisible(true);
    await flush();
    rejectPending(Object.assign(new Error("transient"), { name: "AbortError" }));
    await flush();
    assert.equal(h2.acquireCalls(), 2);
    assert.ok(h2.statuses.includes("listening"));
    h2.controller.stop();
  });

  it("applies elapsedMs < 350 heuristic when permissionState is unknown on mount (A-3)", async () => {
    // Fast (<350ms) mount NotAllowedError with unknown permission -> gesture-required, recovers on gesture.
    let fastCalls = 0;
    const fast = harness({
      permission: "unknown",
      acquire: async () => {
        fastCalls += 1;
        if (fastCalls === 1) {
          fast.scheduler.advance(25);
          throw Object.assign(new Error("NotAllowedError"), { name: "NotAllowedError" });
        }
        return { id: "s-after-tap" };
      },
    });
    fast.controller.start();
    await flush();
    assert.deepEqual(fast.statuses, ["gesture-required"]);
    fast.controller.notifyUserGesture();
    await flush();
    assert.ok(fast.statuses.includes("listening"));
    fast.controller.stop();

    // Slow (>=350ms) mount NotAllowedError with unknown permission -> user dismissed prompt -> denied.
    const slow = harness({
      permission: "unknown",
      acquire: async () => {
        slow.scheduler.advance(420);
        throw Object.assign(new Error("NotAllowedError"), { name: "NotAllowedError" });
      },
    });
    slow.controller.start();
    await flush();
    assert.deepEqual(slow.statuses, ["denied"]);
    slow.controller.stop();
  });

  it("handles gesture-required then starts on notifyUserGesture", async () => {
    let n = 0;
    const h = harness({
      permission: "prompt",
      acquire: async () => {
        if (++n === 1) throw Object.assign(new Error("gesture"), { name: "SecurityError" });
        return { id: "s-gesture" };
      },
    });
    h.controller.start();
    await flush();
    assert.ok(h.statuses.includes("gesture-required"));
    h.controller.notifyUserGesture();
    await flush();
    assert.ok(h.statuses.includes("listening"));
    assert.ok(h.resumeCalls() >= 1);
    assert.equal(h.handles.length, 1);
    h.controller.stop();
  });

  it("reports denied and auto-recovers when permission becomes granted", async () => {
    let denied = true;
    const h = harness({
      permission: "denied",
      acquire: async () => {
        if (denied) throw Object.assign(new Error("denied"), { name: "NotAllowedError" });
        return { id: "s-ok" };
      },
    });
    h.controller.start();
    await flush();
    assert.ok(h.statuses.includes("denied"));
    denied = false;
    h.emitPerm("granted");
    await flush();
    assert.ok(h.statuses.includes("listening"));
    assert.equal(h.handles.length, 1);
    h.controller.stop();
  });

  it("pauses on setVisible(false), resumes on setVisible(true), and recovers on unexpected stream end", async () => {
    const h = harness();
    h.controller.start();
    await flush();
    assert.equal(h.handles.length, 1);

    // Unexpected stream end triggers backoff re-acquisition.
    h.emitStreamEnded();
    await flush();
    assert.deepEqual(h.scheduler.activeDelays(), [200]);
    await h.scheduler.tick(200);
    assert.equal(h.acquireCalls(), 2);

    h.controller.setVisible(false);
    await flush();
    const afterHide = h.handles.length;
    await h.scheduler.tick(2_000);
    assert.equal(h.handles.length, afterHide);

    h.controller.setVisible(true);
    await flush();
    assert.equal(h.handles.length, afterHide + 1);
    h.controller.stop();
  });

  it("pauses cleanly while offline without backoff penalties, resumes on setOnline(true), and forwards getAiContext", async () => {
    const scheduler = createFakeScheduler();
    let online = false;
    let statusCalls = 0;
    let stopCalls = 0;
    const handles: FakeHandle[] = [];
    const suggestCalls: ListenSuggestPayload[] = [];

    const controller = createAmbientController(
      {
        getStatus: async () => {
          statusCalls += 1;
          return makeStatus(true);
        },
        acquireStream: async () => ({ id: "s-online" }),
        stopStream: () => {
          stopCalls += 1;
        },
        createMonitor: (): SpeechMonitor => ({
          resume: () => {},
          consumeWindowActivity: () => act(true),
          close: () => {},
        }),
        recordWindow: () => {
          const h = makeHandle();
          handles.push(h);
          return { promise: h.promise, cancel: h.cancel };
        },
        encodeAudio: async (r) => r.audioBase64 ?? "AQID".repeat(64),
        suggest: async (p) => {
          suggestCalls.push(p);
          return makeSuggestRes("heard-ctx", [makeCard("ctx-1", "AI context idea")]);
        },
        queryPermission: async () => "granted",
        watchPermission: () => () => {},
        isOnline: () => online,
        getAiContext: () => ({
          recentOpeners: ["Recent deck opener?"],
          dislikedOpeners: ["Disliked work opener?"],
          cooldownOpeners: ["Recently liked opener?"],
          userPersona: {
            summary: "Light & playful · Hypotheticals",
            preferredDepths: ["light"],
            preferredThemes: ["Hypotheticals"],
            avoidedThemes: ["Work"],
          },
        }),
        now: scheduler.now,
        setTimer: scheduler.setTimer,
        clearTimer: scheduler.clearTimer,
      },
      {
        onSuggestions: () => {},
      },
      {
        windowMs: 500,
        minRecordMs: 100,
        minAudioBytes: 100,
        backoffBaseMs: 200,
        backoffMaxMs: 1_000,
        initiallyOnline: false,
      }
    );

    controller.start();
    await flush();
    assert.equal(statusCalls, 0);
    assert.equal(handles.length, 0);
    assert.deepEqual(scheduler.activeDelays(), []);

    online = true;
    controller.setOnline(true);
    await flush();
    assert.equal(statusCalls, 1);
    assert.equal(handles.length, 1);

    handles[0]?.resolve(win());
    await flush();
    assert.equal(suggestCalls.length, 1);
    assert.deepEqual(suggestCalls[0]?.recentOpeners, ["Recent deck opener?"]);
    assert.deepEqual(suggestCalls[0]?.dislikedOpeners, ["Disliked work opener?"]);
    assert.deepEqual(suggestCalls[0]?.cooldownOpeners, ["Recently liked opener?"]);
    assert.equal(
      suggestCalls[0]?.userPersona?.summary,
      "Light & playful · Hypotheticals"
    );

    online = false;
    controller.setOnline(false);
    await flush();
    assert.equal(stopCalls, 1);
    assert.deepEqual(scheduler.activeDelays(), []);

    controller.stop();
  });
});

describe("apiFetch IAP 401 reload policy (B-7)", () => {
  it("suppresses window.location.reload() on background, catalog, sync, and pick 401s while keeping reload only on legacy setMark", async () => {
    const g = globalThis as unknown as {
      fetch: typeof fetch;
      window?: unknown;
    };
    const prevFetch = g.fetch;
    const prevWindow = g.window;

    let reloads = 0;
    const storage = new Map<string, string>();
    g.window = {
      sessionStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => {
          storage.set(k, v);
        },
      },
      location: {
        reload: () => {
          reloads += 1;
        },
      },
    };
    g.fetch = async () =>
      new Response(JSON.stringify({ error: "IAP session expired" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });

    try {
      await assert.rejects(getListenStatus(), /IAP session expired/);
      assert.equal(reloads, 0);

      await assert.rejects(
        apiSuggestFromAudio({ audioBase64: "AQID", mimeType: "audio/webm" }),
        /IAP session expired/
      );
      assert.equal(reloads, 0);

      await assert.rejects(getCatalog(), /IAP session expired/);
      assert.equal(reloads, 0);

      await assert.rejects(syncFeedback([]), /IAP session expired/);
      assert.equal(reloads, 0);

      await assert.rejects(getPick(), /IAP session expired/);
      assert.equal(reloads, 0);

      // Clear cooldown guard to verify legacy direct setMark reload behavior.
      storage.clear();
      await assert.rejects(setMark("pack:rescue/1", { liked: true }), /IAP session expired/);
      assert.equal(reloads, 1);
    } finally {
      g.fetch = prevFetch;
      if (prevWindow === undefined) {
        delete g.window;
      } else {
        g.window = prevWindow;
      }
    }
  });
});

describe("apiFetch bounded timeouts, Retry-After & captive-portal detection", () => {
  it("exports expected DEFAULT_API_TIMEOUTS and parses Retry-After headers", () => {
    assert.deepEqual(DEFAULT_API_TIMEOUTS, {
      getCatalog: 8_000,
      syncFeedback: 8_000,
      getListenStatus: 6_000,
      suggestFromAudio: 15_000,
      getPick: 6_000,
      setMark: 8_000,
    });
    assert.equal(parseRetryAfterMs("12"), 12_000);
    assert.equal(parseRetryAfterMs("180"), 60_000);
    const baseMs = Date.parse("2027-01-01T00:00:00.000Z");
    assert.equal(parseRetryAfterMs("2027-01-01T00:00:15.000Z", baseMs), 15_000);
  });

  it("aborts hung fetches with NetworkTimeoutError while keeping caller aborts distinct", async () => {
    const g = globalThis as unknown as { fetch: typeof fetch };
    const prevFetch = g.fetch;

    g.fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) return;
        if (signal.aborted) {
          reject(Object.assign(new Error("The operation was aborted."), { name: "AbortError" }));
          return;
        }
        signal.addEventListener(
          "abort",
          () => {
            reject(Object.assign(new Error("The operation was aborted."), { name: "AbortError" }));
          },
          { once: true }
        );
      });

    try {
      let caughtTimeout: unknown;
      try {
        await getCatalog({ timeoutMs: 25 });
      } catch (err) {
        caughtTimeout = err;
      }
      assert.equal(caughtTimeout instanceof NetworkTimeoutError, true);
      assert.equal(caughtTimeout instanceof PoorNetworkError, true);
      assert.equal((caughtTimeout as NetworkTimeoutError).reason, "timeout");
      assert.equal((caughtTimeout as NetworkTimeoutError).timeoutMs, 25);
      assert.equal(isTransientNetworkError(caughtTimeout), true);
      assert.equal(isCallerAbortError(caughtTimeout), false);

      const caller = new AbortController();
      const pending = getCatalog({ signal: caller.signal, timeoutMs: 5_000 });
      setTimeout(() => caller.abort(), 10);
      let caughtCaller: unknown;
      try {
        await pending;
      } catch (err) {
        caughtCaller = err;
      }
      assert.equal(isCallerAbortError(caughtCaller), true);
      assert.equal(isTransientNetworkError(caughtCaller), false);
    } finally {
      g.fetch = prevFetch;
    }
  });

  it("treats captive-portal 200 text/html and malformed/non-JSON payloads as transient PoorNetworkError", async () => {
    const g = globalThis as unknown as { fetch: typeof fetch };
    const prevFetch = g.fetch;

    const payloads = [
      () =>
        new Response("<html><body>Hotel Wi-Fi Login</body></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
      () =>
        new Response("not-json-at-all", {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      () =>
        new Response("null", {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      () =>
        new Response(JSON.stringify({ portal: "login-required" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    ];

    try {
      for (const makeResp of payloads) {
        g.fetch = async () => makeResp();
        for (const call of [
          () => getCatalog(),
          () => syncFeedback([]),
          () => getListenStatus(),
          () => apiSuggestFromAudio({ audioBase64: "AQID", mimeType: "audio/webm" }),
          () => getPick(),
        ]) {
          let caught: unknown;
          try {
            await call();
          } catch (err) {
            caught = err;
          }
          assert.equal(caught instanceof PoorNetworkError, true);
          assert.equal((caught as PoorNetworkError).reason, "captive-portal");
          assert.equal(isTransientNetworkError(caught), true);
        }
      }
    } finally {
      g.fetch = prevFetch;
    }
  });
});

describe("createAmbientController poor-network degradation & auto-reconnect recovery", () => {
  it("retries getListenStatus() and starts ambient cycles when setOnline(true) fires after cold-start failure", async () => {
    const scheduler = createFakeScheduler();
    let online = true;
    let statusCalls = 0;
    let statusReady = false;
    let degradedCalls = 0;
    let acquireCalls = 0;
    const handles: FakeHandle[] = [];
    const suggestCalls: ListenSuggestPayload[] = [];
    const received: ListenSuggestResponse[] = [];

    const controller = createAmbientController(
      {
        getStatus: async () => {
          statusCalls += 1;
          if (!statusReady) {
            throw new PoorNetworkError("Captive Wi-Fi portal", {
              reason: "captive-portal",
              status: 200,
              url: "/api/listen/status",
            });
          }
          return makeStatus(true);
        },
        acquireStream: async () => {
          acquireCalls += 1;
          return { id: "s-recovered" };
        },
        stopStream: () => {},
        createMonitor: (): SpeechMonitor => ({
          resume: () => {},
          consumeWindowActivity: () => act(true),
          close: () => {},
        }),
        recordWindow: () => {
          const h = makeHandle();
          handles.push(h);
          return { promise: h.promise, cancel: h.cancel };
        },
        encodeAudio: async (r) => r.audioBase64 ?? "AQID".repeat(64),
        suggest: async (p) => {
          suggestCalls.push(p);
          return makeSuggestRes("subway recovered", [
            makeCard("rec-1", "AI suggestion after reconnect"),
          ]);
        },
        queryPermission: async () => "granted",
        watchPermission: () => () => {},
        isOnline: () => online,
        now: scheduler.now,
        setTimer: scheduler.setTimer,
        clearTimer: scheduler.clearTimer,
      },
      {
        onSuggestions: (res) => received.push(res),
        onNetworkDegraded: () => {
          degradedCalls += 1;
          online = false;
          controller.setOnline(false);
        },
      },
      {
        windowMs: 500,
        minRecordMs: 100,
        minAudioBytes: 100,
        backoffBaseMs: 200,
        backoffMaxMs: 1_000,
        initiallyOnline: true,
      }
    );

    controller.start();
    await flush();
    assert.equal(statusCalls, 1);
    assert.equal(degradedCalls, 1);
    assert.equal(acquireCalls, 0);
    assert.deepEqual(scheduler.activeDelays(), []);

    // Store auto-reconnect probe succeeds and flips online = true!
    statusReady = true;
    online = true;
    controller.setOnline(true);
    await flush();

    assert.equal(statusCalls, 2);
    assert.equal(acquireCalls, 1);
    assert.equal(handles.length, 1);

    handles[0]?.resolve(win());
    await flush();
    assert.equal(suggestCalls.length, 1);
    assert.equal(received.length, 1);

    controller.stop();
  });

  it("invokes onNetworkDegraded on mid-session suggest timeout, tears down mic capture without retry churn, and resumes on reconnect", async () => {
    const scheduler = createFakeScheduler();
    let online = true;
    let degradedCalls = 0;
    let stopCalls = 0;
    let failSuggest = true;
    const handles: FakeHandle[] = [];
    const received: ListenSuggestResponse[] = [];

    const controller = createAmbientController(
      {
        getStatus: async () => makeStatus(true),
        acquireStream: async () => ({ id: "s-mid" }),
        stopStream: () => {
          stopCalls += 1;
        },
        createMonitor: (): SpeechMonitor => ({
          resume: () => {},
          consumeWindowActivity: () => act(true),
          close: () => {},
        }),
        recordWindow: () => {
          const h = makeHandle();
          handles.push(h);
          return { promise: h.promise, cancel: h.cancel };
        },
        encodeAudio: async (r) => r.audioBase64 ?? "AQID".repeat(64),
        suggest: async () => {
          if (failSuggest) {
            throw new NetworkTimeoutError(15_000, "/api/listen/suggest");
          }
          return makeSuggestRes("resumed", [makeCard("m-1", "AI resumed cleanly")]);
        },
        queryPermission: async () => "granted",
        watchPermission: () => () => {},
        isOnline: () => online,
        now: scheduler.now,
        setTimer: scheduler.setTimer,
        clearTimer: scheduler.clearTimer,
      },
      {
        onSuggestions: (res) => received.push(res),
        onNetworkDegraded: () => {
          degradedCalls += 1;
          online = false;
          controller.setOnline(false);
        },
      },
      {
        windowMs: 500,
        minRecordMs: 100,
        minAudioBytes: 100,
        backoffBaseMs: 200,
        backoffMaxMs: 1_000,
        initiallyOnline: true,
      }
    );

    controller.start();
    await flush();
    assert.equal(handles.length, 1);

    handles[0]?.resolve(win());
    await flush();
    assert.equal(degradedCalls, 1);
    assert.equal(stopCalls, 1);
    assert.deepEqual(scheduler.activeDelays(), []);
    const handlesWhileDegraded = handles.length;
    await scheduler.tick(5_000);
    assert.equal(handles.length, handlesWhileDegraded);

    // Reconnect restores online -> re-acquires stream and resumes suggest cycles!
    failSuggest = false;
    online = true;
    controller.setOnline(true);
    await flush();
    assert.equal(handles.length, handlesWhileDegraded + 1);

    handles[handles.length - 1]?.resolve(win());
    await flush();
    assert.equal(received.length, 1);

    controller.stop();
  });

  it("A-P1-1, A-P2-1 & A-P2-2: apiRequest passes redirect:'manual', maps opaqueredirect/302 to 401 ApiHttpError without reloading, and keeps timeout active across stalled res.json() body reads", async () => {
    const g = globalThis as unknown as { fetch: typeof fetch; window?: unknown };
    const origFetch = g.fetch;
    const origWindow = g.window;
    let reloads = 0;
    let capturedRedirect: RequestRedirect | undefined;
    g.window = {
      sessionStorage: {
        getItem: () => null,
        setItem: () => {},
      },
      location: {
        reload: () => {
          reloads += 1;
        },
      },
    };

    try {
      g.fetch = async (_input, init) => {
        capturedRedirect = init?.redirect;
        const r = new Response(null, { status: 200 });
        Object.defineProperty(r, "type", { value: "opaqueredirect" });
        return r;
      };
      await assert.rejects(
        () => getCatalog({ timeoutMs: 1_000 }),
        (err: unknown) =>
          err instanceof ApiHttpError &&
          err.status === 401 &&
          isAuthError(err) &&
          !isTransientNetworkError(err)
      );
      assert.equal(capturedRedirect, "manual");
      assert.equal(reloads, 0);

      g.fetch = async (_input, init) => {
        capturedRedirect = init?.redirect;
        return new Response(null, { status: 302, headers: { location: "https://accounts.example.test/login" } });
      };
      await assert.rejects(
        () => getListenStatus({ timeoutMs: 1_000 }),
        (err: unknown) => err instanceof ApiHttpError && err.status === 401 && isAuthError(err)
      );
      assert.equal(capturedRedirect, "manual");
      assert.equal(reloads, 0);

      // Mid-body stall after 200 headers must still abort with NetworkTimeoutError (A-P2-1)
      g.fetch = async (_input, init) => {
        const stream = new ReadableStream({
          start(ctrl) {
            init?.signal?.addEventListener(
              "abort",
              () => {
                ctrl.error(Object.assign(new Error("The operation was aborted."), { name: "AbortError" }));
              },
              { once: true }
            );
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      };
      await assert.rejects(
        () => getCatalog({ timeoutMs: 25 }),
        (err: unknown) => err instanceof NetworkTimeoutError && err.timeoutMs === 25
      );
    } finally {
      g.fetch = origFetch;
      if (origWindow === undefined) delete g.window;
      else g.window = origWindow;
    }
  });

  it("A-P1-8: createAmbientController routes 401/403/opaqueredirect on getStatus and suggest to onAuthPaused (not onNetworkDegraded) with immediate mic teardown and zero retry timers", async () => {
    const scheduler = createFakeScheduler();
    let online = true;
    let authPausedCalls = 0;
    let degradedCalls = 0;
    let stopCalls = 0;
    let failStatusAuth = true;
    const handles: FakeHandle[] = [];

    const controller = createAmbientController(
      {
        getStatus: async () => {
          if (failStatusAuth) {
            throw new ApiHttpError("401 IAP redirect", 401, "/api/listen/status");
          }
          return makeStatus(true);
        },
        acquireStream: async () => ({ id: "s-auth" }),
        stopStream: () => {
          stopCalls += 1;
        },
        createMonitor: (): SpeechMonitor => ({
          resume: () => {},
          consumeWindowActivity: () => act(true),
          close: () => {},
        }),
        recordWindow: () => {
          const h = makeHandle();
          handles.push(h);
          return { promise: h.promise, cancel: h.cancel };
        },
        encodeAudio: async (r) => r.audioBase64 ?? "AQID".repeat(64),
        suggest: async () => {
          throw new ApiHttpError("403 Forbidden", 403, "/api/listen/suggest");
        },
        queryPermission: async () => "granted",
        watchPermission: () => () => {},
        isOnline: () => online,
        now: scheduler.now,
        setTimer: scheduler.setTimer,
        clearTimer: scheduler.clearTimer,
      },
      {
        onSuggestions: () => {},
        onNetworkDegraded: () => {
          degradedCalls += 1;
        },
        onAuthPaused: () => {
          authPausedCalls += 1;
          online = false;
          controller.setOnline(false);
        },
      },
      { windowMs: 500, minRecordMs: 100, minAudioBytes: 100, backoffBaseMs: 200, backoffMaxMs: 1_000 }
    );

    // 1) 401 on getStatus -> onAuthPaused called, zero retry timers
    controller.start();
    await flush();
    assert.equal(authPausedCalls, 1);
    assert.equal(degradedCalls, 0);
    assert.deepEqual(scheduler.activeDelays(), []);

    // 2) Re-auth -> starts capture, then 403 on mid-session suggest -> onAuthPaused & mic teardown
    failStatusAuth = false;
    online = true;
    controller.setOnline(true);
    await flush();
    assert.equal(handles.length, 1);

    handles[0]?.resolve(win());
    await flush();
    assert.equal(authPausedCalls, 2);
    assert.equal(degradedCalls, 0);
    assert.equal(stopCalls, 1);
    assert.deepEqual(scheduler.activeDelays(), []);

    controller.stop();
  });

  it("A-P2-7: recordAudioWindow settles via +3000ms post-stop() watchdog when MediaRecorder never fires onstop", async () => {
    const g = globalThis as unknown as {
      MediaRecorder?: unknown;
      setTimeout: typeof setTimeout;
      clearTimeout: typeof clearTimeout;
    };
    const prevRecorder = g.MediaRecorder;
    const prevSetTimeout = g.setTimeout;
    let emitChunkBeforeHang = true;
    const pendingWatchdogs: Array<() => void> = [];

    class HungStopMediaRecorder {
      static isTypeSupported(mime: string): boolean {
        return mime === "audio/webm";
      }
      state: "inactive" | "recording" = "inactive";
      mimeType = "audio/webm";
      ondataavailable: ((ev: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      onerror: (() => void) | null = null;
      start(): void {
        this.state = "recording";
      }
      stop(): void {
        this.state = "inactive";
        if (emitChunkBeforeHang) {
          this.ondataavailable?.({
            data: new Blob([new Uint8Array(96).fill(3)], { type: this.mimeType }),
          });
        }
        // Intentionally never invokes this.onstop!
      }
    }

    g.MediaRecorder = HungStopMediaRecorder;
    g.setTimeout = ((fn: () => void, ms?: number) => {
      if (ms === RECORDER_STOP_WATCHDOG_MS) {
        pendingWatchdogs.push(fn);
        return 9999 as unknown as ReturnType<typeof setTimeout>;
      }
      return prevSetTimeout(fn, ms);
    }) as typeof setTimeout;

    try {
      assert.equal(RECORDER_STOP_WATCHDOG_MS, 3_000);
      const recWithData = recordAudioWindow({} as MediaStream, 5);
      await new Promise((r) => prevSetTimeout(r, 15));
      assert.equal(pendingWatchdogs.length, 1);
      pendingWatchdogs.shift()?.();
      const resolved = await recWithData.promise;
      assert.ok(resolved);
      assert.equal(resolved.blobSize, 96);

      emitChunkBeforeHang = false;
      const recEmpty = recordAudioWindow({} as MediaStream, 5);
      await new Promise((r) => prevSetTimeout(r, 15));
      assert.equal(pendingWatchdogs.length, 1);
      pendingWatchdogs.shift()?.();
      await assert.rejects(() => recEmpty.promise, /stop timed out/i);
    } finally {
      g.MediaRecorder = prevRecorder;
      g.setTimeout = prevSetTimeout;
    }
  });
});
